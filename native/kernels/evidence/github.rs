//! Project shell syntax into evidence facts before the syntax tree is dropped.
//! Data in echo/grep arguments is not an invocation; substitutions used as run
//! lookups are read only for the variable they bind, not as observed runs.
use super::{proof::{self,text}, shell::{List,Shell,whitespace}};
use std::collections::HashMap;

type Args = [String];
pub const NOTHING: &str = "Public tree already matches; nothing to publish";
pub const PUBLISH: [&str;3] = ["publish public mirror", "publish-public.yml", ".github/workflows/publish-public.yml"];
pub fn publish(s: &str) -> bool { PUBLISH.iter().any(|name| s.eq_ignore_ascii_case(name)) }
pub fn full_sha(s: &str) -> bool { s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()) }
fn digits(s: &str) -> bool { !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) }
fn option<'a>(args: &'a Args, short: &str, long: &str) -> Option<&'a str> {
    for (i,arg) in args.iter().enumerate() {
        if arg == short || arg == long { return args.get(i+1).map(String::as_str); }
        if let Some(value) = arg.strip_prefix(long).and_then(|tail| tail.strip_prefix('=')) { return Some(value); }
    }
    None
}
fn target(args: &Args) -> Option<&str> {
    let mut i = 2;
    while let Some(arg) = args.get(i) {
        if !arg.starts_with('-') { return Some(arg); }
        i += if matches!(arg.as_str(),"-R"|"--repo"|"-j"|"--job"|"--interval"|"-i"|"--json"|"-q"|"--jq"|"-t"|"--template") { 2 } else { 1 };
    }
    None
}
fn run(args: &Args) -> &str {
    if args.len() >= 2 && args[0] == "run" { &args[1] } else { "" }
}
fn workflow(args: &Args) -> Option<&str> { option(args,"-w","--workflow") }
fn list_publish(args: &Args) -> bool { run(args) == "list" && workflow(args).is_some_and(publish) }
fn name(s: &str) -> bool {
    !s.is_empty() && !s.as_bytes()[0].is_ascii_digit() && s.bytes().all(|b| b == b'_' || b.is_ascii_alphanumeric())
}
fn variable(word: &str) -> Option<&str> {
    let raw = word.strip_prefix('$')?;
    let id = raw.strip_prefix('{').and_then(|s| s.strip_suffix('}')).unwrap_or(raw);
    name(id).then_some(id)
}
fn substitution(word: &str) -> Option<&str> { word.strip_prefix("$(")?.strip_suffix(')') }
fn lookup(list: &List) -> Option<(&str,String)> {
    let [word] = list.sole()? else { return None };
    let (id,value) = word.split_once('=')?;
    if !name(id) { return None; }
    let inner = super::shell::parse(substitution(value)?,&mut 65536)?;
    let [only] = &inner.lists[..] else { return None };
    let (program,args) = only.sole()?.split_first()?;
    if program != "gh" || !list_publish(args) { return None; }
    let sha = option(args,"-c","--commit")?;
    full_sha(sha).then(|| (id,sha.to_ascii_lowercase()))
}
fn quiet(words: &Args, id: &str) -> bool {
    let (program,args) = (&words[0],&words[1..]);
    match program.as_str() {
        "["|"[["|"test"|"exit"|"true"|":"|"sleep" => true,
        "gh" => run(args) == "watch" && target(args).and_then(variable) == Some(id),
        "echo"|"printf" => args.iter().all(|arg| {
            if arg.contains('`') || arg.contains("$(") { return false; }
            let lower = arg.to_ascii_lowercase();
            if ["public","tree","already","matches","nothing","publish"].iter().any(|word| lower.contains(word)) { return false; }
            arg.split('$').skip(1).all(|tail| {
                let s = tail.strip_prefix('{').unwrap_or(tail);
                let end = s.bytes().take_while(|b| *b == b'_' || b.is_ascii_alphanumeric()).count();
                !name(&s[..end]) || &s[..end] == id
            })
        }),
        _ => false,
    }
}
fn filters_log(list: &List, id: &str) -> bool {
    let [pipe] = &list.pipelines[..] else { return false };
    let [view,grep,rest @ ..] = &pipe.commands[..] else { return false };
    if list.background || pipe.negated || rest.len() > 1 || view.words[0] != "gh" || grep.words[0] != "grep" { return false; }
    let args = &view.words[1..];
    if run(args) != "view" || !args.iter().any(|arg| arg == "--log") { return false; }
    let Some(word) = target(args) else { return false };
    if variable(word) != Some(id) { return false; }
    let mut i = 2;
    while let Some(arg) = args.get(i) {
        if arg == "-R" || arg == "--repo" { i += 1; }
        else if arg != word && arg != "--log" && !arg.starts_with("--repo=") && !arg.starts_with("2>") { return false; }
        i += 1;
    }
    let mut pattern = false;
    let mut only = false;
    for arg in &grep.words[1..] {
        if let Some(opts) = arg.strip_prefix('-') {
            if opts.is_empty() || !opts.bytes().all(|b| b"oFas".contains(&b)) { return false; }
            only |= opts.contains('o');
        } else if !pattern && arg == NOTHING { pattern = true; }
        else { return false; }
    }
    pattern && only && rest.first().is_none_or(|cmd| {
        matches!(cmd.words[0].as_str(),"head"|"tail") && cmd.words[1..].iter().all(|arg| {
            if let Some(tail) = arg.strip_prefix('-') {
                tail.strip_prefix('n').unwrap_or(tail).bytes().all(|b| b.is_ascii_digit())
            } else { digits(arg) }
        })
    })
}
fn nothing(lists: &[List]) -> Option<String> {
    let index = lists.iter().position(|l| !l.sole().is_some_and(|w| matches!(w[0].as_str(),"cd"|"set")))?;
    let (id,sha) = lookup(&lists[index])?;
    let (last,between) = lists[index+1..].split_last()?;
    if !filters_log(last,id) { return None; }
    between.iter().flat_map(|l| &l.pipelines).flat_map(|p| &p.commands).all(|c| quiet(&c.words,id)).then_some(sha)
}
fn api_path(args: &Args) -> Option<(&str,&str)> {
    let path = args[1..].iter().find_map(|s| s.strip_prefix('/').unwrap_or(s).strip_prefix("repos/"))?;
    let (repo,reference) = path.split_once("/commits/")?;
    let (owner,project) = repo.split_once('/')?;
    if owner.is_empty() || project.is_empty() || project.contains('/') || reference.is_empty()
        || reference.contains(['/','?']) || reference.chars().any(whitespace) { return None; }
    Some((repo,reference))
}
fn nullable(out: &mut Vec<u32>, value: Option<&str>) {
    if let Some(s) = value { text(out,s); } else { out.push(u32::MAX); }
}

