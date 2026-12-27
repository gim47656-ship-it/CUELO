//! Session file ingestion and search. Offsets are bytes until a JSON string is
//! measured; that count, like the JS projection, is in UTF-16 code units.
#![no_std]

use core::arch::wasm32::*;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    unreachable()
}

// Each operation owns both scratch areas for one synchronous, import-free call.
// No state (including any file's cursor or tree) is retained between calls.
#[unsafe(no_mangle)]
pub static mut INPUT: [u8; 4 << 20] = [0; 4 << 20];
#[unsafe(no_mangle)]
pub static mut PLAN: [u32; 1 << 20] = [0; 1 << 20];

// Skip runs with no delimiter. A truncated separator is part of the carry;
// the caller replays it on the next read, not as a replacement character.
fn line_end(data: &[u8], mut i: usize) -> (usize, usize) {
    while i < data.len() {
        if data.len() - i >= 16 {
            // The entire unaligned load is inside data.
            let v = unsafe { v128_load(data.as_ptr().add(i).cast()) };
            let newline = v128_or(u8x16_eq(v, u8x16_splat(10)), u8x16_eq(v, u8x16_splat(13)));
            let found = u8x16_bitmask(v128_or(newline, u8x16_eq(v, u8x16_splat(0xe2))));
            if found == 0 {
                i += 16;
                continue;
            }
            i += found.trailing_zeros() as usize;
        }
        match data[i..] {
            [10 | 13, ..] => return (i, 1),
            [0xe2, 0x80, 0xa8 | 0xa9, ..] => return (i, 3),
            _ => i += 1,
        }
    }
    (i, 0)
}

struct Json<'a> {
    bytes: &'a [u8],
    at: usize,
}

#[derive(Clone, Copy)]
struct Payload {
    start: usize,
    end: usize,
    chars: usize,
}

impl<'a> Json<'a> {
    fn space(&mut self) {
        while matches!(self.bytes.get(self.at), Some(b' ' | b'\t' | b'\r' | b'\n')) {
            self.at += 1;
        }
    }

    fn take(&mut self, c: u8) -> bool {
        self.space();
        if self.bytes.get(self.at) != Some(&c) {
            return false;
        }
        self.at += 1;
        true
    }

    // The host checks UTF-8 before using a reduced record. Count leading bytes
    // plus one extra unit for a four-byte scalar; each \u escape is one unit,
    // including an unpaired surrogate. Validate the entire removed string.
    fn string(&mut self) -> Option<usize> {
        if !self.take(b'"') {
            return None;
        }
        let mut i = self.at;
        let mut units = 0;
        loop {
            if self.bytes.len() - i >= 16 && self.bytes[i] != b'\\' {
                // i..i+16 is in bounds; v128_load permits unaligned reads.
                let v = unsafe { v128_load(self.bytes.as_ptr().add(i).cast()) };
                let special = v128_or(
                    u8x16_lt(v, u8x16_splat(32)),
                    v128_or(u8x16_eq(v, u8x16_splat(b'"')), u8x16_eq(v, u8x16_splat(b'\\'))),
                );
                let special = u8x16_bitmask(special);
                if special == 0 && u8x16_bitmask(v) == 0 {
                    units += 16;
                    i += 16;
                    continue;
                }
                let count = special.trailing_zeros() as usize;
                units += count;
                if u8x16_bitmask(v) != 0 {
                    let mask = ((1u32 << count) - 1) as u16;
                    let continuation = i8x16_lt(v, i8x16_splat(-64));
                    units -= (u8x16_bitmask(continuation) & mask).count_ones() as usize;
                    units += (u8x16_bitmask(u8x16_ge(v, u8x16_splat(0xf0))) & mask).count_ones() as usize;
                }
                i += count;
                if count == 16 {
                    continue;
                }
            }
            match *self.bytes.get(i)? {
                b'"' => {
                    self.at = i + 1;
                    return Some(units);
                }
                0..=31 => return None,
                b'\\' => {
                    match self.bytes.get(i + 1)? {
                        b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => i += 2,
                        b'u' if self.bytes.get(i + 2..i + 6)?.iter().all(u8::is_ascii_hexdigit) => i += 6,
                        _ => return None,
                    }
                    units += 1;
                }
                c => {
                    units += usize::from(!(0x80..0xc0).contains(&c)) + usize::from(c >= 0xf0);
                    i += 1;
                }
            }
        }
    }

    // Non-projected values stay in the envelope and are validated by JSON.parse.
    // Walk them iteratively: an unknown future value may be arbitrarily deep.
    fn skip(&mut self) -> Option<()> {
        let mut depth = 0usize;
        let start = self.at;
        while let Some(&c) = self.bytes.get(self.at) {
            match c {
                b'"' => {
                    self.string()?;
                    continue;
                }
                b',' | b'}' | b']' if depth == 0 => break,
                b'{' | b'[' => depth += 1,
                b'}' | b']' => depth -= 1,
                _ => (),
            }
            self.at += 1;
        }
        (self.at > start && depth == 0).then_some(())
    }

