mod ask;
mod choices;
mod details;
mod editor;
mod history;
mod inspector;
mod navigator;

use crate::state::{Panel, Workspace};
use crate::wire::{Place, Tool};
use rune::{Color, Cursor, El, ScrollSpec, TextStyle, Tx, col, el, row, text, text_input};

const CAPTION: TextStyle = TextStyle::new(12., 470.);
const LABEL: TextStyle = TextStyle::new(13., 560.);
const BODY: TextStyle = TextStyle::new(15., 420.).lh(23.);
const HEADING: TextStyle = TextStyle::new(17., 640.);
const RAIL: f32 = 300.;

// Host adapters supply only the selected palette, not executable style rules.
#[derive(Clone, Copy)]
struct Paint {
    canvas: Color,
    rail: Color,
    field: Color,
    raised: Color,
    ink: Color,
    muted: Color,
    accent: Color,
    alert: Color,
    dark: bool,
    compact: bool,
    width: f32,
    height: f32,
}

impl Paint {
    fn new(s: &Workspace, (width, height): (f32, f32), system_dark: bool) -> Self {
        let dark = s.data.dark.unwrap_or(system_dark);
        let pick = |d, l| Color::srgb(if dark { d } else { l });
        let supplied = s.data.palette.as_ref();
        let swatch = |value: Option<&str>, a, b| {
            value
                .and_then(rune::hex)
                .filter(|color| color.a >= 0.9)
                .unwrap_or_else(|| pick(a, b))
        };
        Self {
            canvas: swatch(supplied.map(|p| p.canvas.as_str()), 0x131314, 0xfafafa),
            rail: swatch(supplied.map(|p| p.rail.as_str()), 0x1b1b1d, 0xefeff0),
            field: swatch(supplied.map(|p| p.field.as_str()), 0x232426, 0xffffff),
            raised: swatch(supplied.map(|p| p.raised.as_str()), 0x343536, 0xe5e6e7),
            ink: swatch(supplied.map(|p| p.ink.as_str()), 0xe4e2e3, 0x212225),
            muted: swatch(supplied.map(|p| p.muted.as_str()), 0xabaeb4, 0x5b6470),
            accent: s
                .data
                .accent
                .as_deref()
                .and_then(rune::hex)
                .filter(|color| color.a >= 0.9)
                .unwrap_or_else(|| pick(0x7fb7bd, 0x286870)),
            alert: swatch(
                supplied.and_then(|p| p.alert.as_deref()),
                0xffaaa1,
                0xa8342b,
            ),
            dark,
            compact: width < 720.,
            width,
            height,
        }
    }
    fn action_ink(self) -> Color {
        if self.accent.luminance() > 0.185 {
            Color::srgb(0x121418)
        } else {
            Color::WHITE
        }
    }
    fn height(self) -> f32 {
        if self.compact { 42. } else { 33. }
    }
}

fn line(label: &str, font: TextStyle, ink: Color) -> El {
    text(label.to_owned())
        .font(font)
        .color(ink)
        .truncate()
        .min_w(0.)
        .shrink()
}

fn hit(key: &str, label: &str, p: Paint) -> El {
    el().key(key.to_owned())
        .role("button")
        .label(label)
        .focusable(true)
        .press_on_return()
        .cursor(Cursor::Pointer)
        .focus_ring(2., 1., p.accent)
        .radius(7.)
        .hover_fill(p.ink.alpha(0.07))
        .press_fill(p.ink.alpha(0.14))
}

fn button(key: &str, title: &str, p: Paint) -> El {
    hit(key, title, p)
        .h(p.height())
        .center()
        .px(10.)
        .child(line(title, LABEL, p.ink))
}

fn primary(key: &str, title: &str, p: Paint) -> El {
    hit(key, title, p)
        .h(p.height())
        .center()
        .px(14.)
        .fill(p.accent)
        .hover_fill(p.accent.mix(p.action_ink(), 0.08))
        .press_fill(p.accent.mix(p.action_ink(), 0.14))
        .child(line(title, LABEL, p.action_ink()))
}

fn tool_button(tool: &Tool, p: Paint) -> El {
    let id = tool.id.clone();
    let label = &tool.label;
    button(&format!("tool-{id}"), label, p)
        .disabled(tool.disabled)
        .max_w(153.)
        .shrink()
        .help(tool.hint.as_deref().unwrap_or(label))
        .on_press(move |s: &mut Workspace, tx: &mut Tx| s.activate(&id, tx))
}

