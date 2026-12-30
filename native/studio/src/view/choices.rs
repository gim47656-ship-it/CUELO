use super::*;
use crate::state::MenuRow;
use crate::wire::CompletionKind;
use std::borrow::Cow;

fn option(s: &Workspace, n: usize, p: Paint) -> El {
    let id = format!("result-{n}");
    let fill = if n == s.menu_selection {
        p.raised
    } else {
        Color::TRANSPARENT
    };
    match s.menu[n] {
        MenuRow::New => button("tools-new", s.tr("새 대화", "New conversation"), p)
            .w_full()
            .on_press(|s: &mut Workspace| {
                s.panel = Panel::Session;
                s.create();
            }),
        MenuRow::Refresh => button("tools-reload", s.tr("새로 고침", "Refresh"), p)
            .w_full()
            .on_press(|s: &mut Workspace| {
                s.panel = Panel::Session;
                s.reload();
            }),
        MenuRow::Chat(index) => {
            let session = &s.data.sessions[index];
            let mut entry = col()
                .w_full()
                .gap(4.)
                .child(line(&session.title, BODY, p.ink));
            if let Some(project) = &session.project {
                entry = entry.child(line(project, CAPTION, p.muted));
            }
            let key = session.key.clone();
            hit(&id, &session.title, p)
                .w_full()
                .px(12.)
                .py(8.)
                .fill(fill)
                .child(entry)
                .on_press(move |s: &mut Workspace| {
                    s.panel = Panel::Session;
                    s.open(&key);
                })
        }
        MenuRow::Tool(index) => {
            let tool = &s.data.tools[index];
            let mut title = row()
                .w_full()
                .gap(8.)
                .center_y()
                .child(line(&tool.label, BODY, p.ink).grow(1.));
            if tool.chosen {
                title = title.child(line(s.tr("선택됨", "Selected"), CAPTION, p.accent));
            }
            if let Some(chord) = &tool.shortcut {
                title = title.child(line(chord, CAPTION.mono(), p.muted));
            }
            let mut label = col().w_full().gap(3.).child(title);
            if let Some(hint) = tool.hint.as_deref().filter(|t| !t.is_empty()) {
                label = label.child(line(hint, CAPTION, p.muted));
            }
            let command = tool.id.clone();
            hit(&id, &tool.label, p)
                .fill(fill)
                .disabled(tool.disabled)
                .w_full()
                .min_h(43.)
                .px(12.)
                .py(9.)
                .child(label)
                .on_press(move |s: &mut Workspace, tx: &mut Tx| s.activate(&command, tx))
        }
    }
}

pub(super) fn actions(s: &Workspace, p: Paint) -> El {
    if s.menu.is_empty() {
        return line(
            s.tr("일치하는 동작이 없습니다.", "No matching actions."),
            BODY,
            p.muted,
        )
        .padding(12.);
    }
    col()
        .key("action-rows")
        .w_full()
        .focus_group()
        .growth(rune::GrowthSpec::default())
        .virtual_rows(
            s.menu.len(),
            50.,
            |s: &Workspace, n| match s.menu[n] {
                MenuRow::New => Cow::Borrowed("tools-new"),
                MenuRow::Refresh => Cow::Borrowed("tools-reload"),
                _ => Cow::Owned(format!("result-{n}")),
            },
            move |s: &Workspace, n| option(s, n, p),
        )
}

fn suggestion(s: &Workspace, n: usize, p: Paint) -> El {
    let picker = s.picker.as_ref().unwrap();
    let item = &picker.response.as_ref().unwrap().items[n];
    let chosen = picker.selected == n;
    let mut row = col()
        .w_full()
        .gap(2.)
        .child(line(&item.label, LABEL, if chosen { p.accent } else { p.ink }).w_full());
    if let Some(hint) = item.hint.as_deref().filter(|h| !h.is_empty()) {
        row = row.child(line(hint, CAPTION, p.muted).w_full());
    }
    hit(&format!("suggestion-{n}"), &item.label, p)
        .w_full()
        .h(54.)
        .px(12.)
        .center_y()
        .focus_selected(chosen)
        .fill(if chosen { p.raised } else { Color::TRANSPARENT })
        .child(row)
        .on_press(move |s: &mut Workspace, tx: &mut Tx| s.pick_suggestion(n, tx))
}

pub(super) fn suggestions(s: &Workspace, p: Paint) -> Option<El> {
    let picker = s.picker.as_ref()?;
    let name = match picker.kind {
        CompletionKind::File => s.tr("파일 및 폴더", "Files and directories"),
        CompletionKind::Slash => s.tr("명령어", "Commands"),
        CompletionKind::History => s.tr("입력 기록", "Input history"),
        CompletionKind::Prompt => s.tr("저장한 프롬프트", "Saved prompts"),
    };
    let mut panel = col()
        .key("completion")
        .role("region")
        .label(name)
        .w_full()
        .radius(10.)
        .padding(6.)
        .gap(4.)
        .fill(p.field);
    let Some(response) = &picker.response else {
        return Some(panel.child(line(s.tr("불러오는 중…", "Loading…"), CAPTION, p.muted).px(6.)));
    };
    let count = response.items.len();
    if count == 0 && picker.kind == CompletionKind::History && response.notice.is_none() {
        return None;
    }
    let hint = response
        .notice
        .as_deref()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| {
            if count == 0 {
                s.tr("일치하는 항목이 없습니다.", "No matches.")
            } else {
                name
            }
        });
    let mut header = row()
        .w_full()
        .center_y()
        .gap(8.)
        .px(6.)
        .child(line(hint, CAPTION, p.muted).grow(1.).shrink().min_w(0.));
    if response.retry {
        header = header.child(
            button("retry-suggestions", s.tr("다시 시도", "Try again"), p)
                .on_press(Workspace::retry_suggestions),
        );
    } else {
        header = header.child(line(&count.to_string(), CAPTION, p.muted));
    }
    panel = panel.child(header);
    if count > 0 {
        let available = if s.data.question.is_some() {
            p.height * 0.16
        } else {
            p.height * 0.36
        };
        let rows = col()
            .key("suggestion-rows")
            .w_full()
            .growth(rune::GrowthSpec::default())
            .virtual_rows(
                count,
                54.,
                |_: &Workspace, i| Cow::Owned(format!("suggestion-{i}")),
                move |s: &Workspace, i| suggestion(s, i, p),
            );
        panel = panel.child(
            col()
                .key("suggestions")
                .w_full()
                .h((count as f32 * 54.).min(available.clamp(54., 324.)))
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(rows),
        );
    }
    Some(panel)
}
