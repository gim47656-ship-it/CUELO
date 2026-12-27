//! Correlate a complete turn, not just the observations available at launch.
//! A later JSON record may identify an earlier watch, but publication watches
//! only count once their publish run has actually been observed.
use super::github::*;
use std::collections::HashMap;

// Link results refer to immutable packet or static strings. In particular,
// a long shared CLI fallback is never copied once per returned JSON row.
fn text(out: &mut Vec<u32>, s: &str) {
    out.extend([s.as_ptr() as u32,s.len() as u32]);
}

// Wire fields reference an SDK string table. Shell facts are length-prefixed
// UTF-8 inline. Neither lifetime can escape this synchronous reduction.
struct Reader<'a> {
    words: &'a [u32],
    strings: Vec<&'a str>,
}
impl<'a> Reader<'a> {
    fn next(&mut self) -> Option<u32> {
        let (&n,rest) = self.words.split_first()?;
        self.words = rest;
        Some(n)
    }
    fn number(&mut self) -> Option<f64> {
        Some(f64::from_bits(self.next()? as u64 | ((self.next()? as u64) << 32)))
    }
    fn field(&mut self) -> Option<Option<&'a str>> {
        let id = self.next()? as usize;
        if id == 0 { return Some(None); }
        Some(Some(*self.strings.get(id-1)?))
    }
    fn inline(&mut self) -> Option<Option<&'a str>> {
        let len = self.next()? as usize;
        if len == u32::MAX as usize { return Some(None); }
        let (words,rest) = self.words.split_at_checked(len.div_ceil(4))?;
        self.words = rest;
        // SAFETY: initialized words, immutable for the packet lifetime. The
        // selected range contains len bytes, with at most three padding bytes.
        let bytes = unsafe { std::slice::from_raw_parts(words.as_ptr().cast::<u8>(),len) };
        Some(Some(std::str::from_utf8(bytes).ok()?))
    }
}

const DONE: u32 = 0;
const PASSED: u32 = 1;
const UNOBSERVED: u32 = 3;
const UNVERIFIED: u32 = 4;
const FAILED: u32 = 6;
fn verdict(conclusion: &str) -> Option<u32> {
    match conclusion {
        "success" => Some(PASSED),
        "failure"|"cancelled"|"timed_out"|"startup_failure" => Some(FAILED),
        _ => None,
    }
}
fn ci(workflow: &str) -> bool {
    ["ci","ci.yml",".github/workflows/ci.yml"].iter().any(|w| workflow.eq_ignore_ascii_case(w))
}
fn same_commit(a: &str, b: &str) -> bool {
    let (short,long) = if a.len() <= b.len() { (a,b) } else { (b,a) };
    short.len() >= 7 && long.bytes().all(|c| c.is_ascii_hexdigit()) && long[..short.len()].eq_ignore_ascii_case(short)
}
fn same_repo(a: &str,b: &str) -> bool {
    a.eq_ignore_ascii_case(b) || ((!a.is_ascii() || !b.is_ascii()) && a.to_lowercase() == b.to_lowercase())
}
fn title_matches(shown: &str,title: &str) -> bool {
    shown == title || shown.strip_suffix('…').is_some_and(|prefix| {
        // Escaped UTF-16 surrogates and sentinel code units occupy two
        // characters on the wire but still count as one in the source title.
        title.starts_with(prefix) && prefix.encode_utf16().filter(|c| *c != 0xe000).take(20).count() == 20
    })
}

