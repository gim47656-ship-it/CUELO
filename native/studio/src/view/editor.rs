use super::*;
use crate::wire::Question;

fn question(s: &Workspace, q: &Question, p: Paint) -> El {
    let revision = s.question_revision;
    let mut prompt = col()
        .key(format!("request-{}", s.field_revision))
        .w_full()
        .gap(5.)
        .padding(12.)
        .fill(p.raised)
        .radius(8.)
        .child(
            text(q.title.clone())
                .font(LABEL)
                .color(p.ink)
                .w_full()
                .wrap(),
        );
    if !q.text.is_empty() {
        prompt = prompt.child(
            text(q.text.clone())
                .font(BODY)
                .color(p.ink)
                .w_full()
                .wrap()
                .selectable(true),
        );
    }
    if let Some(ask) = &q.ask {
        prompt = prompt.child(ask::fields(s, q, ask, p));
    } else if let Some(input) = &q.input {
        let field = text_input(&s.answer_text, BODY)
            .key("answer-input")
            .label(if input.placeholder.is_empty() {
                &q.title
            } else {
                &input.placeholder
            })
            .placeholder(&input.placeholder, p.muted)
            .w_full()
            .px(10.)
            .py(9.)
            .fill(p.field)
            .color(p.ink)
            .radius(7.)
            .disabled(s.waiting_answer.is_some())
            .on_edit(|s: &mut Workspace| &mut s.answer_text);
        prompt = prompt.child(if input.multiline {
            field.min_h(88.).max_h((p.height * 0.26).clamp(88., 240.))
        } else {
            field.single_line().h(42.)
        });
    }
    // A click cannot cross an update that changes the meaning of an action.
    // Keep the independently keyed editor in place across wording changes.
    let mut buttons = col().key(format!("actions-{revision}")).w_full().gap(5.);
    for (i, choice) in q.choices.iter().enumerate() {
        let id = q.id.clone();
        let option = choice.id.clone();
        let answer = hit(&format!("answer-{i}"), &choice.label, p)
            .fill(p.field)
            .w_full()
            .px(11.)
            .py(10.)
            .disabled(s.waiting_answer.is_some())
            .child(
                text(choice.label.clone())
                    .font(LABEL)
                    .color(p.ink)
                    .w_full()
                    .wrap(),
            )
            .on_press(move |s: &mut Workspace| {
                if s.question_revision == revision {
                    s.answer(&id, &option);
                }
            });
        buttons = buttons.child(answer);
    }
    if q.input.is_some() || q.ask.is_some() {
        let id = q.id.clone();
        let (submit, choice) = if let Some(input) = &q.input {
            (input.submit.as_str(), "input")
        } else {
            (s.tr("답변 제출", "Submit answers"), "submit")
        };
        buttons = buttons.child(
            primary("submit-answer", submit, p)
                .w_full()
                .min_h(40.)
                .disabled(!s.answer_ready(q))
                .on_press(move |s: &mut Workspace| {
                    if s.question_revision == revision {
                        s.answer(&id, choice);
                    }
                }),
        );
    }
    prompt = prompt.child(buttons);
    if s.waiting_answer.is_some() {
        prompt = prompt.child(line(
            s.tr("응답을 보내는 중…", "Sending reply…"),
            CAPTION,
            p.muted,
        ));
    }
    col()
        .key("question")
        .role(if q.escape_cancels { "dialog" } else { "region" })
        .label(&q.title)
        .w_full()
        .max_h(
            (p.height
                * if q.ask.is_some() || q.escape_cancels {
                    0.5
                } else {
                    0.35
                })
            .max(80.),
        )
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(prompt)
}

fn attachments(s: &Workspace, p: Paint) -> El {
    let mut rows = col().w_full().gap(3.);
    for (i, file) in s.data.attachments.iter().enumerate() {
        let mut labels = col()
            .gap(2.)
            .grow(1.)
            .shrink()
            .min_w(0.)
            .child(line(&file.label, LABEL, p.ink).w_full().help(&file.label));
        let hint = if file.pending {
            Some(s.tr("첨부 중…", "Attaching…"))
        } else {
            file.hint.as_deref()
        };
        if let Some(message) = file.error.as_deref().or(hint) {
            labels = labels.child(
                line(
                    message,
                    CAPTION,
                    if file.error.is_some() {
                        p.alert
                    } else {
                        p.muted
                    },
                )
                .w_full()
                .help(message),
            );
        }
        let mut item = row()
            .w_full()
            .gap(6.)
            .center_y()
            .fill(p.field)
            .radius(8.)
            .px(10.)
            .py(5.)
            .child(labels);
        if file.removable {
            let id = file.id.clone();
            item = item.child(
                button(&format!("remove-attachment-{i}"), s.tr("제거", "Remove"), p)
                    .label(format!(
                        "{}: {}",
                        s.tr("첨부 제거", "Remove attachment"),
                        file.label
                    ))
                    .disabled(s.pending())
                    .on_press(move |s: &mut Workspace| s.remove_attachment(&id)),
            );
        }
        rows = rows.child(item);
    }
    col()
        .key("attachments")
        .role("region")
        .label(s.tr("첨부 파일", "Attachments"))
        .w_full()
        .max_h((p.height * 0.17).clamp(52., 132.))
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(rows)
}

