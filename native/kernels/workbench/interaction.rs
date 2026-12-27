//! Gestures are normalized in the browser; these transitions own follow,
//! reveal and focus behavior independently for every mounted transcript.

#[unsafe(no_mangle)]
pub extern "C" fn intent(middle: bool, reserved: bool, active: bool, keyboard: bool,
    scroll_key: bool, editing: bool) -> u32 {
    if middle && !reserved {
        if active { 1 } else { 2 } // finish native panning or start it
    } else if keyboard && (!scroll_key || editing) { 1 }
    else { 3 } // end any pan and mark wheel/touch/key intent
}

#[unsafe(no_mangle)]
pub extern "C" fn release_middle(middle: bool, released: bool, moved: bool, inside: bool) -> bool {
    !middle || released || moved || !inside
}

#[unsafe(no_mangle)]
pub extern "C" fn auto_scroll(count: u32, initial: bool, leaving: bool,
    following: bool, running: bool, bash: bool, age: f64) -> u32 {
    if count == 0 { return 0; }
    if !initial { return 1; } // instant first paint
    if leaving || !following { return 0; }
    if running || bash || age < 1500.0 { 1 } else { 2 }
}

#[unsafe(no_mangle)]
pub extern "C" fn find_step(count: i32, current: i32, backwards: bool) -> i32 {
    if count <= 0 { return -1; }
    if backwards {
        if current <= 0 { count - 1 } else { current - 1 }
    } else if current + 1 >= count { 0 } else { current + 1 }
}

// A hit can move between the data index and the rendered DOM. Do not jump
// again on every live update, only when its DOM range first becomes ready.
#[unsafe(no_mangle)]
pub extern "C" fn find_hit(item: i32, occurrence: i32, start: i32, end: i32,
    previous: i32, last_occurrence: i32, same_query: bool, was_rendered: bool) -> u32 {
    let rendered = item >= start && item < end;
    let moved = !same_query || item != previous || occurrence != last_occurrence || (!was_rendered && rendered);
    match (rendered, moved) {
        (false, false) => 0,
        (false, true) => 1, // reveal by item id
        (true, false) => 2, // refresh highlight only
        (true, true) => 3, // scroll range
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn find_shortcut(prevented: bool, composing: bool, alt: bool, shift: bool,
    visible: bool, captured: bool, editable: bool, internal: bool) -> bool {
    !prevented && !composing && !alt && !shift && visible && !captured && (!editable || internal)
}

#[unsafe(no_mangle)]
pub extern "C" fn jump(same_request: bool, same_session: bool, loading: bool,
    messages: usize, index: i32) -> i32 {
    if same_request || !same_session || loading || messages == 0 { 0 }
    else if index < 0 { -1 } else { 1 }
}

// 1 capture, 2 replace active capture, 3 move, 4 commit & release.
#[unsafe(no_mangle)]
pub extern "C" fn resize_pointer(down: bool, mouse: bool, button: i32, buttons: i32,
    active: bool, same_pointer: bool) -> i32 {
    if down {
        if mouse && button != 0 { 0 } else if active { 2 } else { 1 }
    } else if !active || !same_pointer { 0 }
    else if mouse && buttons == 0 { 4 } else { 3 }
}

#[unsafe(no_mangle)]
pub extern "C" fn resize_key(key: u32, right: bool, shift: bool) -> i32 {
    let step = if shift { 32 } else { 12 };
    match key {
        1 | 2 => if (key == 2) == right { step } else { -step },
        3 => 1, // minimum
        4 => 2, // maximum
        5 => 3, // reset
        _ => 0,
    }
}

// Slash menu rows wrap with responsive width. The browser reads the centres;
// a vertical move takes the closest row, then the closest column in that row.
std::thread_local! {
    static CENTRES: core::cell::RefCell<Vec<f64>> = const { core::cell::RefCell::new(Vec::new()) };
}
#[unsafe(no_mangle)]
pub extern "C" fn slash_centres(count: usize) -> *mut f64 {
    CENTRES.with_borrow_mut(|points| {
        points.resize(count * 2, 0.0);
        points.as_mut_ptr()
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn slash_target(current: usize, count: usize, forward: bool, vertical: bool) -> usize {
    if count == 0 { return 0; }
    let fallback = if forward { (current + 1).min(count - 1) } else { current.saturating_sub(1) };
    if !vertical || current >= count { return fallback; }
    CENTRES.with_borrow(|points| {
        let x = points[current * 2];
        let y = points[current * 2 + 1];
        let mut target = fallback;
        let mut best = f64::INFINITY;
        for (index, pair) in points.chunks_exact(2).enumerate() {
            let dy = pair[1] - y;
            if if forward { dy <= 4.0 } else { dy >= -4.0 } { continue; }
            let score = dy.abs() * 1000.0 + (pair[0] - x).abs();
            if score < best { target = index; best = score; }
        }
        target
    })
}
