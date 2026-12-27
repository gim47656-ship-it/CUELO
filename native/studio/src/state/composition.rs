//! X11 can deliver the last syllable as Preedit(""), Return, Commit(text).
//! Don't let the intermediate Return submit the prefix. Only the matching IME
//! insertion may finish that keystroke, never a timer or the next typed edit.
use super::{Panel, Workspace};
use rune::{InputCause, Key, KeyEvent, TextEdit, Tx};

#[derive(Default)]
pub(super) struct Composition {
    marked: String,
    model: u64,
    revision: u64,
    selection: (usize, usize),
    cleared: Option<f64>,
    submit: bool,
}

impl Composition {
    pub(super) fn cancel(&mut self) {
        self.marked.clear();
        self.cleared = None;
        self.submit = false;
    }

    fn current(&mut self, edit: &TextEdit, now: f64) -> bool {
        if self.marked.is_empty() || edit.is_composing() {
            return false;
        }
        if edit.model_id() != self.model || now - *self.cleared.get_or_insert(now) > 0.100 {
            self.cancel();
            return false;
        }
        true
    }
}

impl Workspace {
    pub(crate) fn edit_composer(&mut self) -> &mut TextEdit {
        // Rune can process the entire sequence before poll, so capture the
        // marked range on field access, before the platform clears it.
        if let Some((text, _)) = self.editor.preedit() {
            let ime = &mut self.composition;
            if ime.marked != text {
                ime.marked.clear();
                ime.marked.push_str(text);
            }
            ime.model = self.editor.model_id();
            ime.revision = self.editor.content_revision();
            ime.selection = self.editor.range();
            ime.cleared = None;
            ime.submit = false;
        }
        &mut self.editor
    }

    pub(super) fn interrupt_submit(&mut self) {
        self.composition.submit = false;
    }

    pub(super) fn observe_ime(&mut self, tx: &Tx) {
        self.composition.current(&self.editor, tx.clock());
    }

    pub(super) fn ime_return(&mut self, event: &KeyEvent, tx: &Tx) -> bool {
        let pending = self.pending() && !self.accepts_next();
        let ime = &mut self.composition;
        if !ime.current(&self.editor, tx.clock()) {
            return false;
        }
        if event.key != Key::Enter
            || tx.focused() != Some("composer")
            || self.editor.content_revision() != ime.revision
        {
            ime.cancel();
            return false;
        }
        ime.submit = !event.mods.shift
            && !event.mods.alt
            && !self.data.touch
            && self.data.can_send
            && !pending
            && self.panel == Panel::Session
            && self.picker.is_none()
            && self.editor.range() == ime.selection;
        true
    }

    pub(crate) fn composer_changed(&mut self, tx: &mut Tx) {
        let ime = &mut self.composition;
        let submit = ime.submit
            && ime.current(&self.editor, tx.clock())
            && matches!(tx.input_cause(), Some(InputCause::ImeCommit))
            && self.panel == Panel::Session
            && self.picker.is_none()
            && self.editor.last_edit().is_some_and(|edit| {
                let (start, end) = ime.selection;
                edit.prev_rev == ime.revision
                    && edit.at as usize == start
                    && edit.removed as usize == end - start
                    && edit.inserted as usize == ime.marked.len()
                    && self.editor.text.get(start..start + ime.marked.len())
                        == Some(ime.marked.as_str())
            });
        ime.cancel();
        if submit {
            self.enter(tx);
        }
    }
}
