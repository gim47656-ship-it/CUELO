//! Answers belong to one request, not to its chat draft. The host rechecks
//! these ordinals against the live SDK request before serializing any labels.
use super::*;
use crate::wire::{AnswerItem, Ask, Question};

pub struct AnswerState {
    pub selected: Vec<usize>,
    pub other: TextEdit,
    last_edit: String,
}

impl AnswerState {
    pub(super) fn new(ask: Option<&Ask>) -> Vec<Self> {
        let Some(ask) = ask else { return Vec::new() };
        ask.questions
            .iter()
            .map(|field| {
                let mut selected = Vec::new();
                if let Some(indices) = &field.initial {
                    for &i in indices {
                        if i < field.options.len() && !selected.contains(&i) {
                            selected.push(i);
                            if !field.multi {
                                break;
                            }
                        }
                    }
                } else if let Some(i) = field.recommended
                    && field.options.get(i).is_some_and(|option| !option.disabled)
                {
                    selected.push(i);
                }
                let text = field.prefill.as_deref().unwrap_or_default();
                Self {
                    selected,
                    other: TextEdit::new(text).with_return_inserts_newline(field.multiline),
                    last_edit: text.to_owned(),
                }
            })
            .collect()
    }
}

pub(super) fn input_for(request: Option<&Question>) -> TextEdit {
    let input = request.and_then(|q| q.input.as_ref());
    TextEdit::new(input.and_then(|v| v.prefill.as_deref()).unwrap_or_default())
        .with_return_inserts_newline(input.is_some_and(|v| v.multiline))
}

// Timed forms autosave the same ordered fields sent on submit. Text fields
// preserve whitespace and explicit empty values; "Other" is a trimmed choice.
fn snapshot<'a>(ask: &'a Ask, answers: &'a [AnswerState]) -> Vec<AnswerItem<'a>> {
    ask.questions
        .iter()
        .zip(answers)
        .map(|(field, row)| {
            let custom = if ask.form && field.options.is_empty() {
                Some(row.other.text.as_str())
            } else {
                let text = row.other.text.trim();
                (field.other && !text.is_empty()).then_some(text)
            };
            AnswerItem {
                id: &field.id,
                selected: &row.selected,
                custom,
            }
        })
        .collect()
}

impl Workspace {
    pub(super) fn replace_request(&mut self, next: Option<&Question>, switched: bool, tx: &mut Tx) {
        if !switched && self.data.question.as_ref() == next {
            return;
        }
        self.question_revision += 1;
        // Title, explanation and action updates retire old buttons, not
        // input fields or the answers already supplied to this request.
        if !switched
            && let (Some(current), Some(updated)) = (self.data.question.as_ref(), next)
            && current.id == updated.id
            && current.input == updated.input
            && current.ask == updated.ask
        {
            // A subsequent step may reuse a request ID. Only new action
            // identities unlock it, not relabels while delivery is pending.
            if self.waiting_answer == Some(PendingAnswer::Choice)
                && current
                    .choices
                    .iter()
                    .map(|c| &c.id)
                    .ne(updated.choices.iter().map(|c| &c.id))
            {
                self.waiting_answer = None;
            }
            return;
        }
        self.field_revision = self.question_revision;
        self.answers = AnswerState::new(next.and_then(|q| q.ask.as_ref()));
        self.answer_text = input_for(next);
        self.waiting_answer = None;
        if next.is_some() {
            // An unsolicited request must not turn a keystroke in the
            // composer into consent. Tab or a pointer enters the controls.
            tx.scroll_to_instant("question", 0., 0.);
        }
    }

    fn activity(&mut self) {
        let Some(q) = self.data.question.as_ref() else {
            return;
        };
        let Some(ask) = q.ask.as_ref().filter(|ask| ask.timed) else {
            return;
        };
        if self.waiting_answer.is_some() {
            return;
        }
        let action = Action::Answer {
            key: self.data.key(),
            id: &q.id,
            choice: "activity",
            text: None,
            answers: ask.form.then(|| snapshot(ask, &self.answers)),
        };
        if let Err(error) = (self.dispatch)(&action) {
            self.notice = Some(error);
        }
    }

    pub(super) fn poll_answers(&mut self) -> bool {
        let Some(ask) = self.data.question.as_ref().and_then(|q| q.ask.as_ref()) else {
            return false;
        };
        let mut changed = false;
        for (answer, field) in self.answers.iter_mut().zip(&ask.questions) {
            if answer.other.is_composing() || answer.other.text == answer.last_edit {
                continue;
            }
            answer.last_edit.clone_from(&answer.other.text);
            if !field.multi && !answer.other.text.trim().is_empty() {
                answer.selected.clear();
            }
            changed = true;
        }
        if changed {
            self.activity();
        }
        changed
    }

    pub fn choose_answer(&mut self, id: &str, field: usize, option: usize) {
        if self.waiting_answer.is_some() {
            return;
        }
        let Some(ask) = self
            .data
            .question
            .as_ref()
            .filter(|q| q.id == id)
            .and_then(|q| q.ask.as_ref())
        else {
            return;
        };
        let Some(question) = ask.questions.get(field) else {
            return;
        };
        let Some(answer) = self.answers.get_mut(field) else {
            return;
        };
        if question.options.get(option).is_none_or(|o| o.disabled) || answer.other.is_composing() {
            return;
        }
        if !question.multi {
            answer.selected.clear();
            answer.selected.push(option);
            answer.other.clear();
            answer.last_edit.clear();
        } else if let Some(position) = answer.selected.iter().position(|v| *v == option) {
            answer.selected.remove(position);
        } else {
            answer.selected.push(option);
            if ask.form {
                answer.selected.sort_unstable();
            }
        }
        self.activity();
    }

