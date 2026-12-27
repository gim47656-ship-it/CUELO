//! Scan one JSON string body. The caller checks UTF-8 and parses the envelope
//! with JSON.parse, retaining its semantics for duplicate and escaped keys.
#![no_std]

use core::arch::wasm32::*;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    unreachable()
}

#[unsafe(no_mangle)]
pub static mut INPUT: [u8; 65536] = [0; 65536];

/// Byte offset of the closing quote, or the bitwise complement of the
/// consumed byte count at a block boundary. !0 indicates invalid/no progress.
#[unsafe(no_mangle)]
pub extern "C" fn scan(len: usize) -> i32 {
    // The host writes INPUT only between synchronous calls.
    let input = unsafe { &*(&raw const INPUT) };
    let Some(bytes) = input.get(..len) else { return !0 };
    let mut i = 0;
    while i < len {
        // Adjacent escapes need scalar validation anyway.
        if len - i >= 16 && bytes.get(i) != Some(&b'\\') {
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
            None => return !0,
            Some(b'"') => return i as i32,
            Some(0..=31) => return !0,
            Some(b'\\') => match bytes.get(i + 1) {
                Some(b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't') => i += 2,
                Some(b'u') => {
                    let Some(hex) = bytes.get(i + 2..i + 6) else { break };
                    if !hex.iter().all(u8::is_ascii_hexdigit) {
                        return !0;
                    }
                    i += 6;
                }
                None => break,
                _ => return !0,
            },
            _ => i += 1,
        }
    }
    !(i as i32)
}
