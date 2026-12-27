//! Pending RPC questions have a longer lifetime than a client connection.
//! Keep answers and form snapshots in JS, but arbitrate races and deadlines
//! here, with non-reusable IDs so late callbacks cannot close a new question.
use super::{registry::KEY, session};

#[derive(Default)]
pub(super) struct Dialogs {
    next: u32,
    pending: Vec<Question>,
    pub(super) waiting: u32,
    overlays: Vec<Overlay>,
}
struct Question {
    id: u32,
    inbox: bool,
    delivering: bool,
    timeout: f64,
    deadline: f64,
    editors: Vec<(Box<[u16]>, f64)>,
}
impl Dialogs {
    pub(super) fn empty(&self) -> bool { self.pending.is_empty() }
    pub(super) fn blocking(&self) -> bool { self.waiting > 0 || !self.overlays.is_empty() }
}

#[unsafe(no_mangle)]
pub fn question_open(owner: usize, inbox: bool, timeout: f64, now: f64) -> u32 {
    session(owner, |s| {
        let dialogs = &mut s.dialogs;
        dialogs.next = dialogs.next.checked_add(1).unwrap();
        if !inbox { dialogs.waiting += 1; }
        dialogs.pending.push(Question {
            id: dialogs.next, inbox, delivering: false, timeout, deadline: now + timeout, editors: Vec::new(),
        });
        dialogs.next
    })
}

// seq: -2 reads the initial deadline, -1 is an interaction without form
// values, 0 the original unordered payload. Ordered counters are per editor;
// the last editor to advance its own counter wins, even after a tab reload.
#[unsafe(no_mangle)]
pub fn question_activity(owner: usize, id: u32, now: f64, seq: f64) -> f64 {
    session(owner, |s| {
        let Some(q) = s.dialogs.pending.iter_mut().find(|q| q.id == id) else { return 0.; };
        if q.timeout == 0. { return 0.; }
        if seq == -2. { return q.deadline; }
        if seq == 0. && !q.editors.is_empty() { return 0.; }
        if seq > 0. {
            let advanced = KEY.with_borrow(|key| {
                if let Some((_, previous)) = q.editors.iter_mut().find(|(name, _)| name.as_ref() == key.as_slice()) {
                    if seq <= *previous { return false; }
                    *previous = seq;
                } else {
                    q.editors.push((key.as_slice().into(), seq));
                }
                true
            });
            if !advanced { return 0.; }
        }
        q.deadline = now + q.timeout;
        q.deadline
    })
}

// Only one asynchronous inbox delivery owns the answer; peers join it. A
// failed formatter or refused SDK admission must leave the question open.
const DELIVER: u32 = 1;
const RETRY: u32 = 2;
const SUBMIT: u32 = 3;
const INTERRUPT: u32 = 4;
const CLOSE: u32 = 5;
const IGNORE: u32 = 0;
const START: u32 = 1;
const JOIN: u32 = 2;
const RESOLVE: u32 = 3;
const EMIT_CLOSED: u32 = 4;
const EMIT_TERMINAL: u32 = 5;

#[unsafe(no_mangle)]
pub fn question_event(owner: usize, id: u32, event: u32) -> u32 {
    session(owner, |s| {
        let dialogs = &mut s.dialogs;
        let Some(slot) = dialogs.pending.iter().position(|q| q.id == id) else { return IGNORE; };
        let q = &mut dialogs.pending[slot];
        match event {
            6 => return (!q.inbox) as u32,
            DELIVER if q.delivering => return JOIN,
            DELIVER => { q.delivering = true; return START; }
            RETRY => { q.delivering = false; return IGNORE; }
            _ => {}
        }
        let q = dialogs.pending.swap_remove(slot);
        if !q.inbox { dialogs.waiting -= 1; }
        match event {
            SUBMIT => EMIT_CLOSED,
            INTERRUPT => EMIT_TERMINAL,
            CLOSE if q.inbox => EMIT_CLOSED,
            CLOSE => RESOLVE,
            _ => unreachable!(),
        }
    })
}

struct Overlay { id: u32, visible: bool, rendered: bool }

// The TUI handle can hide an overlay without resolving custom(). Only a
// completion/abort removes it; a late dispose error must not resolve it.
const RENDER: u32 = 1;
const FIRST: u32 = 2;
const DISPOSE: u32 = 4;
const CLEAR: u32 = 8;
const SETTLE: u32 = 16;
#[unsafe(no_mangle)]
pub fn overlay(owner: usize, id: u32, event: u32) -> u32 {
    session(owner, |s| {
        let d = &mut s.dialogs;
        if event == 0 {
            d.next = d.next.checked_add(1).unwrap();
            d.overlays.push(Overlay { id: d.next, visible: true, rendered: false });
            return d.next;
        }
        let Some(i) = d.overlays.iter().position(|view| view.id == id) else { return 0; };
        let view = &mut d.overlays[i];
        match event {
            1 if view.visible => {
                let first = !std::mem::replace(&mut view.rendered, true);
                RENDER | if first { FIRST } else { 0 }
            }
            1 => 0,
            2 => view.visible as u32,
            3 | 4 if !view.visible => 0, // repeated hide or hidden error
            3..=5 => {
                let mut effects = 0;
                if view.visible {
                    view.visible = false;
                    effects |= DISPOSE | if view.rendered { CLEAR } else { 0 };
                }
                if event != 3 {
                    d.overlays.swap_remove(i);
                    effects |= SETTLE;
                }
                effects
            }
            _ => unreachable!(),
        }
    })
}
