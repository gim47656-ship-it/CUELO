//! The transport may still be posting when the next Enter arrives. Detach
//! each plain prompt at the keystroke, not at the HTTP response. The host
//! stores reservations durably, but only this window's live queue may send.
use super::{Panel, Workspace};
use crate::wire::{Action, Frame, Reserved};
use rune::Tx;
use std::collections::VecDeque;
use std::hash::{BuildHasher, RandomState};
use std::time::Duration;

const LIMIT: usize = 8;
const READY_WINDOW: f64 = 2.0;

struct Intent {
    row: Reserved,
    steer: bool,
}

struct Held {
    key: String,
    row: Reserved,
    awaiting_receipt: bool,
}

pub(super) struct Outbox {
    window: u64,
    flight: Option<Reserved>,
    queue: VecDeque<Intent>,
    ready_until: Option<f64>,
    // No SDK payload is replayed. A row which could not be journalled
    // stays private to its original session for the life of the window.
    local: Vec<Held>,
    detached: bool,
}

impl Default for Outbox {
    fn default() -> Self {
        Self {
            window: RandomState::new().hash_one(std::process::id()),
            flight: None,
            queue: VecDeque::new(),
            ready_until: None,
            local: Vec::new(),
            detached: false,
        }
    }
}

impl Outbox {
    pub(super) fn busy(&self) -> bool {
        self.flight.is_some() || !self.queue.is_empty()
    }

    pub(super) fn detached(&self) -> bool {
        self.detached
    }

    fn live(&self, ticket: &str) -> bool {
        self.flight.as_ref().is_some_and(|r| r.ticket == ticket)
            || self.queue.iter().any(|i| i.row.ticket == ticket)
    }

    fn hold(&mut self, frame: &Frame, row: Reserved, awaiting_receipt: bool) {
        if !frame.outbox.iter().flatten().any(|stored| *stored == row) {
            self.local.push(Held {
                key: frame.key().to_owned(),
                row,
                awaiting_receipt,
            });
        }
    }

    fn reconcile(&mut self, frame: &Frame) {
        self.local.retain_mut(|held| {
            if let Some(reply) = &frame.delivery
                && reply.ticket == held.row.ticket
            {
                if reply.ok {
                    return false;
                }
                held.awaiting_receipt = false;
            }
            // The host journal, when present, is the single recovery source.
            held.key != frame.key() || !frame.outbox.iter().flatten().any(|row| row == &held.row)
        });
    }

    fn reset(&mut self, previous: &Frame) {
        if let Some(row) = self.flight.take() {
            // Navigating away is not evidence that a send failed. Keep an
            // unseen flight private until an actual failure is reported.
            self.hold(previous, row, true);
        }
        self.detached = false;
    }
}

impl Workspace {
    pub(super) fn retire_queue(&mut self) {
        self.outgoing.ready_until = None;
        while let Some(item) = self.outgoing.queue.pop_front() {
            self.emit(|key| Action::Retire {
                key,
                ticket: &item.row.ticket,
            });
            self.outgoing.hold(&self.data, item.row, false);
        }
    }

    fn plain_reservation(&self) -> bool {
        self.data.outbox.is_some()
            && self.data.active.is_some()
            && self.data.attachments.is_empty()
            && !self.data.can_send_files
            && !self.editor.text.trim().is_empty()
            && !self.editor.text.trim_start().starts_with('/')
    }

    pub(super) fn accepts_next(&self) -> bool {
        self.outgoing.busy()
            && self.plain_reservation()
            && !self.editor.is_composing()
            && !self.awaiting_handoff()
            && self.accepted_preedit.is_none()
            && self.data.question.is_none()
            && self.data.error.is_none()
            && !self.data.loading
            && self.panel == Panel::Session
    }

    // A rejected or ambiguous write is retained, never automatically replayed.
    pub(crate) fn recoverable(&self) -> impl Iterator<Item = &Reserved> {
        self.data
            .outbox
            .iter()
            .flatten()
            .filter(|row| !self.outgoing.live(&row.ticket))
            .chain(self.outgoing.local.iter().filter_map(|held| {
                (self.data.outbox.is_some()
                    && !held.awaiting_receipt
                    && held.key == self.data.key())
                .then_some(&held.row)
            }))
    }

    pub(crate) fn recall(&mut self, ticket: &str, tx: &mut Tx) {
        if self.data.outbox.is_none()
            || self.pending()
            || self.editor.is_composing()
            || !self.editor.text.is_empty()
        {
            return;
        }
        if let Some(i) = self.outgoing.local.iter().position(|held| {
            !held.awaiting_receipt && held.key == self.data.key() && held.row.ticket == ticket
        }) {
            let row = self.outgoing.local.remove(i).row;
            self.editor.replace_text(row.text);
            self.flush_draft();
        } else if self.recoverable().any(|row| row.ticket == ticket) {
            self.emit(|key| Action::Recall { key, ticket });
        } else {
            return;
        }
        tx.focus("composer", false);
    }

