//! Queue protocol and recovery are shared by buttons, keyboard submission
//! and slash prompts. The host retains the sender's session, attachments and
//! delivery id across the await, never the currently selected session.
#[derive(Clone, Copy)]
#[repr(u32)]
enum Effect {
    SubmitSteer = 1, SubmitFollow, Steer, Follow, PromptSteer, PromptFollow,
    Ack, Fail, Explain, NotReady, Restore, Withdraw, ClearQueue, RestoreQueue,
}
use Effect::*;
fn effects(plan: &[Effect]) -> u32 {
    plan.iter().rev().fold(0, |out, effect| out << 4 | *effect as u32)
}

#[unsafe(no_mangle)]
pub extern "C" fn delivery(phase: u32, ready: bool, interrupt: bool, command: bool) -> u32 {
    match phase {
        0 if !ready => effects(&[NotReady, Restore]),
        0 => match (interrupt, command) {
            (true, false) => effects(&[SubmitSteer, Steer]),
            (false, false) => effects(&[SubmitFollow, Follow]),
            (true, true) => effects(&[SubmitSteer, PromptSteer]),
            (false, true) => effects(&[SubmitFollow, PromptFollow]),
        },
        1 => effects(&[Ack]),
        2 => effects(&[Fail, Explain, Restore]),
        3 => effects(&[Withdraw, ClearQueue, RestoreQueue]),
        _ => 0,
    }
}

// An entry delivered before the remove RPC completed no longer belongs to
// the queue. For an image-only entry, the display text is not the wire text.
#[unsafe(no_mangle)]
pub extern "C" fn remove_queued(index: i32, empty: bool, image: i32) -> i32 {
    if index < 0 && empty { image } else { index }
}

#[unsafe(no_mangle)]
pub extern "C" fn draft_target(selected: bool, new_chat: bool, cwd: bool, promoted: bool) -> u32 {
    if selected { 1 } else if new_chat && cwd && !promoted { 2 } else { 3 }
}

#[unsafe(no_mangle)]
pub extern "C" fn draft_change(same: bool, old_new: bool, next: bool, next_new: bool) -> u32 {
    if same { 0 } else if old_new && next && !next_new { 1 } else { 2 }
}

// Restore into the stored draft first: the first optimistic message can
// unmount the empty-state composer during the same commit. Never toggle
// super mode, move focus, or change live attachments on a different draft.
#[unsafe(no_mangle)]
pub extern "C" fn recovery(text: bool, images: bool, documents: bool, keyed: bool,
    current: bool, special: bool, editing: bool, attached: bool) -> u32 {
    if !text && !images && !documents { return 0; }
    let mut actions = if keyed { 1 } else { 0 }; // persist
    if current {
        actions |= 2; // restore editor
        if special && !editing && !attached { actions |= 4; }
        if images { actions |= 8; }
    }
    actions
}
