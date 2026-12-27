//! Compose short unambiguous paragraphs directly. This is deliberately a
//! subset of CommonMark, not a second full parser: markup, URLs, math, code,
//! block prefixes and ambiguous emphasis all go to the installed renderer.
//! The host slices the original UTF-16 string, so no lossy text conversion.
use core::cell::RefCell;
use crate::view::Tree;

const LIMIT: usize = 4096;
std::thread_local! {
    static LINE: RefCell<[u16; LIMIT]> = const { RefCell::new([0; LIMIT]) };
}

#[unsafe(no_mangle)]
pub extern "C" fn line_buffer(length: usize) -> *mut u16 {
    if length == 0 || length > LIMIT { return core::ptr::null_mut(); }
    LINE.with_borrow_mut(|line| line.as_mut_ptr())
}

fn word(c: u16) -> bool {
    matches!(c, 48..=57 | 65..=90 | 97..=122 | 0x3041..=0x3096 | 0x30a1..=0x30fa | 0x4e00..=0x9fff | 0xac00..=0xd7a3)
}

fn paragraph(text: &[u16]) -> *const u32 {
    const STAR: u16 = b'*' as u16;
    const SPACE: u16 = b' ' as u16;
    if (!word(text[0]) && text[0] != STAR) || text.last() == Some(&SPACE) {
        return core::ptr::null();
    }
    // Spans exclude delimiters. Only isolated runs with word boundaries on
    // the inside and spaces (or the paragraph boundary) outside are eligible.
    let mut spans = [(0usize, 0usize, 0usize); 32];
    let mut count = 0;
    let mut open = 0;
    let mut start = 0;
    let mut i = 0;
    while i < text.len() {
        let c = text[i];
        if c == STAR {
            let n = if text.get(i+1) == Some(&STAR) { 2 } else { 1 };
            if open == 0 {
                if (i > 0 && text[i-1] != SPACE) || !text.get(i+n).is_some_and(|&c| word(c)) {
                    return core::ptr::null();
                }
                open = n;
                start = i+n;
            } else {
                if open != n || count == spans.len() || !word(text[i-1]) || (i+n < text.len() && text[i+n] != SPACE) {
                    return core::ptr::null();
                }
                spans[count] = (start, i, n);
                count += 1;
                open = 0;
            }
            i += n;
            continue;
        }
        // Reject control characters, escapes, HTML, entities, link markers,
        // list punctuation, codes, strikeouts and math before projecting.
        if c < 32 || (c <= 127 && b"\\<>&[]:_`~@$|".contains(&(c as u8))) {
            return core::ptr::null();
        }
        if c == b'.' as u16 || c == b')' as u16 {
            if i <= 9 && text[..i].iter().all(|n| (48..=57).contains(n)) { return core::ptr::null(); }
            if i >= 3 && text[i-3..i].iter().all(|&n| n == 87 || n == 119) { return core::ptr::null(); }
        }
        i += 1;
    }
    if open != 0 { return core::ptr::null(); }
    Tree::render(|ui| {
        ui.element("div", "", "root", |ui| {
            ui.element("p", "", "", |ui| {
                let mut offset = 0;
                for &(from, to, width) in &spans[..count] {
                    if offset < from-width { ui.range(offset, from-width); }
                    ui.element(if width == 2 { "strong" } else { "em" }, "", "", |ui| ui.range(from, to));
                    offset = to+width;
                }
                if offset < text.len() { ui.range(offset, text.len()); }
            });
        });
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn prose(length: usize) -> *const u32 {
    if length == 0 || length > LIMIT { return core::ptr::null(); }
    LINE.with_borrow(|line| paragraph(&line[..length]))
}
