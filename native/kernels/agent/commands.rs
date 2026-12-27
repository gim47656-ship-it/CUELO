use super::{session, Session, FAILED, STOPPED};

// Index the wire vocabulary once, not by transmitting untrusted strings on
// every call. The number is private to one kernel and its matching adapter.
macro_rules! vocabulary {
    ($($cmd:ident),+) => {
        #[allow(non_camel_case_types)]
        #[repr(u32)]
        #[derive(Clone, Copy, PartialEq)]
        enum Op { $($cmd),+ }
        static NAMES: &str = concat!($(stringify!($cmd), "\0"),+);
        static OPS: &[Op] = &[$(Op::$cmd),+];
    };
}
vocabulary!(unsupported, prompt, steer, follow_up, abort, get_state, get_subagents,
    get_subagent_messages, set_model, set_role_model, get_work_card, continue_work,
    fork, handoff, navigate_tree, set_thinking_level, set_thinking_ceiling, set_fast_mode,
    compact, set_session_name, get_session_stats, get_last_assistant_text, set_auto_compaction,
    clear_queue, remove_queued_message, get_tools, get_commands, goal, execute_slash_command,
    set_tools, reload, abort_compaction, extension_ui_response, extension_ui_input,
    set_auto_retry, bash, abort_bash);
use Op::*;
#[unsafe(no_mangle)] pub fn vocabulary_ptr() -> *const u8 { NAMES.as_ptr() }
#[unsafe(no_mangle)] pub fn vocabulary_len() -> usize { NAMES.len() }

impl Op {
    fn input(self) -> bool { matches!(self, prompt | steer | follow_up) }
    fn mutation(self) -> bool {
        matches!(self, set_model | set_role_model | set_thinking_level | set_thinking_ceiling | set_fast_mode)
    }
    fn gated(self) -> bool {
        self.input() || matches!(self, bash | compact | continue_work | execute_slash_command | goal | handoff | navigate_tree)
    }
    fn waits(self, replay: bool) -> bool {
        matches!(self, handoff | get_work_card | continue_work | get_commands | execute_slash_command | goal | set_tools)
            || (self == get_tools && replay)
    }
    fn readonly(self) -> bool {
        matches!(self, abort | abort_compaction | extension_ui_input | extension_ui_response |
            get_commands | get_last_assistant_text | get_session_stats | get_state |
            get_subagent_messages | get_subagents | get_tools)
    }
}

// An admission spans extension hooks, image preparation and skill expansion.
// The first real dispatch supersedes slower admissions even after it finishes.
#[derive(Clone, Copy)]
pub(super) struct Command {
    op: Op,
    lane: u32,
    generation: u64,
    epoch: u64,
    stage: Stage,
    preset: bool,
    admitted: bool,
    owns_model: bool,
    owns_handoff: bool,
    fenced: bool,
    queued_build: bool,
}
#[derive(Clone, Copy, PartialEq)]
enum Stage {
    Begin, Wait, Fence, Validate, Prepare, Plan, Images, StartPrompt, UserInput, Recall, Resolve, Build,
    Dispatch, Running, CardGuard, WorkCard, ModelFound, Snapshot, Applied, Pinned, Thinking, Complete,
}

const REPLAY: u32 = 1;
const RESTRICTED: u32 = 2;
const HAS_BASH: u32 = 4;
const BASH_RUNNING: u32 = 8;
const STREAMING: u32 = 16;
const COMPACTING: u32 = 32;
const RUNNING: u32 = 64;
const HAS_IMAGES: u32 = 128;
const SKILL: u32 = 256;
const SKIP_INPUT: u32 = 512;
const ACCOUNT: u32 = 1024;
const THINKING: u32 = 2048;
const REJECTED: u32 = 4096;
const IDLE: u32 = 8192;
const SAME_LEAF: u32 = 16384;
const CURRENT_CARD: u32 = 32768;
const SUPER_MODE: u32 = 65536;
const ASTRA: u32 = 131072;
const ORIGINAL_REQUEST: u32 = 262144;
const APPLIED_REQUEST: u32 = 524288;

// Responses 1..36 are the corresponding SDK calls. Higher responses request
// host effects that resume this same command; negative responses are errors.
const WAIT: i32 = 40;
const FENCE: i32 = 41;
const VALIDATE: i32 = 42;
const PREPARE: i32 = 43;
const IMAGES: i32 = 44;
const HOOK: i32 = 45;
const RESOLVE: i32 = 46;
const BUILD: i32 = 47;
const BUILD_QUEUED: i32 = 48;
const CUSTOM: i32 = 49;
const READ_CARD: i32 = 50;
const ACCEPT_MAIN: i32 = 51;
const ACCEPT_QUEUED: i32 = 52;
const END: i32 = 53;
const PREPARE_MAIN: i32 = 54;
const SNAPSHOT: i32 = 55;
const APPLY_MODEL: i32 = 56;
const PIN_ACCOUNT: i32 = 57;
const THINK: i32 = 58;
const ROLLBACK: i32 = 59;
const SYNC_PLAN: i32 = 60;
const START_PROMPT: i32 = 61;
const CARD_GUARD: i32 = 62;
const FOCUS: i32 = 63;
const PERSISTENT: i32 = 64;
const RESOLVE_USER: i32 = 65;

