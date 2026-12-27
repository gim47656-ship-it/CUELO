//! Session-bound inspector history. The host retains the immutable cursor
//! with the active session; a reader only accepts the current request ticket.
const OVERVIEW: u32 = 0;
const PROJECT: u32 = 1;
const SESSION: u32 = 2;
const HISTORY: u32 = 3;
const FILES: u32 = 4;
const LOADING: u32 = 5;
const DOCUMENT: u32 = 6;
const UNAVAILABLE: u32 = 7;
const PAGE: u32 = 1 << 8;
const REVEAL: u32 = 1 << 28;
const FETCH: u32 = 1 << 29;
const CLEAR: u32 = 1 << 30;
const ACCEPT: u32 = 1 << 27;
const SNAPSHOT: u32 = 0x00ff_ffff;

#[unsafe(no_mangle)]
pub extern "C" fn studio_panel(snapshot: u32, event: u32, target: u32, pages: u32,
    files: u32, active: bool, current: bool) -> u32 {
    let state = snapshot & SNAPSHOT;
    let view = state & 15;
    let file = (state >> 4) & 15;
    let page = state >> 8;
    let show = ACCEPT | REVEAL;
    if !current || event == 0 { return state; }
    match event {
        1 => PROJECT | show | CLEAR,
        2 if active => SESSION | show | CLEAR,
        3 if active => HISTORY | show | CLEAR,
        4 if active => FILES | show | CLEAR,
        5 if active && matches!(view, OVERVIEW | FILES) && target < files.min(16) =>
            LOADING | (target << 4) | show | FETCH | CLEAR,
        6 if active && view == LOADING && file < files =>
            (if pages > 0 { DOCUMENT } else { UNAVAILABLE }) | (file << 4) | ACCEPT,
        7 if active && view == UNAVAILABLE && file < files =>
            LOADING | (file << 4) | show | FETCH | CLEAR,
        8 if active && matches!(view, HISTORY | DOCUMENT) && page > 0 => state - PAGE | show,
        9 if active && matches!(view, HISTORY | DOCUMENT) && page + 1 < pages.min(65536) => state + PAGE | show,
        10 if view != OVERVIEW => {
            let parent = if active && matches!(view, LOADING | DOCUMENT | UNAVAILABLE) { FILES } else { OVERVIEW };
            parent | show | CLEAR
        }
        _ => state,
    }
}
