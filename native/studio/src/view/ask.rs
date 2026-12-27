use super::*;
use crate::wire::{Ask, Question};

pub(super) fn fields(s: &Workspace, request: &Question, ask: &Ask, p: Paint) -> El {
    let mut body = col().w_full().gap(12.);
    for (n, (item, state)) in ask.questions.iter().zip(&s.answers).enumerate() {
        let mut section = col()
            .w_full()
            .gap(6.)
            .role(if item.multi || item.options.is_empty() {
                "group"
            } else {
                "radiogroup"
            })
            .label(&item.question);
        if let Some(label) = item.header.as_deref().filter(|s| !s.is_empty()) {
            section = section.child(
                text(label.to_owned())
                    .font(CAPTION)
                    .color(p.muted)
                    .w_full()
                    .wrap(),
            );
        }
        section = section.child(
            text(item.question.clone())
                .font(BODY)
                .color(p.ink)
                .w_full()
                .wrap()
                .selectable(true),
        );
        if ask.form && item.required {
            section = section.child(line(s.tr("필수", "Required"), CAPTION, p.muted));
        }
        let mut options = col().w_full().gap(6.);
        for (i, option) in item.options.iter().enumerate() {
            let selected = state.selected.contains(&i);
            let recommended = item.recommended == Some(i);
            let detail = [option.description.as_deref(), option.preview.as_deref()];
            let mut description = col().grow(1.).min_w(0.).shrink().gap(3.).child(
                text(option.label.clone())
                    .font(LABEL)
                    .color(if option.disabled { p.muted } else { p.ink })
                    .w_full()
                    .wrap(),
            );
            if recommended {
                description =
                    description.child(line(s.tr("추천", "Recommended"), CAPTION, p.accent));
            }
            let mut label = option.label.clone();
            if recommended {
                label.push_str(s.tr(" · 추천", " · Recommended"));
            }
            for fragment in detail.into_iter().flatten().filter(|v| !v.is_empty()) {
                description = description.child(
                    text(fragment.to_owned())
                        .color(p.muted)
                        .font(LABEL)
                        .wrap()
                        .w_full(),
                );
                label.push_str(". ");
                label.push_str(fragment);
            }
            let id = request.id.clone();
            let action = hit(&format!("ask-option-{n}-{i}"), &label, p)
                .role(if item.multi { "checkbox" } else { "radio" })
                .focus_selected(selected)
                .disabled(option.disabled || s.waiting_answer.is_some())
                .min_h(40.)
                .w_full()
                .px(10.)
                .py(8.)
                .gap(9.)
                .fill(if selected {
                    p.field.mix(p.accent, 0.14)
                } else {
                    p.field
                })
                .child(
                    el().w(16.)
                        .h(16.)
                        .radius(if item.multi { 4. } else { 8. })
                        .fill(if selected { p.accent } else { p.muted })
                        .center()
                        .child(
                            el().w(if selected { 6. } else { 13. })
                                .h(if selected { 6. } else { 13. })
                                .radius(if item.multi { 2. } else { 7. })
                                .fill(if selected { p.action_ink() } else { p.field }),
                        ),
                )
                .child(description)
                .on_press(move |s: &mut Workspace| s.choose_answer(&id, n, i));
            options = options.child(action);
        }
        if !item.options.is_empty() {
            if item.select && item.options.len() > 4 {
                options = options
                    .max_h((p.height * 0.24).clamp(132., 280.))
                    .scroll(ScrollSpec {
                        stick_bottom: false,
                    });
            }
            section = section.child(options);
            if !item.other {
                body = body.child(section);
                continue;
            }
            if ask.form && !item.required && !item.multi {
                let id = request.id.clone();
                section = section.child(
                    button(
                        &format!("ask-clear-{n}"),
                        s.tr("선택 지우기", "Clear selection"),
                        p,
                    )
                    .disabled(
                        s.waiting_answer.is_some()
                            || state.selected.is_empty() && state.other.text.is_empty(),
                    )
                    .on_press(move |s: &mut Workspace| s.clear_choice(&id, n)),
                );
            }
        }
        let other = item.placeholder.as_deref().unwrap_or_else(|| {
            if ask.form && item.options.is_empty() {
                s.tr("답변 입력", "Your answer")
            } else {
                s.tr("직접 입력", "Other answer")
            }
        });
        let id = request.id.clone();
        let field = text_input(&state.other, BODY)
            .key(format!("ask-other-{n}"))
            .label(format!("{} · {other}", item.question))
            .placeholder(other, p.muted)
            .w_full()
            .px(10.)
            .py(9.)
            .fill(p.field)
            .color(p.ink)
            .radius(7.)
            .disabled(s.waiting_answer.is_some())
            .on_edit_opt(move |s: &mut Workspace| {
                if s.data.question.as_ref()?.id != id || s.waiting_answer.is_some() {
                    return None;
                }
                Some(&mut s.answers.get_mut(n)?.other)
            });
        let field = if item.multiline {
            field.min_h(88.).max_h((p.height * 0.26).clamp(88., 240.))
        } else {
            field.single_line().h(42.)
        };
        body = body.child(section.child(field));
    }
    body
}