impl Command {
    fn main(self) -> bool { self.op == prompt && self.lane >= 2 }
    fn check(&self, s: &Session, flags: u32) -> i32 {
        let op = self.op;
        if op.input() && self.epoch != s.abort { return -1; }
        if (s.closing || s.shutdown || s.dead) && (op.input() || matches!(op, bash | compact | fork | continue_work | handoff)) { return -2; }
        if s.handoff && !op.readonly() { return -3; }
        if op == prompt {
            if self.lane == 0 || (self.main() && (s.running || self.generation != s.generation)) { return -4; }
            if self.lane != 3 && s.preset { return -5; }
            if flags & BASH_RUNNING != 0 { return -6; }
        }
        if flags & RESTRICTED != 0 && (op == execute_slash_command || (op == bash && flags & HAS_BASH == 0)) { return -7; }
        if op.mutation() && (s.preset || (self.preset && s.models > 0)) { return -8; }
        if s.busy() || flags & (BASH_RUNNING | STREAMING | COMPACTING) != 0 {
            if op == handoff { return -9; }
            if op == bash { return -10; }
        }
        if flags & BASH_RUNNING != 0 {
            if op == fork { return -11; }
            if op == navigate_tree { return -12; }
        }
        0
    }
    fn advance(&mut self, s: &mut Session, flags: u32) -> i32 {
        use Stage::*;
        let op = self.op;
        match self.stage {
            CardGuard => {
                if flags & IDLE == 0 { return -14; }
                self.stage = WorkCard;
                return READ_CARD;
            }
            WorkCard if flags & (IDLE | SAME_LEAF) != (IDLE | SAME_LEAF) => return -15,
            WorkCard if op == get_work_card => { self.stage = Complete; return END; }
            WorkCard if flags & CURRENT_CARD == 0 => return -16,
            Prepare | Images | UserInput | Build | WorkCard if !self.fenced && flags & SKIP_INPUT == 0 => {
                if self.epoch != s.abort && op.input() { return -1; }
                self.fenced = true;
                return FENCE;
            }
            Begin if op.waits(flags & REPLAY != 0) => { self.stage = Wait; return WAIT; }
            Begin | Wait if op.gated() => { self.stage = Fence; return FENCE; }
            Validate => {
                if self.main() {
                    self.admitted = true;
                    s.admissions += 1;
                    s.ending = 0;
                }
                self.stage = Prepare;
                return if self.admitted { PREPARE_MAIN } else { PREPARE };
            }
            Plan if flags & HAS_IMAGES != 0 => { self.stage = Images; return IMAGES; }
            Plan => return self.start_input(),
            StartPrompt if self.lane == 2 => { self.stage = UserInput; return HOOK; }
            StartPrompt => { self.stage = Resolve; return RESOLVE; }
            Recall => { self.stage = Resolve; return RESOLVE_USER; }
            UserInput if flags & SKIP_INPUT != 0 => return END,
            Resolve => {
                if flags & SKILL != 0 {
                    self.stage = Build;
                    if self.main() { return BUILD; }
                    // The caller gets an acknowledgement before the skill file
                    // is ready. Keep the submission leased through SDK admission
                    // or rejection without claiming the main prompt's slot.
                    self.queued_build = true;
                    s.submissions += 1;
                    return BUILD_QUEUED;
                }
                self.stage = Dispatch;
                // Only an operator prompt opts in. An extension may remove
                // the marker but must not be able to add it on the user's behalf.
                let opt_in = ASTRA | ORIGINAL_REQUEST | APPLIED_REQUEST;
                if self.lane == 2 && flags & opt_in == opt_in { return PERSISTENT; }
                return prompt as i32;
            }
            Dispatch => {
                self.stage = Running;
                if self.main() {
                    s.generation += 1;
                    s.running = true;
                    s.rejected = false;
                    s.admissions -= 1;
                    self.admitted = false;
                    return ACCEPT_MAIN;
                }
                return ACCEPT_QUEUED;
            }
            // A pin may already have changed credentials when it reports a
            // refusal. Restore the whole preset before releasing exclusivity.
            ModelFound if flags & ACCOUNT != 0 => { self.stage = Snapshot; return SNAPSHOT; }
            ModelFound | Snapshot => { self.stage = Applied; return APPLY_MODEL; }
            Applied if flags & ACCOUNT != 0 => { self.stage = Pinned; return PIN_ACCOUNT; }
            Pinned | Thinking if flags & REJECTED != 0 => return ROLLBACK,
            Applied | Pinned if flags & THINKING != 0 => { self.stage = Thinking; return THINK; }
            Applied | Pinned | Thinking => { self.stage = Complete; return END; }
            _ => {}
        }
        self.fenced = false;
        let error = self.check(s, flags);
        if error != 0 { return error; }
        match self.stage {
            Prepare => { self.stage = Plan; return SYNC_PLAN; }
            Images => return self.start_input(),
            UserInput if flags & SUPER_MODE != 0 => { self.stage = Recall; return FOCUS; }
            UserInput => { self.stage = Resolve; return RESOLVE_USER; }
            Build => { self.stage = Dispatch; return CUSTOM; }
            WorkCard => {
                s.handoff = true;
                self.owns_handoff = true;
                self.stage = Complete;
                return continue_work as i32;
            }
            _ => {}
        }
        if op.input() { self.stage = Validate; return VALIDATE; }
        if op.mutation() {
            s.models += 1;
            s.preset = self.preset;
            self.owns_model = true;
            if op == set_model { self.stage = ModelFound; return op as i32; }
        }
        if matches!(op, bash | compact | handoff | continue_work) { s.ending = 0; }
        if op == abort {
            s.abort += 1;
            s.rejected = false;
            if s.busy() || flags & RUNNING != 0 { s.ending = STOPPED; }
        }
        if op == handoff { self.owns_handoff = true; s.handoff = true; }
        if matches!(op, get_work_card | continue_work) {
            if s.activation.force_empty || flags & RESTRICTED != 0 { return -14; }
            self.stage = CardGuard;
            return CARD_GUARD;
        }
        self.stage = Complete;
        if op == unsupported { return -13; }
        op as i32
    }
    fn start_input(&mut self) -> i32 {
        if self.op == prompt {
            self.stage = Stage::StartPrompt;
            START_PROMPT
        } else {
            self.stage = Stage::Complete;
            self.op as i32
        }
    }
}

