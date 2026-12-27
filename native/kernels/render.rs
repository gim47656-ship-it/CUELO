//! Transcript structure, not strings or JS objects, crosses this seam. Each row is
//! [role, message index, first block, end block]. Already folded process rows use
//! [PROCESS, anchor, entry count, call count]. Block offsets index visible blocks.
use std::cell::RefCell;

#[path = "render/commands.rs"]
mod commands;
#[path = "render/replies.rs"]
mod replies;

const USER: i32 = 1;
const COMPACTION: i32 = 2;
const COMMAND: i32 = 3;
const UNLISTED: i32 = 4;
const WORK: i32 = 5;
const ASSISTANT: i32 = 6;
const ERROR: i32 = 7;
const RETRY: i32 = 8;
const PROCESS: i32 = 9;
const ANSWER: i32 = 10;
const TRANSLATION: i32 = 11;

const PROSE: i32 = 1;
const TOOL: i32 = 2;
const IMAGE_TOOL: i32 = 3;

// Output records, consumed in order by lib/native/render.ts.
const MESSAGE: i32 = 1;
const GROUP: i32 = 2;
const ENTRY: i32 = 3;
const COPY_ENTRIES: i32 = 4;
const RUN: i32 = 5;
const IMAGE: i32 = 6;
const PRECEDE: i32 = 7;
const RESET_WORK: i32 = 8;

// A caller can request the public plan, project an arbitrary (even reordered)
// plan, or render a history directly. In the latter case folded turns and flat
// spans feed the same conversation cursor and work groups without an interim plan.
const PLAN: i32 = 0;
const PARTITION: i32 = 1;
const TIMELINE: i32 = 2;

#[derive(Default)]
struct Planner {
    out: Vec<i32>,
    partition: bool,
    folded: bool,
    remaining_blocks: usize,
    main_count: i32,
    anchor: i32,
    group: Option<usize>,
    turn_groups: Vec<usize>,
    run: i32,
    flat_runs: Vec<i32>,
    pending_image: Option<i32>,
    pending_flat: Option<i32>,
    flat_images: Vec<i32>,
}

impl Planner {
    fn message(&mut self, pos: usize, anchor: i32) {
        self.out.extend_from_slice(&[MESSAGE, pos as i32, anchor]);
        self.main_count += 1;
        if !self.partition { self.group = None; }
    }

    fn work(&mut self, anchor: i32, idx: i32, count: i32, calls: i32) {
        let header = match self.group {
            Some(at) if self.out[at + 1] == anchor => at,
            _ => {
                let at = self.out.len();
                self.out.extend_from_slice(&[GROUP, anchor, idx, self.turn_groups.len() as i32, 0, 0, 0]);
                if !self.partition { self.turn_groups.push(at); }
                self.group = Some(at);
                at
            }
        };
        self.out[header + 5] += count;
        self.out[header + 6] += calls;
    }

    fn entry(&mut self, idx: i32, from: usize, to: usize, explicit: bool, calls: i32) {
        self.work(self.anchor, idx, 1, calls);
        let flags = explicit as i32 | ((self.folded as i32) << 1);
        self.out.extend_from_slice(&[ENTRY, idx, from as i32, to as i32, flags, self.main_count - 1]);
    }

    fn answer(&mut self, idx: i32, from: usize, to: usize, trailing: bool) {
        let run = if !self.folded {
            for image in self.flat_images.drain(..) {
                self.out.extend_from_slice(&[IMAGE, image]);
            }
            self.pending_flat = None;
            let pos = idx as usize;
            if self.flat_runs.len() <= pos { self.flat_runs.resize(pos + 1, 0); }
            &mut self.flat_runs[pos]
        } else {
            self.pending_image = None;
            if !self.partition { self.group = None; }
            &mut self.run
        };
        self.out.extend_from_slice(&[RUN, self.anchor, idx, *run, from as i32, to as i32, trailing as i32]);
        *run += 1;
        self.main_count += 1;
    }

    fn flush_images(&mut self) {
        let pending = if self.folded { self.pending_image } else { self.pending_flat };
        if let Some(idx) = pending { self.answer(idx, 0, 0, true); }
    }

