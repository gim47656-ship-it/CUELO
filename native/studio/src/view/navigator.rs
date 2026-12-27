use super::*;
use crate::state::{Filter, RailEntry};
use std::borrow::Cow;

fn search(s: &Workspace, p: Paint) -> El {
    let hint = s.tr(
        "대화, 프로젝트, 호스트 검색",
        "Search chats, projects, hosts",
    );
    let input = text_input(&s.search, TextStyle::new(13.5, 450.))
        .key("filter")
        .label(hint)
        .single_line()
        .grow(1.)
        .min_w(0.)
        .h(38.)
        .py(10.)
        .placeholder(hint, p.muted)
        .color(p.ink)
        .on_edit(|s: &mut Workspace| &mut s.search)
        .on_submit(|s: &mut Workspace, _| {
            if s.search.is_composing() {
                return;
            }
            s.refilter();
            if let Some(&index) = s.rows.first() {
                let key = s.data.sessions[index].key.clone();
                s.open(&key);
            }
        });
    let mut bar = row()
        .key("search")
        .role("search")
        .center_y()
        .w_full()
        .pl(12.)
        .pr(3.)
        .fill(p.field)
        .radius(8.)
        .child(input);
    if !s.search.text.is_empty() {
        bar = bar.child(button("clear-filter", s.tr("지우기", "Clear"), p).on_press(
            |s: &mut Workspace, tx: &mut Tx| {
                s.search.clear();
                tx.focus("filter", false);
            },
        ));
    }
    bar
}

fn filters(s: &Workspace, p: Paint) -> El {
    let choices = [
        (Filter::All, s.tr("전체", "All")),
        (Filter::Running, s.tr("진행 중", "Running")),
        (Filter::Waiting, s.tr("응답 대기", "Waiting")),
        (Filter::Pinned, s.tr("고정", "Pinned")),
    ];
    let mut strip = row().w_full().center_y().gap(2.);
    for (i, (filter, name)) in choices.into_iter().enumerate() {
        if filter == Filter::Pinned
            && s.filter != filter
            && !s.data.sessions.iter().any(|row| row.pinned)
        {
            continue;
        }
        let chosen = filter == s.filter;
        let node = hit(&format!("filter-{i}"), name, p)
            .h(if p.compact { 39. } else { 32. })
            .px(8.)
            .center()
            .shrink()
            .fill(if chosen { p.raised } else { Color::TRANSPARENT })
            .child(line(name, LABEL, if chosen { p.ink } else { p.muted }))
            .on_press(move |s: &mut Workspace, tx: &mut Tx| {
                s.filter = filter;
                s.refilter();
                tx.scroll_to_instant("sessions", 0., 0.);
            });
        strip = strip.child(node);
    }
    strip
}

