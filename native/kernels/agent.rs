//! In-process RPC runtime. Each wrapper and connection owns an independent
//! handle. No JS values, SDK objects, transcripts or authorization data cross
//! this ABI. Host calls always happen after returning from a reducer.
use std::cell::RefCell;

#[path = "agent/commands.rs"] mod commands;
#[path = "agent/stream.rs"] mod stream;
#[path = "agent/registry.rs"] mod registry;
#[path = "agent/drain.rs"] mod drain;
#[path = "agent/dialogs.rs"] mod dialogs;
#[path = "agent/activation.rs"] mod activation;
#[path = "agent/goals.rs"] mod goals;
#[path = "agent/workers.rs"] mod workers;

// Recycle slots only after the owner has detached its listeners and released
// its token. Async commands live *inside* the owning session, never globally.
struct Slots<T> {
    items: Vec<Option<T>>,
    free: Vec<usize>,
}
impl<T> Slots<T> {
    const fn new() -> Self { Self { items: Vec::new(), free: Vec::new() } }
    fn put(&mut self, item: T) -> usize {
        if let Some(id) = self.free.pop() {
            self.items[id] = Some(item);
            id
        } else {
            self.items.push(Some(item));
            self.items.len() - 1
        }
    }
    fn get(&mut self, id: usize) -> &mut T { self.items[id].as_mut().unwrap() }
    fn remove(&mut self, id: usize) -> T {
        let item = self.items[id].take().unwrap();
        self.free.push(id);
        item
    }
}

const PROMPT: u32 = 1;
const HANDOFF: u32 = 2;
const DEFERRED_REJECTION: u32 = 4;
const DEAD: u32 = 16;
const REFUSED: u32 = 64;
const FAILED: u32 = 128;
const STOPPED: u32 = 256;
const IDLE_MS: u32 = 600_000;

struct Session {
    commands: Slots<commands::Command>,
    running: bool,
    admissions: u32,
    generation: u64,
    abort: u64,
    rejected: bool,
    models: u32,
    preset: bool,
    handoff: bool,
    closing: bool,
    shutdown: bool,
    dead: bool,
    submissions: u32,
    refused: bool,
    ending: u32,
    started: bool,
    compacting: bool,
    cut_resamples: u8,
    dialogs: dialogs::Dialogs,
    activation: activation::Activation,
    workers: workers::Workers,
    goal: goals::Goal,
}
impl Session {
    fn prompt(&self) -> bool { self.running || self.admissions > 0 }
    fn busy(&self) -> bool { self.prompt() || self.handoff }
    fn state(&self) -> u32 {
        (self.prompt() as u32) * PROMPT | (self.handoff as u32) * HANDOFF |
        (self.rejected as u32) * DEFERRED_REJECTION |
        (self.dead as u32) * DEAD |
        (self.refused as u32) * REFUSED | self.ending
    }
}
thread_local! {
    static SESSIONS: RefCell<Slots<Session>> = const { RefCell::new(Slots::new()) };
}
fn session<R>(id: usize, f: impl FnOnce(&mut Session) -> R) -> R {
    SESSIONS.with_borrow_mut(|sessions| f(sessions.get(id)))
}
#[unsafe(no_mangle)]
pub fn session_open() -> usize {
    SESSIONS.with_borrow_mut(|sessions| sessions.put(Session {
        commands: Slots::new(), running: false, admissions: 0, generation: 0, abort: 0,
        rejected: false, models: 0, preset: false, handoff: false, closing: false,
        shutdown: false, dead: false, submissions: 0, refused: false, ending: 0,
        started: false, compacting: false, cut_resamples: 0,
        dialogs: dialogs::Dialogs::default(),
        activation: Default::default(), workers: Default::default(), goal: Default::default(),
    }))
}
#[unsafe(no_mangle)]
pub fn session_free(id: usize) { SESSIONS.with_borrow_mut(|s| { s.remove(id); }); }

