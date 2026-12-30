use super::{Panel, Workspace};
use crate::wire::{Action, Completion, CompletionKind as Kind};
use rune::{Key, KeyEvent, Tx};
use std::ops::Range;

/// Ranges in the editor are UTF-8. Only the host's selection APIs and the
/// callbacks that use JavaScript string indices speak UTF-16.
pub(crate) fn byte_at(text: &str, units: usize) -> Option<usize> {
    let mut remaining = units;
    for (i, ch) in text.char_indices() {
        if remaining == 0 {
            return Some(i);
        }
        remaining = remaining.checked_sub(ch.len_utf16())?;
    }
    (remaining == 0).then_some(text.len())
}

struct Token<'a> {
    kind: Kind,
    span: Range<usize>,
    query: &'a str,
    quoted: bool,
}

fn trigger(text: &str, caret: usize) -> Option<Token<'_>> {
    let before = text.get(..caret)?;
    if let Some(at) = before.rfind("@\"") {
        let query = &before[at + 2..];
        if before[..at]
            .chars()
            .next_back()
            .is_none_or(char::is_whitespace)
            && !query.contains(['"', '\n'])
        {
            let end = caret + usize::from(text[caret..].starts_with('"'));
            return Some(Token {
                kind: Kind::File,
                span: at..end,
                query,
                quoted: true,
            });
        }
    }
    let word = before.rsplit(char::is_whitespace).next()?;
    let start = caret - word.len();
    if let Some(query) = word.strip_prefix("//") {
        let suffix = &text[caret..];
        let end = caret + suffix.find(char::is_whitespace).unwrap_or(suffix.len());
        return Some(Token {
            kind: Kind::Prompt,
            span: start..end,
            query,
            quoted: false,
        });
    }
    if let Some(query) = word.strip_prefix('/')
        && caret == text.len()
        && text[..start].trim().is_empty()
    {
        return Some(Token {
            kind: Kind::Slash,
            span: 0..caret,
            query,
            quoted: false,
        });
    }
    let query = word.strip_prefix('@')?;
    (!query.contains('"')).then_some(Token {
        kind: Kind::File,
        span: start..caret,
        query,
        quoted: false,
    })
}

pub struct Picker {
    pub ticket: String,
    pub kind: Kind,
    pub selected: usize,
    pub response: Option<Completion>,
    span: Range<usize>,
    navigated: bool,
}

impl Workspace {
    pub(crate) fn dismiss_picker(&mut self) {
        if let Some(picker) = self.picker.take()
            && picker.kind == Kind::File
        {
            self.emit(|key| Action::DismissFiles {
                key,
                ticket: &picker.ticket,
            });
        }
    }

