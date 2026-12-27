//! Resolve a batch of translations against the prefix visible at each notice.
//! Each row is [assistant index or !notice ordinal, hash ID, timestamp ID]. IDs
//! are dense, one-based, and zero means absent or not requested by any notice.
//! Matching only the hash wins even when timestamps disagree. If several earlier
//! answers have that hash, the timestamp must disambiguate them.
use super::{INPUT, OUTPUT};

const MISSING: i32 = -1;
const AMBIGUOUS: i32 = -2;

#[derive(Clone, Copy)]
struct Candidate {
    scope: usize,
    source: i32,
}

impl Candidate {
    fn add(&mut self, scope: usize, source: i32) {
        self.source = if self.scope == scope { AMBIGUOUS } else { source };
        self.scope = scope;
    }

    fn unique(&self, scope: usize) -> i32 {
        if self.scope == scope { self.source.max(MISSING) } else { MISSING }
    }
}

fn resolve(rows: &[i32], hashes: usize, stamps: usize, out: &mut Vec<i32>) -> bool {
    let count = rows.len() / 3;
    if rows.len() % 3 != 0 || hashes > count || stamps > count { return false; }
    let mut by_time = vec![Candidate { scope: usize::MAX, source: MISSING }; stamps + 1];
    let mut first = vec![count; hashes + 1];
    let mut next = vec![count; count];
    out.clear();
    // Timestamp-only notices see all earlier answers, not just one hash.
    for row in rows.chunks_exact(3) {
        let (id, hash, stamp) = (row[0], row[1] as usize, row[2] as usize);
        if hash > hashes || stamp > stamps { return false; }
        if id >= 0 {
            if stamp != 0 { by_time[stamp].add(0, id); }
        } else {
            if !id as usize != out.len() { return false; }
            out.push(if hash == 0 { by_time[stamp].unique(0) } else { MISSING });
        }
    }
    // A stable chain per hash keeps equal replies in history order. Reuse the
    // timestamp table with a different scope for each chain: no maps per reply
    // and no rescanning the history for repeated text or duplicate timestamps.
    for (i, row) in rows.chunks_exact(3).enumerate().rev() {
        let hash = row[1] as usize;
        next[i] = first[hash];
        first[hash] = i;
    }
    for (hash, &head) in first.iter().enumerate().skip(1) {
        let mut candidate = MISSING;
        let mut i = head;
        while i != count {
            let id = rows[i * 3];
            let stamp = rows[i * 3 + 2] as usize;
            if id >= 0 {
                candidate = if candidate == MISSING { id } else { AMBIGUOUS };
                if stamp != 0 { by_time[stamp].add(hash, id); }
            } else {
                out[!id as usize] = if candidate == AMBIGUOUS { by_time[stamp].unique(hash) } else { candidate };
            }
            i = next[i];
        }
    }
    true
}

#[unsafe(no_mangle)]
pub extern "C" fn replies(hashes: usize, stamps: usize) -> i32 {
    INPUT.with_borrow(|rows| OUTPUT.with_borrow_mut(|out| {
        if resolve(rows, hashes, stamps, out) { out.len() as i32 } else { -1 }
    }))
}
