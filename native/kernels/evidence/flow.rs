//! Per-turn state machine. Keys are dense host-interned identities (not
//! hashes); transcripts, paths, job records and object identity stay on host.
const INVESTIGATE: usize = 0;
const EDIT: usize = 1;
const CHECK: usize = 2;
const REVIEW: usize = 3;
const COMMIT: usize = 4;
const CI: usize = 5;
const DEPLOY: usize = 6;
const NONE: usize = 7;

// The first seven values are also check severity in ascending order.
const DONE: u32 = 0;
const PASSED: u32 = 1;
const STALE: u32 = 2;
const UNVERIFIED: u32 = 4;
const RUNNING: u32 = 5;
const FAILED: u32 = 6;
const WAITING: u32 = 7;
const SKIPPED: u32 = 8;
const NOT_NEEDED: u32 = 9;
const DISPATCH: u32 = 1 << 8;
const RECORD_ONLY: u32 = 1 << 9;
const DOCS: u32 = 1 << 10;
const UNUSABLE: u32 = 1 << 11;
const EXCLUDED: u32 = 1 << 12;
const OLD: u32 = 1 << 13;
const WATCH: u32 = 1 << 14;
const OBSERVATION: u32 = 1 << 15;

struct Step<'a> {
    stage: usize,
    outcome: u32,
    flags: u32,
    key: usize,
    order: u32,
    targets: &'a [u32],
}
impl Step<'_> {
    fn has(&self, flag: u32) -> bool { self.flags & flag != 0 }
    fn settles(&self) -> bool { matches!(self.outcome, DONE | PASSED | FAILED) }
}
fn decides(status: u32) -> bool { matches!(status, DONE | PASSED | FAILED | RUNNING) }

