//! Rank file mentions in the host's depth/collation order. Paths and query
//! are case-folded by the JS host and remain UTF-16 (including lone surrogates).
use std::cell::RefCell;

const SLASH: u16 = b'/' as u16;
const DIRECTORY: u32 = 1 << 31;

#[derive(Default)]
struct Query {
    units: Vec<u16>,
    prefix: Vec<usize>,
    full_path: bool,
}

impl Query {
    // Failure links bound substring work even for long repeated prefixes.
    fn prepare(&mut self) {
        self.full_path = self.units.contains(&SLASH);
        self.prefix.resize(self.units.len(), 0);
        let mut matched = 0;
        for i in 1..self.units.len() {
            matched = self.advance(matched, self.units[i]);
            self.prefix[i] = matched;
        }
    }

    #[inline]
    fn advance(&self, mut matched: usize, unit: u16) -> usize {
        while matched != 0 && self.units[matched] != unit {
            matched = self.prefix[matched - 1];
        }
        matched + usize::from(self.units[matched] == unit)
    }

    fn rank(&self, path: &[u16]) -> u8 {
        let len = self.units.len();
        if path.len() < len {
            return 0;
        }
        let name = if self.full_path {
            0
        } else {
            path.iter()
                .rposition(|&unit| unit == SLASH)
                .map_or(0, |n| n + 1)
        };
        if path[name..].starts_with(&self.units) {
            return if path.len() - name == len { 9 } else { 7 };
        }
        let mut contiguous = 0;
        let mut subsequence = 0;
        let mut folder = false;
        for (i, &unit) in path.iter().enumerate() {
            contiguous = self.advance(contiguous, unit);
            if contiguous == len {
                if i + 1 - len >= name {
                    return 5;
                }
                folder = true;
                contiguous = self.prefix[len - 1];
            }
            if subsequence < len && self.units[subsequence] == unit {
                subsequence += 1;
            }
        }
        if folder {
            3
        } else {
            u8::from(subsequence == len)
        }
    }
}

#[derive(Default)]
struct Index {
    query: Query,
    paths: Vec<u16>,
    ends: Vec<u32>,
    ranks: Vec<u8>,
    counts: [usize; 11],
    hits: Vec<u32>,
}

impl Index {
    fn scan(&mut self, rows: usize) -> bool {
        let Some(ends) = self.ends.get(..rows) else {
            return false;
        };
        if self.ranks.is_empty() {
            self.query.prepare();
        }
        let mut start = 0;
        for &row in ends {
            let end = (row & !DIRECTORY) as usize;
            let Some(path) = self.paths.get(start..end) else {
                return false;
            };
            let mut rank = self.query.rank(path);
            if rank != 0 && row & DIRECTORY != 0 {
                rank += 1;
            }
            self.counts[rank as usize] += 1;
            self.ranks.push(rank);
            start = end;
        }
        true
    }

    fn finish(&mut self) -> usize {
        let mut positions = [0; 11];
        let mut count = 0;
        for rank in (1..=10).rev() {
            positions[rank] = count;
            count += self.counts[rank];
        }
        self.hits.resize(count, 0);
        for (i, &rank) in self.ranks.iter().enumerate() {
            if rank != 0 {
                let pos = &mut positions[rank as usize];
                self.hits[*pos] = i as u32;
                *pos += 1;
            }
        }
        count
    }
}

// A transaction cannot yield or call the host. Buffers are addressed only
// after resize; a one-page listing can stay resident across keystrokes.
thread_local! { static INDEX: RefCell<Index> = RefCell::default(); }

#[unsafe(no_mangle)]
pub fn begin_query(length: usize) -> *mut u16 {
    INDEX.with_borrow_mut(|s| {
        s.ranks.clear();
        s.counts.fill(0);
        s.query.units.resize(length, 0);
        s.query.units.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub fn page(units: usize, rows: usize) -> *mut u16 {
    INDEX.with_borrow_mut(|s| {
        // A doubled capacity near the largest page can strand a second
        // large arena in the 64 MiB linear memory during reallocation.
        if units > s.paths.len() {
            s.paths.reserve_exact(units - s.paths.len());
            s.paths.resize(units, 0);
        }
        s.ends.resize(rows, 0);
        s.paths.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub fn ends() -> *mut u32 {
    INDEX.with_borrow_mut(|s| s.ends.as_mut_ptr())
}

#[unsafe(no_mangle)]
pub fn rank_rows(rows: usize) -> bool {
    INDEX.with_borrow_mut(|s| !s.query.units.is_empty() && s.scan(rows))
}

#[unsafe(no_mangle)]
pub fn finish_query() -> usize {
    INDEX.with_borrow_mut(Index::finish)
}

#[unsafe(no_mangle)]
pub fn hits() -> *const u32 {
    INDEX.with_borrow(|s| s.hits.as_ptr())
}
