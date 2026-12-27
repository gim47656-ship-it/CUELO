//! Classify stored OMP tool failures without executing shell syntax. The
//! caller streams UTF-16 pages synchronously; only parser state survives a
//! page, not the evidence. Unicode whitespace follows ECMAScript, not libc.
use super::text;

const FAILED: u32 = 1;
const NO_MATCH: u32 = 2;
const CANCELLED: u32 = 3;
const NEED_COMMAND: u32 = 4;
const SKIP: &str = "실행하지 않음: 이 호출이 실행되기 전에 사용자 메시지가 도착했다";
const EXIT: &[u8] = b"Command exited with code ";

pub(super) fn space(c: u16) -> bool {
    matches!(c, 9..=13 | 32 | 0xa0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
}

fn ascii(c: u16) -> u8 {
    if c < 128 { c as u8 } else { 255 }
}

#[derive(Default)]
struct Output {
    first: bool,
    line: [u8; 32],
    len: usize,
    last: u8,
    skip: bool,
    cancelled: bool,
    aborted: bool,
    blank: bool,
    notice: bool,
    nondigit: bool,
    shell_error: bool,
    seen: [u8; 32],
}

impl Output {
    fn aborted_line(&self) -> bool {
        let line = &self.line[..self.len.min(self.line.len())];
        (self.first && matches!(line, b"Command aborted" | b"[aborted]"))
            || (self.blank && matches!(line, b"[Command aborted]" | b"[aborted]"))
    }

    fn feed(&mut self, input: &[u16]) {
        if self.first && self.len == 0 {
            self.skip = SKIP.encode_utf16().enumerate().all(|(i, c)| input.get(i) == Some(&c));
        }
        for &unit in input {
            let c = ascii(unit);
            if c == b'\n' {
                let empty = self.len == 0;
                self.notice = self.aborted && empty;
                self.aborted = self.aborted_line();
                self.blank = !self.first && empty;
                self.first = false;
                self.len = 0;
                self.nondigit = false;
                self.seen.fill(0);
                continue;
            }
            if self.len < self.line.len() { self.line[self.len] = c; }
            if self.len >= EXIT.len() && !c.is_ascii_digit() { self.nondigit = true; }
            self.len += 1;
            self.last = c;
            if self.first && c == b']' && self.len <= self.line.len() {
                self.cancelled |= matches!(&self.line[..self.len], b"[cancelled]" | b"[Command cancelled]");
            }
            // Fixed markers fit in the ring. Compare only on potential last
            // characters, including a marker that crosses the page boundary.
            // Compare before writing: the prefix of the longest marker
            // occupies all 32 previous bytes.
            if !self.shell_error {
                self.shell_error = match c {
                    b'y' => self.ends(b": No such file or directory") || self.ends(b": Not a directory"),
                    b'd' => self.ends(b": command not found") || self.ends(b": Permission denied"),
                    b'r' => self.ends(b"syntax error"),
                    b')' => self.ends(b"Traceback (most recent call last)"),
                    _ => false,
                };
            }
            self.seen[(self.len - 1) % self.seen.len()] = c;
        }
    }

    fn ends(&self, needle: &[u8]) -> bool {
        self.len >= needle.len() && needle.iter().rev().enumerate().all(|(i, &c)| {
            if i == 0 { self.last == c } else { self.seen[(self.len - 1 - i) % self.seen.len()] == c }
        })
    }

    fn finish(&self, bash: bool) -> u32 {
        if self.skip { return CANCELLED; }
        if !bash { return FAILED; }
        if self.len > EXIT.len() && self.line.starts_with(EXIT) && !self.nondigit {
            // A final exit line takes precedence over an apparent cancellation
            // in the command's own stdout. Only literal exit 1 can be a miss.
            return if self.len == EXIT.len() + 1 && self.last == b'1' && !self.shell_error {
                NEED_COMMAND
            } else { FAILED };
        }
        if self.cancelled || self.aborted_line()
            || (self.notice && self.len >= 2 && self.line[0] == b'[' && self.last == b']') {
            CANCELLED
        } else { FAILED }
    }
}

#[derive(Default, PartialEq, Copy, Clone)]
enum Join { #[default] Sequence, Pipe, And, Or }

#[derive(Default)]
struct Segment {
    head: [u8; 6],
    size: usize,
    word_done: bool,
    tail: [u8; 16],
    hidden: bool,
}

impl Segment {
    fn push(&mut self, unit: u16) {
        let c = if space(unit) { b' ' } else { ascii(unit) };
        if c == b' ' {
            if self.size == 0 { return; }
            self.word_done = true;
            if self.tail[15] == b' ' { return; }
        } else if !self.word_done && self.size < self.head.len() {
            self.head[self.size] = c;
            self.size += 1;
        }
        if !self.hidden {
            self.tail.copy_within(1.., 0);
            self.tail[15] = c;
            self.hidden = match c {
                b'l' => [b"2>/dev/null".as_slice(), b"2> /dev/null", b"&>/dev/null", b"&> /dev/null"]
                    .iter().any(|suffix| self.tail.ends_with(suffix)),
                b'-' => self.tail.ends_with(b"2>&-"),
                b'1' => self.tail.ends_with(b">/dev/null 2>&1") || self.tail.ends_with(b"> /dev/null 2>&1"),
                _ => false,
            };
        }
    }
}

#[derive(Default)]
struct Shell {
    segment: Segment,
    join: Join,
    previous: bool,
    cd: bool,
    check: bool,
    ran: bool,
    hidden: bool,
    quote: u8,
    escaped: bool,
    comment: bool,
    can_comment: bool,
    pending: u8,
    less: u32,
    reject: bool,
}

impl Shell {
    fn flush(&mut self, next: Join) {
        if self.segment.size == 0 {
            if self.previous && (next != Join::Sequence || self.join == Join::Sequence) { self.join = next; }
        } else {
            let segment = core::mem::take(&mut self.segment);
            // Track whether the last pipeline ran. A preceding && chain is
            // reliable only when every predecessor is a visible cd check.
            self.ran = match self.join {
                Join::And => self.ran && self.cd,
                Join::Pipe => self.ran,
                _ => true,
            };
            self.reject |= self.hidden;
            self.hidden = segment.hidden;
            let word = &segment.head[..segment.size];
            self.cd = word == b"cd";
            self.check = matches!(word, b"grep" | b"egrep" | b"fgrep" | b"rg" | b"pgrep" | b"diff" | b"cmp" | b"test" | b"[" | b"[[");
            self.previous = true;
            self.join = next;
        }
        self.can_comment = true;
    }

    fn feed(&mut self, input: &[u16]) {
        for &unit in input {
            let c = ascii(unit);
            if self.comment {
                if c != b'\n' { continue; }
                self.comment = false;
            }
            if self.pending != 0 {
                let prev = core::mem::take(&mut self.pending);
                if prev == c {
                    self.flush(if c == b'&' { Join::And } else { Join::Or });
                    continue;
                }
                if prev == b'|' { self.flush(Join::Pipe); }
                else { self.segment.push(prev as u16); self.can_comment = false; }
            }
            if self.escaped {
                self.escaped = false;
                self.can_comment = false;
                // An escaped '<' still borders the following run of '<'
                // characters, so the remainder cannot start a bare heredoc.
                if c == b'<' && self.quote == 0 { self.less = 3; }
            } else if self.quote != 0 {
                if c == self.quote { self.quote = 0; }
                else if c == b'\\' && self.quote == b'"' { self.escaped = true; }
            } else {
                if c != b'<' {
                    self.reject |= self.less == 2;
                    self.less = 0;
                }
                match c {
                    b'<' => self.less += 1,
                    b'#' if self.can_comment => { self.comment = true; continue; }
                    b'\\' => self.escaped = true,
                    b'\'' | b'"' => self.quote = c,
                    b'|' | b'&' => { self.pending = c; continue; }
                    b';' | b'\n' => { self.flush(Join::Sequence); continue; }
                    _ => (),
                }
                self.can_comment = space(unit);
            }
            self.segment.push(unit);
        }
    }

    fn finish(&mut self) -> u32 {
        if self.pending == b'&' { self.segment.push(b'&' as u16); }
        self.flush(Join::Sequence);
        if !self.reject && self.less != 2 && self.quote == 0 && self.ran && self.check { NO_MATCH } else { FAILED }
    }
}

// The first page always resets the parser. There are no host callbacks or
// awaits between pages. Release all parser state on the final page.
static mut OUTPUT: Option<Output> = None;
static mut COMMAND: Option<Shell> = None;

#[unsafe(no_mangle)]
pub extern "C" fn failure(units: usize, first: bool, last: bool, bash: bool, command: bool) -> u32 {
    let Some(input) = text(units) else { return 0 };
    if command {
        let state = unsafe { &mut *core::ptr::addr_of_mut!(COMMAND) };
        if first { *state = Some(Shell { can_comment: true, ..Shell::default() }); }
        let Some(parser) = state else { return 0 };
        parser.feed(input);
        if last { state.take().unwrap().finish() } else { 0 }
    } else {
        let state = unsafe { &mut *core::ptr::addr_of_mut!(OUTPUT) };
        if first { *state = Some(Output { first: true, ..Output::default() }); }
        let Some(parser) = state else { return 0 };
        parser.feed(input);
        if last { state.take().unwrap().finish(bash) } else { 0 }
    }
}