struct Run<'a> {
    order: u32,
    id: Option<&'a str>,
    repo: Option<&'a str>,
    sha: &'a str,
    branch: &'a str,
    workflow: &'a str,
    title: &'a str,
    outcome: Option<u32>,
    conclusion: &'a str,
}
impl Run<'_> {
    fn successful_head(&self) -> bool {
        self.outcome == Some(PASSED) && !self.sha.is_empty() && !self.branch.is_empty()
            && self.repo.is_some_and(|s| !s.is_empty()) && ci(self.workflow)
    }
}
struct Published<'a> { order: u32, sha: Option<&'a str>, repo: Option<&'a str> }
struct Head<'a> { order: u32, repo: &'a str, reference: &'a str, sha: Option<&'a str> }
#[derive(Clone,Copy)]
struct Commit<'a> { order: u32, sha: &'a str, title: &'a str }
struct Call<'a> { kind: u32, id: Option<&'a str>, filter: Option<&'a str> }
#[derive(Default)]
struct Query<'a> {
    calls: Vec<Call<'a>>,
    exit: bool,
    unjudged: Option<&'a str>,
    unchanged: Option<&'a str>,
    records: std::ops::Range<usize>,
}
impl Query<'_> {
    fn lists_commit(&self, sha: &str) -> bool {
        !self.calls.is_empty() && self.calls.iter().all(|c| c.filter.is_some_and(|f| f.eq_ignore_ascii_case(sha)))
    }
}
#[derive(Default)]
struct Trail<'a> {
    runs: Vec<Run<'a>>,
    by_id: HashMap<&'a str,Vec<usize>>,
    published: HashMap<&'a str,Published<'a>>,
    queries: Vec<(u32,Query<'a>)>,
    heads: Vec<Head<'a>>,
    prior: Vec<(&'a str,&'a str,&'a str)>,
}

fn table_entry(line: &str,filtered: bool) -> Option<(&str,Option<&str>)> {
    if !filtered && !PUBLISH.iter().any(|name| line.contains(name)) { return None; }
    let mut id = None;
    let mut sha = None;
    for word in line.split(|c:char| c != '_' && !c.is_ascii_alphanumeric()) {
        if (9..=12).contains(&word.len()) && word.bytes().all(|b| b.is_ascii_digit()) {
            if id.is_some() { return None; }
            id = Some(word);
        }
        if sha.is_none() && (7..=40).contains(&word.len()) && word.bytes().all(|b| b.is_ascii_hexdigit())
            && word.bytes().any(|b| b.is_ascii_alphabetic()) { sha = Some(word); }
    }
    Some((id?,sha))
}
impl<'a> Trail<'a> {
    fn publish(&mut self, order: u32, id: &'a str, sha: Option<&'a str>, repo: Option<&'a str>) {
        let known = self.published.entry(id).or_insert(Published { order,sha,repo });
        if known.sha.is_none() && sha.is_some() { known.sha = sha; known.repo = repo; }
    }
    fn observe(&mut self,r: &mut Reader<'a>) -> Option<()> {
        let order = r.next()?;
        let record = r.next()?;
        // A failed API lookup still supersedes its earlier ref. Legacy JSON
        // evidence only required a zero exit and a non-error tool result.
        let raw_gh = record & 4 != 0;
        let successful = raw_gh && record & 9 == 1;
        let run_records = record & 19 == 17;
        let flags = r.next()?;
        let repo = r.inline()?;
        let branch = r.inline()?;
        let workflow = r.inline()?;
        let filter = r.inline()?;
        let fallback_id = r.inline()?;
        let table_repo = if flags & TABLE != 0 { r.inline()? } else { None };
        let unchanged = if flags & NO_CHANGE != 0 { r.inline()? } else { None };
        let mut query = Query { exit: flags & WATCH_EXIT != 0, ..Query::default() };
        let head_start = self.heads.len();
        let mut head_mode = 0;
        for _ in 0..r.next()? {
            let kind = r.next()?;
            let id = r.inline()?;
            let filter = if kind & 3 == LIST { r.inline()? } else { None };
            query.calls.push(Call { kind,id,filter });
            let mode = r.next()?;
            if mode != 0 {
                head_mode = mode;
                let repo = r.inline()??;
                let reference = r.inline()??;
                if raw_gh { self.heads.push(Head { order,repo,reference,sha:None }); }
            }
        }
        let first_line = r.field()?;
        let json_sha = r.field()?;
        if successful && self.heads.len() == head_start+1 {
            let value = match head_mode { 2 => first_line, 3 => json_sha, _ => None };
            self.heads[head_start].sha = value.filter(|s| full_sha(s));
        }
        if let Some(output) = r.field()? && successful && output.split('\n').any(|line| line.trim_matches(super::shell::whitespace) == NOTHING) {
            query.unchanged = unchanged;
        }
        let start = self.runs.len();
        let mut ended = 0;
        for _ in 0..r.next()? {
            let id = r.field()?.or(fallback_id);
            let repo = r.field()?.or(repo);
            let sha = r.field()?.or(filter);
            let complete = r.field()? == Some("completed");
            let conclusion = r.field()?;
            let branch = r.field()?.or(branch).unwrap_or("");
            let workflow = r.field()?.or(workflow).unwrap_or("");
            let title = r.field()?.unwrap_or("");
            let outcome = if complete { conclusion.and_then(verdict) } else { None };
            if flags & WATCH_JSON != 0 && complete && let Some(value) = conclusion {
                ended += 1;
                query.unjudged = (ended == 1 && outcome.is_none() && !value.is_empty()).then_some(value);
            }
            let Some(sha) = sha else { continue };
            if !run_records || flags & RUNS == 0 { continue; }
            if let Some(id) = id.filter(|id| !id.is_empty()) {
                self.by_id.entry(id).or_default().push(self.runs.len());
                if publish(workflow) && !sha.is_empty() { self.publish(order,id,Some(sha),repo); }
            }
            self.runs.push(Run { order,id,repo,sha,branch,workflow,title,outcome,conclusion:conclusion.unwrap_or("") });
        }
        query.records = start..self.runs.len();
        for _ in 0..r.next()? {
            let line = r.field()??;
            if successful && let Some((id,sha)) = table_entry(line,flags & FILTERED != 0) {
                self.publish(order,id,sha,table_repo);
            }
        }
        self.queries.push((order,query));
        Some(())
    }
    fn query(&self, order: u32) -> Option<&Query<'a>> {
        let i = self.queries.binary_search_by_key(&order, |(at,_)| *at).ok()?;
        Some(&self.queries[i].1)
    }
    fn matches(&self,run: &Run,commit: Commit) -> bool {
        if same_commit(run.sha,commit.sha) { return true; }
        let Some(repo) = run.repo.filter(|s| !s.is_empty()) else { return false };
        if commit.title.is_empty() || run.title.is_empty() || run.order <= commit.order || !ci(run.workflow)
            || !title_matches(run.title,commit.title) { return false; }
        self.published.values().any(|p| p.order > commit.order && p.sha.is_some_and(|s| same_commit(s,commit.sha))
            && p.repo.is_some_and(|other| !same_repo(repo,other)))
    }
    fn publication(&self,commit: Commit,watched: &[(u32,&str)],out: &mut Vec<u32>) -> bool {
        let watch = watched.iter().find(|&&(order,id)| self.published.get(id).is_some_and(|run| {
            order > commit.order && run.order > commit.order && run.order <= order
                && run.sha.is_some_and(|s| s.eq_ignore_ascii_case(commit.sha))
        }));
        if let Some(&(order,id)) = watch {
            // JS Map semantics: first insertion determines iteration order;
            // even an unreadable later SHA invalidates the earlier observation.
            let mut latest: Vec<&Head> = Vec::new();
            let mut positions = HashMap::new();
            for head in self.heads.iter().filter(|h| h.order > order) {
                let mut key = head.repo.to_lowercase();
                key.push('#');
                key.push_str(head.reference);
                let position = *positions.entry(key).or_insert(latest.len());
                if position == latest.len() { latest.push(head); } else { latest[position] = head; }
            }
            for head in latest {
                let Some(sha) = head.sha.filter(|s| !s.eq_ignore_ascii_case(commit.sha)) else { continue };
                let repo = head.repo.to_lowercase();
                let hash = sha.to_ascii_lowercase();
                let prior = self.prior.iter().any(|&(r,s,b)| r == repo && s == hash && b == head.reference);
                if prior || self.runs.iter().any(|run| run.order < commit.order && run.successful_head()
                    && run.repo.is_some_and(|repo| same_repo(repo,head.repo)) && run.branch == head.reference && sha.eq_ignore_ascii_case(run.sha)) {
                    out.push(1);
                    for s in [head.repo,head.reference,sha,id] { text(out,s); }
                    return false;
                }
            }
        }
        if self.queries.iter().any(|(order,q)| *order > commit.order && q.unchanged.is_some_and(|s| s.eq_ignore_ascii_case(commit.sha))) {
            out.push(2);
            text(out,commit.sha);
            return true;
        }
        out.push(0);
        false
    }
}

