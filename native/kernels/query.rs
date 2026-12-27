//! UTF-16 search pages shared by Ctrl+K, in-chat find and session_recall.
//! Host strings can contain lone surrogates. Never round-trip them through UTF-8.
#![no_std]

use core::arch::wasm32::*;

#[path = "query/policy.rs"]
mod policy;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    unreachable()
}

const CHARS: usize = 1 << 20;
const ROWS: usize = 4096;
const MAX_TERMS: usize = 8;
const MAX_TERM: usize = 4096;
const NONE: u32 = u32::MAX;
const UNICODE: u32 = NONE - 1;

// Independent synchronous calls. No references or offsets survive the call.
#[unsafe(no_mangle)]
pub static mut TEXT: [u16; CHARS] = [0; CHARS];
#[unsafe(no_mangle)]
pub static mut PLAN: [u32; 1 << 20] = [0; 1 << 20];
#[unsafe(no_mangle)]
pub static mut PREFIX: [u16; MAX_TERM * MAX_TERMS] = [0; MAX_TERM * MAX_TERMS];

// The fast case fold covers ASCII, Hangul, unified ideographs, kana and common
// emoji. Defer other scripts to the host's Unicode data, including contextual
// final sigma and length-changing folds. Whitespace is ECMAScript WhiteSpace +
// LineTerminator, not Rust's is_whitespace (NEL and BOM differ).
fn space(c: u16) -> bool {
    matches!(c, 9..=13 | 32 | 0xa0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
}

fn simple(c: u16) -> bool {
    matches!(c, 0..=127 | 0x3001..=0x9fff | 0xac00..=0xd7a3 | 0xd83c..=0xd83e | 0xdc00..=0xdfff)
}

fn lower(c: u16) -> u16 {
    if (65..=90).contains(&c) { c + 32 } else { c }
}

fn normalize(text: &mut [u16]) -> Option<(usize, usize)> {
    // Preserve the longest prefix with original UTF-16 offsets. A match
    // before the first changed whitespace can slice the original directly.
    let mut unchanged = text.len();
    let mut i = 0;
    let mut written = 0;
    let mut blank = true;
    while i < text.len() {
        // Most of the input is plain prose. Avoid a scalar branch per character
        // and compact in place only when a whitespace run actually shrinks.
        if i + 8 <= text.len() {
            let v = unsafe { v128_load(text.as_ptr().add(i).cast()) };
            let ascii = u16x8_le(u16x8_sub(v, u16x8_splat(32)), u16x8_splat(95));
            let ordinary = u16x8_all_true(ascii) || {
                let cjk = u16x8_le(u16x8_sub(v, u16x8_splat(0x3001)), u16x8_splat(0x9fff - 0x3001));
                let hangul = u16x8_le(u16x8_sub(v, u16x8_splat(0xac00)), u16x8_splat(0xd7a3 - 0xac00));
                u16x8_all_true(v128_or(ascii, v128_or(cjk, hangul)))
            };
            let spaces = u16x8_bitmask(u16x8_eq(v, u16x8_splat(32)));
            if ordinary && spaces & ((spaces << 1) | blank as u8) == 0 {
                let upper = u16x8_lt(u16x8_sub(v, u16x8_splat(65)), u16x8_splat(26));
                let folded = v128_or(v, v128_and(upper, u16x8_splat(32)));
                unsafe { v128_store(text.as_mut_ptr().add(written).cast(), folded) };
                written += 8;
                i += 8;
                blank = spaces & 128 != 0;
                continue;
            }
        }
        let c = text[i];
        i += 1;
        if space(c) {
            if blank || c != 32 { unchanged = unchanged.min(written); }
            if !blank {
                text[written] = 32;
                written += 1;
                blank = true;
            }
        } else {
            if !simple(c) { return None; }
            text[written] = lower(c);
            written += 1;
            blank = false;
        }
    }
    let len = written.saturating_sub(blank as usize);
    Some((len, unchanged))
}

struct Term<'a> {
    units: &'a [u16],
    failure: &'a [u16],
}

