//! Merge tab-local slash command results into a replaced history. Locate a
//! command after its persisted base, before the first strictly newer message.
//! Timestamps need not be sorted (replayed events and clock adjustments).
use super::{INPUT, OUTPUT};

struct Timeline {
    width: usize,
    latest: Vec<f64>,
}

impl Timeline {
    fn new(count: usize) -> Self {
        let width = count.next_power_of_two();
        Self { width, latest: vec![f64::NEG_INFINITY; width * 2] }
    }

    fn index(&mut self) {
        for i in (1..self.width).rev() {
            self.latest[i] = self.latest[i * 2].max(self.latest[i * 2 + 1]);
        }
    }

    // Skip entire spans whose maximum cannot close this insertion window.
    fn first_newer(&self, start: usize, timestamp: f64) -> Option<usize> {
        if start >= self.width || timestamp.is_nan() { return None; }
        let mut node = start + self.width;
        loop {
            node >>= node.trailing_zeros();
            if self.latest[node] > timestamp {
                while node < self.width {
                    node *= 2;
                    if self.latest[node] <= timestamp { node += 1; }
                }
                return Some(node - self.width);
            }
            node += 1;
            if node.is_power_of_two() { return None; }
        }
    }
}

// The first N rows are server history (including the live tail), followed by
// local results in arrival order. Each row has a JS timestamp and one key:
// -1 drops stale local rows, 0 means no base, positive IDs label requested bases.
fn merge(input: &[i32], count: usize, tracked: usize, out: &mut Vec<i32>) -> bool {
    let size = input.len() / 3;
    if size * 3 != input.len() || count > size || tracked > count { return false; }
    let (times, keys) = input.split_at(2 * size);
    let timestamp = |i: usize| {
        let low = times[2 * i] as u32 as u64;
        let high = times[2 * i + 1] as u32 as u64;
        f64::from_bits(low | high << 32)
    };
    let commands = size - count;
    let mut base = vec![usize::MAX; commands + 1];
    base[0] = 0;
    let mut timeline = Timeline::new(count);
    for (i, &key) in keys[..count].iter().enumerate() {
        if key == -1 { continue; }
        let key = key as usize;
        if key > commands { return false; }
        if i < tracked && base[key] == usize::MAX { base[key] = i + 1; }
        let value = timestamp(i);
        if !value.is_nan() { timeline.latest[timeline.width + i] = value; }
    }
    timeline.index();
    // Reverse insertion preserves arrival order for ties. Local outputs never
    // block later insertions, even when their own timestamps would be newer.
    let mut first = vec![commands; count + 1];
    let mut next = vec![commands; commands];
    for i in (0..commands).rev() {
        let key = keys[count + i] as usize;
        if key > commands { return false; }
        let start = base[key];
        if start == usize::MAX { continue; } // Another branch.
        let at = timeline.first_newer(start, timestamp(count + i)).unwrap_or(count);
        next[i] = first[at];
        first[at] = i;
    }
    out.clear();
    out.push(0);
    let mut tracked_end = None;
    for i in 0..=count {
        let mut local = first[i];
        while local != commands {
            out.push(!(local as i32));
            local = next[local];
        }
        if i == count || keys[i] == -1 { continue; }
        if i >= tracked && tracked_end.is_none() { tracked_end = Some(out.len() - 1); }
        out.push(i as i32);
    }
    out[0] = tracked_end.unwrap_or(out.len() - 1) as i32;
    true
}

#[unsafe(no_mangle)]
pub extern "C" fn commands(count: usize, tracked: usize) -> i32 {
    INPUT.with_borrow(|rows| OUTPUT.with_borrow_mut(|out| {
        if merge(rows, count, tracked, out) { out.len() as i32 } else { -1 }
    }))
}
