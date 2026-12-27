//! Read recorded shell syntax, never execute it. Grouping is flattened for
//! discovery but invalidates exit-status proofs. Script expansion is separate.
use std::mem::take;

#[derive(Default)]
pub struct Command {
    pub words: Vec<String>,
    pub uncertain: bool,
    pub gh: Vec<Vec<String>>,
}
#[derive(Default)]
pub struct Pipeline {
    pub commands: Vec<Command>,
    pub negated: bool,
}
#[derive(Default)]
pub struct List {
    pub pipelines: Vec<Pipeline>,
    pub alternative: bool,
    pub background: bool,
}
impl List {
    pub fn sole(&self) -> Option<&[String]> {
        let [pipeline] = &self.pipelines[..] else { return None };
        let [cmd] = &pipeline.commands[..] else { return None };
        (!pipeline.negated).then_some(cmd.words.as_slice())
    }
}
#[derive(Default)]
pub struct Shell {
    pub lists: Vec<List>,
    pub uncertain: bool,
}

pub fn whitespace(ch: char) -> bool {
    ch == '\u{feff}' || (ch != '\u{85}' && ch.is_whitespace())
}
fn expands(s: &[u8]) -> bool {
    s.contains(&b'`') || s.windows(2).any(|p| matches!(p, b"$(" | b"${"))
}

// Explicit stack: alternating double quotes and substitutions can nest as
// deeply as the transcript, independent of the small Wasm call stack.
fn group_end(s: &[u8], open: usize) -> usize {
    let mut stack = Vec::new();
    let mut opener = s[open];
    let mut i = open + 1;
    while i < s.len() {
        let c = s[i];
        i += 1;
        let closer = match opener { b'(' => b')', b'{' => b'}', _ => opener };
        if c == b'\\' && opener != b'\'' {
            i += 1;
        } else if c == closer {
            let Some(parent) = stack.pop() else { return i };
            opener = parent;
        } else if (matches!(opener, b'(' | b'{') && (c == opener || matches!(c, b'\'' | b'"' | b'`')))
            || (opener == b'"' && c == b'`') {
            stack.push(opener);
            opener = c;
        } else if opener == b'"' && c == b'$' && s.get(i) == Some(&b'(') {
            stack.push(opener);
            opener = b'(';
            i += 1;
        }
    }
    s.len()
}

fn quoted(s: &[u8], word: &mut Vec<u8>) {
    let mut i = 0;
    while i < s.len() {
        let c = s[i];
        if c == b'\\' && i + 1 < s.len() {
            let next = s[i + 1];
            if next != b'\n' {
                if !matches!(next, b'$' | b'`' | b'"' | b'\\') { word.push(c); }
                word.push(next);
            }
            i += 2;
        } else if c == b'`' || (c == b'$' && s.get(i + 1) == Some(&b'(')) {
            let end = group_end(s, i + usize::from(c == b'$'));
            word.extend_from_slice(&s[i..end]);
            i = end;
        } else {
            word.push(c);
            i += 1;
        }
    }
}

struct Here {
    delimiter: Vec<u8>,
    tabs: bool,
    literal: bool,
    command: usize,
}
fn delimiter(source: &str, at: &mut usize, command: usize) -> Option<Here> {
    let s = source.as_bytes();
    let mut i = *at;
    let tabs = s.get(i) == Some(&b'-');
    i += usize::from(tabs);
    while matches!(s.get(i), Some(b' ' | b'\t')) { i += 1; }
    let start = i;
    let mut literal = false;
    let mut delimiter = Vec::new();
    while i < s.len() {
        match s[i] {
            b'\'' | b'"' => {
                let Some(len) = s[i + 1..].iter().position(|c| *c == s[i]) else { break };
                literal = true;
                delimiter.extend_from_slice(&s[i + 1..i + 1 + len]);
                i += len + 2;
            }
            b'\\' => {
                if i + 1 == s.len() { break; }
                literal = true;
                i += 1;
                let ch = source[i..].chars().next()?;
                delimiter.extend_from_slice(&s[i..i + ch.len_utf8()]);
                i += ch.len_utf8();
            }
            b';' | b'&' | b'|' | b'<' | b'>' | b'(' | b')' => break,
            _ => {
                let ch = source[i..].chars().next()?;
                if whitespace(ch) { break; }
                delimiter.extend_from_slice(&s[i..i + ch.len_utf8()]);
                i += ch.len_utf8();
            }
        }
    }
    if i != start { *at = i; }
    (!delimiter.is_empty()).then_some(Here { delimiter, tabs, literal, command })
}