    fn object(&mut self, mut field: impl FnMut(&mut Self, &'a [u8]) -> Option<()>) -> Option<()> {
        if !self.take(b'{') {
            return None;
        }
        if self.take(b'}') {
            return Some(());
        }
        loop {
            self.space();
            let start = self.at + 1;
            self.string()?;
            let key = &self.bytes[start..self.at - 1];
            // An escaped duplicate can override any spelling of a known key.
            if key.contains(&b'\\') || !self.take(b':') {
                return None;
            }
            self.space();
            field(self, key)?;
            if !self.take(b',') {
                return self.take(b'}').then_some(());
            }
        }
    }

    // Only strings or an array of string-valued blocks are removed. Everything
    // else uses the original projection, including non-string block fields.
    fn content(&mut self) -> Option<usize> {
        if !self.take(b'[') {
            return self.string();
        }
        let mut total = 0;
        if !self.take(b']') {
            loop {
                let mut text = 0;
                self.object(|json, key| {
                    let units = json.string()?;
                    if key == b"text" {
                        text = units;
                    }
                    Some(())
                })?;
                total += text;
                if !self.take(b',') {
                    return self.take(b']').then_some(total);
                }
            }
        }
        Some(total)
    }

    fn tool_result(&mut self) -> Option<Payload> {
        let mut tool = false;
        let mut keep_text = false;
        let mut failed = false;
        let mut payload = None;
        self.object(|json, key| {
            let start = json.at;
            if key == b"content" {
                let chars = json.content()?;
                payload = Some(Payload { start, end: json.at, chars });
            } else {
                json.skip()?;
                let value = json.bytes[start..json.at].trim_ascii_end();
                match key {
                    b"role" => tool = value == br#""toolResult""#,
                    b"toolName" => keep_text = value.contains(&b'\\')
                        || matches!(value, br#""wait""# | br#""hub""# | br#""git_finalize""#),
                    b"isError" => failed = !matches!(value, b"false" | b"null"),
                    _ => (),
                }
            }
            Some(())
        })?;
        if tool && !failed && !keep_text { payload } else { None }
    }

    fn projection(&mut self) -> Option<Payload> {
        let mut result = None;
        self.object(|json, key| {
            if key == b"message" {
                result = Some(json.tool_result()?);
                Some(())
            } else {
                json.skip()
            }
        })?;
        self.space();
        if self.at == self.bytes.len() { result } else { None }
    }
}

/// PLAN: committed byte cursor, then five words per nonempty *complete* line:
/// [start, end, optional raw content start, content end, UTF-16 text length].
/// Return -1 for an outsize plan; never return partial results on overflow.
#[unsafe(no_mangle)]
pub extern "C" fn ingest(len: usize) -> i32 {
    // Disjoint static arrays. There are no host callbacks or nested calls.
    let (input, plan) = unsafe { (&*(&raw const INPUT), &mut *(&raw mut PLAN)) };
    let Some(data) = input.get(..len) else { return -1 };
    let mut start = 0;
    let mut used = 1;
    while start < len {
        let (end, width) = line_end(data, start);
        if width == 0 {
            break;
        }
        if end > start {
            let Some(row) = plan.get_mut(used..used + 5) else { return -1 };
            row.copy_from_slice(&[start as u32, end as u32, 0, 0, 0]);
            // Decoding and parsing short ordinary lines in Bun is cheaper.
            let bytes = &data[start..end];
            if bytes.len() >= 1024 {
                let mut json = Json { bytes, at: 0 };
                if let Some(p) = json.projection() {
                    row[2] = (start + p.start) as u32;
                    row[3] = (start + p.end) as u32;
                    row[4] = p.chars as u32;
                }
            }
            used += 5;
        }
        start = end + width;
    }
    plan[0] = start as u32;
    used as i32
}

const OTHER: u8 = 0;
const CURRENT: u8 = 1;
const HIDDEN: u8 = 2;

/// Resolve the active branch, including corrupt cycles, and split it at the
/// newest compaction on that branch. PLAN stores [parent, firstKept] ordinals;
/// len means missing and u32::MAX means not a compaction. INPUT receives scopes.
#[unsafe(no_mangle)]
pub extern "C" fn branch(len: usize, leaf: usize) -> bool {
    let (plan, output) = unsafe { (&*(&raw const PLAN), &mut *(&raw mut INPUT)) };
    if len > plan.len() / 2 || leaf > len {
        return false;
    }
    let scopes = &mut output[..len];
    scopes.fill(OTHER);
    let mut at = leaf;
    let mut keep = None;
    let mut hidden = false;
    let mut visited = 0;
    while at < len && scopes[at] == OTHER {
        visited += 1;
        scopes[at] = if hidden { HIDDEN } else { CURRENT };
        if let Some(first) = keep {
            // A missing firstKept is handled after walking the entire prefix.
            hidden |= first == at;
        } else if plan[2 * at + 1] != u32::MAX {
            keep = Some(plan[2 * at + 1] as usize);
        }
        at = plan[2 * at] as usize;
    }
    if keep.is_some() && !hidden {
        // No retained ancestor was found. Hide the entire prefix, stopping at
        // the visited cycle boundary even if it is after the marker.
        let mut node = leaf;
        let mut before = false;
        for _ in 0..visited {
            if before {
                scopes[node] = HIDDEN;
            }
            before |= plan[2 * node + 1] != u32::MAX;
            node = plan[2 * node] as usize;
        }
    }
    true
}

/// Prefer the current branch over all other matches, but never spend the
/// visible quota on compacted text. PLAN[0] counts every hidden match.
#[unsafe(no_mangle)]
pub extern "C" fn select_hits(len: usize, quota: usize) -> i32 {
    let (input, plan) = unsafe { (&*(&raw const INPUT), &mut *(&raw mut PLAN)) };
    if len > input.len() || quota >= plan.len() {
        return -1;
    }
    let mut current = false;
    let mut count = 0;
    let mut hidden = 0;
    for (i, &scope) in input[..len].iter().enumerate() {
        if scope == HIDDEN {
            hidden += 1;
            continue;
        }
        if scope == CURRENT && !current {
            current = true;
            count = 0;
        }
        if (scope == CURRENT || !current) && count < quota {
            count += 1;
            plan[count] = i as u32;
        }
    }
    plan[0] = hidden;
    count as i32
}
