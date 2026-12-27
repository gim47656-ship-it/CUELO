//! Navigation and focus. A transition decides what to do before the adapter
//! touches the browser, so a superseded load cannot mount an obsolete pane.

// Cursor belongs to the shell, not the current render. Restore and preload
// have independent clocks (a cwd sync invalidates only the former). Each is
// 24 bits; a ticket expires with the async request for which it was made.
const MASK: u64 = 0xffffff;

#[unsafe(no_mangle)]
pub extern "C" fn navigate(snapshot: f64, event: u32, restoring: bool, selected: bool,
    same_session: bool, same_project: bool, pending: bool, beside: bool, split: bool) -> f64 {
    let mut load = snapshot as u64 & MASK;
    let mut restore = (snapshot as u64 >> 24) & MASK;
    let action = match event {
        0 if !restoring && beside && split => 1, // promote without remount
        0 if !restoring && same_session && same_project => 2, // cancel preload
        0 if !restoring && pending => 0,
        0 if restoring || !selected => 3, // initial or welcome: commit immediately
        0 => 4, // keep the current conversation visible during preload
        1 if restoring || same_project => 0, // sidebar synchronized the cwd
        1 => 5, // different project
        2 => 6, // promote, new session or delete a pending selection
        3 => 0, // invalidate just the workspace restore
        _ => return snapshot * 8.0,
    };
    if action >= 2 { load = (load + 1) & MASK; }
    restore = (restore + 1) & MASK;
    (((restore << 24 | load) << 3) | action) as f64
}

#[unsafe(no_mangle)]
pub extern "C" fn current(snapshot: f64, ticket: f64, restore: bool) -> bool {
    let shift = if restore { 24 } else { 0 };
    ((snapshot as u64 ^ ticket as u64) >> shift) & MASK == 0
}

#[unsafe(no_mangle)]
pub extern "C" fn promote(has_beside: bool, already_promoted: bool, stale: bool, selected: bool) -> u32 {
    if !has_beside || already_promoted || stale { 0 }
    else if selected { 2 } else { 1 }
}

// Ordered host effects, least significant nibble first. Transient panels
// restore the composer; collapsing the expanded deck refocuses its toggle.
#[repr(u32)]
#[derive(Clone, Copy)]
enum Action {
    CloseLogin = 1, CloseSettings, CloseMenu, ClosePanel, CloseDrawer,
    CloseLayer, Collapse, Chat, Focus, Select, ClearPanel, HideStack,
    TogglePinned, OpenDrawer,
}
use Action::*;
fn effects(actions: &[Action]) -> u32 {
    actions.iter().rev().fold(0, |list, action| (list << 4) | *action as u32)
}

#[unsafe(no_mangle)]
pub extern "C" fn dismiss(login: bool, settings: bool, menu: bool, panel: bool,
    drawer: bool, transient: bool, expanded: bool, pinned: bool, inside: bool, chat: bool) -> u32 {
    if login { effects(&[CloseLogin]) }
    else if settings { effects(&[CloseSettings, Focus]) }
    else if menu { effects(&[CloseMenu, Focus]) }
    else if panel { effects(&[ClosePanel]) }
    else if drawer { effects(&[CloseDrawer, CloseLayer, Focus]) }
    else if transient { effects(&[CloseLayer, Focus]) }
    else if expanded && pinned && inside { effects(&[Collapse]) }
    else if !chat { effects(&[Chat, Focus]) }
    else { 0 }
}

#[unsafe(no_mangle)]
pub extern "C" fn activate(chat: bool, focus: bool, compact: bool) -> u32 {
    let mut list = if compact { CloseDrawer as u32 } else { 0 };
    if focus || chat { list = list << 4 | Focus as u32; }
    if chat { list = list << 4 | HideStack as u32; }
    list << 8 | effects(&[Select, ClearPanel])
}

#[unsafe(no_mangle)]
pub extern "C" fn toggle_sidebar(compact: bool, drawer: bool) -> u32 {
    if !compact { effects(&[ClearPanel, CloseLayer, TogglePinned]) }
    else if drawer { effects(&[ClearPanel, CloseDrawer, Focus]) }
    else { effects(&[ClearPanel, OpenDrawer]) }
}

#[unsafe(no_mangle)]
pub extern "C" fn inspector(event: u32, pinned: bool, open: bool, panel: bool, stack: bool) -> u32 {
    // Low nibble first: 1 select+focus, 2/3 pin, 4/5 turn stack,
    // 6 select without focus, 7 clear top panel, 8 open a named view.
    match event {
        0 if pinned && panel => 0x31,
        0 if pinned && open => 3,
        0 if pinned => 2,
        0 if panel || stack => 0x15,
        0 => 4,
        1 => {
            let show = if pinned { 2 } else { 4 };
            if panel { show << 4 | 6 } else { show }
        }
        2 if pinned => 0x276,
        2 => 0x476,
        3 if pinned => 0x653,
        3 => 0x65,
        4 => 8,
        _ => 0,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn inspector_mode(pinned: bool, open: bool, panel: bool, stack: bool, phone: bool) -> u32 {
    if !panel && !(if pinned { open } else { stack }) { 0 }
    else if phone { 2 } else { 1 }
}

// Workspaces can layer multiple full-screen tools. Opening marks a tool
// visited permanently; closing only hides it (the interpreter keeps its
// transcript and the audit retains edits). The high bit requests focus.
#[unsafe(no_mangle)]
pub extern "C" fn place(state: u32, tool: u32, active: bool, restore_focus: bool) -> u32 {
    let open = 1 << tool;
    if active { state | open | (open << 3) }
    else { (state & !open) | if restore_focus { 64 } else { 0 } }
}

#[unsafe(no_mangle)]
pub extern "C" fn split(compact: bool, phone: bool, chat: bool, replaced: bool, width: f64, beside: bool) -> u32 {
    let available = !compact && !phone && chat && !replaced;
    let fits = width >= 520.0 * 2.0 + 8.0;
    available as u32 | ((fits as u32) << 1) | (((available && fits && beside) as u32) << 2)
}

// 0 pass, 1 clear target, 2 accept drag, 3 reject drag, 4 open dropped session.
#[unsafe(no_mangle)]
pub extern "C" fn drag(mode: u32, event: u32, session: bool, inside: bool) -> u32 {
    match event {
        1 if !inside => 1,
        0 if session && mode & 1 != 0 => if mode & 2 != 0 { 2 } else { 3 },
        2 if session => if mode & 3 == 3 { 4 } else { 1 },
        _ => 0,
    }
}
