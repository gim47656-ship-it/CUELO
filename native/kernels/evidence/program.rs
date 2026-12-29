//! Program positions, option arguments and wrappers. Words in data positions
//! (grep patterns, inline code, script arguments) are not executed programs.
use std::borrow::Cow;

pub const CHECK: u8 = 1;
pub const COMMIT: u8 = 2;
pub const CI: u8 = 4;
pub const DEPLOY: u8 = 8;
pub const ALL: u8 = CHECK | COMMIT | CI | DEPLOY;

type Words = [String];
fn base(s: &str) -> &str { s.rsplit('/').next().unwrap_or("") }
fn has(words: &Words, flag: &str) -> bool { words.iter().any(|w| w == flag) }
fn assignment(s: &str) -> bool {
    let Some((name, _)) = s.split_once('=') else { return false };
    !name.is_empty() && !name.as_bytes()[0].is_ascii_digit() && name.bytes().all(|c| c == b'_' || c.is_ascii_alphanumeric())
}
fn duration(s: &str) -> bool {
    let n = s.strip_suffix(['s','m','h','d']).unwrap_or(s);
    let digits = |p: &str| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit());
    n.split_once('.').map_or_else(|| digits(n), |(a,b)| digits(a) && digits(b))
}
fn flags(s: &str, allowed: &[u8]) -> bool {
    s.strip_prefix('-').is_some_and(|rest| rest.bytes().take_while(u8::is_ascii_alphabetic).any(|b| allowed.contains(&b)))
}
fn letters(s: &str) -> bool {
    s.strip_prefix(['-','+']).is_some_and(|f| !f.is_empty() && f.bytes().all(|c| c.is_ascii_alphabetic()))
}
fn program(words: &Words) -> usize {
    let mut wrapper = "";
    let mut i = 0;
    while let Some(w) = words.get(i) {
        let word = w.as_str();
        if assignment(word) || (wrapper.is_empty() && matches!(word,"if"|"then"|"elif"|"else"|"do"|"while"|"until")) {
            i += 1;
            continue;
        }
        if !wrapper.is_empty() && (word.starts_with('-') || duration(word)) {
            if (wrapper == "command" && flags(word, b"vV")) || (wrapper == "sudo" && (flags(word, b"lvVhK")
                || matches!(word, "--list"|"--validate"|"--version"|"--help"|"--remove-timestamp"))) { return words.len(); }
            if wrapper != "command" && matches!(word,"-u"|"--unit"|"-p"|"--property"|"-E"|"--setenv"|"--description"|"--slice"|
                "-M"|"--machine"|"-H"|"--host"|"--uid"|"--gid"|"--working-directory"|"-s"|"--signal"|"-k"|"--kill-after") { i += 1; }
        } else {
            wrapper = base(word);
            if !matches!(wrapper,"sudo"|"env"|"command"|"exec"|"nice"|"nohup"|"time"|"timeout"|"setsid"|"systemd-run") { return i; }
        }
        i += 1;
    }
    words.len()
}
fn detached(prefix: &Words) -> bool {
    let wraps = |name| prefix.iter().any(|w| base(w) == name);
    if wraps("systemd-run") {
        return !prefix.iter().any(|w| matches!(w.as_str(), "--wait"|"-W"|"--pipe"|"-P"|"--pty"|"-t"|"--scope"));
    }
    (wraps("sudo") && prefix.iter().any(|w| w == "--background" || (letters(w) && w.starts_with('-') && w.contains('b'))))
        || (wraps("setsid") && !has(prefix, "-w") && !has(prefix, "--wait"))
}
fn neutral(words: &Words) -> bool {
    let args = &words[1..];
    match words[0].as_str() {
        "cd" => args.len() <= 1,
        "export" => args.iter().all(|w| assignment(w)),
        "set" => args.iter().all(|w| w == "pipefail" || (letters(w) && !flags(w,b"n"))),
        _ => words.iter().all(|w| assignment(w)),
    }
}

fn shell_args(args: &Words) -> (bool, Option<&str>) {
    let mut script = None;
    let mut i = 0;
    while let Some(w) = args.get(i) {
        if !w.starts_with(['-', '+']) { break; }
        if letters(w) && w.starts_with('-') {
            if w.contains('n') || (w.ends_with('o') && args.get(i + 1).is_some_and(|n| n == "noexec")) { return (false,None); }
            if w.contains('c') && script.is_none() { script = args.get(i+1).map(String::as_str); }
        }
        if (letters(w) && w.ends_with(['o','O'])) || matches!(w.as_str(), "--rcfile"|"--init-file") { i += 1; }
        i += 1;
    }
    (true,script)
}
fn deploy(s: &str) -> bool {
    ["linux/update.sh", "wsl/update.sh"].iter().any(|tail| s.strip_suffix(tail).is_some_and(|p| p.is_empty() || p.ends_with('/')))
}

