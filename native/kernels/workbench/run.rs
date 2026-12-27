//! Each pane carries its own opaque snapshot. The two lifetimes can overlap:
//! prompt_done ends an RPC, a terminal agent_end ends the SDK stage. A
//! nonterminal end is only a pause. Legacy SDKs send a separate agent_settled.

const RUNNING: u32 = 1;
const RPC: u32 = 2;
const SDK: u32 = 4;
const NOTIFIED: u32 = 8;
const EPOCH: u32 = 16;

#[repr(u32)]
enum Effect {
    CancelGrace = 1,
    ResetAnswer,
    ShowRunning,
    RestoreTools,
    Start,
    ClearEcho,
    Settle,
    Reload,
    Notify,
    ScheduleClose,
    ClearCompaction,
    ForgetSuccess,
    EndSegment,
    Update,
    Append,
}
use Effect::*;

struct Transition { state: u32, effects: u32 }
impl Transition {
    fn emit(&mut self, effect: Effect) {
        // Up to five four-bit effects, first effect in the high nibble.
        assert!(self.effects < (1 << 16));
        self.effects = (self.effects << 4) | effect as u32;
    }
    fn settle(&mut self) {
        self.state &= !RUNNING;
        self.emit(Settle);
    }
    fn notify_once(&mut self) {
        if self.state & NOTIFIED == 0 {
            self.state |= NOTIFIED;
            self.emit(Notify);
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn running(state: u32) -> bool { state & RUNNING != 0 }
#[unsafe(no_mangle)]
pub extern "C" fn epoch(state: u32) -> u32 { state / EPOCH }

// A JS number stores the next snapshot and the ordered effect queue exactly
// (32+20 bits). Nested dispatch cannot overwrite a caller's pending effects.
#[unsafe(no_mangle)]
pub extern "C" fn run(state: u32, event: u32, streaming: bool, pending: bool) -> f64 {
    let mut t = Transition { state, effects: 0 };
    let rpc = state & RPC != 0;
    let sdk = state & SDK != 0;
    match event {
        0 => { // submit; running guard also protects two synchronous submits
            if !running(state) {
                t.state = state.wrapping_add(EPOCH) & !NOTIFIED | RUNNING | RPC;
                t.emit(ResetAnswer);
                t.emit(CancelGrace);
            }
        }
        1 => t.state &= !(RUNNING | RPC), // definitive refusal
        2 => { // reattach from state read
            t.state = (state & !(SDK | RPC)) | RUNNING;
            if !running(state) { t.state &= !NOTIFIED; }
            if streaming { t.state |= SDK; }
            if pending { t.state |= RPC; }
        }
        3 => { // connected with matching pendingToolCalls
            if streaming && !running(state) {
                t.state &= !NOTIFIED;
                t.emit(CancelGrace);
                t.emit(ResetAnswer);
                t.emit(ShowRunning);
            }
            t.emit(RestoreTools);
            if streaming {
                t.state |= RUNNING | SDK;
                t.emit(Start);
            }
        }
        4 => { // agent_start
            t.emit(CancelGrace);
            if !running(state) { t.state &= !NOTIFIED; t.emit(ResetAnswer); }
            t.state |= RUNNING | SDK;
            t.emit(ShowRunning);
            t.emit(Start);
        }
        // Wire agent_end carries isTerminal in the first flag. Only the
        // terminal form settles the SDK. A pause still closes its segment.
        5 if !streaming => { if running(state) { t.emit(EndSegment); } }
        5 | 6 => {
            let segment = event == 5 && running(state);
            if segment { t.emit(EndSegment); }
            t.state &= !SDK;
            if sdk && !rpc {
                t.settle();
                t.emit(ClearCompaction);
                if !segment { t.emit(Reload); }
                t.emit(ScheduleClose);
                if running(state) { t.notify_once(); }
            }
        }
        7 => { // prompt_done; don't interrupt a new extension stage
            t.state &= !RPC;
            t.emit(ClearEcho);
            if rpc || state & NOTIFIED == 0 {
                t.emit(Reload);
                t.notify_once();
                if !sdk { t.settle(); t.emit(ScheduleClose); }
            }
        }
        8 => { // idle confirmed by poll after a missed end
            t.state &= !(RPC | SDK);
            t.emit(ClearEcho);
            t.emit(ForgetSuccess);
            t.settle();
            if rpc || (sdk && running(state)) { t.notify_once(); }
            t.emit(ScheduleClose);
        }
        // Buffered frames after reconciliation must not revive a live bubble.
        9 if running(state) && streaming => t.emit(Update),
        10 if running(state) => t.emit(Append),
        11 => { // local command or externally controlled running state
            if streaming { t.state |= RUNNING; } else { t.state &= !RUNNING; }
        }
        _ => {}
    }
    f64::from(t.state) * 1048576.0 + f64::from(t.effects)
}

// Entries and chat have independent reconnects. A second chat handshake
// invalidates the entry cursor even when the entries source never went down.
#[unsafe(no_mangle)]
pub extern "C" fn receive(entries: bool, kind: u32, streaming: bool, connected: bool,
                         snapshots: bool, missed: bool, state: u32) -> u32 {
    match (entries, kind) {
        (true, 1) => 1, // snapshot
        (true, 2) => 2, // adopt external run
        (true, 3) if streaming => 2,
        (true, 3) if missed && !running(state) => 3, // retry failed transcript
        (true, _) => 0,
        (false, 3) if connected && snapshots => 4,
        (false, 4) => 5, // maintenance broadcast
        (false, _) => 1,
    }
}

// Do not rebuild signatures for an entire transcript on every authoritative
// snapshot. Only a new snapshot with a local tail needs reconciliation.
#[unsafe(no_mangle)]
pub extern "C" fn snapshot(session: bool, has_entry: bool, replayed: bool, canonical: i32,
    ids: i32, current: i32, tracked: i32) -> i32 {
    if !session || !has_entry || replayed || canonical != ids { -1 }
    else { current.min(tracked) }
}

// A repeated prompt is matched only by a recorded occurrence beyond all
// copies already claimed by earlier entries, including earlier optimistic ones.
#[unsafe(no_mangle)]
pub extern "C" fn unmatched(canonical: u32, prior: u32, ordinal: u32) -> bool {
    ordinal >= canonical.saturating_sub(prior)
}

// Replayed extension questions are held behind a newer live question. A
// response stays visible (and retryable) until the server acknowledges it.
#[unsafe(no_mangle)]
pub extern "C" fn dialog(active: bool, same: bool, replayed: bool) -> u32 {
    if same { 0 } else if active && replayed { 1 } else if active { 2 } else { 3 }
}

#[unsafe(no_mangle)]
pub extern "C" fn close_dialog(active: bool, pending: bool, pending_matches: bool, response_matches: bool) -> u32 {
    let mut actions = 0;
    if pending_matches { actions |= 1; }
    if active { actions |= if pending && !pending_matches { 2 } else { 4 }; }
    if response_matches { actions |= 8; }
    actions
}

#[unsafe(no_mangle)]
pub extern "C" fn respond(active: bool, same_response: bool, sending: bool, session: bool) -> u32 {
    if !active || (same_response && sending) { 0 }
    else if !session { 1 } else { 2 }
}
