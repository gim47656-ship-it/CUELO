#[macro_use]
#[path = "workbench/view.rs"] mod view;
#[path = "workbench/shell.rs"] mod shell;
#[path = "workbench/navigator.rs"] mod navigator;
#[path = "workbench/chat.rs"] mod chat;
#[path = "workbench/composer.rs"] mod composer;
#[path = "workbench/message.rs"] mod message;
#[path = "workbench/prose.rs"] mod prose;
#[path = "workbench/run.rs"] mod run;
#[path = "workbench/delivery.rs"] mod delivery;
#[path = "workbench/navigation.rs"] mod navigation;
#[path = "workbench/interaction.rs"] mod interaction;
#[path = "workbench/panels.rs"] mod panels;

// The React snapshot is immutable: speculative renders and StrictMode replays
// must not mutate another shell. View zero is chat, layer zero means closed.
#[unsafe(no_mangle)]
pub extern "C" fn layout(mut view: i32, mut layer: u32, mut expanded: bool, event: u32, value: i32) -> u32 {
    match event {
        0 => { view = value; layer = 0; }
        1 => layer = value as u32,
        2 => layer = if layer == value as u32 { 0 } else { value as u32 },
        3 => layer = 0,
        4 => expanded = value != 0,
        _ => {}
    }
    if view <= 0 { view = 0; expanded = false; }
    view as u32 | layer << 8 | (expanded as u32) << 16
}

#[unsafe(no_mangle)]
pub extern "C" fn deck(visible: bool, pinned: bool, expanded: bool) -> u32 {
    let expandable = visible && pinned;
    let wide = expandable && expanded;
    (visible && (!pinned || wide)) as u32 | ((expandable as u32) << 1)
        | ((wide as u32) << 2) | (((expanded && !expandable) as u32) << 3)
}

// Native key order: Return, Tab, Esc, Down, Up, Right, Left; zero is any
// other key (the saved prompt menu must still receive it).
#[unsafe(no_mangle)]
pub extern "C" fn composer(key: u32, shift: bool, composing: bool, elapsed: f64,
    history: bool, history_item: bool, saved: bool, slash: bool, slash_item: bool,
    at: bool, at_item: bool, has_history: bool, blank: bool, streaming: bool,
    abort: bool, super_mode: bool, submit: u32) -> u32 {
    let enter = key == 1 && !shift;
    let accept = enter || key == 2;
    if enter && elapsed < 100.0 { return 1; }
    if enter && composing { return 0; }
    if history && !composing {
        match key {
            4 => return 2, 5 => return 3, 3 => return 4,
            _ if accept && history_item => return 5,
            _ => {}
        }
    }
    // Give the imperative popup first refusal, then continue without it.
    if saved && !composing { return 6; }
    if slash {
        match key {
            4 => return 7, 5 => return 8, 6 => return 9, 7 => return 10,
            3 => return 11,
            _ if accept && slash_item => return 12,
            _ => {}
        }
    }
    if composing { return 0; }
    if at {
        match key {
            4 => return 13, 5 => return 14, 3 => return 15,
            _ if accept && at_item => return 16,
            _ => {}
        }
    }
    if key == 5 && !streaming && has_history && blank { return 17; }
    if key == 3 && streaming && abort { return 18; }
    if key == 3 && !streaming && super_mode { return 19; }
    if enter && submit != 0 { return 19 + submit; }
    0
}

#[unsafe(no_mangle)]
pub extern "C" fn menu_index(index: i32, length: i32, down: bool) -> i32 {
    if down { (index + 1).min((length - 1).max(0)) } else { (index - 1).max(0) }
}

// All send affordances (keyboard, button, queue) enter the same gate.
#[unsafe(no_mangle)]
pub extern "C" fn submission(text: bool, images: bool, documents: bool, extracting: bool,
    slash: bool, streaming: bool, mode: u32) -> u32 {
    if extracting || !(text || images || documents) || (streaming && mode == 0) { return 0; }
    if slash { return 1; }
    2 + mode
}