#[cfg(not(target_arch = "wasm32"))]
fn undelivered(s: &Workspace, p: Paint) -> Option<El> {
    let mut rows = s.recoverable().peekable();
    rows.peek()?;
    let mut group = col().key("outbox").w_full().gap(4.);
    for (index, item) in rows.enumerate() {
        let ticket = item.ticket.clone();
        let name = s.tr("입력창으로", "Restore");
        let message = format!("{}: {}", s.tr("전송 미확인", "Unconfirmed"), item.text);
        group = group.child(
            row()
                .w_full()
                .gap(8.)
                .center_y()
                .child(line(&message, CAPTION, p.ink).grow(1.).help(&item.text))
                .child(
                    button(&format!("recall-{index}"), name, p)
                        .disabled(
                            s.pending() || s.editor.is_composing() || !s.editor.text.is_empty(),
                        )
                        .on_press(move |s: &mut Workspace, tx: &mut Tx| s.recall(&ticket, tx)),
                ),
        );
    }
    Some(group.max_h(90.).scroll(ScrollSpec {
        stick_bottom: false,
    }))
}

pub(super) fn composer(s: &Workspace, p: Paint, pad: f32) -> El {
    let mut area = col()
        .key("compose")
        .w_full()
        .px(pad)
        .pb(if p.compact { 9. } else { 19. })
        .gap(7.);
    if let Some(q) = &s.data.question {
        area = area.child(question(s, q, p));
    }
    #[cfg(not(target_arch = "wasm32"))]
    if let Some(saved) = undelivered(s, p) {
        area = area.child(saved);
    }
    if !s.data.queued.is_empty() {
        let mut queue = col().w_full().gap(3.);
        for (i, content) in s.data.queued.iter().enumerate() {
            queue = queue.child(
                line(
                    &format!("{} {}: {content}", s.tr("대기", "Queued"), i + 1),
                    CAPTION,
                    p.muted,
                )
                .w_full()
                .help(content),
            );
        }
        area = area.child(
            col()
                .key("queued")
                .w_full()
                .max_h(56.)
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(queue),
        );
    }
    if !s.data.attachments.is_empty() {
        area = area.child(attachments(s, p));
    }
    if let Some(results) = choices::suggestions(s, p) {
        area = area.child(results);
    } else if s.data.can_complete
        && !s.data.can_send_files
        && s.editor.text.trim_start().starts_with('!')
    {
        let hint = if s.editor.text.trim_start().starts_with("!!") {
            s.tr(
                "셸 · 결과를 모델에 보내지 않음",
                "Shell · output kept local",
            )
        } else {
            s.tr(
                "셸 · 결과를 모델에 보냄",
                "Shell · output shared with model",
            )
        };
        area = area.child(line(hint, CAPTION, p.muted));
    }
    let hint = s
        .data
        .placeholder
        .as_deref()
        .filter(|x| !x.is_empty())
        .unwrap_or_else(|| s.tr("메시지 입력", "Write a message"));
    let editor = text_input(&s.editor, BODY)
        .key("composer")
        .label(hint)
        .grow(1.)
        .shrink()
        .min_w(0.)
        .color(p.ink)
        .placeholder(hint, p.muted)
        .caret(p.accent, p.accent.alpha(0.30))
        .min_h(35.)
        .max_h((p.height * 0.27).clamp(40., 194.))
        .px(6.)
        .py(5.)
        .indent_with_tab(false)
        .on_submit(Workspace::enter);
    #[cfg(not(target_arch = "wasm32"))]
    let editor = editor
        .on_edit(Workspace::edit_composer)
        .on_input_change(Workspace::composer_changed);
    #[cfg(target_arch = "wasm32")]
    let editor = editor.on_edit(|s: &mut Workspace| &mut s.editor);
    let stack = p.compact || p.width < 940.;
    let tools = tool_strip(
        row().gap(3.).center_y().min_w(0.).shrink(),
        s,
        p,
        Place::Composer,
        if stack { 2 } else { 3 },
    );
    let mut input = row().w_full().gap(4.).center_y();
    if p.height >= 410.
        && let Some(avatar) = details::portrait(s, p)
    {
        input = input.child(avatar);
    }
    let mut surface = col()
        .w_full()
        .padding(9.)
        .gap(5.)
        .radius(13.)
        .fill(p.field)
        .child(input.child(editor));
    let mut actions = row().w_full().gap(3.).center_y();
    let model = s.data.model.as_deref().filter(|m| !m.is_empty());
    if stack {
        if let Some(name) = model {
            surface = surface.child(line(name, CAPTION, p.muted).px(6.).w_full().help(name));
        }
        if s.data.running && p.height >= 460. {
            surface = surface.child(tools);
        } else if !s.data.running {
            actions = actions.child(tools);
        }
    } else {
        actions = actions.child(tools);
        if let Some(name) = model {
            actions = actions.child(line(name, CAPTION, p.muted).help(name));
        }
    }
    actions = actions.child(el().grow(1.));
    if s.data.can_stop() {
        actions = actions.child(
            button("stop", s.tr("중지", "Stop"), p)
                .fill(p.raised)
                .on_press(|s: &mut Workspace| s.stop()),
        );
    }
    if s.can_steer() {
        actions = actions.child(
            button("steer", s.tr("바로 전달", "Steer"), p)
                .disabled(!s.sendable())
                .on_press(|s: &mut Workspace, tx: &mut Tx| s.send(tx, true)),
        );
    }
    if !s.data.running || s.data.can_queue {
        let allowed = s.sendable();
        let label = if s.pending() && !allowed {
            s.tr("전송 중", "Sending")
        } else if s.data.running || s.pending() {
            s.tr("다음 요청", "Queue")
        } else {
            s.tr("전송", "Send")
        };
        let send = if allowed {
            primary("send", label, p)
        } else {
            button("send", label, p).fill(p.raised).opacity(0.65)
        };
        actions = actions.child(
            send.disabled(!allowed)
                .on_press(|s: &mut Workspace, tx: &mut Tx| s.send(tx, false)),
        );
    }
    area.child(surface.child(actions))
}
