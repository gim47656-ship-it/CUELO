//! Goal data and accounting live in OMP. The web host owns the tool lifecycle,
//! command admission and continuation loop, including the gap between turns.
use super::session;

#[derive(Default)]
pub(super) struct Goal {
    turn: u32, // runs.rn continuationEvent: suppressed, had tools, in flight
    stopped: bool,
    disposed: bool,
    clock: u32,
    timer: u32,
    flight: u32,
}

const SUPPRESSED: u32 = 1;
const IN_FLIGHT: u32 = 4;
const RECORDED: u32 = 1;
const ENABLED: u32 = 2;
const PAUSED: u32 = 4;
const COMPLETE: u32 = 8;
const DISABLED: u32 = 16;
const PLAN: u32 = 32;
const ARG: u32 = 64;
const RESTORED_TOOLS: u32 = 128;

// Command effects are public results or specific SDK operations. Refusals
// remain command results (not transport failures), including during recovery.
#[unsafe(no_mangle)]
pub fn goal_command(op: u32, facts: u32) -> i32 {
    let enabled = facts & ENABLED != 0;
    let paused = !enabled && facts & PAUSED != 0;
    let argument = facts & ARG != 0;
    match op {
        7 => return if enabled || paused { 8 } else { 0 }, // preserve goal tool in a preset
        8 => return if facts & RECORDED == 0 { 0 } // no persisted goal
            else if facts & DISABLED != 0 { 9 } // clear accounting and mode
            else if !argument { 10 } // corrupt record
            else { 11 },
        9 => return if facts & RECORDED == 0 { 0 }
            else if facts & RESTORED_TOOLS != 0 { 12 } else { 13 },
        _ if facts & DISABLED != 0 => return -1,
        _ if facts & PLAN != 0 => return -2,
        _ => {}
    }
    match op {
        0 if !argument && facts & RECORDED == 0 => -3,
        0 if !argument => 1,
        0 if enabled => -4,
        1 => 1, // show
        2 if !argument => -5,
        2 if enabled => 3, // replace
        0 | 2 if paused => -6,
        0 | 2 => 2, // create
        3 if enabled => 4,
        3 => -7,
        4 if paused => 5,
        4 => -8,
        5 if enabled || paused => 6,
        5 => -9,
        6 if paused => -10,
        6 if !enabled => -11,
        6 if facts & COMPLETE != 0 => -12,
        6 if !argument => -13,
        6 => 7, // budget
        _ => unreachable!(),
    }
}

const CANCEL: u32 = 1;
const SAVE_TOOLS: u32 = 2;
const NOTIFY: u32 = 4;
const SCHEDULE: u32 = 8;
const STEER: u32 = 16;
const EXIT_DROPPED: u32 = 32;
const EXIT_COMPLETED: u32 = 64;

impl Goal {
    fn cancel(&mut self) -> u32 {
        if std::mem::take(&mut self.timer) == 0 { 0 } else { CANCEL }
    }
    fn schedule(&mut self) -> u32 {
        let cancel = self.cancel();
        if self.disposed || self.stopped || self.turn & SUPPRESSED != 0 { cancel }
        else { cancel | SCHEDULE }
    }
}

// The host passes the SDK event's Rune transition in the low three bits.
// Do not infer a stop from the SDK's goal status: on abort, the pause may
// arrive *after* agent_end and a budget change is not operator consent.
#[unsafe(no_mangle)]
pub fn goal_event(owner: usize, event: u32, value: u32) -> u32 {
    session(owner, |s| {
        let goal = &mut s.goal;
        match event {
            0 => return goal.turn,
            1 => return (goal.timer != 0) as u32,
            2 => { goal.disposed = true; return goal.cancel(); }
            _ if goal.disposed || s.dead => return 0,
            _ => {}
        }
        match event {
            3 => { goal.stopped = true; goal.cancel() }
            4..=7 => { // user input, created, replaced, resumed
                goal.stopped = false;
                goal.turn &= !SUPPRESSED;
                match event {
                    4 => goal.cancel(),
                    7 => NOTIFY | goal.schedule(),
                    _ => (if value != 0 { STEER } else { 0 }) | if event == 5 { NOTIFY } else { 0 },
                }
            }
            8 => { goal.turn &= !SUPPRESSED; NOTIFY | goal.schedule() }
            9 => { // tools restored, mode committed or paused
                goal.turn &= !IN_FLIGHT;
                goal.flight = 0;
                goal.cancel() | NOTIFY
            }
            10 => { goal.turn = value; goal.cancel() } // start
            11 => { goal.turn = value; 0 } // tool
            12 => {
                goal.turn = value & 7;
                goal.flight = 0;
                if value & 8 != 0 { EXIT_COMPLETED } else { goal.schedule() }
            }
            13 if value & 1 != 0 => EXIT_DROPPED,
            13 if value & 2 == 0 => goal.cancel() | NOTIFY,
            13 if value & 4 == 0 => SAVE_TOOLS | NOTIFY,
            13 => NOTIFY,
            _ => unreachable!(),
        }
    })
}

// Each arm issues a lease. A delayed timer or rejected promise from an
// earlier turn cannot consume the next timer or reset the next flight.
#[unsafe(no_mangle)]
pub fn goal_clock(owner: usize, event: u32, ticket: u32, eligible: bool) -> u32 {
    session(owner, |s| {
        let goal = &mut s.goal;
        if event == 2 {
            if goal.flight == ticket {
                goal.flight = 0;
                goal.turn &= !IN_FLIGHT;
            }
            return 0;
        }
        if event == 1 {
            if goal.timer != ticket { return 0; }
            goal.timer = 0;
        }
        if !eligible || s.dead || s.shutdown || goal.disposed || goal.stopped || goal.turn & SUPPRESSED != 0 { return 0; }
        if event == 0 {
            goal.clock = goal.clock.checked_add(1).unwrap();
            goal.timer = goal.clock;
            goal.timer
        } else {
            goal.flight = ticket;
            goal.turn |= IN_FLIGHT;
            ticket
        }
    })
}