// Node options with a mandatory separate argument before --test.
fn node_value(s: &str) -> bool {
    matches!(s, "-C"|"-r"|"--allow-fs-read"|"--allow-fs-write"|"--build-snapshot-config"|"--conditions"|"--cpu-prof-dir"|
        "--debug-port"|"--inspect-port"|"--experimental-config-file"|"--experimental-default-config-file"|"--experimental-test-isolation"|"--test-isolation"|
        "--report-dir"|"--report-directory"|"--cpu-prof-interval"|"--cpu-prof-name"|"--diagnostic-dir"|"--disable-proto"|"--disable-warning"|"--dns-result-order"|
        "--env-file"|"--env-file-if-exists"|"--experimental-loader"|"--experimental-package-map"|"--experimental-sea-config"|"--experimental-test-tag-filter"|
        "--heap-prof-dir"|"--heap-prof-interval"|"--heap-prof-name"|"--heapsnapshot-near-heap-limit"|"--heapsnapshot-signal"|"--icu-data-dir"|"--import"|
        "--input-type"|"--inspect-publish-uid"|"--loader"|"--localstorage-file"|"--max-http-header-size"|"--max-old-space-size-percentage"|
        "--network-family-autoselection-attempt-timeout"|"--openssl-config"|"--redirect-warnings"|"--report-filename"|"--report-signal"|"--require"|"--run"|
        "--secure-heap"|"--secure-heap-min"|"--snapshot-blob"|"--test-concurrency"|"--test-coverage-branches"|"--test-coverage-exclude"|
        "--test-coverage-functions"|"--test-coverage-include"|"--test-coverage-lines"|"--test-global-setup"|"--test-name-pattern"|"--test-random-seed"|
        "--test-reporter"|"--test-reporter-destination"|"--test-rerun-failures"|"--test-shard"|"--test-skip-pattern"|"--test-timeout"|"--title"|
        "--tls-cipher-list"|"--tls-keylog"|"--trace-event-categories"|"--trace-event-file-pattern"|"--trace-require-module"|"--unhandled-rejections"|
        "--use-largepages"|"--v8-pool-size"|"--watch-kill-signal"|"--watch-path")
}
fn node_test(args: &Words) -> bool {
    let mut i = 0;
    while let Some(w) = args.get(i) {
        if w == "--test" { return true; }
        if w == "--" || !w.starts_with('-') { break; }
        i += 1 + usize::from(node_value(w));
    }
    false
}
fn runner_target(args: &Words) -> Option<&String> {
    for (i,w) in args.iter().enumerate() {
        if w == "-m" { return args.get(i+1); }
        if flags(w,b"cep") || matches!(w.split('=').next(),Some("--eval"|"--print")) { return None; }
        if w.starts_with('-') { continue; }
        if matches!(w.as_str(), "run"|"exec"|"x"|"dlx") { return args[i+1..].iter().find(|v| !v.starts_with('-')); }
        return Some(w);
    }
    None
}
fn label(s: &[u8]) -> u32 {
    // Small codes fit in three bits, in first occurrence order.
    if s.eq_ignore_ascii_case(b"test") || s.eq_ignore_ascii_case(b"tests") || s.eq_ignore_ascii_case(b"vitest")
        || s.eq_ignore_ascii_case(b"jest") || s.eq_ignore_ascii_case(b"pytest") { 1 }
    else if s.eq_ignore_ascii_case(b"typecheck") || s.eq_ignore_ascii_case(b"tsc") { 2 }
    else if s.eq_ignore_ascii_case(b"lint") || s.eq_ignore_ascii_case(b"eslint") { 3 }
    else if s.eq_ignore_ascii_case(b"build") { 4 }
    else if s.eq_ignore_ascii_case(b"check") || s.eq_ignore_ascii_case(b"verify") { 5 }
    else if s.eq_ignore_ascii_case(b"smoke") { 6 } else { 0 }
}
fn check_word(word: &str) -> bool {
    let s = word.as_bytes();
    let mut start = 0;
    for (i,&c) in s.iter().enumerate() {
        if c == b'_' || c.is_ascii_alphanumeric() { continue; }
        if (start == 0 || s[start-1] != b'-') && label(&s[start..i]) != 0 { return true; }
        start = i+1;
    }
    (start == 0 || s[start-1] != b'-') && label(&s[start..]) != 0
}
// Stop at the interpreter's entry point. A script or -c argument can itself
// contain "-m unittest"; -V and the help modes exit without running a module.
fn python_unittest(args: &Words) -> bool {
    let mut words = args.iter().map(String::as_str);
    while let Some(arg) = words.next() {
        match arg {
            "-m" => return words.next() == Some("unittest"),
            "-X"|"-W"|"--check-hash-based-pycs" => { words.next(); }
            _ if arg.strip_prefix('-').is_some_and(|s| !s.is_empty() && s.bytes().all(|c| b"bBdEIOPqsSuvx".contains(&c))) => {}
            _ => return false,
        }
    }
    false
}

