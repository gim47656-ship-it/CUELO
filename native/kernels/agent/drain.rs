use super::{session, RefCell, Slots};

// Only execution holds the acknowledgement. Queue, goal, inbox and named
// services are carried across a restart and are deliberately not holds.
const ABORT: u32 = 1;
const TURN: u32 = 2;
const BASH: u32 = 4;
const CHILDREN: u32 = 8;
const JOBS: u32 = 16;
const DIALOG: u32 = 32;
const DELIVERING: u32 = 64;
const JOB_MANAGER: u32 = 128;
const JOBS_SETTLING: u32 = 256;
const CLOSE_UI: u32 = 2;
const CANCEL_JOBS: u32 = 4;
const WAIT_JOBS: u32 = 8;
const STOP_CHILDREN: u32 = 16;
const POLL_MS: f64 = 100.;
const GRACE_MS: f64 = 1000.;

struct Drain {
    deadline: f64,
    first: bool,
    quiet_since: Option<f64>,
}
thread_local! {
    static DRAINS: RefCell<Slots<Drain>> = const { RefCell::new(Slots::new()) };
}
#[unsafe(no_mangle)]
pub fn drain_open(deadline: f64) -> usize {
    DRAINS.with_borrow_mut(|d| d.put(Drain { deadline, first: true, quiet_since: None }))
}
#[unsafe(no_mangle)]
pub fn drain_free(key: usize) { DRAINS.with_borrow_mut(|d| { d.remove(key); }); }
#[unsafe(no_mangle)]
pub fn drain_step(key: usize, id: usize, step: u32, flags: u32, now: f64) -> u32 {
    session(id, |s| {
        if s.dead { return 0; }
        let mut holds = flags & (ABORT | TURN | BASH | CHILDREN | JOBS | DIALOG);
        if s.busy() { holds |= TURN; }
        if flags & JOBS_SETTLING != 0 { holds |= JOBS; }
        if step == 2 { return holds; }
        DRAINS.with_borrow_mut(|d| {
            let drain = d.get(key);
            if step == 0 {
                let mut effects = STOP_CHILDREN;
                if holds & ABORT == 0 && holds & (TURN | BASH) != 0 { effects |= ABORT; }
                if !drain.first { effects |= CLOSE_UI; }
                drain.first = false;
                if flags & JOB_MANAGER != 0 {
                    effects |= CANCEL_JOBS;
                    if flags & JOBS_SETTLING == 0 { effects |= WAIT_JOBS; }
                }
                return effects;
            }
            if holds == 0 {
                let since = *drain.quiet_since.get_or_insert(now);
                if (s.submissions == 0 && flags & DELIVERING == 0) || now - since >= GRACE_MS { return 0; }
            } else { drain.quiet_since = None; }
            (drain.deadline - now).clamp(0., POLL_MS) as u32
        })
    })
}

// Queue source order: live steering -> being delivered -> pending. Follow-ups
// have no live lane. Source payloads (including images) stay in the SDK.
#[unsafe(no_mangle)]
pub fn queue_source(lane: u32, index: u32) -> u32 {
    match (lane, index) {
        (0, 0) => 1,
        (0, 1) => 2,
        (0, 2) => 3,
        (1, 0) => 4,
        (1, 1) => 5,
        _ => 0,
    }
}

// Replay one recovered submission at a time, once. The caller confirms deep
// equality only for metadata matches; duplicate text alone cannot eat a send.
thread_local! {
    static REPLAYS: RefCell<Slots<Vec<usize>>> = const { RefCell::new(Slots::new()) };
}
#[unsafe(no_mangle)]
pub fn replay_open() -> usize { REPLAYS.with_borrow_mut(|r| r.put(Vec::new())) }
#[unsafe(no_mangle)]
pub fn replay_free(key: usize) { REPLAYS.with_borrow_mut(|r| { r.remove(key); }); }
#[unsafe(no_mangle)]
pub fn replay_claim(key: usize, index: usize) -> bool {
    REPLAYS.with_borrow_mut(|r| {
        let used = r.get(key);
        if used.contains(&index) { return false; }
        used.push(index);
        true
    })
}
#[unsafe(no_mangle)]
pub fn queue_restore(steering: bool, follow: bool, index: u32) -> u32 {
    match (steering, follow, index) {
        (true, _, 0) => 1,
        (false, true, 0) | (true, true, 1) => 2,
        _ => 0,
    }
}
