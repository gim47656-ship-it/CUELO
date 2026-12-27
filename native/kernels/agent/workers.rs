//! A child disappears from the SDK registry on its terminal frame. Keep the
//! replay window here; a slot refers to an opaque host snapshot, not its text.
use super::session;
use std::cmp::Ordering;

#[derive(Default)]
pub(super) struct Workers {
    rows: Vec<Row>,
    view: Vec<Row>,
    order: Vec<u32>,
}
#[derive(Clone, Copy)]
struct Row { slot: u32, active: bool, rank: f64 }
impl Row {
    fn compare(&self, other: &Self) -> Ordering {
        other.active.cmp(&self.active).then_with(|| self.rank.total_cmp(&other.rank))
    }
}

// One update can displace at most one terminal entry: any existing overflow
// is entirely live. Equal timestamps evict in original insertion order.
#[unsafe(no_mangle)]
pub fn worker_frame(owner: usize, slot: u32, active: bool, index: f64, updated: f64, extra: bool) -> u32 {
    session(owner, |s| {
        let workers = &mut s.workers;
        let row = Row { slot, active, rank: if active { index } else { -updated } };
        if extra {
            // A live SDK snapshot can already have terminal progress but no
            // lifecycle end yet. Include it once even if history evicted it.
            workers.view.push(row);
            return 0;
        }
        let rows = &mut workers.rows;
        if let Some(previous) = rows.iter_mut().find(|r| r.slot == slot) { *previous = row; }
        else { rows.push(row); }
        if rows.len() > 128 {
            let mut oldest = None;
            for (i, r) in rows.iter().enumerate() {
                if !r.active && oldest.is_none_or(|pos: usize| rows[pos].rank < r.rank) { oldest = Some(i); }
            }
            if let Some(i) = oldest { return rows.remove(i).slot; }
        }
        0
    })
}

#[unsafe(no_mangle)]
pub fn worker_order(owner: usize) -> *const u32 {
    session(owner, |s| {
        let workers = &mut s.workers;
        workers.view.extend_from_slice(&workers.rows);
        workers.view.sort_unstable_by(Row::compare);
        workers.order.clear();
        let mut prior: Option<Row> = None;
        for row in workers.view.drain(..) {
            // Equal ranks use the host's localeCompare on the original ids.
            let tie = prior.is_some_and(|r| r.compare(&row).is_eq());
            workers.order.push(row.slot | ((tie as u32) << 31));
            prior = Some(row);
        }
        workers.order.as_ptr()
    })
}