impl<'a> Term<'a> {
    fn new(units: &'a [u16], failure: &'a mut [u16]) -> Self {
        failure[0] = 0;
        let mut matched = 0;
        for i in 1..units.len() {
            while matched > 0 && units[i] != units[matched] {
                matched = failure[matched - 1] as usize;
            }
            matched += (units[matched] == units[i]) as usize;
            failure[i] = matched as u16;
        }
        Self { units, failure }
    }

    // Skip eight impossible starts at once. KMP keeps even a long repeated
    // prefix linear. Restarting after a match gives non-overlapping DOM counts.
    fn first(&self, text: &[u16]) -> Option<usize> {
        let mut matched = 0;
        let mut i = 0;
        while i < text.len() {
            if matched == 0 {
                if text.len() - i < self.units.len() { break; }
                let first = u16x8_splat(self.units[0]);
                let last = self.units.len() - 1;
                let suffix = u16x8_splat(self.units[last]);
                while i + last + 8 <= text.len() {
                    // Both ends must agree. Common initial letters in prose
                    // should not force a scalar prefix walk at every word.
                    let a = unsafe { v128_load(text.as_ptr().add(i).cast()) };
                    let b = unsafe { v128_load(text.as_ptr().add(i + last).cast()) };
                    let mask = u16x8_bitmask(v128_and(u16x8_eq(a, first), u16x8_eq(b, suffix)));
                    if mask != 0 {
                        i += mask.trailing_zeros() as usize;
                        break;
                    }
                    i += 8;
                }
                if text.len() - i < self.units.len() { break; }
            }
            while matched > 0 && self.units[matched] != text[i] {
                matched = self.failure[matched - 1] as usize;
            }
            matched += (self.units[matched] == text[i]) as usize;
            i += 1;
            if matched == self.units.len() { return Some(i - matched); }
        }
        None
    }

    fn count(&self, mut text: &[u16]) -> u32 {
        let mut count = 0;
        // Single characters and distinct pairs cannot overlap themselves.
        // Count a whole lane mask at a time for dense find-as-you-type hits.
        let pair = self.units.len() == 2 && self.units[0] != self.units[1];
        if pair || self.units.len() == 1 {
            let first = u16x8_splat(self.units[0]);
            while text.len() >= 8 + pair as usize {
                let v = unsafe { v128_load(text.as_ptr().cast()) };
                let mut hits = u16x8_eq(v, first);
                if pair {
                    let next = unsafe { v128_load(text.as_ptr().add(1).cast()) };
                    hits = v128_and(hits, u16x8_eq(next, u16x8_splat(self.units[1])));
                }
                count += u16x8_bitmask(hits).count_ones();
                text = &text[8..];
            }
        }
        while let Some(at) = self.first(text) {
            count += 1;
            text = &text[at + self.units.len()..];
        }
        count
    }
}

/// Compile a mandatory literal for the host string engine. Avoid projecting
/// every code unit before even knowing which rows can contain the query.
/// These ranges survive normalization and have equivalent lowercase and
/// non-Unicode ignoreCase matches. Exclude i and k: dotted I expands to
/// i + dot and the Kelvin sign lowercases to k. No regexp metacharacters.
#[unsafe(no_mangle)]
pub extern "C" fn literal_run(len: usize) -> u32 {
    if len > MAX_TERM { return 0; }
    let text = unsafe { &*(&raw const TEXT) };
    let mut start = 0;
    let mut best = 0;
    let mut width = 0;
    for (i, &unit) in text[..len].iter().enumerate() {
        if !matches!(unit, 48..=57 | 95 | 97..=104 | 106 | 108..=122 | 0x4e00..=0x9fff | 0xac00..=0xd7a3) {
            start = i + 1;
        } else if i + 1 - start > width {
            best = start;
            width = i + 1 - start;
            if width == 64 { break; }
        }
    }
    if width < 2 { 0 } else { ((best as u32) << 16) | width as u32 }
}