fn tool_strip(mut group: El, s: &Workspace, p: Paint, place: Place, count: usize) -> El {
    for tool in s
        .data
        .tools
        .iter()
        .filter(|t| t.group.is_none() && t.place == place)
        .take(count)
    {
        group = group.child(tool_button(tool, p));
    }
    group
}

fn heading(s: &Workspace, p: Paint, sidebar: bool, side: bool) -> El {
    let control = if p.compact {
        s.tr("목록", "Inbox")
    } else if sidebar {
        s.tr("접기", "Hide list")
    } else {
        s.tr("목록", "Conversations")
    };
    let mut bar = row()
        .key("header")
        .role("toolbar")
        .center_y()
        .w_full()
        .h(if p.compact { 54. } else { 60. })
        .px(if p.compact { 6. } else { 18. })
        .gap(6.);
    if s.data.active.is_some() {
        bar = bar.child(
            button("back", control, p).on_press(move |s: &mut Workspace| {
                if p.compact {
                    s.back();
                } else {
                    s.sidebar = !s.sidebar;
                }
            }),
        );
    }
    let title = s
        .data
        .heading
        .as_deref()
        .filter(|t| !t.is_empty())
        .unwrap_or(&s.data.title);
    let mut caption = col()
        .key("heading")
        .grow(1.)
        .shrink()
        .min_w(0.)
        .gap(2.)
        .child(
            line(title, if p.compact { LABEL } else { HEADING }, p.ink)
                .w_full()
                .help(title),
        );
    if let Some(context) = s.data.context.as_deref().filter(|v| !v.is_empty()) {
        caption = caption.child(line(context, CAPTION, p.muted).w_full());
    }
    bar = bar.child(caption);
    if p.width >= 920. {
        bar = tool_strip(
            bar,
            s,
            p,
            Place::Toolbar,
            if p.width >= 1190. && !side || p.width >= 1480. {
                3
            } else {
                1
            },
        );
    }
    if inspector::available(s) {
        bar = bar.child(inspector::toggle(s, p, side));
    }
    if s.data.active.is_some() {
        bar = bar.child(
            button("find", s.tr("찾기", "Find"), p)
                .on_press(|s: &mut Workspace, tx: &mut Tx| s.open_panel(Panel::Find, tx)),
        );
    }
    bar.child(
        button("tools", s.tr("도구", "Tools"), p)
            .fill(p.raised)
            .on_press(|s: &mut Workspace, tx: &mut Tx| s.open_panel(Panel::Tools, tx)),
    )
}

fn tools(s: &Workspace, p: Paint) -> El {
    let mut header = row().w_full().gap(8.).center_y().child(
        line(
            s.group_title().unwrap_or_else(|| s.tr("도구", "Tools")),
            HEADING,
            p.ink,
        )
        .grow(1.),
    );
    header = header.child(
        button("close-tools", s.tr("닫기", "Close"), p)
            .on_press(|s: &mut Workspace, tx: &mut Tx| s.open_panel(Panel::Tools, tx)),
    );
    let hint = if s.menu_group.is_some() {
        s.tr("선택 항목 검색", "Search choices")
    } else {
        s.tr(
            "대화, 프로젝트, 동작 검색",
            "Find a conversation, project or action",
        )
    };
    let filter = text_input(&s.menu_query, BODY)
        .key("tool-search")
        .label(hint)
        .placeholder(hint, p.muted)
        .single_line()
        .w_full()
        .px(12.)
        .h(42.)
        .py(11.)
        .fill(p.raised)
        .color(p.ink)
        .radius(8.)
        .on_edit(|s: &mut Workspace| &mut s.menu_query)
        .on_submit(Workspace::submit_query);
    let actions = choices::actions(s, p);
    col()
        .key("actions")
        .role("region")
        .w_full()
        .grow(1.)
        .min_h(0.)
        .gap(10.)
        .padding(16.)
        .fill(p.field)
        .child(header)
        .child(filter)
        .child(
            col()
                .key("action-list")
                .w_full()
                .grow(1.)
                .min_h(0.)
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(actions),
        )
}