    pub(super) fn suggest(&mut self, history: bool) {
        if !self.data.can_complete
            || self.data.active.is_none()
            || self.panel != Panel::Session
            || self.editor.is_composing()
            || self.editor.anchor != self.editor.focus
        {
            self.dismiss_picker();
            return;
        }
        let text = &self.editor.text;
        let token = if history {
            Token {
                kind: Kind::History,
                query: "",
                quoted: false,
                span: 0..text.len(),
            }
        } else if let Some(token) = trigger(text, self.editor.focus) {
            token
        } else {
            self.dismiss_picker();
            return;
        };
        // A replacement request already supersedes the old query. Keep
        // the shared directory read alive across consecutive keystrokes.
        self.picker = None;
        self.next_ticket += 1;
        let ticket = format!("suggest-{}", self.next_ticket);
        let start = text[..token.span.start].encode_utf16().count();
        let action = Action::Complete {
            key: self.data.key(),
            ticket: &ticket,
            kind: token.kind,
            query: token.query,
            quoted: token.quoted,
            start,
            end: start + text[token.span.clone()].encode_utf16().count(),
        };
        match (self.dispatch)(&action) {
            Err(error) => self.notice = Some(error),
            Ok(()) => {
                self.picker = Some(Picker {
                    ticket,
                    kind: token.kind,
                    selected: 0,
                    response: None,
                    span: token.span,
                    navigated: false,
                })
            }
        }
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn move_caret(&mut self, start: usize, end: usize) -> bool {
        if !self.data.can_complete || self.editor.is_composing() {
            return false;
        }
        let Some(a) = byte_at(&self.editor.text, start) else {
            return false;
        };
        let b = if end == start {
            a
        } else if let Some(b) = byte_at(&self.editor.text, end) {
            b
        } else {
            return false;
        };
        if self.editor.range() == (a, b) {
            return false;
        }
        self.editor.set_selection(a, b);
        let open = self.picker.is_some();
        self.suggest(false);
        open || self.picker.is_some()
    }

    pub(super) fn receive_suggestions(&mut self, tx: &mut Tx) {
        if !self.data.can_complete || self.panel != Panel::Session || self.data.active.is_none() {
            self.picker = None;
        }
        let Some(reply) = self.data.completion.take() else {
            return;
        };
        let Some(picker) = self.picker.as_mut().filter(|p| p.ticket == reply.ticket) else {
            return;
        };
        let last = reply.items.len().saturating_sub(1);
        if let Some(old) = picker
            .response
            .as_ref()
            .and_then(|r| r.items.get(picker.selected))
        {
            picker.selected = reply
                .items
                .iter()
                .position(|item| item.insert == old.insert && item.command == old.command)
                .unwrap_or_else(|| {
                    picker.navigated = false;
                    0
                });
        } else if picker.kind == Kind::History {
            picker.selected = last;
        }
        if !reply.items.is_empty() {
            tx.scroll_into_view_in("suggestions", format!("suggestion-{}", picker.selected));
        }
        picker.response = Some(reply);
    }

    pub fn retry_suggestions(&mut self, tx: &mut Tx) {
        if let Some(picker) = &self.picker
            && picker.response.as_ref().is_some_and(|r| r.retry)
        {
            tx.focus("composer", false);
            self.suggest(picker.kind == Kind::History);
        }
    }

    pub fn pick_suggestion(&mut self, index: usize, tx: &mut Tx) {
        if self.editor.is_composing() || self.panel != Panel::Session || !self.data.can_complete {
            return;
        }
        let Some(picker) = self.picker.take() else {
            return;
        };
        let Some(item) = picker.response.as_ref().and_then(|r| r.items.get(index)) else {
            return;
        };
        tx.focus("composer", false);
        if let Some(command) = &item.command {
            self.emit(|key| Action::Pick {
                key,
                ticket: &picker.ticket,
                command,
            });
            return;
        }
        let Some(cursor) = item
            .cursor
            .map_or(Some(item.insert.len()), |c| byte_at(&item.insert, c))
        else {
            self.notice = Some(
                self.tr("잘못된 입력 위치입니다.", "Invalid insertion point.")
                    .into(),
            );
            return;
        };
        let start = picker.span.start;
        self.editor.set_selection(start, picker.span.end);
        self.editor.insert(&item.insert);
        self.editor.set_caret(start + cursor);
        self.flush_draft();
        // Only a directory continues a file query. Recalling text such as a
        // previous slash command must not open or submit another command.
        if picker.kind == Kind::File && item.insert[..cursor].ends_with('/') {
            self.suggest(false);
        }
    }

    pub(super) fn composer_key(&mut self, event: &KeyEvent, tx: &mut Tx) -> bool {
        if event.mods.alt || event.mods.cmd || event.mods.ctrl || event.mods.shift {
            return false;
        }
        if let Some(picker) = &mut self.picker {
            if event.key == Key::Escape {
                self.dismiss_picker();
                return true;
            }
            let items = picker.response.as_ref().map(|r| r.items.as_slice());
            let count = items.map_or(0, <[_]>::len);
            let delta = match event.key {
                Key::Down => 1,
                Key::Up => -1,
                Key::Right if picker.kind == Kind::Slash => 1,
                Key::Left if picker.kind == Kind::Slash => -1,
                _ => 0,
            };
            if delta != 0 {
                if count > 0 {
                    picker.selected = picker.selected.saturating_add_signed(delta).min(count - 1);
                    picker.navigated = true;
                    tx.scroll_into_view_in(
                        "suggestions",
                        format!("suggestion-{}", picker.selected),
                    );
                }
                return true;
            }
            if matches!(event.key, Key::Enter | Key::Tab) {
                // A late network lookup must not turn an acceptance keystroke
                // into a prompt send. Save/manage also needs explicit selection.
                let Some(items) = items else {
                    return true;
                };
                if let Some(item) = items.get(picker.selected) {
                    let n = picker.selected;
                    if item.command.is_none() || picker.navigated {
                        self.pick_suggestion(n, tx);
                    }
                    return true;
                }
                if picker.response.as_ref().is_some_and(|r| r.retry) {
                    self.retry_suggestions(tx);
                    return true;
                }
            }
        }
        if event.key == Key::Up
            && self.data.can_complete
            && !self.data.running
            && self.editor.text.trim().is_empty()
        {
            self.suggest(true);
            return true;
        }
        if event.key == Key::Escape {
            if self.data.escape_stops && self.data.can_stop() {
                if !tx.key_repeat {
                    self.stop();
                }
                return true;
            }
            if !self.data.running
                && let Some(id) = self.data.escape_tool.clone()
                && self.data.tools.iter().any(|t| {
                    t.id == id && !t.disabled && t.group.is_none() && t.search_query.is_none()
                })
            {
                if !tx.key_repeat {
                    self.activate(&id, tx);
                }
                return true;
            }
        }
        false
    }
}