#[derive(Default)]
struct Reader {
    shell: Shell,
    list: List,
    pipeline: Pipeline,
    cmd: Command,
    word: Vec<u8>,
    started: bool,
    continuation: bool,
    group_between: bool,
    // Index of the next simple command. A here-doc may precede its words,
    // or be followed by more commands on the same physical line.
    slot: usize,
    slots: Vec<usize>,
}
impl Reader {
    fn flush(&mut self, budget: &mut usize) -> Option<()> {
        if self.started {
            *budget = budget.checked_sub(1)?;
            let value = String::from_utf8(take(&mut self.word)).ok()?;
            self.started = false;
            self.cmd.uncertain |= self.group_between;
            self.continuation = false;
            if value != "{" && value != "}" { self.cmd.words.push(value); }
        }
        Some(())
    }
    fn separator(&mut self, op: u8, budget: &mut usize) -> Option<()> {
        *budget = budget.checked_sub(1)?;
        self.group_between = false;
        self.continuation = matches!(op, b'|' | b'A' | b'O');
        if self.pipeline.commands.is_empty() && self.cmd.words.first().is_some_and(|s| s == "!") {
            self.pipeline.negated = true;
            self.cmd.words.remove(0);
        }
        self.shell.uncertain |= self.cmd.uncertain;
        if !self.cmd.words.is_empty() {
            self.slots.push(self.slot);
            self.pipeline.commands.push(take(&mut self.cmd));
        } else { self.cmd.uncertain = false; }
        self.slot += 1;
        if op == b'|' { return Some(()); }
        if !self.pipeline.commands.is_empty() { self.list.pipelines.push(take(&mut self.pipeline)); }
        else { self.pipeline.negated = false; }
        if op == b'A' || op == b'O' { self.list.alternative |= op == b'O'; }
        else if !self.list.pipelines.is_empty() {
            self.list.background = op == b'&';
            self.shell.lists.push(take(&mut self.list));
        } else { self.list.alternative = false; }
        Some(())
    }
}

pub fn parse(source: &str, budget: &mut usize) -> Option<Shell> {
    let s = source.as_bytes();
    let mut r = Reader::default();
    let mut docs = Vec::<Here>::new();
    let mut risky_slots = Vec::new();
    let mut i = 0;
    while i < s.len() {
        let c = s[i];
        let next = s.get(i + 1).copied();
        match c {
            b'\\' => {
                if next != Some(b'\n') {
                    r.started = true;
                    if let Some(byte) = next { r.word.push(byte); }
                }
                i += 2;
            }
            b'\'' | b'"' => {
                let end = group_end(s, i);
                let body = &s[i + 1..(end - usize::from(s[end - 1] == c)).max(i + 1)];
                r.started = true;
                if c == b'"' {
                    quoted(body, &mut r.word);
                    r.cmd.uncertain |= expands(body);
                } else { r.word.extend_from_slice(body); }
                i = end;
            }
            _ if c == b'`' || (c == b'$' && matches!(next, Some(b'(' | b'{'))) => {
                let end = group_end(s, i + usize::from(c == b'$'));
                r.started = true;
                r.word.extend_from_slice(&s[i..end]);
                r.cmd.uncertain = true;
                i = end;
            }
            b'#' if !r.started => { i += s[i..].iter().position(|b| *b == b'\n').unwrap_or(s.len() - i); }
            b' ' | b'\t' | b'\r' => { r.flush(budget)?; i += 1; }
            b'\n' => {
                r.flush(budget)?;
                i += 1;
                for doc in docs.drain(..) {
                    let mut risky = false;
                    while i < s.len() {
                        let end = i + s[i..].iter().position(|b| *b == b'\n').unwrap_or(s.len() - i);
                        let mut line = &s[i..end];
                        i = end + 1;
                        if doc.tabs { while line.first() == Some(&b'\t') { line = &line[1..]; } }
                        if line == doc.delimiter { break; }
                        risky |= !doc.literal && expands(line);
                    }
                    if risky {
                        risky_slots.push(doc.command);
                        r.shell.uncertain = true;
                    }
                }
                if !r.continuation { r.separator(b';', budget)?; }
            }
            b'<' if next == Some(b'<') && s.get(i + 2) != Some(&b'<') => {
                r.flush(budget)?;
                i += 2;
                if let Some(doc) = delimiter(source, &mut i, r.slot) {
                    *budget = budget.checked_sub(1)?;
                    docs.push(doc);
                }
            }
            b'&' | b'|' if next != Some(c) && ((c == b'&' && (next == Some(b'>') || r.word.last() == Some(&b'<'))) || r.word.last() == Some(&b'>')) => {
                r.started = true;
                r.word.push(c);
                i += 1;
            }
            b';' | b'&' | b'|' => {
                r.flush(budget)?;
                let op = match (c, next) {
                    (b'&', Some(b'&')) => b'A', (b'|', Some(b'|')) => b'O', _ => c,
                };
                r.separator(op, budget)?;
                i += 1 + usize::from(next == Some(c) || (c == b'|' && next == Some(b'&')));
            }
            b'(' | b')' => {
                // A group touching the end of the last word belongs to that
                // command. A separated group still taints the whole shell.
                r.cmd.uncertain |= r.started;
                r.group_between |= !r.cmd.words.is_empty();
                r.flush(budget)?;
                r.shell.uncertain = true;
                i += 1;
            }
            _ => {
                r.started = true;
                r.cmd.uncertain |= matches!(c, b'{' | b'}' | b'!');
                r.word.push(c);
                i += 1;
            }
        }
    }
    r.flush(budget)?;
    r.separator(b';', budget)?;
    if !risky_slots.is_empty() {
        let commands = r.shell.lists.iter_mut().flat_map(|l| &mut l.pipelines).flat_map(|p| &mut p.commands);
        for (cmd, id) in commands.zip(r.slots) { cmd.uncertain |= risky_slots.binary_search(&id).is_ok(); }
    }
    Some(r.shell)
}