    pub fn clear_choice(&mut self, id: &str, field: usize) {
        let Some(ask) = self
            .data
            .question
            .as_ref()
            .filter(|q| q.id == id)
            .and_then(|q| q.ask.as_ref())
        else {
            return;
        };
        if self.waiting_answer.is_some()
            || !ask.form
            || !ask
                .questions
                .get(field)
                .is_some_and(|q| !q.required && !q.multi && q.other && !q.options.is_empty())
        {
            return;
        }
        if let Some(row) = self.answers.get_mut(field)
            && !row.other.is_composing()
        {
            row.selected.clear();
            row.other.clear();
            row.last_edit.clear();
            self.activity();
        }
    }

    pub fn answer_ready(&self, request: &Question) -> bool {
        if self.waiting_answer.is_some() || self.answer_text.is_composing() {
            return false;
        }
        if let Some(ask) = &request.ask {
            return !ask.questions.is_empty()
                && ask.questions.len() == self.answers.len()
                && self.answers.iter().zip(&ask.questions).all(|(row, field)| {
                    !row.other.is_composing()
                        && (!field.required
                            || row
                                .selected
                                .iter()
                                .any(|&i| field.options.get(i).is_some_and(|o| !o.disabled))
                            || ((field.other || field.options.is_empty())
                                && !row.other.text.trim().is_empty()))
                });
        }
        request
            .input
            .as_ref()
            .is_some_and(|v| v.allow_empty || !self.answer_text.text.trim().is_empty())
    }

    pub fn answer(&mut self, id: &str, choice: &str) {
        if self.waiting_answer.is_some()
            || self.answer_text.is_composing()
            || self.answers.iter().any(|a| a.other.is_composing())
        {
            return;
        }
        self.flush_draft();
        let Some(q) = self.data.question.as_ref().filter(|q| q.id == id) else {
            return;
        };
        let input = choice == "input" && q.input.is_some();
        let ask = q.ask.as_ref().filter(|_| choice == "submit");
        let pending = if ask.is_some() || input {
            if !self.answer_ready(q) {
                return;
            }
            Some(PendingAnswer::Form)
        } else {
            let Some(button) = q.choices.iter().find(|c| c.id == choice) else {
                return;
            };
            (!button.local).then_some(PendingAnswer::Choice)
        };
        let answers = ask.map(|ask| snapshot(ask, &self.answers));
        let reply = Action::Answer {
            key: self.data.key(),
            id,
            choice,
            text: input.then_some(self.answer_text.text.as_str()),
            answers,
        };
        match (self.dispatch)(&reply) {
            Ok(()) => self.waiting_answer = pending,
            Err(error) => self.notice = Some(error),
        }
    }

    pub(super) fn answer_key(&mut self, event: &KeyEvent, tx: &mut Tx) -> bool {
        let Some(focused) = tx.focused().filter(|key| {
            key.starts_with("ask-") || key.starts_with("answer-") || *key == "submit-answer"
        }) else {
            return false;
        };
        let Some(request) = self.data.question.as_ref() else {
            return false;
        };
        let command = event.mods.cmd || event.mods.ctrl;
        if let Some((n, i)) = focused
            .strip_prefix("ask-option-")
            .and_then(|v| v.split_once('-'))
            && !command
            && !event.mods.alt
            && !event.mods.shift
            && let (Ok(field), Ok(current)) = (n.parse::<usize>(), i.parse::<usize>())
            && let Some(item) = request.ask.as_ref().and_then(|a| a.questions.get(field))
            && current < item.options.len()
            && matches!(
                event.key,
                Key::Up | Key::Left | Key::Down | Key::Right | Key::Home | Key::End
            )
        {
            let count = item.options.len();
            let backwards = matches!(event.key, Key::Left | Key::Up | Key::End);
            let start = match event.key {
                Key::Home => count - 1,
                Key::End => 0,
                _ => current,
            };
            if let Some(i) = (1..=count)
                .map(|step| (start + if backwards { count - step } else { step }) % count)
                .find(|&i| !item.options[i].disabled)
            {
                let target = format!("ask-option-{field}-{i}");
                tx.scroll_into_view(&target);
                tx.focus(target, true);
                if !item.multi {
                    self.choose_answer(&request.id.clone(), field, i);
                }
            }
            return true;
        }
        let choice = match event.key {
            Key::Escape
                if request.escape_cancels && request.choices.iter().any(|c| c.id == "cancel") =>
            {
                "cancel"
            }
            Key::Enter if focused.starts_with("ask-other-") && command => "submit",
            Key::Enter
                if focused == "answer-input"
                    && request
                        .input
                        .as_ref()
                        .is_some_and(|v| v.enter_submits && (!v.multiline || command)) =>
            {
                "input"
            }
            _ => return false,
        };
        let id = request.id.clone();
        self.answer(&id, choice);
        true
    }
}