// A model can keep overflowing while attempting an unexecutable tool call.
// Count provider continuations, not individual tool blocks or stream events.
// Leave the last length result in the transcript and let AgentSession finish
// normally so listeners see a failed answer, not a user interrupt.
#[unsafe(no_mangle)]
pub fn allow_sample(id: usize, fresh_run: bool, progress: bool, cut: bool) -> bool {
    const MAX_CUT_RESAMPLES: u8 = 3;
    session(id, |s| {
        if s.dead { return false; }
        if fresh_run || progress {
            s.cut_resamples = 0;
        } else if cut {
            if s.cut_resamples >= MAX_CUT_RESAMPLES { return false; }
            s.cut_resamples += 1;
        }
        true
    })
}

// Lifecycle operations are atomic even when SDK effects re-enter the wrapper.
#[unsafe(no_mangle)]
pub fn lifecycle(id: usize, action: u32, value: u32) -> u32 {
    session(id, |s| {
        match action {
            0 => return s.state(),
            1 => {
                if s.dead { return 1; }
                if !s.closing && value != 0 && (s.busy() || s.submissions != 0 || value == 2) { return 0; }
                s.closing = true;
            }
            2 => if !s.shutdown && !s.dead { s.closing = false; },
            3 => {
                if s.shutdown { return 2; }
                if s.dead { return 0; }
                s.shutdown = true;
            }
            4 => {
                if s.dead { return 0; }
                s.dead = true;
            }
            5 => s.submissions += 1,
            6 => s.submissions -= 1,
            7 => s.refused = value != 0,
            8 => s.ending = value,
            9 => {
                if value != 0 { s.refused = true; return 0; }
                s.running = true;
                s.generation += 1;
                s.rejected = false;
            }
            10 => s.running = false,
            11 => return (!s.dead && (s.busy() || value != 0)) as u32,
            12 => return (!s.dead && !s.closing && !s.shutdown && !s.busy() && s.submissions == 0 && s.dialogs.empty() && value == 0) as u32,
            13 => return (!s.dead && (s.submissions != 0 || s.refused || value != 0)) as u32,
            14 => return if s.dead { 0 }
                else if s.activation.leases != 0 || s.busy() || s.submissions != 0 || !s.dialogs.empty() || value != 0 { IDLE_MS }
                else { 1 },
            15 => return if s.dead { 0 } else { IDLE_MS },
            16 => return (s.dialogs.waiting > 0) as u32,
            17 => return (!s.dead && !s.closing && !s.shutdown && !s.handoff) as u32,
            18 => return (!s.dead && !s.closing && !s.shutdown) as u32,
            19 => return (!s.dead && s.dialogs.blocking()) as u32,
            20 => return (s.busy() || value != 0) as u32,
            _ => unreachable!(),
        }
        1
    })
}

// Event effects: start hint compression once, invalidate disk listing, reset
// expiry, publish the event, then signal lifecycle observers and goal runtime.
const HINT: u32 = 1;
const INVALIDATE: u32 = 2;
const RESET: u32 = 4;
const NOTIFY: u32 = 8;
const COMPACT: u32 = 16;
const REASON: u32 = 32;
const CLEAR: u32 = 64;
const PUBLISH: u32 = 128;
const GOAL: u32 = 256;
const DEFER_NOTIFY: u32 = 512;
#[unsafe(no_mangle)]
pub fn sdk_event(id: usize, kind: u32) -> u32 {
    session(id, |s| {
        if s.dead { return 0; }
        let action = match kind {
            1 => {
                s.ending = 0;
                let first = !s.started;
                s.started = true;
                NOTIFY | GOAL | if first { HINT } else { 0 }
            }
            2 => INVALIDATE | RESET | NOTIFY | GOAL,
            3 => NOTIFY,
            4 => RESET | NOTIFY,
            5 => {
                let start = !s.compacting;
                s.compacting = true;
                NOTIFY | if start { COMPACT } else { REASON }
            }
            6 => { s.compacting = false; CLEAR | RESET | NOTIFY }
            7 => GOAL, // tool_execution_start or goal_updated
            8 => RESET | DEFER_NOTIFY, // subagent progress can arrive in bursts
            9 => RESET | NOTIFY,
            _ => 0,
        };
        PUBLISH | action
    })
}
#[unsafe(no_mangle)]
pub fn ending(id: usize, outcome: u32, agent_end: bool) -> bool {
    session(id, |s| {
        if s.dead || outcome == 0 || (agent_end && s.ending != 0) { return false; }
        s.ending = outcome;
        outcome == FAILED
    })
}
