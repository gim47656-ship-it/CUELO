mod answers;
mod completion;
#[cfg(not(target_arch = "wasm32"))]
mod composition;
mod navigation;
#[cfg(not(target_arch = "wasm32"))]
mod outbox;
use crate::wire::{Action, Frame, Role};
#[cfg(target_arch = "wasm32")]
pub(crate) use completion::byte_at;
pub use navigation::{MenuRow, RailEntry};
use rune::{Key, KeyEvent, TextEdit, Tx};
use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};

pub type Dispatch = Box<dyn Fn(&Action<'_>) -> Result<(), String>>;

#[derive(Clone, Copy, PartialEq, Default)]
pub enum Panel {
    #[default]
    Session,
    Find,
    Tools,
    Inspector,
}

#[derive(Clone, Copy, PartialEq, Default)]
pub enum Filter {
    #[default]
    All,
    Running,
    Waiting,
    Pinned,
}

#[derive(PartialEq)]
pub enum PendingAnswer {
    Form,
    Choice,
}

struct Pending {
    key: String,
    // None once the host, rather than this editor, owns failure recovery.
    text: Option<String>,
}

pub struct Workspace {
    pub data: Frame,
    #[cfg(not(target_arch = "wasm32"))]
    pub images: Option<rune::ImageCache>,
    dispatch: Dispatch,
    pub editor: TextEdit,
    #[cfg(not(target_arch = "wasm32"))]
    composition: composition::Composition,
    #[cfg(not(target_arch = "wasm32"))]
    outgoing: outbox::Outbox,
    pub answer_text: TextEdit,
    pub answers: Vec<answers::AnswerState>,
    pub question_revision: u64,
    pub field_revision: u64,
    #[cfg(target_arch = "wasm32")]
    pub navigation_queued: bool,
    pub picker: Option<completion::Picker>,
    pub search: TextEdit,
    pub find: TextEdit,
    pub menu_query: TextEdit,
    pub menu: Vec<MenuRow>,
    pub menu_selection: usize,
    pub menu_group: Option<String>,
    pub show_inspector: bool,
    last_query: String,
    pub panel: Panel,
    pub filter: Filter,
    pub sidebar: bool,
    pub rows: Vec<usize>,
    pub rail: Vec<RailEntry>,
    pub group_projects: bool,
    closed_projects: HashSet<(String, String)>,
    pub matches: Vec<usize>,
    pub current: usize,
    pub expanded: HashSet<usize>,
    pub notice: Option<String>,
    pub copied: Option<usize>,
    pub waiting_answer: Option<PendingAnswer>,
    pub timeline: Vec<String>,
    pub questions: Vec<usize>,
    pub reading: Option<usize>,
    follow_question: bool,
    pub selected: Option<usize>,
    pub tail: bool,
    folded: Vec<String>,
    filter_text: String,
    find_text: String,
    published: String,
    draft_taken: bool,
    pub(crate) accepted_preedit: Option<String>,
    pending: HashMap<String, Pending>,
    next_ticket: u64,
    pub scroll_key: String,
}

fn opaque_key(domain: &str, id: &str, n: usize) -> String {
    // Key paths are interpreted by Rune. Neither host paths nor model content
    // belong in them, and duplicate message IDs may occur in a tool batch.
    let mut hash = DefaultHasher::new();
    id.hash(&mut hash);
    format!("{domain}-{:x}-{n}", hash.finish())
}

impl Workspace {
    pub fn new(data: Frame, dispatch: Dispatch) -> Self {
        let published = data.draft.clone().unwrap_or_default();
        let mut state = Self {
            editor: TextEdit::new(published.clone()).with_return_inserts_newline(data.touch),
            #[cfg(not(target_arch = "wasm32"))]
            composition: composition::Composition::default(),
            #[cfg(not(target_arch = "wasm32"))]
            outgoing: outbox::Outbox::default(),
            answer_text: answers::input_for(data.question.as_ref()),
            answers: answers::AnswerState::new(data.question.as_ref().and_then(|q| q.ask.as_ref())),
            question_revision: 0,
            field_revision: 0,
            #[cfg(target_arch = "wasm32")]
            navigation_queued: false,
            picker: None,
            published,
            draft_taken: false,
            #[cfg(not(target_arch = "wasm32"))]
            images: None,
            dispatch,
            search: TextEdit::new(""),
            find: TextEdit::new(""),
            menu_query: TextEdit::new(""),
            menu: Vec::new(),
            menu_selection: 0,
            menu_group: None,
            show_inspector: true,
            last_query: String::new(),
            panel: Panel::default(),
            filter: Filter::default(),
            sidebar: true,
            folded: Vec::new(),
            filter_text: String::new(),
            find_text: String::new(),
            current: 0,
            matches: Vec::new(),
            expanded: HashSet::new(),
            notice: None,
            copied: None,
            waiting_answer: None,
            tail: true,
            accepted_preedit: None,
            pending: HashMap::new(),
            next_ticket: 0,
            timeline: Vec::new(),
            questions: Vec::new(),
            reading: None,
            follow_question: false,
            rows: Vec::new(),
            rail: Vec::new(),
            group_projects: false,
            closed_projects: HashSet::new(),
            selected: None,
            scroll_key: opaque_key("history", data.key(), 0),
            data,
        };
        if state.data.open_inspector {
            state.panel = Panel::Inspector;
        }
        state.reindex();
        state.message_keys(0);
        state
    }

    pub fn ko(&self) -> bool {
        self.data
            .locale
            .as_deref()
            .is_none_or(|lang| lang.starts_with("ko"))
    }

    pub fn tr(&self, ko: &'static str, en: &'static str) -> &'static str {
        if self.ko() { ko } else { en }
    }

    fn select(&mut self) {
        self.selected = self
            .data
            .sessions
            .iter()
            .position(|row| row.key == self.data.key());
    }

    fn reindex(&mut self) {
        self.select();
        self.folded = self
            .data
            .sessions
            .iter()
            .map(|row| {
                [
                    &*row.title,
                    row.project.as_deref().unwrap_or(""),
                    row.host.as_deref().unwrap_or(""),
                    row.subtitle.as_deref().unwrap_or(""),
                ]
                .join("\n")
                .to_lowercase()
            })
            .collect();
        self.refilter();
    }

    fn message_keys(&mut self, prefix: usize) {
        self.timeline.truncate(prefix);
        self.questions
            .truncate(self.questions.partition_point(|&i| i < prefix));
        if self.reading.is_some_and(|n| n >= self.questions.len()) {
            self.reading = None;
        }
        for (i, msg) in self.data.messages.iter().enumerate().skip(prefix) {
            self.timeline.push(opaque_key("turn", &msg.id, i));
            if msg.role == Role::User {
                self.questions.push(i);
            }
        }
    }

    pub fn reading_at(&mut self, visible: std::ops::Range<usize>) -> bool {
        if self.questions.len() < 2 || visible.is_empty() {
            return false;
        }
        let first = self
            .questions
            .partition_point(|&i| i <= visible.start)
            .checked_sub(1);
        if first == self.reading {
            return false;
        }
        self.reading = first;
        self.follow_question = true;
        true
    }

    pub fn jump_question(&mut self, n: usize, tx: &mut Tx) {
        if let Some(&i) = self.questions.get(n) {
            self.expanded.insert(i);
            tx.scroll_center_in(&self.scroll_key, &self.timeline[i]);
        }
    }

    pub fn refilter(&mut self) {
        self.filter_text.clone_from(&self.search.text);
        let needle = self.filter_text.trim().to_lowercase();
        self.rows.clear();
        self.rows.extend(
            self.data
                .sessions
                .iter()
                .enumerate()
                .filter_map(|(index, row)| {
                    let keep = match self.filter {
                        Filter::All => true,
                        Filter::Running => row.running,
                        Filter::Waiting => row.waiting,
                        Filter::Pinned => row.pinned,
                    };
                    (keep && self.folded[index].contains(&needle)).then_some(index)
                }),
        );
        self.group_rows();
    }

    fn find_matches(&mut self, tx: &mut Tx, reveal: bool) {
        self.find_text.clone_from(&self.find.text);
        let needle = self.find_text.trim().to_lowercase();
        self.matches.clear();
        if needle.is_empty() {
            return;
        }
        self.matches.extend(
            self.data
                .messages
                .iter()
                .enumerate()
                .filter_map(|(i, msg)| msg.text.to_lowercase().contains(&needle).then_some(i)),
        );
        if reveal {
            self.current = 0;
        } else {
            self.current = self.current.min(self.matches.len().saturating_sub(1));
        }
        if reveal {
            self.reveal_match(tx);
        }
    }

    fn reveal_match(&mut self, tx: &mut Tx) {
        if let Some(&i) = self.matches.get(self.current) {
            self.expanded.insert(i);
            tx.scroll_center_in(&self.scroll_key, &self.timeline[i]);
        }
    }

    pub fn step_match(&mut self, by: isize, tx: &mut Tx) {
        if self.matches.is_empty() {
            return;
        }
        self.current =
            (self.current as isize + by).rem_euclid(self.matches.len() as isize) as usize;
        self.reveal_match(tx);
    }

    pub fn open_panel(&mut self, panel: Panel, tx: &mut Tx) {
        self.picker = None;
        let previous = self.panel;
        self.panel = if previous == panel {
            Panel::Session
        } else {
            panel
        };
        self.menu_group = None;
        match self.panel {
            Panel::Session => tx.focus(
                match previous {
                    Panel::Tools => "tools",
                    Panel::Inspector => "toggle-info",
                    _ => "find",
                },
                false,
            ),
            Panel::Find => {
                self.find_matches(tx, true);
                tx.focus("find-text", false);
            }
            Panel::Tools => self.show_tools(None, tx),
            Panel::Inspector => tx.focus("close-info", false),
        }
    }

    fn emit<'a>(&'a mut self, action: impl FnOnce(&'a str) -> Action<'a>) -> bool {
        match (self.dispatch)(&action(self.data.key())) {
            Ok(()) => true,
            Err(message) => {
                self.notice = Some(message);
                false
            }
        }
    }

    fn settle_accepted_text(&mut self) -> bool {
        if self.editor.is_composing() {
            return false;
        }
        // A cancelled preedit leaves just the accepted message. A committed
        // edit is a different draft and must never be trimmed by prefix.
        if self.accepted_preedit.take().as_ref() != Some(&self.editor.text) {
            return false;
        }
        self.editor.clear();
        self.published.clear();
        self.picker = None;
        true
    }

    pub fn flush_draft(&mut self) {
        if self.data.active.is_none()
            || self.editor.is_composing()
            || self.published == self.editor.text
        {
            return;
        }
        let draft = Action::Draft {
            key: self.data.key(),
            text: &self.editor.text,
        };
        match (self.dispatch)(&draft) {
            Ok(()) => self.published.clone_from(&self.editor.text),
            Err(error) => self.notice = Some(error),
        }
    }

    pub fn poll(&mut self, _: f64, tx: &mut Tx) -> bool {
        #[cfg(not(target_arch = "wasm32"))]
        self.observe_ime(tx);
        let mut changed = self.poll_answers();
        changed |= self.settle_accepted_text();
        #[cfg(not(target_arch = "wasm32"))]
        {
            changed |= self.post_next(tx);
        }
        if std::mem::take(&mut self.follow_question)
            && let Some(n) = self.reading
        {
            tx.scroll_center_unless_visible_in("question-strip", format!("question-jump-{n}"));
        }
        if !self.editor.is_composing()
            && let Some(patch) = self.data.draft_patch.take()
            && self.editor.text == patch.before
            && patch.before != patch.after
        {
            self.editor.replace_text(patch.after);
            self.picker = None;
            if let Some(cursor) = patch
                .cursor
                .and_then(|n| completion::byte_at(&self.editor.text, n))
            {
                self.editor.set_caret(cursor);
                tx.focus("composer", false);
            }
            self.flush_draft();
            changed = true;
        }
        if !self.editor.is_composing() && self.published != self.editor.text {
            self.flush_draft();
            self.suggest(false);
            changed = true;
        }
        if self.panel == Panel::Tools
            && self.last_query != self.menu_query.text
            && !self.menu_query.is_composing()
        {
            self.last_query.clone_from(&self.menu_query.text);
            self.refresh_menu(true);
            if self.data.can_search && self.menu_group.is_none() {
                let query = self.last_query.trim();
                if let Err(error) = (self.dispatch)(&Action::Search {
                    key: self.data.key(),
                    query,
                }) {
                    self.notice = Some(error);
                }
            }
            tx.scroll_to_instant("action-list", 0., 0.);
            changed = true;
        }
        if self.filter_text != self.search.text && !self.search.is_composing() {
            self.refilter();
            tx.scroll_to_instant("sessions", 0.0, 0.0);
            changed = true;
        }
        if self.panel == Panel::Find
            && self.find_text != self.find.text
            && !self.find.is_composing()
        {
            self.find_matches(tx, true);
            changed = true;
        }
        changed
    }

    pub fn apply(&mut self, mut next: Frame, tx: &mut Tx) {
        let switched = self.data.active != next.active;
        let kept = next.keep_messages;
        if kept > self.data.messages.len()
            || next.keep_sessions && !next.sessions.is_empty()
            || next.keep_tools && !next.tools.is_empty()
            || switched && kept != 0
        {
            self.notice = Some(
                self.tr(
                    "대화 갱신이 어긋났습니다. 새로 고침하세요.",
                    "Conversation out of sync. Refresh to recover.",
                )
                .into(),
            );
            return;
        }
        let relist = !next.keep_sessions && self.data.sessions != next.sessions;
        let menu_changed = relist || !next.keep_tools || self.data.can_search != next.can_search;
        if next.keep_sessions {
            next.sessions = std::mem::take(&mut self.data.sessions);
        }
        if next.keep_tools {
            next.tools = std::mem::take(&mut self.data.tools);
        }
        // Host updates can change the destination, attachments or the
        // meaning of Enter (e.g. send vs steer) while an IME commit is due.
        #[cfg(not(target_arch = "wasm32"))]
        self.interrupt_submit();
        #[cfg(not(target_arch = "wasm32"))]
        self.receive_outbox(&mut next, switched, tx);
        if switched {
            #[cfg(not(target_arch = "wasm32"))]
            self.composition.cancel();
            self.flush_draft();
            self.accepted_preedit = None;
            self.draft_taken = false;
            self.editor = TextEdit::new(next.draft.clone().unwrap_or_default());
            self.published.clone_from(&self.editor.text);
            self.notice = None;
            self.panel = Panel::Session;
            self.menu_group = None;
            self.picker = None;
            self.expanded.clear();
            self.copied = None;
            self.matches.clear();
            self.find.clear();
            self.find_text.clear();
            self.tail = true;
            self.scroll_key = opaque_key("history", next.key(), 0);
            tx.blur();
        } else if self.editor.text.is_empty()
            && self.published.is_empty()
            && self.allow_initial_draft()
            && let Some(value) = &next.draft
            && !value.is_empty()
            && !self.editor.is_composing()
        {
            self.editor.replace_text(value.clone());
            self.published.clone_from(value);
        }
        if !switched && next.draft_patch.is_none() {
            next.draft_patch = self.data.draft_patch.take();
        }
        self.editor.set_return_inserts_newline(next.touch);
        // A delivery can resolve after the user switched sessions or continued typing.
        if let Some(delivery) = next.delivery.take()
            && let Some(request) = self.pending.remove(&delivery.ticket)
        {
            if next.key() == request.key {
                if delivery.ok {
                    if let Some(text) = request.text {
                        self.accepted_preedit = Some(text);
                        self.settle_accepted_text();
                        self.notice = None;
                    }
                } else {
                    self.notice = Some(delivery.error.unwrap_or_else(|| {
                        self.tr(
                            "전송하지 못했습니다. 초안을 확인하세요.",
                            "Not sent. Check your draft.",
                        )
                        .into()
                    }));
                }
            } else if !delivery.ok {
                self.notice = Some(delivery.error.unwrap_or_else(|| {
                    self.tr(
                        "다른 대화의 전송이 실패했습니다.",
                        "Could not send in another conversation.",
                    )
                    .into()
                }));
            }
        }
        self.replace_request(next.question.as_ref(), switched, tx);
        if next.error.is_some() {
            self.waiting_answer = None;
        }
        let tail = &self.data.messages[kept..];
        let common = if switched {
            0
        } else {
            kept + tail
                .iter()
                .zip(&next.messages)
                .take_while(|(a, b)| a.id == b.id && a.role == b.role)
                .count()
        };
        let update_find = self.panel == Panel::Find && tail != next.messages;
        if kept != 0 {
            let mut messages = std::mem::take(&mut self.data.messages);
            messages.truncate(kept);
            messages.append(&mut next.messages);
            next.messages = messages;
        }
        self.data = next;
        if self.data.open_inspector {
            self.panel = Panel::Inspector;
            self.show_inspector = true;
            self.menu_group = None;
            tx.focus("inspector", false);
            tx.scroll_to_instant("readings", 0., 0.);
        }
        if self.menu_group.is_some() && self.group_title().is_none() {
            self.open_panel(Panel::Session, tx);
        }
        self.message_keys(common);
        self.expanded.retain(|&index| index < common);
        if relist {
            self.reindex();
        } else if switched {
            self.select();
        }
        if self.panel == Panel::Tools && menu_changed {
            self.refresh_menu(false);
        }
        self.receive_suggestions(tx);
        if update_find {
            self.find_matches(tx, false);
        }
        if switched {
            tx.scroll_to_bottom_instant(&self.scroll_key);
        }
    }

    pub fn open(&mut self, key: &str) {
        if self.data.sessions.iter().any(|r| r.key == key) {
            #[cfg(not(target_arch = "wasm32"))]
            if self.data.key() != key {
                self.retire_queue();
            }
            self.flush_draft();
            if self.emit(|_| Action::Open { key }) {
                #[cfg(target_arch = "wasm32")]
                {
                    self.navigation_queued = self.data.key() != key;
                }
            }
        }
    }

    #[cfg(any(target_arch = "wasm32", test))]
    pub fn navigate_back(&mut self, tx: &mut Tx) {
        if self.panel != Panel::Session {
            self.open_panel(self.panel, tx);
        } else if self.data.active.is_none() && !self.search.text.is_empty() {
            self.search.clear();
            tx.blur();
        } else {
            self.back();
        }
    }

    pub fn back(&mut self) {
        #[cfg(not(target_arch = "wasm32"))]
        self.retire_queue();
        self.flush_draft();
        if self.emit(|key| Action::Back { key }) {
            #[cfg(target_arch = "wasm32")]
            {
                self.navigation_queued = true;
            }
        }
    }
    pub fn create(&mut self) {
        #[cfg(not(target_arch = "wasm32"))]
        self.retire_queue();
        self.flush_draft();
        self.emit(|key| Action::New { key });
    }
    pub fn reload(&mut self) {
        #[cfg(not(target_arch = "wasm32"))]
        self.retire_queue();
        self.flush_draft();
        self.emit(|key| Action::Reload { key });
    }
    pub fn focused(&mut self, focused: bool) {
        #[cfg(not(target_arch = "wasm32"))]
        if !focused {
            self.composition.cancel();
        }
        self.emit(|key| Action::Focus { key, focused });
    }
    pub fn stop(&mut self) {
        #[cfg(not(target_arch = "wasm32"))]
        self.retire_queue();
        if self.data.can_stop() {
            self.emit(|key| Action::Stop { key });
        }
    }
    pub fn detail(&mut self, id: &str) {
        self.flush_draft();
        self.emit(|key| Action::Detail { key, id });
    }
    pub fn link(&mut self, url: &str) {
        if url.starts_with("https://") || url.starts_with("http://") || url.starts_with("mailto:") {
            self.flush_draft();
            self.emit(|key| Action::Link { key, url });
        }
    }
    pub fn remove_attachment(&mut self, id: &str) {
        if !self.pending()
            && self
                .data
                .attachments
                .iter()
                .any(|a| a.id == id && a.removable)
        {
            self.emit(|key| Action::RemoveAttachment { key, id });
        }
    }

    fn allow_initial_draft(&self) -> bool {
        #[cfg(not(target_arch = "wasm32"))]
        if self.outgoing.detached() {
            return false;
        }
        !self.draft_taken && self.data.draft.is_none()
    }

    #[cfg(any(target_arch = "wasm32", test))]
    pub(crate) fn take_draft(&mut self, ticket: &str) -> bool {
        let Some(request) = self.pending.get_mut(ticket) else {
            return false;
        };
        if request.key != self.data.key()
            || self.editor.is_composing()
            || request.text.as_ref() != Some(&self.editor.text)
        {
            return false;
        }
        request.text = None;
        self.draft_taken = true;
        self.editor.clear();
        self.published.clear();
        self.data.can_send_files = false;
        self.data.attachments.clear();
        self.data.draft_patch = None;
        true
    }

    fn awaiting_handoff(&self) -> bool {
        self.pending
            .values()
            .any(|p| p.text.is_some() && p.key == self.data.key())
    }

    pub fn pending(&self) -> bool {
        #[cfg(not(target_arch = "wasm32"))]
        if self.outgoing.busy() {
            return true;
        }
        self.accepted_preedit.is_some() || self.awaiting_handoff()
    }
    pub fn sendable(&self) -> bool {
        #[cfg(not(target_arch = "wasm32"))]
        if self.accepts_next() {
            return true;
        }
        self.data.active.is_some()
            && self.data.can_send
            // Disabling the answered field can hand focus to the composer.
            // A second Enter must never post its unrelated draft.
            && self.waiting_answer != Some(PendingAnswer::Form)
            && (!self.data.running || self.data.can_queue)
            && !self.pending()
            && !self
                .data
                .attachments
                .iter()
                .any(|a| a.pending || a.error.is_some())
            && (self.data.can_send_files || !self.editor.text.trim().is_empty())
            && !self.editor.is_composing()
    }
    pub fn can_steer(&self) -> bool {
        self.data.running
            && self.data.can_queue
            && self.data.can_steer.unwrap_or(self.data.steer_on_enter)
    }
    pub fn enter(&mut self, tx: &mut Tx) {
        self.send(tx, self.data.steer_on_enter);
    }
    pub fn send(&mut self, tx: &mut Tx, steer: bool) {
        if !self.sendable() {
            return;
        }
        self.flush_draft();
        self.picker = None;
        self.next_ticket += 1;
        #[cfg(not(target_arch = "wasm32"))]
        if self.reserve_prompt(tx, steer) {
            return;
        }
        let ticket = format!("send-{}", self.next_ticket);
        let key = self.data.key();
        let request = Action::Send {
            key,
            text: &self.editor.text,
            ticket: &ticket,
            queue: self.data.running,
            steer: steer && self.can_steer(),
            #[cfg(not(target_arch = "wasm32"))]
            reserved: None,
            attachment_ids: self
                .data
                .attachments
                .iter()
                .map(|a| a.id.as_str())
                .collect(),
        };
        match (self.dispatch)(&request) {
            Err(message) => self.notice = Some(message),
            Ok(()) => {
                self.notice = None;
                self.pending.insert(
                    ticket,
                    Pending {
                        key: key.to_owned(),
                        text: Some(self.editor.text.clone()),
                    },
                );
                tx.scroll_to_bottom(&self.scroll_key);
            }
        }
    }

    pub fn key(&mut self, event: &KeyEvent, tx: &mut Tx) -> bool {
        if self.editor.is_composing()
            || self.search.is_composing()
            || self.find.is_composing()
            || self.menu_query.is_composing()
            || self.answer_text.is_composing()
            || self.answers.iter().any(|row| row.other.is_composing())
        {
            return false;
        }
        #[cfg(not(target_arch = "wasm32"))]
        if self.ime_return(event, tx) {
            return true;
        }
        if self.answer_key(event, tx) || self.shortcut(event, tx) {
            return true;
        }
        if event.mods.shift && matches!(event.key, Key::Command(_)) {
            return false;
        }
        if tx.focused() == Some("composer")
            && self.panel == Panel::Session
            && self.composer_key(event, tx)
        {
            return true;
        }
        let focused = tx.focused();
        if let Some(i) = focused
            .and_then(|key| key.strip_prefix("question-jump-"))
            .and_then(|n| n.parse::<usize>().ok())
            && !event.mods.alt
            && i < self.questions.len()
        {
            let last = self.questions.len() - 1;
            let to = match event.key {
                Key::Up => i.saturating_sub(1),
                Key::Down => (i + 1).min(last),
                Key::Home => 0,
                Key::End => last,
                _ => return false,
            };
            let key = format!("question-jump-{to}");
            tx.scroll_into_view_in("question-strip", &key);
            tx.focus(key, true);
            return true;
        }
        match &event.key {
            Key::Up | Key::Down if focused == Some("tool-search") => {
                self.move_query(if event.key == Key::Down { 1 } else { -1 }, tx)
            }
            Key::Enter
                if focused == Some("composer")
                    && !event.mods.shift
                    && (event.mods.ctrl
                        || event.mods.cmd
                        || (event.mods.alt && !self.data.touch)) =>
            {
                if event.mods.alt {
                    self.send(tx, false);
                } else {
                    self.enter(tx);
                }
            }
            #[cfg(not(target_arch = "wasm32"))]
            Key::Command('w') if self.data.active.is_some() => self.back(),
            Key::Command('k') => self.open_panel(Panel::Tools, tx),
            Key::Command('f') if self.data.active.is_some() => self.open_panel(Panel::Find, tx),
            Key::Command('f') => tx.focus("filter", false),
            Key::Command('n') => self.create(),
            Key::Command('b') => self.sidebar = !self.sidebar,
            Key::Escape if self.panel != Panel::Session => self.open_panel(Panel::Session, tx),
            Key::Escape if focused == Some("filter") && !self.search.text.is_empty() => {
                self.search.clear()
            }
            Key::Escape if tx.text_focused() => tx.blur(),
            #[cfg(not(target_arch = "wasm32"))]
            Key::Escape if self.data.active.is_some() => self.back(),
            Key::Up | Key::Down if event.mods.alt => {
                let down = event.key == Key::Down;
                let here = self
                    .selected
                    .and_then(|i| self.rows.iter().position(|&r| r == i));
                let index = match (down, here) {
                    (true, Some(i)) => i + 1,
                    (false, Some(i)) => i.saturating_sub(1),
                    _ => 0,
                };
                if let Some(&i) = self.rows.get(index) {
                    let key = self.data.sessions[i].key.clone();
                    self.open(&key);
                    tx.scroll_into_view_in("sessions", RailEntry::Chat(i).key(self));
                }
            }
            _ => return false,
        }
        true
    }

    pub fn folded(&self, index: usize) -> bool {
        let row = &self.data.messages[index];
        matches!(row.role, Role::Thinking | Role::Tool)
            && row.text.len() > 260
            && !self.expanded.contains(&index)
    }
}
