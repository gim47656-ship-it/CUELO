use super::{RefCell, Slots};
use std::collections::HashMap;

// The global JS registry owns opaque SDK references. Its native index is
// attached to that same map instance (including across route bundles / HMR).
// Compare JS keys as UTF-16, not lossy UTF-8, so arbitrary IDs never alias.
struct Index {
    ids: HashMap<Box<[u16]>, u32>,
    next: u32,
    longest: usize,
}
thread_local! {
    static INDICES: RefCell<Slots<Index>> = const { RefCell::new(Slots::new()) };
    pub(super) static KEY: RefCell<Vec<u16>> = const { RefCell::new(Vec::new()) };
}
#[unsafe(no_mangle)]
pub fn index_open() -> usize {
    INDICES.with_borrow_mut(|i| i.put(Index { ids: HashMap::new(), next: 0, longest: 0 }))
}
#[unsafe(no_mangle)]
pub fn index_free(id: usize) { INDICES.with_borrow_mut(|i| { i.remove(id); }); }
#[unsafe(no_mangle)]
pub fn index_key(id: usize, len: usize, insert: bool) -> *mut u16 {
    if !insert && INDICES.with_borrow_mut(|i| i.get(id).longest < len) { return std::ptr::null_mut(); }
    KEY.with_borrow_mut(|k| { k.resize(len, 0); k.as_mut_ptr() })
}
#[unsafe(no_mangle)]
pub fn index_slot(id: usize, action: u32) -> u32 {
    INDICES.with_borrow_mut(|i| KEY.with_borrow(|key| {
        let index = i.get(id);
        let k = key.as_slice();
        match action {
            0 => index.ids.get(k).copied().unwrap_or(0),
            1 => {
                if let Some(slot) = index.ids.get(k) { return *slot; }
                index.next = index.next.checked_add(1).unwrap();
                index.longest = index.longest.max(k.len());
                index.ids.insert(k.into(), index.next);
                index.next
            }
            2 => index.ids.remove(k).unwrap_or(0),
            3 => { index.ids.clear(); index.longest = 0; 0 }
            _ => unreachable!(),
        }
    }))
}

// The host awaits each effect and returns the facts learned from that effect.
// The selected pin must succeed before publishing the new wrapper. Rechecking
// deletion and duplicate registration after all awaits closes the race with
// a simultaneous cold open, replacement or guarded removal.
const FILE: u32 = 1;
const REQUIRE_EXISTING: u32 = 2;
const CWD: u32 = 4;
const PIN: u32 = 8;
const WRONG_ID: u32 = 16;
const DELETING: u32 = 32;
const DUPLICATE: u32 = 64;
const RESTRICTED: u32 = 128;
const ALL_OFF: u32 = 256;
const RESTORED: u32 = 512;
const PRESET: u32 = 1024;
const REAL_FILE: u32 = 2048;
const ALIAS: u32 = 4096;

#[unsafe(no_mangle)]
pub fn start_step(last: u32, flags: u32) -> i32 {
    let has = |bit| flags & bit != 0;
    let publish = || if has(DELETING) { -4 } else if has(DUPLICATE) { -5 } else { 10 };
    let activate = || if has(PRESET) && !has(RESTORED) && (has(FILE) || !has(RESTRICTED)) { 7 } else { 8 };
    match last {
        0 if has(FILE) => 1, // open
        0 if has(REQUIRE_EXISTING) => -1,
        0 if !has(CWD) => -2,
        0 => 2, // new
        1 | 2 if has(REQUIRE_EXISTING) && has(WRONG_ID) => -3,
        1 => 3, // resume worktree
        2 | 3 => 4, // reserve cwd and resolve settings
        4 => 5, // create SDK
        5 => 6, // restore persisted tools and ceiling
        6 => activate(),
        7 => 8, // bind UI
        8 if has(PIN) => 9,
        8 | 9 if has(ALL_OFF) => 15,
        8 | 9 | 15 => publish(),
        10 if has(REAL_FILE) => 11, // register per-root reviver
        10 | 11 => 12, // install and hand over listeners
        12 if has(ALIAS) => 13, // watchers on original id
        12 | 13 => 14, // bind extensions
        14 => 0,
        _ => unreachable!(),
    }
}

// Idempotent create requests: 1 = open, 2 = evict and retry, 3 = await,
// 4 = return the live result, 5 = a newer caller won; follow that caller.
#[unsafe(no_mangle)]
pub fn request_step(state: u32, expires_at: f64, now: f64) -> u32 {
    match state {
        0 => 1,
        1 if expires_at <= now => 2,
        1 => 3,
        2 => 4,
        3 => 2,
        4 => 5,
        _ => unreachable!(),
    }
}

// HTTP entrypoints: state polls never boot a session; passive entries
// subscriptions attach without booting. A cold command or a full event
// subscription must find a saved file first. New sessions can be ensured
// without sending a prompt, even with an explicit model and quota guard.
#[unsafe(no_mangle)]
pub fn request_effect(route: u32, last: u32, flags: u32) -> u32 {
    const LIVE: u32 = 1;
    const FOUND: u32 = 2;
    const MODEL: u32 = 4;
    const GUARD: u32 = 8;
    const ENSURE: u32 = 16;
    match (route, last) {
        (0, _) => if flags & LIVE != 0 { 4 } else { 0 },
        (4, 0) if flags & MODEL != 0 => 5,
        (4, 0) if flags & GUARD != 0 => 6,
        (4, 0 | 5 | 6) => 7,
        (4, 7) => 4,
        (4, 4) if flags & ENSURE != 0 => 0,
        (4, 4) => 3,
        (_, 0) if flags & LIVE == 0 => 1,
        (_, 1) if flags & FOUND == 0 => 404,
        (3, 1) => 8,
        (_, 1) => 2,
        (1, 0 | 2) => 3,
        (2 | 3, 0 | 2 | 8) => 9,
        _ => unreachable!(),
    }
}
