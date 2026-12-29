//! Trace all four stage proofs together. Discovery is deliberately wider than
//! proof: a query can identify a CI step, but cannot prove that CI passed.
use super::{program::*, shell::{self, List, Shell, whitespace}};
use std::collections::HashMap;

#[derive(Clone, Copy)]
struct Witness<'a> { line: &'a str, failed: bool, first: bool }

fn echo(list: &List) -> Option<(String,String,bool)> {
    let words = list.sole()?;
    if list.background || words.len() < 2 || words[0] != "echo" { return None; }
    let args = &words[1..];
    if args.iter().any(|arg| arg.starts_with('-') || arg.starts_with("&>") || arg.trim_start_matches(|ch:char| ch.is_ascii_digit()).starts_with(['<','>'])) { return None; }
    let line = args.join(" ");
    for (word,first) in [("$?",false),("${PIPESTATUS[0]}",true)] {
        let Some((prefix,suffix)) = line.split_once(word) else { continue };
        if suffix.contains(word) { continue; }
        if prefix.contains(['$','`','\\']) || suffix.contains(['$','`','\\']) || prefix.chars().all(|c| whitespace(c) || c.is_ascii_digit()) { return None; }
        return Some((prefix.into(),suffix.into(),first));
    }
    None
}

// Pair identical templates in transcript order, never trusting extra or
// missing output lines. Bound distinct-template work on adversarial output.
fn witnesses<'a>(shell: &Shell, output: &'a str) -> Vec<Option<Witness<'a>>> {
    if output.is_empty() || shell.lists.len() < 2 { return Vec::new(); }
    let mut groups = HashMap::new();
    for (i,list) in shell.lists.iter().enumerate() {
        if let Some((prefix,suffix,first)) = echo(list) {
            groups.entry((prefix,suffix)).or_insert_with(Vec::new).push((i,first));
        }
    }
    if groups.is_empty() || groups.len() > 32_000_000 / output.len() { return Vec::new(); }
    let mut found = vec![None; shell.lists.len()];
    for ((prefix,suffix),group) in groups {
        let suffix = suffix.trim_end_matches(whitespace);
        let mut hits = Vec::new();
        for raw in output.split('\n') {
            let line = raw.trim_end_matches(whitespace);
            let Some(code) = line.strip_prefix(&prefix).and_then(|s| s.strip_suffix(suffix)) else { continue };
            let digits = code.strip_prefix('-').unwrap_or(code);
            if digits.is_empty() || !digits.bytes().all(|c| c.is_ascii_digit()) { continue; }
            hits.push((line,digits.bytes().any(|c| c != b'0')));
            if hits.len() > group.len() { break; }
        }
        if hits.len() == group.len() {
            for ((i,first),(line,failed)) in group.into_iter().zip(hits) {
                if i > 0 { found[i-1] = Some(Witness { line,failed,first }); }
            }
        }
    }
    found
}

#[derive(Default)]
struct Trace<'a> {
    stages: u8,
    decisive: u8,
    masked: u8,
    missing: u8,
    shown: [Option<Witness<'a>>; 4],
}
#[derive(Default)]
struct Facts {
    labels: Labels,
    optional: bool,
    git: u8,
    deploys: usize,
    revision: Option<String>,
}
fn exit(list: &List) -> bool {
    !list.background && list.sole().is_some_and(|w| w[0] == "exit" && (w.len() == 1 || (w.len() == 2 && w[1] == "$?")))
}
fn trace_shell<'a>(shell: &mut Shell, depth: usize, budget: &mut usize, facts: &mut Facts,
             output: &'a str, refused: bool, detail: bool) -> Option<Trace<'a>> {
    let mut trace = Trace::default();
    if shell.uncertain { trace.masked = ALL; }
    let echoes = witnesses(shell,output);
    let final_exit = shell.lists.last().is_some_and(exit);
    let count = shell.lists.len();
    let mut pipefail = false;
    for (i,list) in shell.lists.iter_mut().enumerate() {
        let last = i+1 == count;
        let survives = last || (final_exit && i+2 == count);
        let masks_list = list.alternative || list.background || !survives;
        if list.pipelines.iter().flat_map(|p| &p.commands).any(|cmd| cmd.words.iter().any(|w| w.contains("pipefail"))) { pipefail = false; }
        let mut echoable = if !list.alternative && !list.background { ALL } else { 0 };
        let pipelines = list.pipelines.len();
        for (p,pipeline) in list.pipelines.iter_mut().enumerate() {
            let many = pipeline.commands.len() > 1;
            let masks = masks_list || pipeline.negated || (many && !pipefail);
            if pipeline.negated { echoable = 0; }
            let mut decided = 0;
            for (k,command) in pipeline.commands.iter_mut().enumerate() {
                let words = &command.words;
                let call = classify(words);
                let (stages,decisive) = if let Some(script) = call.script {
                    if depth == 3 { (0,0) } else {
                        let mut inner = shell::parse(&script,budget)?;
                        let nested = trace_shell(&mut inner,depth+1,budget,facts,"",refused,detail)?;
                        if detail {
                            for cmd in inner.lists.into_iter().flat_map(|l| l.pipelines).flat_map(|p| p.commands) {
                                command.gh.extend(cmd.gh);
                            }
                        }
                        trace.masked |= nested.masked & nested.decisive;
                        // An outer echo does not identify an inner command.
                        trace.missing |= nested.decisive;
                        (nested.stages,nested.decisive)
                    }
                } else {
                    if detail && let Some(args) = call.gh { command.gh.push(args.to_vec()); }
                    facts.git |= call.git;
                    if call.stages & DEPLOY != 0 {
                        facts.deploys += 1;
                        facts.revision = call.revision.map(str::to_ascii_lowercase);
                    }
                    if call.decisive & CHECK != 0 {
                        facts.optional |= words.iter().any(|w| w == "--if-present");
                        if !refused { facts.labels.collect(words,call.at,call.check_label); }
                    }
                    let shown = echoes.get(i).copied().flatten().filter(|hit| p+1 == pipelines && k == 0
                        && (hit.first || !many) && !call.detached && !command.uncertain);
                    let mut proven = 0;
                    if let Some(hit) = shown {
                        proven = call.decisive & echoable;
                        for (index,slot) in trace.shown.iter_mut().enumerate() {
                            if proven & (1 << index) != 0 && (slot.is_none() || (hit.failed && !slot.is_some_and(|h| h.failed))) { *slot = Some(hit); }
                        }
                    }
                    trace.missing |= call.decisive & !proven;
                    (call.stages,call.decisive)
                };
                if refused && depth == 0 && stages & CHECK != 0 { facts.labels.collect(words,call.at,call.check_label); }
                if p+1 < pipelines { echoable &= if many { 0 } else { call.neutral }; }
                let filters = if pipefail && call.filter { decided } else { 0 };
                if !(last && final_exit) { trace.masked |= ALL & !(filters | call.neutral | decisive); }
                if masks || call.detached { trace.masked |= decisive; }
                trace.stages |= stages;
                trace.decisive |= decisive;
                decided |= decisive;
            }
        }
        if !list.background && let Some([set,option,value]) = list.sole()
            && set == "set" && value == "pipefail" && option.starts_with('-') && option.ends_with('o')
            && option[1..].bytes().all(|b| b.is_ascii_alphabetic()) { pipefail = true; }
    }
    Some(trace)
}