    pub(super) fn reserve_prompt(&mut self, tx: &mut Tx, steer: bool) -> bool {
        if !self.plain_reservation() {
            return false;
        }
        let following = self.outgoing.busy();
        let used = self.recoverable().count()
            + self.outgoing.queue.len()
            + usize::from(self.outgoing.flight.is_some());
        if used >= LIMIT {
            self.notice = Some(
                self.tr(
                    "미확인 요청을 먼저 확인하세요.",
                    "Review unconfirmed requests first.",
                )
                .into(),
            );
            return true;
        }
        if self.published != self.editor.text {
            return true; // The failed draft write already left its error visible.
        }
        let ticket = format!("send-{:016x}-{}", self.outgoing.window, self.next_ticket);
        let reserve = Action::Reserve {
            key: self.data.key(),
            ticket: &ticket,
            text: &self.editor.text,
        };
        if let Err(error) = (self.dispatch)(&reserve) {
            self.notice = Some(error);
            return true;
        }
        let text = std::mem::take(&mut self.published);
        self.editor.clear();
        self.outgoing.detached = true;
        self.notice = None;
        let row = Reserved { ticket, text };
        if following {
            self.outgoing.queue.push_back(Intent { row, steer });
        } else {
            self.post_reserved(row, self.data.running, steer && self.can_steer(), tx);
        }
        true
    }

    fn post_reserved(&mut self, row: Reserved, queue: bool, steer: bool, tx: &mut Tx) {
        let request = Action::Send {
            key: self.data.key(),
            text: &row.text,
            ticket: &row.ticket,
            queue,
            steer,
            reserved: Some(true),
            attachment_ids: Vec::new(),
        };
        match (self.dispatch)(&request) {
            Ok(()) => {
                self.outgoing.flight = Some(row);
                tx.scroll_to_bottom(&self.scroll_key);
            }
            Err(error) => {
                self.notice = Some(error);
                self.emit(|key| Action::Retire {
                    key,
                    ticket: &row.ticket,
                });
                self.retire_queue();
                if !self
                    .data
                    .outbox
                    .iter()
                    .flatten()
                    .any(|saved| saved.ticket == row.ticket)
                {
                    self.keep_unstored(row);
                }
            }
        }
    }

    fn keep_unstored(&mut self, row: Reserved) {
        if self.editor.text.is_empty() && !self.editor.is_composing() {
            self.editor.replace_text(row.text);
            self.flush_draft();
        } else {
            self.outgoing.local.push(Held {
                key: self.data.key().to_owned(),
                row,
                awaiting_receipt: false,
            });
        }
    }

    pub(super) fn receive_outbox(&mut self, next: &mut Frame, switched: bool, tx: &Tx) {
        if switched {
            self.retire_queue();
            self.outgoing.reset(&self.data);
            self.outgoing.reconcile(next);
            return;
        }
        let blocked = next.outbox.is_none()
            || next.question.is_some()
            || next.error.is_some()
            || next.loading
            || !next.attachments.is_empty();
        if blocked
            && !next
                .delivery
                .as_ref()
                .is_some_and(|r| !r.ok && self.outgoing.live(&r.ticket))
        {
            self.retire_queue();
        }
        self.outgoing.reconcile(next);
        let Some(delivery) = &next.delivery else {
            return;
        };
        let row = if self
            .outgoing
            .flight
            .as_ref()
            .is_some_and(|r| r.ticket == delivery.ticket)
        {
            self.outgoing.flight.take().unwrap()
        } else if !delivery.ok
            && let Some(i) = self
                .outgoing
                .queue
                .iter()
                .position(|item| item.row.ticket == delivery.ticket)
        {
            self.outgoing.queue.remove(i).unwrap().row
        } else {
            return;
        };
        let receipt = next.delivery.take().unwrap();
        if !receipt.ok {
            self.retire_queue();
            self.notice = Some(receipt.error.unwrap_or_else(|| {
                self.tr("전송을 확인하지 못했습니다.", "Delivery unconfirmed.")
                    .into()
            }));
            if !next
                .outbox
                .iter()
                .flatten()
                .any(|saved| saved.ticket == row.ticket)
            {
                self.keep_unstored(row);
            }
        } else if !self.outgoing.queue.is_empty() {
            self.outgoing.ready_until = Some(tx.clock() + READY_WINDOW);
        }
    }

    pub(super) fn post_next(&mut self, tx: &mut Tx) -> bool {
        let Some(deadline) = self.outgoing.ready_until else {
            return false;
        };
        let Some(next) = self.outgoing.queue.front() else {
            return false;
        };
        // A delayed or stale status must not reinterpret a follow-up as an
        // idle prompt. Wake only to abandon it, never to initiate a retry.
        if tx.clock() >= deadline {
            self.retire_queue();
            self.notice = Some(
                self.tr(
                    "실행 상태를 확인하지 못했습니다. 보관한 요청을 확인하세요.",
                    "Run state unavailable. Review the saved requests.",
                )
                .into(),
            );
            return true;
        }
        if !self.data.running
            || !self.data.can_queue
            || !self.data.can_send
            || (next.steer && !self.can_steer())
            || !self
                .data
                .outbox
                .iter()
                .flatten()
                .any(|row| *row == next.row)
        {
            tx.wake_after(Duration::from_secs_f64(deadline - tx.clock()));
            return false;
        }
        self.outgoing.ready_until = None;
        let next = self.outgoing.queue.pop_front().unwrap();
        self.post_reserved(next.row, true, next.steer, tx);
        true
    }
}