#[derive(Default)]
struct Patch<'a> {
    index: u32,
    order: u32,
    action: u32,
    flags: u32,
    outcome: u32,
    first: &'a str,
    second: &'a str,
    targets: Vec<&'a str>,
}
impl Patch<'_> {
    fn emit(&self,out: &mut Vec<u32>) {
        out.extend([self.index,self.action,self.flags,self.outcome,self.targets.len() as u32]);
        for id in &self.targets { text(out,id); }
        text(out,self.first);
        text(out,self.second);
    }
}
#[derive(Default)]
struct History<'a> {
    current: Option<Commit<'a>>,
    candidate: Option<Commit<'a>>,
    edited: bool,
    mixed: Vec<(u32,&'a str)>,
    watched: Vec<(u32,&'a str)>,
    patches: Vec<Patch<'a>>,
}
impl<'a> History<'a> {
    fn link(&mut self,t: &Trail<'a>,index: u32,order: u32,flags: u32) {
        let Some(q) = t.query(order) else { return };
        let refused = flags & 256 != 0;
        let compound = flags & 512 != 0;
        let mut patch = Patch { index,order,outcome:flags & 15,flags:q.exit as u32,..Patch::default() };
        if patch.outcome == FAILED && let Some(remark) = q.unjudged {
            patch.action = 2;
            patch.first = remark;
            patch.outcome = UNVERIFIED;
        }
        let mut all_publish = !q.calls.is_empty();
        let mut watches_publish = true;
        let mut watch = None;
        for call in &q.calls {
            let kind = call.kind & 3;
            let publish = call.kind & PUBLISH_CALL != 0 || call.id.is_some_and(|id| t.published.get(id).is_some_and(|p| p.order <= order));
            all_publish &= publish;
            if kind == WATCH {
                if watch.is_none() { watch = Some(call.id); }
                watches_publish &= publish;
            }
            if let Some(id) = call.id { patch.targets.push(id); }
        }
        if patch.targets.len() != q.calls.len() { patch.targets.clear(); }
        if !refused && let Some(commit) = self.current {
            if let Some(id) = watch {
                if watches_publish {
                    if !all_publish && matches!(patch.outcome,PASSED|FAILED) {
                        if let Some(id) = id && patch.outcome == PASSED { self.mixed.push((order,id)); }
                        patch.action = 3;
                        patch.outcome = UNVERIFIED;
                    }
                } else if let Some(id) = id && let Some(records) = t.by_id.get(id) {
                    let sha = t.runs[records[0]].sha;
                    if !sha.is_empty() {
                        if records.iter().any(|&i| t.matches(&t.runs[i],commit)) {
                            if self.edited && patch.outcome == PASSED { patch.flags |= 2; }
                        } else if matches!(patch.outcome,PASSED|FAILED) {
                            patch.action = 4;
                            patch.first = id;
                            patch.second = sha;
                            patch.outcome = UNVERIFIED;
                        }
                    }
                }
            } else if patch.outcome == UNVERIFIED {
                // Select the first matching run *before* testing its conclusion.
                // A later success must not displace an earlier pending run.
                let record = t.runs[q.records.clone()].iter().find(|run| ci(run.workflow) && t.matches(run,commit));
                if let Some(run) = record && let Some(outcome) = run.outcome {
                    patch.action = 5;
                    patch.outcome = outcome;
                    patch.first = run.id.unwrap_or("?");
                    patch.second = run.conclusion;
                    if self.edited && outcome == PASSED { patch.flags |= 2; }
                }
            }
        }
        if patch.outcome == PASSED && let Some(Some(id)) = watch { self.watched.push((order,id)); }
        if !refused && !compound && all_publish {
            patch.action = 1;
            if matches!(patch.outcome,PASSED|UNVERIFIED) { patch.outcome = DONE; }
            patch.flags = 0;
            patch.targets.clear();
        }
        self.patches.push(patch);
    }
}

// The host supplies Date.parse for ISO UTC lines so legacy calendar behavior
// stays identical across runtimes. Rust owns revision selection and closure.
struct Log<'a> { order: u32, at: f64, line: &'a str }
fn word_end(s: &str) -> bool {
    !s.as_bytes().first().is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
}
fn revision(s: &str) -> Option<&str> {
    let n = s.bytes().take_while(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()).count();
    ((7..=40).contains(&n) && word_end(&s[n..])).then_some(&s[..n])
}
fn deployment<'a>(logs: &[Log<'a>], index: u32, order: u32, since: f64, mut wanted: Option<&'a str>) -> Option<Patch<'a>> {
    for log in &logs[logs.partition_point(|l| l.order < order)..] {
        if !(log.at >= since) { continue; }
        let Some(tail) = log.line.get(21..) else { continue };
        let Some(target) = wanted else {
            if let Some((old,sha)) = tail.strip_prefix("START old=").and_then(|s| s.split_once(" target="))
                && !old.chars().any(super::shell::whitespace) { wanted = revision(sha); }
            continue;
        };
        if let Some(sha) = tail.strip_prefix("READY ").and_then(revision) && same_commit(sha,target) {
            return Some(Patch { index,order,action:6,outcome:PASSED,first:&log.line[..20],second:sha,..Patch::default() });
        }
        if ["ROLLED_BACK","ROLLBACK_FAILED","FAIL"].iter().any(|tag| tail.strip_prefix(tag).is_some_and(word_end)) {
            return Some(Patch { index,order,action:7,outcome:FAILED,first:log.line,..Patch::default() });
        }
    }
    None
}