// Status input: missing, interrupted, no exit, success, failure, refused, script error.
// Output: metadata, labels, git operations, then four packed verdicts and
// byte ranges into the original result. No output text is copied back.
pub fn judge(source: &str, output: &str, status: u32, detail: bool, out: &mut Vec<u32>) -> Option<()> {
    let mut budget = 65536;
    let mut shell = shell::parse(source,&mut budget)?;
    let mut facts = Facts::default();
    let suppressed = status >= 5;
    let proof = trace_shell(&mut shell,0,&mut budget,&mut facts,output,suppressed,detail)?;
    let compound = !suppressed && proof.stages.count_ones() > 1;
    out.extend([proof.stages as u32 | (u32::from(compound) << 4) | (u32::from(shell.uncertain) << 5), facts.labels.bits(), facts.git as u32]);
    for (index,hit) in proof.shown.iter().enumerate() {
        let bit = 1 << index;
        let deciding = hit.filter(|_| !suppressed && proof.missing & bit == 0);
        let optional = bit == CHECK && facts.optional;
        let state = if suppressed { 2 }
            else if let Some(e) = deciding { if e.failed { 3 } else if optional { 2 } else { 1 } }
            else if status == 4 { if compound { 2 } else { 3 } }
            else if status < 3 { 4 }
            else if proof.decisive & !proof.masked & bit != 0 && !optional { 1 } else { 2 };
        let reason = if state == 4 { match status { 0 => 6, 1 => 7, _ => 5 } }
            else if state != 2 || suppressed { 0 }
            else if optional { 3 } else if status == 4 && compound { 4 }
            else if shell.uncertain { 2 } else { 1 };
        let (at,len) = deciding.map_or((0,0),|e| (e.line.as_ptr() as u32 - output.as_ptr() as u32,e.line.len() as u32));
        out.extend([state | reason << 8,at,len]);
    }
    if facts.deploys == 1 && let Some(revision) = facts.revision { text(out,&revision); }
    else { out.push(0); }
    if detail && (proof.stages & CI != 0 || source.contains("gh")) {
        super::github::describe(&shell,source,out);
    } else { out.push(0); }
    Some(())
}
pub fn single_gh(source: &str) -> Option<Vec<String>> {
    let mut budget = 65536;
    let mut shell = shell::parse(source,&mut budget)?;
    trace_shell(&mut shell,0,&mut budget,&mut Facts::default(),"",false,true)?;
    let mut calls = shell.lists.into_iter().flat_map(|l| l.pipelines).flat_map(|p| p.commands).flat_map(|c| c.gh);
    let first = calls.next()?;
    calls.next().is_none().then_some(first)
}
pub fn text(out: &mut Vec<u32>, s: &str) {
    out.push(s.len() as u32);
    for part in s.as_bytes().chunks(4) {
        let mut bytes = [0;4];
        bytes[..part.len()].copy_from_slice(part);
        out.push(u32::from_le_bytes(bytes));
    }
}
