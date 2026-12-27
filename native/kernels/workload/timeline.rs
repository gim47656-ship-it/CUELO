//! Half-open timeline plans. Timestamp columns arrive sorted by SQLite;
//! transcript effort marks instead follow file order, even on a clock reset.
use super::{page, slot};

// Replace each message timestamp with its destination. Consume only rows for
// the supplied boundary page; an equal timestamp goes to the later request.
#[unsafe(no_mangle)]
pub extern "C" fn assign(ends: usize, count: usize) -> usize {
    let Some(data) = page(ends.saturating_add(count)) else { return 0 };
    let (bounds, rows) = data.split_at_mut(ends);
    let mut window = 0;
    for (i, time) in rows.iter_mut().enumerate() {
        while window < ends && *time >= bounds[window] { window += 1; }
        if window == ends { return i; }
        *time = window as f64;
    }
    count
}

// Each window has a start, exclusive next start, inclusive effort cap and
// pending predecessor. Output pairs (window, source index) preserve file order.
// One mark can be inside at most one window, emitting at most two pairs. A
// final predecessor from before the window can add one more per window.
#[unsafe(no_mangle)]
pub extern "C" fn efforts(windows: usize, count: usize, base: usize, last: bool) -> i32 {
    if windows > 4096 || count > 16384 { return -1; }
    let Some(data) = page(windows * 6 + count * 5) else { return -1 };
    let (requests, rest) = data.split_at_mut(windows * 4);
    let (times, output) = rest.split_at_mut(count);
    // Disjoint half-open windows guarantee the output bound above.
    if requests.chunks_exact(4).any(|w| !(w[0] <= w[1])) ||
        (1..windows).any(|i| requests[i * 4 - 3] > requests[i * 4]) { return -1; }
    let ordered = times.windows(2).all(|pair| pair[0] <= pair[1]);
    let mut n = 0;
    for (i, window) in requests.chunks_exact_mut(4).enumerate() {
        let start = window[0];
        let mut pending = window[3];
        let mut emit = |id: f64| {
            output[n] = i as f64;
            output[n + 1] = id;
            n += 2;
        };
        let mut first = 0;
        if ordered {
            first = times.partition_point(|&t| t <= start);
            if first > 0 { pending = (base + first - 1) as f64; }
        }
        for (j, &at) in times.iter().enumerate().skip(first) {
            if at <= start {
                pending = (base + j) as f64;
            } else if at >= window[1] || at > window[2] {
                if ordered { break; }
            } else {
                if pending >= 0.0 { emit(pending); pending = -1.0; }
                emit((base + j) as f64);
            }
        }
        if last && pending >= 0.0 { emit(pending); }
        window[3] = pending;
    }
    n as i32
}

// Run clock, gaps and final state, after every file has contributed to the
// session clock. Outcome codes match RUN_OUTCOMES, flags RUN_UNMEASURED_REASONS.
pub(super) fn close(state: &mut [f64], event: &[f64; 3]) -> Option<()> {
    let &[session, clock, following] = event;
    let [observed, session_end] = *slot::<2>(state, session)?;
    let row = slot::<16>(state, clock)?;
    let end = if following != 0.0 { row[1] } else { session_end };
    let outcome = match row[5] as u32 {
        1 => 0,
        2 => 1,
        3 => 2,
        _ if following != 0.0 => 3,
        _ => 4,
    };
    row[6] = outcome as f64;
    row[7] = end - row[0];
    row[8] = (row[7] - (row[4] + (row[3] - row[2]))).max(0.0);
    row[9] = if outcome == 4 { f64::INFINITY } else if following != 0.0 { end } else { observed };
    row[10] = (row[8] > 0.0) as u8 as f64;
    row[1] = end;
    Some(())
}

// Only the exact child name, then the old retry suffix fallback, may confer
// attribution. Unknown explicit agents must not fall through to a prior task.
// Advisor has no dispatch. The historical 'main' child name is not a child in
// the summary, but still contributes all of its observed values.
pub(super) fn role(state: &mut [f64], event: &[f64; 9]) -> Option<()> {
    let &[clock, role, parent, advisor, exact, fallback, child, has_effort, purpose] = event;
    let attributed = if exact != 0.0 { exact } else { fallback };
    let kind = if parent != 0.0 { 0 } else if advisor != 0.0 { 3 } else {
        match attributed as u32 { 1 => 1, 2 => 2, _ => 4 }
    };
    let r = slot::<18>(state, role)?;
    r[16] = kind as f64;
    r[17] = if matches!(kind, 1 | 2) { purpose } else { 0.0 };
    let (busy, tokens, cost, unpriced, untimed) = (r[1], r[8], r[9], r[10], r[11]);
    let row = slot::<16>(state, clock)?;
    let mut flags = row[10] as u32;
    if unpriced > 0.0 { flags |= 2; }
    if has_effort == 0.0 { flags |= 4; }
    if kind == 4 { flags |= 8; }
    if untimed > 0.0 { flags |= 16; }
    row[10] = flags as f64;
    row[11] += busy;
    row[12] += tokens;
    row[13] += cost;
    row[14] += unpriced;
    row[15] += child;
    Some(())
}
