//! Skip one JSON string, object or array, checked against RFC 8259. The caller
//! checks UTF-8 and parses the rest of the line with JSON.parse, retaining its
//! semantics for duplicate and escaped keys.
#![no_std]

use core::arch::wasm32::*;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    unreachable()
}

#[unsafe(no_mangle)]
pub static mut INPUT: [u8; 65536] = [0; 65536];

/// What the grammar allows next. A string stays open across blocks.
#[derive(Clone, Copy)]
enum Next {
    Value,
    FirstItem,
    FirstKey,
    Key,
    Colon,
    Comma,
    InKey,
    InValue,
}

/// Deeper values are left to JSON.parse.
const WORDS: usize = 16;

struct State {
    next: Next,
    depth: usize,
    /// One bit for each open level: 1 for an object, 0 for an array.
    objects: [u64; WORDS],
}

static mut STATE: State = State { next: Next::Value, depth: 0, objects: [0; WORDS] };

impl State {
    fn open(&mut self, object: bool) -> bool {
        let Some(word) = self.objects.get_mut(self.depth / 64) else { return false };
        let bit = 1 << (self.depth % 64);
        *word = if object { *word | bit } else { *word & !bit };
        self.depth += 1;
        true
    }

    fn in_object(&self) -> bool {
        let top = self.depth.wrapping_sub(1);
        self.objects.get(top / 64).is_some_and(|word| word >> (top % 64) & 1 == 1)
    }
}

enum Token {
    /// Offset just past the token.
    End(usize),
    /// The block ends first. Replay from this offset with the next one.
    Cut(usize),
    Invalid,
}

/// The rest of a string whose opening quote is before `i`.
#[inline(always)]
fn string(bytes: &[u8], mut i: usize) -> Token {
    while i < bytes.len() {
        // Adjacent escapes need scalar validation anyway.
        if bytes.len() - i >= 16 && bytes.get(i) != Some(&b'\\') {
            // The next 16 bytes are within INPUT, and alignment is not required.
            let v = unsafe { v128_load(bytes.as_ptr().add(i).cast()) };
            let special = v128_or(
                u8x16_lt(v, u8x16_splat(32)),
                v128_or(u8x16_eq(v, u8x16_splat(b'"')), u8x16_eq(v, u8x16_splat(b'\\'))),
            );
            let mask = u8x16_bitmask(special);
            if mask == 0 {
                i += 16;
                continue;
            }
            i += mask.trailing_zeros() as usize;
        }
        match bytes.get(i) {
            Some(b'"') => return Token::End(i + 1),
            Some(0..=31) | None => return Token::Invalid,
            Some(b'\\') => match bytes.get(i + 1) {
                Some(b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't') => i += 2,
                Some(b'u') => {
                    let Some(hex) = bytes.get(i + 2..i + 6) else { return Token::Cut(i) };
                    if !hex.iter().all(u8::is_ascii_hexdigit) {
                        return Token::Invalid;
                    }
                    i += 6;
                }
                None => return Token::Cut(i),
                _ => return Token::Invalid,
            },
            _ => i += 1,
        }
    }
    Token::Cut(i)
}

fn number(bytes: &[u8], start: usize) -> Token {
    let mut i = start;
    let digits = |i: &mut usize| {
        let from = *i;
        while bytes.get(*i).is_some_and(u8::is_ascii_digit) {
            *i += 1;
        }
        *i > from
    };
    if bytes.get(i) == Some(&b'-') {
        i += 1;
    }
    let mut valid = if bytes.get(i) == Some(&b'0') {
        i += 1;
        true
    } else {
        digits(&mut i)
    };
    if valid && bytes.get(i) == Some(&b'.') {
        i += 1;
        valid = digits(&mut i);
    }
    if valid && matches!(bytes.get(i), Some(b'e' | b'E')) {
        i += 1;
        if matches!(bytes.get(i), Some(b'+' | b'-')) {
            i += 1;
        }
        valid = digits(&mut i);
    }
    // Only the byte after a number ends it, and the next block may hold that.
    if i == bytes.len() {
        Token::Cut(start)
    } else if valid {
        Token::End(i)
    } else {
        Token::Invalid
    }
}

fn literal(bytes: &[u8], start: usize, word: &[u8]) -> Token {
    let rest = bytes.get(start..).unwrap_or_default();
    if rest.starts_with(word) {
        Token::End(start + word.len())
    } else if word.starts_with(rest) {
        Token::Cut(start)
    } else {
        Token::Invalid
    }
}

/// Offset just past the value, or the bitwise complement of the consumed byte
/// count at a block boundary. !0 indicates invalid/no progress. `fresh` starts
/// a value at the first byte; otherwise the block continues the last one.
#[unsafe(no_mangle)]
pub extern "C" fn skip(len: usize, fresh: bool) -> i32 {
    // The host writes INPUT and calls only between synchronous calls.
    let input = unsafe { &*(&raw const INPUT) };
    let state = unsafe { &mut *(&raw mut STATE) };
    let Some(bytes) = input.get(..len) else { return !0 };
    if fresh {
        state.next = Next::Value;
        state.depth = 0;
    }
    let mut next = state.next;
    let mut i = 0;
    let cut = loop {
        let token = match next {
            Next::InKey | Next::InValue => string(bytes, i),
            _ => {
                let Some(&byte) = bytes.get(i) else { break i };
                match (next, byte) {
                    (_, b' ' | b'\t' | b'\n' | b'\r') => {
                        i += 1;
                        continue;
                    }
                    (Next::Value | Next::FirstItem, b'"') => {
                        i += 1;
                        next = Next::InValue;
                        continue;
                    }
                    (Next::FirstKey | Next::Key, b'"') => {
                        i += 1;
                        next = Next::InKey;
                        continue;
                    }
                    (Next::Colon, b':') => {
                        i += 1;
                        next = Next::Value;
                        continue;
                    }
                    (Next::Comma, b',') => {
                        i += 1;
                        next = if state.in_object() { Next::Key } else { Next::Value };
                        continue;
                    }
                    (Next::Value | Next::FirstItem, b'{' | b'[') => {
                        let object = byte == b'{';
                        if !state.open(object) {
                            return !0;
                        }
                        i += 1;
                        next = if object { Next::FirstKey } else { Next::FirstItem };
                        continue;
                    }
                    (Next::FirstKey, b'}') | (Next::FirstItem, b']') => {
                        state.depth -= 1;
                        Token::End(i + 1)
                    }
                    (Next::Comma, b'}' | b']') if state.in_object() == (byte == b'}') => {
                        state.depth -= 1;
                        Token::End(i + 1)
                    }
                    (Next::Value | Next::FirstItem, b'-' | b'0'..=b'9') => number(bytes, i),
                    (Next::Value | Next::FirstItem, b't') => literal(bytes, i, b"true"),
                    (Next::Value | Next::FirstItem, b'f') => literal(bytes, i, b"false"),
                    (Next::Value | Next::FirstItem, b'n') => literal(bytes, i, b"null"),
                    _ => return !0,
                }
            }
        };
        match token {
            Token::End(end) => {
                i = end;
                if matches!(next, Next::InKey) {
                    next = Next::Colon;
                } else if state.depth == 0 {
                    return i as i32;
                } else {
                    next = Next::Comma;
                }
            }
            Token::Cut(at) => break at,
            Token::Invalid => return !0,
        }
    };
    state.next = next;
    !(cut as i32)
}
