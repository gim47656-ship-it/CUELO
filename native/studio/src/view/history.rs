use super::*;
use crate::wire::Role;
#[cfg(not(target_arch = "wasm32"))]
use rune_kit_core::{Markdown, MarkdownStyle};
use std::borrow::Cow;

pub(super) fn find(s: &Workspace, p: Paint) -> El {
    let label = s.tr("현재 대화에서 찾기", "Find in conversation");
    let position = if s.matches.is_empty() {
        0
    } else {
        s.current + 1
    };
    let field = text_input(&s.find, LABEL)
        .key("find-text")
        .label(label)
        .placeholder(label, p.muted)
        .single_line()
        .grow(1.)
        .min_w(0.)
        .shrink()
        .h(37.)
        .py(9.)
        .px(9.)
        .color(p.ink)
        .fill(p.canvas)
        .radius(6.)
        .on_edit(|s: &mut Workspace| &mut s.find)
        .on_submit(|s: &mut Workspace, tx: &mut Tx| s.step_match(1, tx));
    let mut bar = row()
        .key("find-bar")
        .w_full()
        .center_y()
        .px(9.)
        .py(5.)
        .gap(3.)
        .fill(p.field)
        .child(field)
        .child(line(
            &format!("{position}/{}", s.matches.len()),
            CAPTION,
            p.muted,
        ));
    for (id, name, offset) in [
        ("prev", s.tr("이전", "Prev"), -1),
        ("next", s.tr("다음", "Next"), 1),
    ] {
        bar = bar.child(
            button(id, name, p)
                .disabled(s.matches.is_empty())
                .on_press(move |s: &mut Workspace, tx: &mut Tx| s.step_match(offset, tx)),
        );
    }
    bar.child(
        button("find-done", s.tr("닫기", "Close"), p)
            .on_press(|s: &mut Workspace, tx: &mut Tx| s.open_panel(Panel::Find, tx)),
    )
}

pub(super) fn markdown(source: &str, p: Paint, foreground: Color, live: bool, links: bool) -> El {
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (p, live);
        text(source.to_owned())
            .key(if links {
                "markdown"
            } else {
                "preview-markdown"
            })
            .font(BODY)
            .color(foreground)
            .wrap()
            .selectable(true)
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = foreground;
        let mut doc = Markdown::new(crate::tildes::escape(source))
            .key(if links { "message" } else { "preview-markdown" })
            .streaming(live)
            .streaming_motion(false)
            .selectable(true)
            .scroll_wide(links)
            .wrap_anywhere(true)
            .link_menu(false);
        if links {
            doc = doc.on_link(|s: &mut Workspace, url| s.link(url));
        }
        doc.render(&MarkdownStyle::neutral(p.dark))
    }
}

fn turn(s: &Workspace, i: usize, p: Paint) -> El {
    let msg = &s.data.messages[i];
    let role = msg
        .label
        .as_deref()
        .filter(|title| !title.is_empty())
        .unwrap_or_else(|| match msg.role {
            Role::User => s.tr("나", "You"),
            Role::Assistant => s.tr("에이전트", "Assistant"),
            Role::Tool => s.tr("도구", "Tool"),
            Role::Thinking => s.tr("생각", "Thinking"),
            Role::System => s.tr("알림", "Notice"),
            Role::Error => s.tr("오류", "Error"),
        });
    let user = msg.role == Role::User;
    let foreground = match msg.role {
        Role::Error => p.alert,
        Role::Thinking | Role::Tool | Role::System => p.muted,
        _ => p.ink,
    };
    let mut meta = row().w_full().gap(8.).center_y().child(line(
        role,
        LABEL,
        if user { p.accent } else { foreground },
    ));
    if let Some(time) = &msg.time {
        meta = meta.child(line(time, CAPTION, p.muted));
    }
    if msg.live {
        meta = meta.child(line(s.tr("응답 중", "Streaming"), CAPTION, p.muted));
    }
    meta = meta.child(el().grow(1.));
    if let Some(id) = &msg.detail {
        let id = id.clone();
        meta = meta.child(
            button("detail", s.tr("자세히", "Details"), p)
                .h(28.)
                .on_press(move |s: &mut Workspace| s.detail(&id)),
        );
    }
    let copy = if s.copied == Some(i) {
        s.tr("복사됨", "Copied")
    } else {
        s.tr("복사", "Copy")
    };
    meta = meta.child(button("copy", copy, p).h(28.).on_press(
        move |s: &mut Workspace, tx: &mut Tx| {
            if let Some(msg) = s.data.messages.get(i) {
                tx.copy(msg.text.clone());
                s.copied = Some(i);
            }
        },
    ));
    let highlighted = s.panel == Panel::Find && s.matches.get(s.current) == Some(&i);
    let mut body = col()
        .w_full()
        .gap(6.)
        .px(14.)
        .py(11.)
        .radius(9.)
        .fill(if highlighted {
            p.accent.alpha(0.16)
        } else if user {
            p.field
        } else {
            Color::TRANSPARENT
        })
        .child(meta);
    if s.folded(i) {
        let excerpt = msg
            .fold_preview
            .as_deref()
            .unwrap_or_else(|| msg.text.lines().find(|l| !l.is_empty()).unwrap_or(""));
        body = body.child(line(excerpt, CAPTION, foreground).w_full());
    } else if msg.role == Role::Assistant
        && msg.text.contains(['\n', '*', '[', '_', '~', '`', '#', '>'])
    {
        body = body.child(markdown(&msg.text, p, foreground, msg.live, true).w_full());
    } else if !msg.text.is_empty() {
        let font = if msg.role == Role::Tool && msg.text.is_ascii() {
            TextStyle::new(13., 450.).mono().lh(19.)
        } else {
            BODY
        };
        body = body.child(
            text(msg.text.clone())
                .key("message")
                .font(font)
                .color(foreground)
                .w_full()
                .wrap()
                .selectable(true),
        );
    }
    if msg.foldable() {
        let label = if s.folded(i) {
            s.tr("펼치기", "Expand")
        } else {
            s.tr("접기", "Collapse")
        };
        body = body.child(
            button("toggle", label, p).on_press(move |s: &mut Workspace| {
                if !s.expanded.remove(&i) {
                    s.expanded.insert(i);
                }
            }),
        );
    }
    col()
        .key(s.timeline[i].clone())
        .w_full()
        .pb(11.)
        .child(body)
}