    fn assistant(&mut self, idx: i32, role: i32, blocks: &[i32], from: usize, to: usize) {
        // An unsuccessful attempt replaced in this turn stays a single log entry,
        // even if it already streamed prose. Its work still precedes the next answer.
        let retry = role == RETRY;
        let answered = blocks[from..to].contains(&PROSE);
        let mut retry_calls = 0;
        let mut start = from;
        while start < to {
            let prose = blocks[start] == PROSE;
            let mut end = start;
            let mut calls = 0;
            while end < to && (blocks[end] == PROSE) == prose {
                match blocks[end] {
                    IMAGE_TOOL => {
                        if self.folded {
                            self.out.extend_from_slice(&[IMAGE, end as i32]);
                            self.pending_image = Some(idx);
                        } else {
                            // A flat prefix can precede a folded compaction. Its
                            // images wait for a flat answer, the next user or EOF.
                            self.flat_images.push(end as i32);
                            self.pending_flat = Some(idx);
                        }
                        calls += 1;
                    }
                    TOOL => calls += 1,
                    _ => {}
                }
                end += 1;
            }
            if retry {
                retry_calls += calls;
                if !prose && self.folded {
                    self.out.extend_from_slice(&[PRECEDE, start as i32, end as i32]);
                }
            } else if prose {
                self.answer(idx, start, end, false);
            } else {
                self.entry(idx, start, end, !self.folded || answered, calls);
            }
            start = end;
        }
        if retry { self.entry(idx, 0, 0, false, retry_calls); }
        if !answered && role == ERROR { self.answer(idx, 0, 0, false); }
    }

    fn route(&mut self, pos: usize, row: &[i32], blocks: &[i32]) -> bool {
        let (role, idx, a, b) = (row[0], row[1], row[2], row[3]);
        match role {
            USER => {
                self.flush_images();
                self.anchor = idx;
                self.message(pos, -1);
            }
            COMMAND => self.message(pos, self.anchor),
            TRANSLATION if a >= 0 && idx > a => {}
            WORK | COMPACTION | TRANSLATION => self.entry(idx, 0, 0, false, 0),
            UNLISTED => {}
            ASSISTANT | ERROR | RETRY => {
                if idx < 0 || idx as usize >= MAX_WORDS || a < 0 || a > b || b as usize > blocks.len() {
                    return false;
                }
                // No block can belong to two input rows. Bound the aggregate
                // work even for an invalid host passing overlapping ranges.
                if (b - a) as usize > self.remaining_blocks { return false; }
                self.remaining_blocks -= (b - a) as usize;
                self.assistant(idx, role, blocks, a as usize, b as usize);
            }
            ANSWER if self.partition => self.message(pos, -1),
            PROCESS if self.partition => {
                if a > 0 {
                    self.work(idx, 0, a, b);
                    self.out.extend_from_slice(&[COPY_ENTRIES, pos as i32, self.main_count - 1]);
                }
            }
            _ => return false,
        }
        true
    }

    fn build(&mut self, rows: &mut [i32], blocks: &[i32], live: bool) -> bool {
        // A user starts a new attempt chain. Compaction can interrupt one
        // without ending it, so retry detection spans compaction anchors.
        let mut later_assistant = false;
        for row in rows.chunks_exact_mut(4).rev() {
            match row[0] {
                USER => later_assistant = false,
                ASSISTANT | ERROR | RETRY => {
                    if row[0] == ERROR && later_assistant { row[0] = RETRY; }
                    later_assistant = true;
                }
                _ => {}
            }
        }
        let n = rows.len() / 4;
        let mut pos = 0;
        while pos < n {
            let anchor = pos;
            let role = rows[4 * pos];
            // Flat messages belong to the latest user. A compaction anchors
            // folded work but is itself work on that earlier user's turn.
            if self.partition {
                if role == COMPACTION { self.out.push(RESET_WORK); }
                if !self.route(pos, &rows[4 * pos..4 * pos + 4], blocks) { return false; }
            } else {
                self.message(pos, -1);
            }
            pos += 1;
            if !matches!(role, USER | COMPACTION) { continue; }
            let mut end = pos;
            let mut assistant = false;
            while end < n && !matches!(rows[4 * end], USER | COMPACTION) {
                assistant |= matches!(rows[4 * end], ASSISTANT | ERROR | RETRY);
                end += 1;
            }
            self.folded = assistant && !(live && end == n);
            let user = self.anchor;
            if self.folded {
                self.anchor = anchor as i32;
                self.run = 0;
            }
            for i in pos..end {
                if !self.partition && !self.folded {
                    self.message(i, -1);
                } else if !self.route(i, &rows[4 * i..4 * i + 4], blocks) {
                    return false;
                }
            }
            if self.folded {
                self.flush_images();
                self.anchor = user;
                self.folded = false;
                for header in self.turn_groups.drain(..) {
                    self.out[header + 4] = (self.run > 0) as i32;
                }
            }
            pos = end;
        }
        if self.partition { self.flush_images(); }
        true
    }
}

