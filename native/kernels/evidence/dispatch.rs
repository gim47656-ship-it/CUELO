//! Dense event rows, in transcript order. Keep first insertion order for each
//! host Map, but write the final value into that first row. This avoids
//! allocating one JS run object per progress update or repeated peer edges.
use std::cell::RefCell;
use std::collections::HashSet;

const WIDTH: usize = 7;
const RUNNING: usize = 2;
const MAX_ROWS: usize = 250_000;
thread_local! { static EVENTS: RefCell<Vec<[f64; WIDTH]>> = const { RefCell::new(Vec::new()) }; }

#[unsafe(no_mangle)]
pub fn events(count: usize) -> *mut f64 {
    if count > MAX_ROWS { return std::ptr::null_mut(); }
    EVENTS.with_borrow_mut(|rows| {
        rows.resize(count,[0.;WIDTH]);
        rows.as_mut_ptr().cast()
    })
}

#[derive(Default, Clone)]
struct Member {
    run: Option<usize>,
    duration: Option<usize>,
    started: Option<usize>,
    active: Option<usize>,
    incomplete: bool,
}

#[unsafe(no_mangle)]
pub fn dispatch(keys: usize) -> bool {
    EVENTS.with_borrow_mut(|rows| {
        if keys > rows.len() { return false; }
        let mut members = vec![Member::default(); keys];
        let mut terminal = HashSet::new();
        let mut previous = Vec::new();
        let mut active = Vec::new();
        let mut begin = 0;
        while begin < rows.len() {
            let order = rows[begin][2];
            active.clear();
            let mut end = begin;
            while end < rows.len() && (end == begin || rows[end][2] == order) {
                let [key,status,_,job,duration,at,flags] = rows[end];
                let Some(member) = members.get_mut(key as usize) else { return false };
                rows[end] = [key,0.,0.,-1.,0.,0.,0.];
                let first = *member.run.get_or_insert(end);
                rows[first][1] = status;
                rows[first][2] = order;
                if status as usize == RUNNING && flags > 0. {
                    if member.active.is_none_or(|idx| idx < begin) {
                        member.active = Some(end);
                        active.push(key as usize);
                    }
                    if flags == 2. && duration.is_finite() && duration >= 0. {
                        let first = *member.started.get_or_insert(end);
                        let start = at-duration;
                        let prev = rows[first][5];
                        rows[first][4] = 1.;
                        // Preserve JS Math.max's propagation of invalid timestamps.
                        rows[first][5] = if first == end || prev < start || start.is_nan() { start } else { prev };
                    }
                } else if status >= 3. && job >= 0. && !member.incomplete && terminal.insert((key as u32,job as u32)) {
                    let first = *member.duration.get_or_insert(end);
                    if !duration.is_finite() || duration < 0. {
                        member.incomplete = true;
                        rows[first][3] = -1.;
                    } else {
                        rows[first][3] = if first == end { 0. + duration } else { rows[first][3] + duration };
                    }
                }
                end += 1;
            }
            // Only co-running wait evidence establishes overlap. Suppress an
            // identical group across polls, but preserve first-seen order.
            if active.len() > 1 && previous != active {
                for &key in &active {
                    if let Some(index) = members[key].active { rows[index][6] = order+1.; }
                }
                std::mem::swap(&mut active,&mut previous);
            }
            begin = end;
        }
        true
    })
}
