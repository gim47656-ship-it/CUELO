use super::{RefCell, Slots};
use std::collections::VecDeque;

const LIMIT: u32 = 16 * 1024 * 1024;
const FRAME_MS: u32 = 33;
#[unsafe(no_mangle)] pub fn sse_limit() -> u32 { LIMIT }

// Slots are dense within a frame. Keep a bounded move-to-tail list so a
// backlogged client never makes interleaved progress updates quadratic.
#[derive(Default)]
struct PendingTools {
    links: Vec<(usize, usize)>,
    head: usize,
    tail: usize,
}
impl PendingTools {
    fn update(&mut self, slot: usize) {
        if slot == self.tail { return; }
        if self.links.len() <= slot { self.links.resize(slot + 1, (0, 0)); }
        let (prev, next) = self.links[slot];
        if next != 0 {
            if prev == 0 { self.head = next; }
            else { self.links[prev].1 = next; }
            self.links[next].0 = prev;
        }
        if self.tail == 0 { self.head = slot; }
        else { self.links[self.tail].1 = slot; }
        self.links[slot] = (self.tail, 0);
        self.tail = slot;
    }
    fn pop(&mut self) -> u32 {
        let slot = self.head;
        if slot == 0 { return 0; }
        self.head = self.links[slot].1;
        self.links[slot] = (0, 0);
        if self.head == 0 { self.tail = 0; }
        else { self.links[self.head].0 = 0; }
        slot as u32
    }
}

// The Web Streams controller owns the byte buffer and exposes remaining
// capacity, including reads made asynchronously by the HTTP server.
#[derive(Default)]
struct Stream {
    stopping: bool,
    closed: bool,
    timer: bool,
    update: bool,
    tools: PendingTools,
    entries: bool,
    chat: bool,
    pending: bool,
    attached: bool,
    replaying: bool,
    dialog: Option<u32>,
    questions: VecDeque<u32>,
    cursor: Vec<u16>,
    maintenance: Vec<u16>,
    changes: VecDeque<(u32, u32)>,
}
thread_local! { static STREAMS: RefCell<Slots<Stream>> = const { RefCell::new(Slots::new()) }; }
fn stream<R>(id: usize, f: impl FnOnce(&mut Stream) -> R) -> R {
    STREAMS.with_borrow_mut(|streams| f(streams.get(id)))
}
#[unsafe(no_mangle)]
pub fn stream_open(entries: bool, chat: bool, pending: bool) -> usize {
    STREAMS.with_borrow_mut(|streams| streams.put(Stream {
        entries, chat, pending, replaying: true, ..Stream::default()
    }))
}
#[unsafe(no_mangle)]
pub fn stream_free(id: usize) { STREAMS.with_borrow_mut(|s| { s.remove(id); }); }

const WRITE: u32 = 1;
const CLOSE: u32 = 2;
const OVERFLOW: u32 = 3;
const STOP_NOTICE: u32 = 4;
#[unsafe(no_mangle)]
pub fn transport(id: usize, action: u32, size: f64) -> u32 {
    stream(id, |s| {
        if s.closed { return 0; }
        match action {
            1 if size <= 0. => { s.closed = true; OVERFLOW }
            1 => WRITE,
            2 => { s.closed = true; CLOSE }
            3 if !s.stopping => { s.stopping = true; STOP_NOTICE }
            3 => 0,
            4 => (size < LIMIT as f64) as u32,
            _ => unreachable!(),
        }
    })
}

// Slot 1 is the cumulative message. Each tool has its own opaque slot.
// Move an updated tool to the tail so interleaved updates retain last-write
// order. A boundary flush must not reorder or discard a terminal event.
#[unsafe(no_mangle)]
pub fn frame(id: usize, policy: u32, slot: u32) -> i32 {
    stream(id, |s| {
        match policy {
            0 => {
                if slot == 1 { s.update = true; }
                else { s.tools.update(slot as usize); }
                if s.timer { return 0; }
                s.timer = true;
                FRAME_MS as i32
            }
            1 => FRAME_MS as i32,
            2 | 3 => { s.timer = false; -(policy as i32) }
            _ => unreachable!(),
        }
    })
}
#[unsafe(no_mangle)]
pub fn frame_next(id: usize) -> u32 {
    stream(id, |s| {
        if s.update { s.update = false; 1 } else { s.tools.pop() }
    })
}

// Snapshot subscriptions never boot a saved session. Fence asynchronous
// reads as soon as a live wrapper takes over; advance only on accepted sends.
#[unsafe(no_mangle)]
pub fn subscription(id: usize, action: u32, value: u32) -> u32 {
    stream(id, |s| match action {
        0 => { s.attached = true; 1 }
        1 => { s.replaying = false; if !s.attached { 1 } else if s.entries { 2 } else if s.chat { 3 } else { 4 } }
        2 if s.attached => 0,
        2 if value == 0 => 1, // unknown leaf; read the saved snapshot
        2 | 4 => super::registry::KEY.with_borrow(|key| (*key != s.cursor) as u32),
        3 => super::registry::KEY.with_borrow(|key| { s.cursor.clone_from(key); 1 }),
        5 => s.questions.pop_front().or_else(|| s.dialog.take()).unwrap_or(0),
        6 => (!s.attached) as u32,
        7 => super::registry::KEY.with_borrow(|key| {
            if *key == s.maintenance { return 0; }
            s.maintenance.clone_from(key);
            1
        }),
        _ => unreachable!(),
    })
}

// Classify before projection. Large message payloads stay on the JS side;
// opaque replay data is omitted only on the frames actually sent to chat.
#[unsafe(no_mangle)]
pub fn route_event(id: usize, kind: u32, slot: u32) -> u32 {
    stream(id, |s| {
        if s.entries { return match kind { 1 => 1, 2 => 2, _ => 0 }; }
        match kind {
            1 | 3 => 0,
            4 => 3, // tool progress
            5 => 4, // SDK loop-end wire
            6 | 7 if s.replaying => {
                if s.pending || kind == 7 { s.questions.push_back(slot); }
                else { s.dialog = Some(slot); }
                5
            }
            _ => 6,
        }
    })
}
#[unsafe(no_mangle)]
pub fn project(id: usize, kind: u32, assistant: bool) -> u32 {
    stream(id, |s| match kind {
        1 if s.entries => 1,
        2 if s.chat => 2,
        3 if s.chat && !assistant => 3,
        // A cumulative update is projected only when it leaves the queue.
        4 => 8 | if s.chat && assistant { 4 } else { 0 },
        3 | 5 if s.chat && assistant => 4,
        _ => 0,
    })
}

// Queue transitions in snapshot order; each session emits start before wait
// and clear before stop. A failure is a separate event after the snapshot.
#[unsafe(no_mangle)]
pub fn change(id: usize, slot: u32, mask: u32) {
    stream(id, |s| if mask != 0 { s.changes.push_back((slot, mask)); });
}
#[unsafe(no_mangle)]
pub fn change_next(id: usize) -> u32 {
    stream(id, |s| {
        let Some((slot, mask)) = s.changes.front_mut() else { return 0; };
        let kind = mask.trailing_zeros();
        let result = (*slot << 3) | (kind + 1);
        *mask &= *mask - 1;
        if *mask == 0 { s.changes.pop_front(); }
        result
    })
}
