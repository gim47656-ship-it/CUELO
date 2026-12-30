use super::{Mounted, tree::Node};
use rune::{Key, KeyEvent, Mods, TextEdit, Tx, edit::Ime, states::States};
use wasm_bindgen::{JsCast, JsValue};
use web_sys::{Element, Event, HtmlInputElement, HtmlTextAreaElement, InputEvent, KeyboardEvent};

fn key(event: &KeyboardEvent) -> Option<KeyEvent> {
    if event.default_prevented() || event.is_composing() || event.key_code() == 229 {
        return None;
    }
    let mods = Mods {
        ctrl: event.ctrl_key(),
        cmd: event.ctrl_key() || event.meta_key(),
        logo: event.meta_key(),
        shift: event.shift_key(),
        alt: event.alt_key(),
    };
    let key = match event.key().as_str() {
        "Escape" => Key::Escape,
        "ArrowUp" => Key::Up,
        "ArrowDown" => Key::Down,
        "ArrowLeft" => Key::Left,
        "ArrowRight" => Key::Right,
        "Home" => Key::Home,
        "End" => Key::End,
        "Enter" => Key::Enter,
        "Tab" => Key::Tab,
        value if mods.cmd && !mods.alt => {
            let code = event.code();
            let letter = code.strip_prefix("Key").unwrap_or(value);
            if letter.len() != 1 {
                return None;
            }
            Key::Command(letter.chars().next()?.to_ascii_lowercase())
        }
        _ => return None,
    };
    Some(KeyEvent { key, mods })
}

fn field_value(target: &Element) -> Option<String> {
    if let Some(input) = target.dyn_ref::<HtmlInputElement>() {
        Some(input.value())
    } else {
        target
            .dyn_ref::<HtmlTextAreaElement>()
            .map(HtmlTextAreaElement::value)
    }
}

impl Mounted {
    fn typed(&mut self, target: &Element, event: &Event) -> bool {
        let Some(node) = self.root.control(target) else {
            return false;
        };
        let Some(access) = &node.action.edit else {
            return false;
        };
        let Some(value) = field_value(target) else {
            return false;
        };
        let multiline = if node.key == "composer" {
            self.state.data.touch
        } else {
            target.is_instance_of::<HtmlTextAreaElement>()
        };
        let composer = node.key == "composer" && self.state.data.can_complete;
        let Some(edit) = access(States::one(&mut self.state)) else {
            return false;
        };
        // The field owns the live preedit range, selection and undo stack.
        // Never echo its provisional value back into the field or the ledger.
        if event.type_() == "compositionstart"
            || event
                .dyn_ref::<InputEvent>()
                .is_some_and(InputEvent::is_composing)
        {
            edit.ime(&Ime::Preedit(value, None, vec![]));
            return false;
        }
        if edit.text == value && !edit.is_composing() {
            return false;
        }
        *edit = TextEdit::new(value).with_return_inserts_newline(multiline);
        if composer && let Some(field) = target.dyn_ref::<HtmlTextAreaElement>() {
            if let Some(start) = field
                .selection_start()
                .ok()
                .flatten()
                .and_then(|n| crate::state::byte_at(&edit.text, n as usize))
            {
                edit.set_caret(start);
            }
        }
        true
    }

    fn keyboard(
        &mut self,
        target: &Element,
        event: &KeyboardEvent,
        tx: &mut Tx,
    ) -> Result<bool, JsValue> {
        let Some(input) = key(event) else {
            return Ok(false);
        };
        if input.key == Key::Enter
            && !input.mods.shift
            && target.get_attribute("data-ru").is_some_and(|key| {
                key == "composer" || key == "answer-input" || key.starts_with("ask-other-")
            })
            && self
                .last_commit
                .is_some_and(|time| (0.0..100.0).contains(&(event.time_stamp() - time)))
        {
            return Ok(true);
        }
        if !self.root.dom.contains(Some(target)) {
            if !matches!(target.tag_name().as_str(), "BODY" | "HTML")
                || !self.host.is_connected()
                || self
                    .doc
                    .query_selector("dialog[open], [aria-modal=true]")?
                    .is_some()
                || !(input.mods.cmd || input.mods.alt || input.key == Key::Escape)
            {
                return Ok(false);
            }
        }
        let focused = self.root.control(target);
        tx.focused = focused.map(|n| n.key.as_str().into());
        tx.text_focused = focused.is_some_and(|n| n.action.edit.is_some());
        tx.mods = input.mods;
        tx.by_keys = true;
        tx.key_repeat = event.repeat();
        if self.state.key(&input, tx) {
            return Ok(true);
        }
        if input.key != Key::Enter || input.mods.shift {
            return Ok(false);
        }
        if let Some(url) = target.get_attribute("data-link") {
            self.state.link(&url);
            return Ok(true);
        }
        let Some(Node { action, key, .. }) = focused else {
            return Ok(false);
        };
        if key == "composer" && self.state.data.touch {
            return Ok(false);
        }
        if let Some(submit) = &action.submit {
            submit(States::one(&mut self.state), tx);
            return Ok(true);
        }
        Ok(false)
    }