// Some(0) keeps the usual command-word labels. Exact tools supply their own
// label so neither a path nor a test selector can change what was run.
fn check(name: &str, args: &Words) -> Option<u32> {
    if matches!(name,"test"|"[") || args.iter().any(|w| matches!(w.as_str(),"--help"|"-h"|"--version")) { return None; }
    if name == "actionlint" {
        let query = args.iter().any(|w| w.strip_prefix('-').is_some_and(|flag|
            matches!(flag.trim_start_matches('-').split('=').next(), Some("h"|"help"|"version"|"init-config"))));
        return (!query).then_some(label(b"lint"));
    }
    if matches!(name,"python"|"python3") && python_unittest(args) { return Some(label(b"test")); }
    let runner = matches!(name,"bun"|"bunx"|"npm"|"npx"|"pnpm"|"yarn"|"node"|"python"|"python3"|"deno");
    let known = check_word(name) || (name == "node" && node_test(args))
        || (runner && runner_target(args).is_some_and(|w| check_word(w)));
    known.then_some(0)
}
#[derive(Default)]
pub struct Labels { bits: u32, seen: u32 }
impl Labels {
    pub fn bits(&self) -> u32 { self.bits }
    fn insert(&mut self, id: u32) {
        if id != 0 && self.seen & (1 << id) == 0 {
            self.bits |= id << (self.seen.count_ones() * 3);
            self.seen |= 1 << id;
        }
    }
    pub fn collect(&mut self, words: &Words, at: usize, explicit: u32) {
        if explicit != 0 { return self.insert(explicit); }
        for (i,w) in words.iter().enumerate() {
            if i == at && w == "test" { continue; }
            for part in w.trim_start_matches('-').split(':') {
                self.insert(label(part.as_bytes()));
            }
        }
    }
}
fn git_write(args: &Words) -> Option<u8> {
    let mut i = 0;
    while let Some(w) = args.get(i) {
        if matches!(w.as_str(), "-C"|"-c"|"--git-dir"|"--work-tree"|"--namespace") { i += 2; continue; }
        if w.starts_with('-') { i += 1; continue; }
        let push = w == "push";
        if !push && w != "commit" { return Some(0); }
        for arg in &args[i+1..] {
            if matches!(arg.as_str(), "--dry-run"|"-h"|"--help") { return Some(0); }
            if push && (arg == "--delete" || arg.strip_prefix('-').is_some_and(|s| s.bytes()
                .take_while(|b| b.is_ascii_alphanumeric() && *b != b'o').any(|b| matches!(b,b'n'|b'd')))) { return Some(0); }
        }
        return Some(if push { 2 } else { 1 });
    }
    None
}

#[derive(Default)]
pub struct Invocation<'a> {
    pub at: usize,
    pub check_label: u32,
    pub stages: u8,
    pub decisive: u8,
    pub neutral: u8,
    pub filter: bool,
    pub detached: bool,
    pub git: u8,
    pub revision: Option<&'a str>,
    pub gh: Option<&'a Words>,
    pub script: Option<Cow<'a,str>>,
}
pub fn classify(words: &Words) -> Invocation<'_> {
    let at = program(words);
    let mut call = Invocation { at, neutral: if neutral(words) { ALL } else { 0 }, ..Invocation::default() };
    let Some(path) = words.get(at) else { return call };
    let name = base(path);
    let args = &words[at+1..];
    call.detached = detached(&words[..at]);
    call.filter = matches!(name, "tail"|"head"|"cat"|"tee");
    let mut script_at = None;
    if path == "eval" && !args.is_empty() { call.script = Some(Cow::Owned(args.join(" "))); }
    else if matches!(name,"bash"|"sh"|"zsh"|"dash") {
        let (exec,script) = shell_args(args);
        if exec {
            call.script = script.map(Cow::Borrowed);
            script_at = args.iter().position(|w| !w.starts_with('-')).map(|i| at + 1 + i);
        }
    } else if deploy(path) { script_at = Some(at); }
    if call.script.is_some() { return call; }
    if let Some(i) = script_at.filter(|i| deploy(&words[*i])) {
        call.stages |= DEPLOY;
        call.revision = words.get(i+1).map(String::as_str).filter(|s| (7..=40).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit()));
    }
    if let Some(id) = check(name,args) {
        call.stages |= CHECK;
        call.check_label = id;
    }
    if name == "git" && let Some(op) = git_write(args) {
        call.neutral |= COMMIT;
        call.git = op;
        if op != 0 { call.stages |= COMMIT; }
    }
    call.decisive = call.stages;
    if name == "gh" {
        call.gh = Some(args);
        if args.len() >= 2 && args[0] == "run" && matches!(args[1].as_str(),"watch"|"view"|"list") {
            call.stages |= CI;
            if args[1] == "watch" && has(words,"--exit-status") { call.decisive |= CI; }
        }
    }
    call
}