/// TEXT contains the query terms followed by each row. PLAN starts with the
/// exclusive ends of terms and rows. The longest term (first on ties) anchors
/// the excerpt. Chat rows are already folded and must not collapse whitespace.
#[unsafe(no_mangle)]
pub extern "C" fn lookup(n: usize, terms: usize, width: usize, chat: bool) -> bool {
    if n > ROWS || !(1..=MAX_TERMS).contains(&terms) { return false; }
    let text = unsafe { &mut *(&raw mut TEXT) };
    let plan = unsafe { &mut *(&raw mut PLAN) };
    let prefixes = unsafe { &mut *(&raw mut PREFIX) };
    let header = plan[terms - 1] as usize;
    if header > CHARS { return false; }
    let (needles, haystacks) = text.split_at_mut(header);
    let mut compiled = [const { None }; MAX_TERMS];
    let mut start = 0;
    let mut anchor = 0;
    let mut longest = 0;
    for (k, failure) in prefixes.chunks_exact_mut(MAX_TERM).take(terms).enumerate() {
        let end = plan[k] as usize;
        if end <= start || end > header || end - start > MAX_TERM { return false; }
        if end - start > longest {
            longest = end - start;
            anchor = k;
        }
        compiled[k] = Some(Term::new(&needles[start..end], failure));
        start = end;
    }
    // Read the boundaries in reverse so the output words per row can reuse
    // PLAN without overwriting any unread offsets (term header excluded).
    let rows = &mut plan[terms..];
    let stride = if chat { 1 } else { 4 };
    if n * stride > rows.len() { return false; }
    for i in (0..n).rev() {
        let from = if i == 0 { header } else { rows[i - 1] as usize };
        let end = rows[i] as usize;
        if from < header || end < from || end > CHARS { return false; }
        let raw = &mut haystacks[from - header..end - header];
        let out = &mut rows[stride * i..stride * (i + 1)];
        let primary = compiled[anchor].as_ref().unwrap();
        if chat {
            out[0] = primary.count(raw);
            continue;
        }
        let Some((len, unchanged)) = normalize(raw) else {
            out[0] = UNICODE;
            continue;
        };
        let flat = &raw[..len];
        out[0] = NONE;
        if let Some(at) = primary.first(flat) {
            if (0..terms).any(|k| k != anchor && compiled[k].as_ref().unwrap().first(flat).is_none()) { continue; }
            let left = at.saturating_sub(50);
            let right = len.min(at.saturating_add(width).saturating_add(90));
            out[0] = at as u32;
            out[1] = left as u32;
            out[2] = right as u32;
            out[3] = ((right < len) as u32) | (((right > unchanged) as u32) << 1);
        }
    }
    true
}

/// Reduce postings in place. The browser's string primitive enumerates
/// possible starts (including overlaps) without marshaling long messages.
/// Each row owns the offsets between its predecessor's end and its own end.
/// Rows with long posting lists use the linear text search instead.
#[unsafe(no_mangle)]
pub extern "C" fn postings(n: usize, width: u32) -> bool {
    if n > ROWS || width == 0 { return false; }
    let plan = unsafe { &mut *(&raw mut PLAN) };
    let (ends, starts) = plan.split_at_mut(ROWS);
    let mut cursor = 0;
    for end in &mut ends[..n] {
        let next = *end as usize;
        let Some(row) = starts.get(cursor..next) else { return false; };
        let mut eligible = 0;
        let mut count = 0;
        for &at in row {
            if at >= eligible {
                count += 1;
                eligible = at.saturating_add(width);
            }
        }
        *end = count;
        cursor = next;
    }
    true
}

/// Merge raw counts with the current DOM window. Pack sparse runs rather than
/// copying one occurrence at a time across the boundary. Input is [raw, DOM].
#[unsafe(no_mangle)]
pub extern "C" fn chat_runs(n: usize, begin: usize, end: usize) -> i32 {
    if n > ROWS { return -1; }
    let plan = unsafe { &mut *(&raw mut PLAN) };
    let mut used = 0;
    for i in 0..n {
        let count = plan[i * 2 + ((begin..end).contains(&i) as usize)];
        if count == 0 { continue; }
        plan[used] = i as u32;
        plan[used + 1] = count;
        used += 2;
    }
    used as i32
}

