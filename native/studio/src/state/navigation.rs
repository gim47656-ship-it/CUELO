use super::{Panel, Workspace};
use crate::wire::{Action, Session};
use rune::{Key, KeyEvent, Tx};
use std::collections::HashMap;

#[derive(Clone, Copy)]
pub enum RailEntry {
    Chat(usize),
    Project {
        first: usize,
        count: usize,
        closed: bool,
    },
}

impl RailEntry {
    pub fn key(self, s: &Workspace) -> String {
        match self {
            Self::Chat(index) => super::opaque_key("conversation", &s.data.sessions[index].key, 0),
            Self::Project { first, .. } => format!("project-{first}"),
        }
    }
}

#[derive(Clone, Copy)]
pub enum MenuRow {
    New,
    Refresh,
    Chat(usize),
    Tool(usize),
}

fn group(row: &Session) -> (&str, &str) {
    (
        row.host.as_deref().unwrap_or_default(),
        row.project_key
            .as_deref()
            .or(row.project.as_deref())
            .unwrap_or_default(),
    )
}

fn project_id(row: &Session) -> (String, String) {
    let (host, key) = group(row);
    (host.to_owned(), key.to_owned())
}

impl Workspace {
    pub(super) fn group_rows(&mut self) {
        self.rail.clear();
        if !self.group_projects {
            // Keep the host's recency and pin order within each priority.
            self.rows.sort_by_key(|&index| {
                let row = &self.data.sessions[index];
                if row.waiting {
                    0
                } else if row.running {
                    1
                } else if row.pinned {
                    2
                } else {
                    3
                }
            });
            self.rail
                .extend(self.rows.iter().copied().map(RailEntry::Chat));
            return;
        }
        let mut projects = HashMap::new();
        let mut ordered = Vec::<Vec<usize>>::new();
        for index in self.rows.drain(..) {
            let place = *projects
                .entry(group(&self.data.sessions[index]))
                .or_insert_with(|| {
                    ordered.push(Vec::new());
                    ordered.len() - 1
                });
            ordered[place].push(index);
        }
        for chats in ordered {
            let first = chats[0];
            let closed = self.search.text.trim().is_empty()
                && self
                    .closed_projects
                    .contains(&project_id(&self.data.sessions[first]));
            self.rail.push(RailEntry::Project {
                first,
                count: chats.len(),
                closed,
            });
            if !closed {
                self.rail.extend(chats.iter().copied().map(RailEntry::Chat));
                self.rows.extend(chats);
            }
        }
    }

    pub fn toggle_project(&mut self, first: usize) {
        let Some(session) = self.data.sessions.get(first) else {
            return;
        };
        let id = project_id(session);
        if !self.closed_projects.remove(&id) {
            self.closed_projects.insert(id);
        }
        self.refilter();
    }

    pub fn group_title(&self) -> Option<&str> {
        let id = self.menu_group.as_ref()?;
        self.data
            .tools
            .iter()
            .find(|t| &t.id == id && !t.disabled && t.group.is_none())
            .map(|t| t.label.as_str())
    }

    // Materialise only row addresses. Navigation, rendering and submission
    // share the same filtered order even when asynchronous matches arrive.
    pub(super) fn refresh_menu(&mut self, reset: bool) {
        self.menu.clear();
        let original = self.menu_query.text.trim();
        let query = original.to_lowercase();
        if self.menu_group.is_none() {
            if query.is_empty() {
                self.menu.extend([MenuRow::New, MenuRow::Refresh]);
            } else {
                self.menu.extend(
                    self.folded
                        .iter()
                        .enumerate()
                        .filter_map(|(i, item)| item.contains(&query).then_some(MenuRow::Chat(i))),
                );
            }
        }
        let mut chosen = None;
        for (index, tool) in self.data.tools.iter().enumerate() {
            if let Some(value) = &tool.search_query {
                if !self.data.can_search
                    || self.menu_group.is_some()
                    || query.is_empty()
                    || value != original
                {
                    continue;
                }
            } else if tool.group != self.menu_group
                || !query.is_empty()
                    && ![
                        Some(&tool.label),
                        tool.hint.as_ref(),
                        tool.shortcut.as_ref(),
                    ]
                    .into_iter()
                    .flatten()
                    .any(|v| v.to_lowercase().contains(&query))
            {
                continue;
            }
            if tool.chosen && !tool.disabled && query.is_empty() && chosen.is_none() {
                chosen = Some(self.menu.len());
            }
            self.menu.push(MenuRow::Tool(index));
        }
        if reset || !self.selectable(self.menu_selection) {
            self.menu_selection = chosen
                .or_else(|| (0..self.menu.len()).find(|&i| self.selectable(i)))
                .unwrap_or(usize::MAX);
        }
    }