pub fn reduce(mut src: &[u32], live: bool, published: bool, out: &mut Vec<u32>) -> Option<()> {
    let (&count, tail) = src.split_first()?;
    src = tail;
    let count = count as usize;
    if count > src.len()/4 { return None; }
    let mut steps: Vec<Step<'_>> = Vec::with_capacity(count);
    let mut failures = vec![0;count+2];
    let mut segment_start = 0;
    let mut attempt = 1;
    let mut last_edit = 0;
    let mut last_source = 0;
    let mut commit = None;
    let mut shipped_source = false;
    let mut target_count = 0;
    // Result: seven statuses, attempt/current/reached/next/flags, then
    // one packed record per event (attempt, stale, loop origin, observed).
    out.resize(12,0);
    for index in 0..count {
        let (&[flags,key,order,n],rest) = src.split_at_checked(4)? else { return None };
        let (targets,rest) = rest.split_at_checked(n as usize)?;
        src = rest;
        target_count += targets.len();
        let stage = (flags & 15) as usize;
        if stage >= NONE { return None; }
        let step = Step { stage, outcome: (flags>>4)&15, flags, order, targets, key: match stage {
            REVIEW => 0, CI => 1, _ => key as usize + 2,
        }};
        let mut origin = 0;
        if stage == EDIT && step.outcome == DONE && !step.has(DISPATCH) {
            // An unresolved failure survives a retry without a verdict. Search
            // only this edit segment, then reset by advancing its generation.
            for prev in steps[segment_start..].iter().rev() {
                if matches!(prev.stage,CHECK|REVIEW|CI) && prev.outcome == FAILED && failures[prev.key] > segment_start {
                    origin = prev.stage as u32;
                    attempt += 1;
                    commit = None;
                    break;
                }
            }
            segment_start = index+1;
            last_edit = index;
            if !step.has(RECORD_ONLY) { last_source = index; }
        } else if matches!(stage,CHECK|REVIEW|CI) && step.settles() {
            *failures.get_mut(step.key)? = if step.outcome == FAILED { index+1 } else { 0 };
        }
        if stage == COMMIT && step.outcome == DONE {
            commit = Some(index);
            shipped_source |= !step.has(DOCS);
        }
        steps.push(step);
        out.push((attempt << 5) | origin);
    }
    let returning = failures.iter().any(|i| *i > segment_start);
    let current_commit = commit.filter(|i| *i >= last_source);
    let commit_order = current_commit.map(|i| steps[i].order);
    let mut publication = published && current_commit.is_some();
    let mut committed_before = false;
    let mut statuses = [WAITING;NONE];
    let mut reached = [false;NONE];
    let mut latest = vec![None;count+2];
    let mut judged = vec![false;target_count];
    let mut ci_after = false;
    let mut review_again = false;
    for (i,step) in steps.iter_mut().enumerate() {
        let record = &mut out[12+i];
        let of_commit = step.stage == COMMIT || (committed_before && matches!(step.stage,CI|DEPLOY));
        let cutoff = if of_commit { last_source } else { last_edit };
        let stale = step.has(OLD) || (i < cutoff && step.stage > EDIT && matches!(step.outcome,DONE|PASSED));
        if stale { *record |= 8; }
        committed_before |= step.stage == COMMIT && step.outcome == DONE;
        let after = commit_order.is_some_and(|order| step.order > order);
        if publication && after && step.has(OBSERVATION) && step.stage == CI && step.outcome == UNVERIFIED {
            *record |= 16;
            step.stage = INVESTIGATE;
            step.outcome = DONE;
            step.flags = 0;
        }
        let stage = step.stage;
        if stage != INVESTIGATE && *record >> 5 != attempt { continue; }
        let own = if stale { STALE } else { step.outcome };
        if stage == REVIEW { review_again = step.has(UNUSABLE); }
        if stage == CI && after { ci_after = true; }
        reached[stage] |= !stale && !step.has(EXCLUDED) && step.outcome != FAILED;
        if stage == CHECK {
            let prev = latest.get_mut(step.key)?;
            if *prev != Some(FAILED) || step.settles() { *prev = Some(own); }
            continue;
        }
        let previous = statuses[stage];
        if previous == FAILED && !step.settles() { continue; }
        if stage == CI {
            if !decides(own) && !step.has(WATCH) {
                let same = previous == STALE && !step.targets.is_empty() && step.targets.iter().all(|id| judged.get(*id as usize) == Some(&true));
                if decides(previous) || same { continue; }
            }
            if matches!(own,STALE|PASSED|FAILED) {
                for target in step.targets { *judged.get_mut(*target as usize)? = true; }
            }
        }
        statuses[stage] = own;
    }
    statuses[CHECK] = latest.into_iter().flatten().max().unwrap_or(WAITING);
    if current_commit.is_some() && !shipped_source && statuses[DEPLOY] == WAITING { statuses[DEPLOY] = NOT_NEEDED; }
    publication &= statuses[CI] == WAITING || (!ci_after && matches!(statuses[CI],UNVERIFIED|STALE));
    if publication { statuses[CI] = NOT_NEEDED; }
    let furthest = (0..NONE).rev().find(|&s| reached[s] && !matches!(statuses[s],WAITING|FAILED|NOT_NEEDED|STALE));
    let next = if !live || count == 0 { None }
        else if returning { Some(EDIT) }
        else if let Some(last) = furthest {
            if last == REVIEW && review_again { Some(REVIEW) }
            else { (last+1..NONE).find(|&s| statuses[s] != NOT_NEEDED) }
        } else { Some(statuses.iter().position(|s| *s != WAITING).unwrap_or(INVESTIGATE)) };
    let mut current = steps.last().map(|s| s.stage).unwrap_or(NONE);
    if current_commit.is_some() {
        for stage in COMMIT..=DEPLOY {
            if matches!(statuses[stage],NOT_NEEDED|WAITING) { continue; }
            current = stage;
            if stage != COMMIT && matches!(statuses[stage],STALE..=FAILED) { break; }
        }
    }
    for (stage,mut status) in statuses.into_iter().enumerate() {
        if status == WAITING {
            if stage < furthest.unwrap_or(0) { status = SKIPPED; }
            else if !live && count != 0 { status = if !shipped_source && stage >= CI { NOT_NEEDED } else { SKIPPED }; }
        }
        out[stage] = status;
    }
    out[7..12].copy_from_slice(&[attempt,current as u32,furthest.unwrap_or(NONE) as u32,next.unwrap_or(NONE) as u32,
        returning as u32 | ((publication as u32)<<1)]);
    Some(())
}

// Replay the most recent return. Insert the dispatch branch immediately
// after edit, even when that stage is hidden in this attempt.
pub fn replay(stages: &[u32], origin: u32, mut branch: bool, outputs: bool, out: &mut Vec<u32>) {
    const BRANCH: u32 = 7;
    const RETURN: u32 = 8;
    const OUTPUTS: u32 = 9;
    let has_loop = origin < NONE as u32;
    for &record in stages {
        let stage = record & 7;
        let reached = ((record >> 3) & 15) < WAITING;
        if has_loop {
            if stage > origin || (!reached && record & 128 == 0 && stage != origin) { continue; }
        } else if !reached { continue; }
        if branch && stage > EDIT as u32 { out.push(BRANCH); branch = false; }
        out.push(stage);
        if branch && stage == EDIT as u32 { out.push(BRANCH); branch = false; }
    }
    if branch { out.push(BRANCH); }
    if has_loop {
        out.push(RETURN);
        for &record in stages {
            let stage = record & 7;
            if stage >= EDIT as u32 && ((record >> 3) & 15) < WAITING { out.push(stage); }
        }
    }
    if outputs { out.push(OUTPUTS); }
}