fn conversation(s: &Workspace, i: usize, p: Paint, recent: bool) -> El {
    let data = &s.data.sessions[i];
    let selected = s.selected == Some(i);
    let title = if data.title.is_empty() {
        s.tr("새 대화", "New conversation")
    } else {
        &data.title
    };
    let mut title_line = row().w_full().center_y().gap(7.);
    if data.unread || data.running || data.waiting {
        title_line = title_line.child(el().size(6., 6.).radius(3.).fill(if data.waiting {
            p.alert
        } else {
            p.accent
        }));
    }
    let font = if data.unread || selected {
        TextStyle::new(14., 660.)
    } else {
        TextStyle::new(14., 490.)
    };
    title_line = title_line.child(line(title, font, p.ink).grow(1.));
    if let Some(time) = data.time.as_deref().filter(|s| !s.is_empty()) {
        title_line = title_line.child(line(time, CAPTION, p.muted).max_w(83.));
    }
    let mut meta = row().w_full().gap(7.).center_y();
    let status = if data.waiting {
        Some(s.tr("응답 대기", "Waiting"))
    } else if data.running {
        Some(s.tr("진행 중", "Running"))
    } else if data.pinned {
        Some(s.tr("고정", "Pinned"))
    } else {
        None
    };
    if let Some(value) = status {
        meta = meta.child(line(
            value,
            CAPTION,
            if data.waiting { p.alert } else { p.muted },
        ));
    }
    if let Some(host) = data.host.as_deref().filter(|s| !s.is_empty()) {
        meta = meta.child(line(host, CAPTION, p.muted).max_w(99.));
    }
    let detail = data
        .project
        .as_deref()
        .filter(|s| !s.is_empty())
        .or(data.subtitle.as_deref());
    if let Some(value) = detail {
        meta = meta.child(line(value, CAPTION, p.muted).grow(1.));
    }
    let label = [
        Some(title),
        data.time.as_deref(),
        status,
        data.host.as_deref(),
        detail,
    ]
    .into_iter()
    .flatten()
    .filter(|v| !v.is_empty())
    .collect::<Vec<_>>()
    .join(" ");
    let key = data.key.clone();
    let row_key = if recent {
        format!("recent-{i}")
    } else {
        RailEntry::Chat(i).key(s)
    };
    col()
        .key(row_key)
        .role("button")
        .label(&label)
        .focusable(true)
        .press_on_return()
        .cursor(Cursor::Pointer)
        .focus_ring(2., 0., p.accent)
        .focus_selected(selected)
        .fill(if selected {
            p.raised
        } else {
            Color::TRANSPARENT
        })
        .hover_fill(p.ink.alpha(0.07))
        .press_fill(p.ink.alpha(0.11))
        .w_full()
        .h(if p.compact { 64. } else { 58. })
        .radius(8.)
        .center_y()
        .px(11.)
        .gap(5.)
        .child(title_line)
        .child(meta)
        .on_press(move |s: &mut Workspace| s.open(&key))
}

fn entry(s: &Workspace, n: usize, p: Paint) -> El {
    let (first, count, closed) = match s.rail[n] {
        RailEntry::Chat(i) => return conversation(s, i, p, false),
        RailEntry::Project {
            first,
            count,
            closed,
        } => (first, count, closed),
    };
    let row = &s.data.sessions[first];
    let title = row
        .project
        .as_deref()
        .filter(|text| !text.is_empty())
        .unwrap_or_else(|| s.tr("기타", "Other"));
    let mut header = hit(&s.rail[n].key(s), title, p)
        .w_full()
        .h(39.)
        .px(9.)
        .center_y()
        .gap(6.)
        .child(line(if closed { "›" } else { "⌄" }, HEADING, p.muted))
        .child(line(title, LABEL, p.ink).grow(1.));
    if let Some(host) = &row.host {
        header = header.child(line(host, CAPTION, p.muted).max_w(82.));
    }
    header
        .child(line(&count.to_string(), CAPTION, p.muted))
        .disabled(!s.search.text.trim().is_empty())
        .on_press(move |s: &mut Workspace| s.toggle_project(first))
}

