use super::*;

use crate::wire::{BlockKind, InspectionBlock};

pub(super) fn width(s: &Workspace, viewport: f32) -> f32 {
    if s.data
        .inspector
        .iter()
        .any(|section| section.block.is_some())
    {
        (viewport - 820.).clamp(324., 640.)
    } else {
        276.
    }
}

fn preview(block: &InspectionBlock, p: Paint) -> El {
    let source = &block.text;
    let mono = TextStyle::new(13., 450.).mono().lh(20.);
    let plain = |value: &str, style, color| {
        text(value.to_owned())
            .font(style)
            .color(color)
            .w_full()
            .wrap()
            .selectable(true)
    };
    match block.kind {
        BlockKind::Text => plain(source, BODY, p.ink),
        BlockKind::Code => {
            let language = block
                .language
                .as_deref()
                .filter(|name| {
                    name.len() <= 32
                        && name
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"_-+#".contains(&c))
                })
                .unwrap_or("");
            plain(source, mono, p.ink).key(format!("syntax-{language}"))
        }
        BlockKind::Markdown => history::markdown(source, p, p.ink, false, false),
        BlockKind::Diff => {
            // Batch adjacent lines of the same kind. The diff is text, not
            // markup; neither code fences nor a pasted URL can add an action.
            let ink = |line: &str| match line.as_bytes().first() {
                Some(b'+') if !line.starts_with("+++ ") => {
                    Color::srgb(if p.dark { 0x89dbac } else { 0x12663c })
                }
                Some(b'-') if !line.starts_with("--- ") => p.alert,
                Some(b'@') if line.starts_with("@@") => p.accent,
                _ => p.ink,
            };
            let mut panel = col().w_full();
            let mut start = 0;
            let mut end = 0;
            let mut color = ink(source);
            for line in source.split_inclusive('\n') {
                let next = ink(line);
                if color != next {
                    let run = &source[start..end];
                    panel = panel.child(plain(run.strip_suffix('\n').unwrap_or(run), mono, color));
                    color = next;
                    start = end;
                }
                end += line.len();
            }
            panel.child(plain(&source[start..], mono, color))
        }
    }
}

pub(super) fn available(s: &Workspace) -> bool {
    !s.data.inspector.is_empty()
        || s.data
            .tools
            .iter()
            .any(|t| t.place == Place::Inspector && t.group.is_none())
}

pub(super) fn toggle(s: &Workspace, p: Paint, side: bool) -> El {
    let label = if side {
        s.tr("정보 닫기", "Hide info")
    } else {
        s.tr("정보", "Info")
    };
    button("toggle-info", label, p).on_press(move |s: &mut Workspace, tx: &mut Tx| {
        if p.width >= 1150. {
            s.show_inspector = !s.show_inspector;
            s.panel = Panel::Session;
        } else {
            s.open_panel(Panel::Inspector, tx);
        }
    })
}

pub(super) fn panel(s: &Workspace, p: Paint, width: Option<f32>) -> El {
    let title = s.tr("작업 정보", "Inspector");
    let mut heading = row()
        .center_y()
        .w_full()
        .h(if p.compact { 54. } else { 60. })
        .child(line(title, HEADING, p.ink).grow(1.));
    if width.is_none() {
        heading = heading.child(
            button("close-info", s.tr("닫기", "Close"), p)
                .on_press(|s: &mut Workspace, tx: &mut Tx| s.open_panel(Panel::Session, tx)),
        );
    }
    let mut content = col().w_full().gap(4.).pb(12.);
    for (n, section) in s.data.inspector.iter().enumerate() {
        let block = section
            .block
            .as_ref()
            .filter(|block| !block.text.is_empty());
        if section.rows.is_empty() && block.is_none() {
            continue;
        }
        let mut label = row().center_y().w_full().pt(12.).pb(3.).px(8.).child(
            text(section.title.clone())
                .font(LABEL)
                .color(p.accent)
                .grow(1.)
                .min_w(0.)
                .shrink()
                .wrap(),
        );
        if block.is_some() {
            label = label.child(
                button(&format!("copy-preview-{n}"), s.tr("복사", "Copy"), p).on_press(
                    move |s: &mut Workspace, tx: &mut Tx| {
                        if let Some(block) = s.data.inspector.get(n).and_then(|v| v.block.as_ref())
                        {
                            tx.copy(block.text.clone());
                        }
                    },
                ),
            );
        }
        content = content.child(label);
        for (i, entry) in section.rows.iter().enumerate() {
            let tool = entry.tool.as_ref().and_then(|id| {
                s.data
                    .tools
                    .iter()
                    .find(|t| &t.id == id && t.group.is_none())
            });
            let mut reading = col().grow(1.).shrink().min_w(0.).gap(3.).child(
                text(entry.label.clone())
                    .font(LABEL)
                    .color(p.ink)
                    .w_full()
                    .wrap(),
            );
            if let Some(value) = entry.value.as_deref().filter(|value| !value.is_empty()) {
                reading = reading.child(
                    text(value.to_owned())
                        .font(CAPTION)
                        .color(p.muted)
                        .w_full()
                        .wrap()
                        .selectable(tool.is_none()),
                );
            }
            let row = if let Some(tool) = tool {
                let id = tool.id.clone();
                hit(&format!("reading-{n}-{i}"), &entry.label, p)
                    .disabled(tool.disabled)
                    .min_h(p.height())
                    .child(reading)
                    .child(line("›", HEADING, p.muted))
                    .on_press(move |s: &mut Workspace, tx: &mut Tx| s.activate(&id, tx))
            } else {
                row().child(reading)
            };
            content = content.child(row.w_full().gap(5.).center_y().px(8.).py(7.));
        }
        if let Some(block) = block {
            content = content.child(
                col()
                    .w_full()
                    .padding(10.)
                    .radius(7.)
                    .fill(p.field)
                    .child(preview(block, p)),
            );
        }
    }
    for tool in s
        .data
        .tools
        .iter()
        .filter(|t| t.place == Place::Inspector && t.group.is_none())
    {
        let id = tool.id.clone();
        let command = hit(&format!("inspect-{id}"), &tool.label, p)
            .disabled(tool.disabled)
            .w_full()
            .min_h(p.height())
            .center_y()
            .px(8.)
            .py(7.)
            .child(line(&tool.label, LABEL, p.ink).grow(1.))
            .help(tool.hint.as_deref().unwrap_or(&tool.label))
            .on_press(move |s: &mut Workspace, tx: &mut Tx| s.activate(&id, tx));
        content = content.child(command);
    }
    let panel = col()
        .key("inspector")
        .role("region")
        .focusable(true)
        .label(title)
        .h_full()
        .fill(p.rail)
        .px(12.)
        .child(heading)
        .child(
            col()
                .key("readings")
                .min_h(0.)
                .grow(1.)
                .w_full()
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(content),
        );
    if let Some(width) = width {
        panel.w(width)
    } else {
        panel.w_full()
    }
}