fn notice(s: &Workspace, color: Paint, message: &str) -> El {
    let recovery = s.data.recovery.as_ref().filter(|action| {
        s.data.error.as_deref() == Some(message)
            && s.data.tools.iter().any(|t| {
                t.id == action.tool && !t.disabled && t.group.is_none() && t.search_query.is_none()
            })
    });
    let retry = if let Some(action) = recovery {
        let id = action.tool.clone();
        button("notice-recover", &action.label, color)
            .on_press(move |s: &mut Workspace, tx: &mut Tx| s.activate(&id, tx))
    } else {
        button("notice-refresh", s.tr("새로 고침", "Refresh"), color)
            .on_press(|s: &mut Workspace| s.reload())
    };
    row()
        .key("notice")
        .role("alert")
        .w_full()
        .px(14.)
        .py(6.)
        .center_y()
        .gap(10.)
        .fill(color.alert.alpha(0.10))
        .child(
            col()
                .grow(1.)
                .shrink()
                .min_w(0.)
                .max_h((color.height * 0.18).max(48.))
                .key("notice-text")
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(
                    text(message.to_owned())
                        .font(LABEL)
                        .color(color.alert)
                        .w_full()
                        .wrap()
                        .selectable(true),
                ),
        )
        .child(retry)
}

#[cfg(not(target_arch = "wasm32"))]
pub fn workspace(s: &Workspace, cx: &mut rune::Cx<Workspace>) -> El {
    build(s, cx.window_size(), cx.system_dark(), cx.safe_area())
}

pub(crate) fn build(
    s: &Workspace,
    size: (f32, f32),
    system_dark: bool,
    [top, right, bottom, left]: [f32; 4],
) -> El {
    let p = Paint::new(s, size, system_dark);
    let show_list = !p.compact && (s.sidebar || s.data.active.is_none());
    let mut canvas = row()
        .key("workspace")
        .w_full()
        .h_full()
        .pt(top)
        .pr(right)
        .pb(bottom)
        .pl(left)
        .fill(p.canvas);
    if show_list {
        canvas = canvas.child(navigator::list(s, p, false));
    }
    let mut stage = col().key("stage").grow(1.).shrink().min_w(0.).h_full();
    let overlay = match s.panel {
        Panel::Tools => Some(tools(s, p)),
        Panel::Inspector if p.width < 1150. && inspector::available(s) => {
            Some(inspector::panel(s, p, None))
        }
        _ => None,
    };
    #[cfg(not(target_arch = "wasm32"))]
    if let Some(panel) = overlay {
        return canvas.child(stage.child(panel));
    }
    let side =
        s.panel != Panel::Tools && p.width >= 1150. && s.show_inspector && inspector::available(s);
    let width = if side {
        inspector::width(s, p.width)
    } else {
        0.
    };
    stage = stage.child(heading(s, p, show_list, side));
    let mut p = p;
    p.width -= width;
    if let Some(vitals) = details::status(s, p) {
        stage = stage.child(vitals);
    }
    if let Some(message) = s
        .data
        .error
        .as_deref()
        .filter(|v| !v.is_empty())
        .or_else(|| s.notice.as_deref().filter(|v| !v.is_empty()))
    {
        stage = stage.child(notice(s, p, message));
    }
    if s.data.active.is_none() {
        if p.compact {
            stage = stage.child(navigator::list(s, p, true));
        } else {
            stage = stage.child(navigator::overview(s, p));
        }
    } else {
        let available = p.width - if show_list { RAIL } else { 0. };
        let pad = ((available - 844.) * 0.5).max(if p.compact { 12. } else { 22. });
        if s.panel == Panel::Find {
            stage = stage.child(history::find(s, p));
        }
        stage = stage.child(history::timeline(s, p, pad));
        if !s.tail {
            stage = stage.child(
                row().key("jump-bar").w_full().center().child(
                    button("latest", s.tr("맨 아래로", "Jump to latest"), p)
                        .fill(p.raised)
                        .on_press(|s: &mut Workspace, tx: &mut Tx| {
                            tx.scroll_to_bottom(&s.scroll_key)
                        }),
                ),
            );
        }
        stage = stage.child(editor::composer(s, p, pad));
    }
    // Keep the browser's actual edit buffer and selection across palette
    // navigation. Only the foreground panel participates in focus and input.
    #[cfg(target_arch = "wasm32")]
    if let Some(panel) = overlay {
        stage = stage.child(panel);
    }
    canvas = canvas.child(details::backdrop(s, p, stage));
    if side {
        canvas = canvas.child(inspector::panel(s, p, Some(width)));
    }
    canvas
}