#[unsafe(no_mangle)]
pub fn command_open(id: usize, code: usize, lane: u32, preset: bool) -> i32 {
    // Snapshots need no async slot. Dialog events already have a dedicated
    // ticket; like snapshots they remain available during an active handoff.
    // Any turn arising from an inbox reply has its own admission fence.
    if matches!(OPS[code], get_state | get_session_stats | get_last_assistant_text | get_subagents |
        get_subagent_messages | extension_ui_input | extension_ui_response) {
        return -(code as i32);
    }
    session(id, |s| s.commands.put(Command {
        op: OPS[code], lane, generation: s.generation, epoch: s.abort, stage: Stage::Begin,
        preset: preset && OPS[code] == set_model, admitted: false, owns_model: false, owns_handoff: false,
        fenced: false,
        queued_build: false,
    })) as i32
}
#[unsafe(no_mangle)]
pub fn command_step(id: usize, key: usize, flags: u32) -> i32 {
    session(id, |s| {
        let mut cmd = *s.commands.get(key);
        let effect = cmd.advance(s, flags);
        *s.commands.get(key) = cmd;
        effect
    })
}

const TIMER: u32 = 1;
const INVALIDATE: u32 = 2;
const ERROR: u32 = 4;
const CONTINUES: u32 = 8;
const DONE: u32 = 16;
const FAILURE: u32 = 32;
const NOTIFY: u32 = 64;
const MODELS: u32 = 128;

#[unsafe(no_mangle)]
pub fn command_finish(id: usize, key: usize, failed: bool, sdk_busy: bool) -> u32 {
    session(id, |s| {
        let cmd = s.commands.remove(key);
        if cmd.queued_build { s.submissions -= 1; }
        if cmd.owns_model { s.models -= 1; if cmd.preset { s.preset = false; } }
        if cmd.owns_handoff { s.handoff = false; }
        if s.dead {
            if cmd.admitted { s.admissions -= 1; }
            if cmd.stage == Stage::Running && cmd.main() { s.running = false; }
            return 0;
        }
        let current = cmd.generation == s.generation && cmd.epoch == s.abort;
        if cmd.admitted {
            s.admissions -= 1;
            if failed && current { s.rejected = true; }
            if s.prompt() { return 0; }
            let report = s.rejected && s.ending == 0 && !s.busy() && !sdk_busy;
            s.rejected = false;
            if report { s.ending = FAILED; return FAILURE | NOTIFY; }
            return NOTIFY;
        }
        if cmd.stage == Stage::Running || cmd.queued_build {
            let main = cmd.main();
            if main { s.running = false; }
            let mut effects = TIMER | NOTIFY;
            if failed {
                effects |= ERROR | INVALIDATE;
                // Report the old side input's error, but never let it decide
                // the outcome of a later retry or overwrite an operator stop.
                if !main && (!current || s.busy() || sdk_busy) { effects |= CONTINUES; }
            }
            if main { effects |= DONE; }
            return effects;
        }
        if cmd.stage != Stage::Complete { return 0; }
        match cmd.op {
            abort => TIMER | NOTIFY,
            compact | bash => TIMER | NOTIFY | INVALIDATE,
            handoff | continue_work => NOTIFY | if failed { 0 } else { INVALIDATE },
            set_model | set_role_model if !failed => MODELS | INVALIDATE,
            set_thinking_level | set_thinking_ceiling | set_fast_mode | set_session_name if !failed => INVALIDATE,
            _ => 0,
        }
    })
}