    fn selectable(&self, n: usize) -> bool {
        match self.menu.get(n) {
            Some(MenuRow::Chat(_)) => true,
            Some(MenuRow::Tool(i)) => !self.data.tools[*i].disabled,
            _ => false,
        }
    }

    pub fn submit_query(&mut self, tx: &mut Tx) {
        if self.menu_query.is_composing() || self.panel != Panel::Tools {
            return;
        }
        match self.menu.get(self.menu_selection).copied() {
            Some(MenuRow::Chat(index)) => {
                let key = self.data.sessions[index].key.clone();
                self.panel = Panel::Session;
                self.open(&key);
            }
            Some(MenuRow::Tool(i)) => self.activate(&self.data.tools[i].id.clone(), tx),
            _ => {}
        }
    }

    pub(super) fn move_query(&mut self, delta: isize, tx: &mut Tx) {
        if self.menu_selection >= self.menu.len() {
            return;
        }
        for _ in 0..self.menu.len() {
            self.menu_selection = (self.menu_selection as isize + delta)
                .rem_euclid(self.menu.len() as isize) as usize;
            if self.selectable(self.menu_selection) {
                break;
            }
        }
        tx.scroll_into_view_in("action-list", format!("result-{}", self.menu_selection));
    }

    pub fn activate(&mut self, id: &str, tx: &mut Tx) {
        let Some(tool) = self.data.tools.iter().find(|t| t.id == id && !t.disabled) else {
            return;
        };
        if let Some(query) = &tool.search_query
            && (!self.data.can_search
                || self.panel != Panel::Tools
                || self.menu_group.is_some()
                || query.is_empty()
                || query != self.menu_query.text.trim())
        {
            return;
        }
        if let Some(parent) = &tool.group {
            // A frame can replace a picker while a pointer or IME key is in flight.
            if self.panel != Panel::Tools
                || self.menu_group.as_ref() != Some(parent)
                || self.group_title().is_none()
            {
                return;
            }
        } else if self
            .data
            .tools
            .iter()
            .any(|t| t.group.as_deref() == Some(id))
        {
            self.flush_draft();
            self.show_tools(Some(id.to_owned()), tx);
            return;
        }
        self.flush_draft();
        self.panel = Panel::Session;
        self.menu_group = None;
        self.emit(|key| Action::Tool { key, id });
    }

    pub(super) fn show_tools(&mut self, group: Option<String>, tx: &mut Tx) {
        self.panel = Panel::Tools;
        self.menu_group = group;
        self.menu_query.clear();
        self.refresh_menu(true);
        self.last_query.clear();
        // A touch user opening a picker has not asked to type. In particular,
        // do not carry a focused filter across to an attachment/settings group.
        tx.focus(
            if self.data.touch {
                "close-tools"
            } else {
                "tool-search"
            },
            false,
        );
        if self.menu_selection < self.menu.len() {
            tx.scroll_into_view_in("action-list", format!("result-{}", self.menu_selection));
        }
    }

    pub(super) fn shortcut(&mut self, event: &KeyEvent, tx: &mut Tx) -> bool {
        if event.mods.alt {
            return false;
        }
        let key = match event.key {
            Key::Command(c) if c != 'k' => c.to_ascii_uppercase().to_string(),
            Key::Tab if event.mods.ctrl || event.mods.cmd => "Tab".to_owned(),
            _ => return false,
        };
        let chord = format!("Ctrl+{}{key}", if event.mods.shift { "Shift+" } else { "" });
        let Some(tool) = self.data.tools.iter().find(|tool| {
            tool.group.is_none() && !tool.disabled && tool.shortcut.as_ref() == Some(&chord)
        }) else {
            return false;
        };
        let id = tool.id.clone();
        self.activate(&id, tx);
        true
    }
}