/// Walk a recall page newest first, counting context and duplicate matches
/// even after the quota is full. The caller reverses once across all pages.
/// Counters: context, duplicate, off branch, capped, overflow.
#[unsafe(no_mangle)]
pub extern "C" fn admit(n: usize, limit: usize, room: usize, reverse: bool) -> i32 {
    if n > ROWS { return -1; }
    let plan = unsafe { &mut *(&raw mut PLAN) };
    let (input, result) = plan.split_at_mut(ROWS);
    result[..5].fill(0);
    let mut count = 0;
    for pos in 0..n {
        let i = if reverse { pos } else { n - 1 - pos };
        match input[i] {
            1..=3 => result[input[i] as usize - 1] += 1,
            0 if count >= limit => result[3] += 1,
            0 => {
                if count >= room { result[4] += 1; }
                else { result[5 + count] = i as u32; }
                count += 1;
            }
            _ => return -1,
        }
    }
    (5 + count.min(room)) as i32
}

const FILES: usize = 65536;
#[unsafe(no_mangle)]
pub static mut DATES: [f64; FILES] = [0.; FILES];
#[unsafe(no_mangle)]
pub static mut ORDER: [u32; FILES * 2] = [0; FILES * 2];

/// Stable newest-first file traversal. Parsing dates and comparing opaque IDs
/// for recall ties use the host's Date and locale rules, not an approximation.
#[unsafe(no_mangle)]
pub extern "C" fn newest(n: usize) -> i32 {
    if n > FILES { return -1; }
    let dates = unsafe { &*(&raw const DATES) };
    let order = unsafe { &mut *(&raw mut ORDER) };
    let mut sorted = true;
    for i in 0..n {
        if !dates[i].is_finite() { return -1; }
        order[i] = i as u32;
        sorted &= i == 0 || dates[i - 1] >= dates[i];
    }
    if sorted { return 0; }
    let (mut src, mut dst) = order.split_at_mut(FILES);
    let mut width = 1;
    let mut offset = 0;
    while width < n {
        for lo in (0..n).step_by(width * 2) {
            let mid = n.min(lo + width);
            let hi = n.min(mid + width);
            let mut a = lo;
            let mut b = mid;
            for out in &mut dst[lo..hi] {
                if b == hi || (a < mid && dates[src[a] as usize] >= dates[src[b] as usize]) {
                    *out = src[a];
                    a += 1;
                } else {
                    *out = src[b];
                    b += 1;
                }
            }
        }
        core::mem::swap(&mut src, &mut dst);
        offset = FILES - offset;
        width *= 2;
    }
    offset as i32
}

const OTHER: u16 = 0;
const CURRENT: u16 = 1;
const HIDDEN: u16 = 2;

/// Resolve the active branch, including corrupt cycles, and split it at the
/// newest compaction on that branch. PLAN stores [parent, firstKept] ordinals;
/// len means missing and u32::MAX means not a compaction. TEXT receives scopes.
#[unsafe(no_mangle)]
pub extern "C" fn branch(len: usize, leaf: usize, ordered: bool) -> i32 {
    let (plan, output) = unsafe { (&mut *(&raw mut PLAN), &mut *(&raw mut TEXT)) };
    if len > plan.len() / 2 || leaf > len {
        return -1;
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
    if ordered {
        // The parent column is still intact. Recycle only the compaction
        // column for the root-first ordinal stream used by anchored reads.
        let mut node = leaf;
        for i in (0..visited).rev() {
            plan[i * 2 + 1] = node as u32;
            node = plan[node * 2] as usize;
        }
    }
    visited as i32
}

/// Merge a deadline batch with the previous selection. A later current
/// branch hit invalidates *all* earlier side hits, restoring the full quota.
/// PLAN = [hidden count, current branch selected, previous rows retained, ...].
#[unsafe(no_mangle)]
pub extern "C" fn select_hits(len: usize, quota: usize, mut current: bool, mut previous: usize) -> i32 {
    let (input, plan) = unsafe { (&*(&raw const TEXT), &mut *(&raw mut PLAN)) };
    if len > input.len() || len > plan.len() - 3 || previous > quota {
        return -1;
    }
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
            previous = 0;
        }
        if (scope == CURRENT || !current) && previous + count < quota {
            count += 1;
            plan[2 + count] = i as u32;
        }
    }
    plan[0] = hidden;
    plan[1] = current as u32;
    plan[2] = previous as u32;
    count as i32
}