pub(super) fn list(s: &Workspace, p: Paint, full: bool) -> El {
    let mut rail = col()
        .key("navigator")
        .role("region")
        .label(s.tr("대화 목록", "Conversations"))
        .px(11.)
        .pb(10.)
        .gap(7.)
        .fill(p.rail);
    rail = if full {
        rail.grow(1.).w_full().min_h(0.)
    } else {
        rail.w(RAIL).h_full()
    };
    let new_chat =
        primary("new", s.tr("새 대화", "New chat"), p).on_press(|s: &mut Workspace| s.create());
    let mut top = row().w_full().px(3.).h(54.).center_y().gap(4.);
    let brand = if full {
        s.tr("대화", "Inbox")
    } else {
        &s.data.title
    };
    top = top.child(line(brand, HEADING, p.ink).grow(1.));
    top = top
        .child(
            button("reload", s.tr("갱신", "Refresh"), p).on_press(|s: &mut Workspace| s.reload()),
        )
        .child(new_chat);
    rail = rail.child(top);
    if let Some(welcome) = details::welcome(s, p) {
        rail = rail.child(welcome);
    }
    rail = rail.child(search(s, p));
    if s.group_projects || s.data.sessions.iter().any(|item| item.project.is_some()) {
        let mut modes = row().w_full().center_y().gap(3.);
        for (group, label) in [
            (false, s.tr("우선순위", "Priority")),
            (true, s.tr("프로젝트별", "By project")),
        ] {
            modes = modes.child(
                button(if group { "group-projects" } else { "priority" }, label, p)
                    .grow(1.)
                    .fill(if s.group_projects == group {
                        p.raised
                    } else {
                        Color::TRANSPARENT
                    })
                    .on_press(move |s: &mut Workspace, tx: &mut Tx| {
                        s.group_projects = group;
                        s.refilter();
                        tx.scroll_to_instant("sessions", 0., 0.);
                    }),
            );
        }
        rail = rail.child(modes);
    }
    rail = rail.child(filters(s, p));
    let mut sessions = col()
        .key("sessions")
        .w_full()
        .grow(1.)
        .min_h(0.)
        .scroll(ScrollSpec {
            stick_bottom: false,
        });
    if s.rail.is_empty() {
        let label = if s.data.loading {
            s.tr("대화 불러오는 중…", "Loading conversations…")
        } else if !s.search.text.is_empty() || s.filter != Filter::All {
            s.tr("조건에 맞는 대화가 없습니다.", "No matching conversations.")
        } else {
            s.tr("아직 대화가 없습니다.", "No conversations yet.")
        };
        sessions = sessions.child(
            text(label)
                .font(LABEL)
                .color(p.muted)
                .wrap()
                .w_full()
                .padding(16.),
        );
    } else {
        sessions = sessions.child(
            col()
                .key("session-rows")
                .w_full()
                .focus_group()
                .growth(rune::GrowthSpec::default())
                .virtual_rows(
                    s.rail.len(),
                    if p.compact { 64. } else { 58. },
                    |s: &Workspace, n| Cow::Owned(s.rail[n].key(s)),
                    move |s: &Workspace, n| entry(s, n, p),
                ),
        );
    }
    rail = rail.child(sessions);
    if let Some(status) = s.data.status.as_deref().filter(|v| !v.is_empty()) {
        rail = rail.child(line(status, CAPTION, p.muted).px(9.).w_full().help(status));
    }
    rail.child(tool_strip(
        row().w_full().gap(3.).center_y(),
        s,
        p,
        Place::Sidebar,
        if full { 3 } else { 2 },
    ))
}

pub(super) fn overview(s: &Workspace, p: Paint) -> El {
    let mut body = col()
        .w_full()
        .gap(8.)
        .px(((p.width - RAIL - 680.) * 0.5).max(24.))
        .py(30.);
    let actionable = s.data.sessions.iter().any(|session| session.waiting);
    let title = if actionable {
        s.tr("응답이 필요한 대화", "Needs your reply")
    } else if s.data.sessions.is_empty() {
        s.tr("새 대화", "New conversation")
    } else {
        s.tr("이어서 작업하기", "Pick up a conversation")
    };
    body = body.child(
        line(title, TextStyle::new(23., 630.), p.ink)
            .w_full()
            .pb(12.),
    );
    for (i, _) in s
        .data
        .sessions
        .iter()
        .enumerate()
        .filter(|(_, r)| !actionable || r.waiting)
        .take(6)
    {
        body = body.child(conversation(s, i, p, true));
    }
    let mut actions = row().w_full().pt(14.).center_y().gap(6.).child(
        primary("start", s.tr("새 대화", "New conversation"), p)
            .on_press(|s: &mut Workspace| s.create()),
    );
    actions = tool_strip(actions, s, p, Place::Sidebar, 2);
    body = body.child(actions);
    if s.data.sessions.is_empty() {
        for tool in s
            .data
            .tools
            .iter()
            .filter(|item| item.group.is_none() && item.place != Place::Sidebar)
            .take(5)
        {
            body = body.child(row().w_full().child(tool_button(tool, p)));
        }
    }
    col()
        .key("overview")
        .w_full()
        .grow(1.)
        .min_h(0.)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(body)
}