pub const RUNS: u32 = 1;
pub const TABLE: u32 = 2;
pub const HEAD: u32 = 4;
pub const WATCH_JSON: u32 = 8;
pub const NO_CHANGE: u32 = 16;
pub const WATCH_EXIT: u32 = 32;
pub const FILTERED: u32 = 64;
pub const LIST: u32 = 1;
pub const WATCH: u32 = 2;
pub const VIEW: u32 = 3;
pub const PUBLISH_CALL: u32 = 4;

// The opaque descriptor is relayed once with this turn's SDK observations.
// No shell words cross into JS. Preserve call order, including assignments
// that shadow a previous publish-run variable in the same command.
pub fn describe(shell: &Shell, source: &str, out: &mut Vec<u32>) {
    let mut variables = HashMap::new();
    let mut calls = Vec::new();
    let mut count = 0;
    for cmd in shell.lists.iter().flat_map(|l| &l.pipelines).flat_map(|p| &p.commands) {
        count += 1;
        if cmd.words.iter().all(|w| w.split_once('=').is_some_and(|(n,_)| name(n))) {
            for word in &cmd.words {
                if let Some((key,value)) = word.split_once('=') {
                    let publish = substitution(value).and_then(proof::single_gh).is_some_and(|args| list_publish(&args));
                    variables.insert(key,publish);
                }
            }
            continue;
        }
        for args in &cmd.gh {
            let mut kind = match run(args) { "list" => LIST, "watch" => WATCH, "view" => VIEW, _ => 0 };
            let subject = if matches!(kind,WATCH|VIEW) { target(args) } else { None };
            if list_publish(args) || subject.and_then(variable).is_some_and(|v| variables.get(v) == Some(&true)) { kind |= PUBLISH_CALL; }
            calls.push((args.as_slice(),kind,subject));
        }
    }
    let no_change = if source.matches(NOTHING).count() == 1 { nothing(&shell.lists) } else { None };
    if calls.is_empty() && no_change.is_none() { out.push(0); return; }
    let start = out.len();
    out.extend([0,0]);
    let mut flags = 0;
    let mut runs = calls.iter().filter(|(a,_,_)| matches!(run(a),"view"|"list"));
    let sole = runs.next().and_then(|(args,_,_)| {
        flags |= RUNS;
        runs.next().is_none().then_some(*args)
    });
    nullable(out,sole.and_then(|a| option(a,"-R","--repo")));
    nullable(out,sole.and_then(|a| option(a,"-b","--branch")));
    nullable(out,sole.and_then(workflow));
    nullable(out,sole.filter(|a| run(a) == "list").and_then(|a| option(a,"-c","--commit")).filter(|s| (7..=40).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())));
    nullable(out,sole.filter(|a| run(a) == "view").and_then(target).filter(|s| digits(s)));
    let mut lists = calls.iter().filter(|(args,_,_)| run(args) == "list");
    if let Some((args,_,_)) = lists.next() && lists.next().is_none() {
        flags |= TABLE;
        if list_publish(args) { flags |= FILTERED; }
        nullable(out,option(args,"-R","--repo"));
    }
    if let Some(sha) = no_change { flags |= NO_CHANGE; text(out,&sha); }
    if let Some((_,_,watched)) = calls.iter().find(|(args,_,_)| run(args) == "watch" && args.iter().any(|arg| arg == "--exit-status")) {
        flags |= WATCH_EXIT;
        if watched.is_some() && calls.iter().any(|(a,_,s)| run(a) == "view" && s == watched && a.iter().any(|v| v == "--json")) { flags |= WATCH_JSON; }
    }
    let plain = !shell.uncertain && count == 1 && calls.iter().filter(|(args,_,_)| args.first().is_some_and(|a| a == "api")).count() == 1;
    out.push(calls.len() as u32);
    for (args,kind,subject) in calls {
        out.push(kind);
        nullable(out,subject.filter(|s| digits(s)));
        if run(args) == "list" { nullable(out,option(args,"-c","--commit")); }
        if args.first().is_some_and(|s| s == "api") && let Some((repo,reference)) = api_path(args) {
            flags |= HEAD;
            out.push(if !plain { 1 } else { match option(args,"-q","--jq") { Some(".sha") => 2, None => 3, _ => 1 } });
            text(out,repo);
            text(out,reference);
        } else { out.push(0); }
    }
    out[start] = (out.len()-start-1) as u32;
    out[start+1] = flags;
}