pub fn link(words: &[u32], strings: &str, heads_only: bool, out: &mut Vec<u32>) -> Option<()> {
    let mut r = Reader { words, strings: strings.split('\0').collect() };
    let mut trail = Trail::default();
    let mut history = History::default();
    let mut logs = Vec::new();
    while !r.words.is_empty() {
        match r.next()? {
            1 => trail.observe(&mut r)?,
            2 => trail.prior.push((r.field()??,r.field()??,r.field()??)),
            3 => logs.push(Log { order:r.next()?, at:r.number()?, line:r.field()?? }),
            // A bounded-out trail cannot tell whether a successful watch
            // was for another commit. Retain failure and pending evidence.
            5 => {
                let index = r.next()?;
                let outcome = r.next()?;
                let outcome = if outcome == PASSED { UNVERIFIED } else { outcome };
                history.patches.push(Patch { index,outcome,flags:1,..Patch::default() });
            }
            4 => {
                let index = r.next()?;
                let order = r.next()?;
                let kind = r.next()?;
                let flags = r.next()?;
                let outcome = flags & 15;
                match kind {
                    1 if outcome == DONE && flags & 768 == 0 => history.edited = true,
                    1 => (),
                    2 => {
                        let sha = r.field()?.unwrap_or("");
                        let title = r.field()?.unwrap_or("");
                        if outcome == DONE {
                            let commit = Commit { order,sha,title };
                            history.candidate = full_sha(sha).then_some(commit);
                            if !sha.is_empty() { history.current = Some(commit); history.edited = false; }
                        }
                    }
                    3 => history.link(&trail,index,order,flags),
                    4 => {
                        let revision = r.field()?;
                        let launched = r.number()?;
                        let wall = r.number()?;
                        let since = ((launched-wall)/1000.).floor()*1000.;
                        if matches!(outcome,UNVERIFIED|UNOBSERVED) && let Some(patch) = deployment(&logs,index,order,since,revision) {
                            history.patches.push(patch);
                        }
                    }
                    _ => return None,
                }
            }
            _ => return None,
        }
    }
    if heads_only {
        out.push(0);
        for run in trail.runs.iter().filter(|run| run.successful_head()) {
            for value in [run.repo?,run.sha,run.branch,run.workflow] { text(out,value); }
            out[0] += 1;
        }
        return Some(());
    }
    if let Some(commit) = history.candidate {
        // Mixed watch/query evidence was historically recorded during linking,
        // before the separate chronological pass over ordinary watches.
        history.mixed.extend(history.watched);
        if trail.publication(commit,&history.mixed,out) {
            for patch in &mut history.patches {
                if patch.order <= commit.order || patch.outcome != UNVERIFIED { continue; }
                if let Some(q) = trail.query(patch.order) && (q.unchanged.is_some_and(|s| s.eq_ignore_ascii_case(commit.sha)) || q.lists_commit(commit.sha)) {
                    patch.flags |= 4;
                }
            }
        }
    } else { out.push(0); }
    out.push(history.patches.len() as u32);
    for patch in history.patches { patch.emit(out); }
    Some(())
}