    pub(super) fn handle(&mut self, event: Event) -> Result<(), JsValue> {
        let mut tx = Tx::default();
        let kind = event.type_();
        if matches!(kind.as_str(), "focus" | "blur") {
            if kind == "blur" {
                self.state.flush_draft();
            }
            self.state.focused(kind == "focus");
            return Ok(());
        }
        let Some(target) = event
            .target()
            .and_then(|target| target.dyn_into::<Element>().ok())
        else {
            return Ok(());
        };
        if kind != "keydown" && !self.root.dom.contains(Some(&target)) {
            return Ok(());
        }
        match kind.as_str() {
            "selectionchange" => {
                let Some(field) = target.dyn_ref::<HtmlTextAreaElement>() else {
                    return Ok(());
                };
                if !self.state.data.can_complete
                    || target.get_attribute("data-ru").as_deref() != Some("composer")
                    || !self.doc.active_element().is_some_and(|e| e == target)
                {
                    return Ok(());
                }
                let (Some(a), Some(b)) = (field.selection_start()?, field.selection_end()?) else {
                    return Ok(());
                };
                if !self.state.move_caret(a as usize, b as usize) {
                    return Ok(());
                }
            }
            "input" | "compositionstart" | "compositionend" => {
                if kind == "compositionend" {
                    self.last_commit = Some(event.time_stamp());
                }
                if !self.typed(&target, &event) {
                    return Ok(());
                }
                // The OS has already painted the edit. When it doesn't change
                // controls or geometry, commit the draft without remeasuring
                // every visible message. IME patches, pickers and shell hints
                // must still take the normal transaction path.
                if let Some((height, sendable)) = self.editor_view
                    && target.get_attribute("data-ru").as_deref() == Some("composer")
                    && self.state.picker.is_none()
                    && self.state.accepted_preedit.is_none()
                    && self.state.data.draft_patch.is_none()
                    && self.state.notice.is_none()
                    && !(self.state.data.can_complete
                        && self.state.editor.text.trim_start().starts_with('!'))
                    && self.state.sendable() == sendable
                    && target.client_height() == height
                {
                    self.state.poll(0., &mut tx);
                    if self.state.picker.is_none()
                        && self.state.notice.is_none()
                        && tx.cold().is_none()
                    {
                        return Ok(());
                    }
                    return self.project(&tx);
                }
            }
            "keydown" => {
                if !self.keyboard(&target, event.unchecked_ref(), &mut tx)? {
                    return Ok(());
                }
                event.prevent_default();
                event.stop_propagation();
            }
            "click" => {
                if self.state.picker.is_some()
                    && target
                        .closest("[data-ru=completion],[data-ru=composer]")?
                        .is_none()
                {
                    self.state.dismiss_picker();
                    if target.closest("button[data-ru],a[data-link]")?.is_none() {
                        return self.render(tx);
                    }
                }
                let Some(hit) = target.closest("button[data-ru],a[data-link]")? else {
                    return Ok(());
                };
                if let Some(url) = hit.get_attribute("data-link") {
                    self.state.link(&url);
                } else if let Some(press) = self
                    .root
                    .control(&hit)
                    .and_then(|node| node.action.press.as_ref())
                {
                    press(States::one(&mut self.state), &mut tx);
                } else {
                    return Ok(());
                }
            }
            "scroll" => {
                if let Some(scope) = target.get_attribute("data-ru") {
                    self.scroll(&scope)?;
                }
                return Ok(());
            }
            _ => return Ok(()),
        }
        self.render(tx)
    }
}