pub(super) fn timeline(s: &Workspace, p: Paint, pad: f32) -> El {
    let mut scroll = col()
        .key(s.scroll_key.clone())
        .role("log")
        .label(s.tr("대화 내용", "Conversation"))
        .w_full()
        .grow(1.)
        .min_h(0.)
        .scroll(ScrollSpec { stick_bottom: true })
        .on_scroll_tail_gap_if(68., |s: &mut Workspace, gap| {
            let changed = s.tail == gap;
            s.tail = !gap;
            changed
        });
    if s.data.messages.is_empty() {
        let label = if s.data.loading {
            s.tr("대화를 불러오는 중…", "Loading conversation…")
        } else if s.data.running {
            s.tr("응답을 기다리는 중…", "Waiting for a reply…")
        } else {
            s.tr("새 대화", "New conversation")
        };
        scroll = scroll.child(
            col()
                .w_full()
                .px(pad)
                .py(24.)
                .child(line(label, HEADING, p.muted)),
        );
    } else {
        let history = col()
            .key("turns")
            .w_full()
            .px(pad)
            .py(10.)
            .growth(rune::GrowthSpec::default())
            .virtual_rows(
                s.timeline.len(),
                106.,
                |s: &Workspace, i| Cow::Borrowed(&s.timeline[i]),
                move |s: &Workspace, i| turn(s, i, p),
            )
            .on_visible_rows(Workspace::reading_at);
        scroll = scroll.child(history);
    }
    if s.questions.len() < 2 {
        return scroll;
    }
    let width = if p.compact { 36. } else { 30. };
    let step = if p.compact { 40. } else { 24. };
    let key = |i| format!("question-jump-{i}");
    let ticks = col()
        .key("question-rows")
        .w_full()
        .focus_group()
        .growth(rune::GrowthSpec::default())
        .virtual_rows(
            s.questions.len(),
            step,
            move |_: &Workspace, n| Cow::Owned(key(n)),
            move |s: &Workspace, n| {
                let item = &s.data.messages[s.questions[n]];
                let excerpt: String = item
                    .question_preview
                    .as_deref()
                    .unwrap_or(&item.text)
                    .chars()
                    .take(140)
                    .collect();
                let label = format!("{}/{} {}", n + 1, s.questions.len(), excerpt);
                let active = s.reading == Some(n);
                hit(&key(n), &label, p)
                    .w_full()
                    .h(step)
                    .min_h(step)
                    .center()
                    .help(&excerpt)
                    .focus_selected(active)
                    .child(
                        el().size(if active { 16. } else { 9. }, if active { 3. } else { 2. })
                            .radius(1.5)
                            .fill(if active { p.accent } else { p.muted.alpha(0.6) }),
                    )
                    .on_press(move |s: &mut Workspace, tx: &mut Tx| s.jump_question(n, tx))
            },
        );
    row()
        .key("timeline")
        .w_full()
        .min_h(0.)
        .grow(1.)
        .child(scroll.shrink().min_w(0.).h_full())
        .child(
            col()
                .key("question-strip")
                .role("navigation")
                .label(s.tr("질문으로 이동", "Jump to question"))
                .w(width)
                .h_full()
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(ticks),
        )
}