// Synchronous, import-free Wasm. Only initialized words are exposed, never Vec
// headers, and no reference survives a call into JS. Oversize histories stay in JS.
const MAX_WORDS: usize = 400_000;
thread_local! {
    static INPUT: RefCell<Vec<i32>> = const { RefCell::new(Vec::new()) };
    static OUTPUT: RefCell<Vec<i32>> = const { RefCell::new(Vec::new()) };
}

#[unsafe(no_mangle)]
pub extern "C" fn prepare(words: usize) -> *mut i32 {
    if words > MAX_WORDS { return std::ptr::null_mut(); }
    INPUT.with_borrow_mut(|input| {
        input.resize(words, 0);
        input.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn plan(count: usize, mode: i32, live: bool) -> i32 {
    INPUT.with_borrow_mut(|input| {
        if count > input.len() / 4 || !(PLAN..=TIMELINE).contains(&mode) { return -1; }
        let (rows, blocks) = input.split_at_mut(4 * count);
        let mut planner = Planner {
            out: OUTPUT.take(), partition: mode != PLAN, anchor: -1,
            remaining_blocks: blocks.len(), ..Planner::default()
        };
        planner.out.clear();
        let ok = if mode == PARTITION {
            let valid = rows.chunks_exact(4).enumerate().all(|(i, row)| planner.route(i, row, blocks));
            planner.flush_images();
            valid
        } else {
            planner.build(rows, blocks, live)
        };
        let size = planner.out.len();
        OUTPUT.set(planner.out);
        if ok { size as i32 } else { -1 }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn output() -> *const i32 {
    OUTPUT.with_borrow(|out| out.as_ptr())
}

// Two nonnegative 26-bit indices fit exactly in a JS Number. In state results
// the high word is count and zero in the low word denotes the attached tail.
const STRIDE: i32 = 1 << 26;
fn pair(high: i32, low: i32) -> f64 { high as f64 * STRIDE as f64 + low as f64 }

#[unsafe(no_mangle)]
pub extern "C" fn window(op: i32, total: i32, count: i32, end: i32, item: i32, page: i32) -> f64 {
    let right = if end == -1 { total } else { end.clamp(0, total) };
    let left = right - count.clamp(0, right);
    match op {
        0 => pair(left, right),
        1 => pair(count + page, end + 1),
        2 if end == -1 => -1.0,
        2 if right + page >= total => pair(total - left, 0),
        2 => pair(right + page - left, right + page + 1),
        _ if (left..right).contains(&item) => -1.0,
        _ => {
            let start = (item - 4).max(0);
            let stop = (item + 1).max(start + page);
            if stop >= total { pair(total - start, 0) } else { pair(stop - start, stop + 1) }
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn follow(distance: f64, threshold: f64, user: bool, ignored: bool) -> i32 {
    if ignored && !user { 0 } else if distance <= threshold { 1 } else if user { -1 } else { 0 }
}

#[unsafe(no_mangle)]
pub extern "C" fn resize(top: f64, max: f64, previous: f64, width: i32, old_width: i32, pinned: bool) -> bool {
    let moved = old_width != -1 && (width != old_width || top > previous);
    let follow = if moved { pinned } else { (top - previous).abs() <= 1.0 };
    follow && (top - max).abs() > 1.0
}
