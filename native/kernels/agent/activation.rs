//! Extension startup is single-flight. A shutdown joins an outstanding bind
//! before the quit hook. A synchronous destroy takes precedence over both.
use super::session;

#[derive(Default, PartialEq)]
enum Binding { #[default] New, Binding, Replaying, Ready, Failed }
#[derive(Default)]
pub(super) struct Activation {
    started: bool,
    binding: Binding,
    pub(super) force_empty: bool,
    pub(super) leases: usize,
    release: u32,
}

#[unsafe(no_mangle)]
pub fn activation(owner: usize, event: u32, flag: bool) -> u32 {
    session(owner, |s| {
        let a = &mut s.activation;
        match event {
            0 if a.started || s.dead => 0,
            0 => { a.started = true; 1 }
            1 => { // begin or join extension startup, including a stored rejection
                a.force_empty |= flag;
                match a.binding {
                    Binding::Ready => 0,
                    Binding::New if s.dead => 0,
                    Binding::New => { a.binding = Binding::Binding; 1 }
                    _ => 2,
                }
            }
            2 if s.dead => 0,
            2 if flag && a.binding == Binding::Binding => { a.binding = Binding::Replaying; 3 }
            2 => { a.binding = Binding::Ready; 4 }
            3 => { a.binding = Binding::Failed; 0 }
            4 => { a.force_empty = flag; flag as u32 }
            5 => a.force_empty as u32,
            6 => { if flag { a.leases += 1; } (!s.dead) as u32 }
            7 => { a.leases = a.leases.saturating_sub(1); (!s.dead && a.leases == 0) as u32 }
            8 => (a.leases != 0) as u32,
            _ => unreachable!(),
        }
    })
}

// Destroy has already sealed admission. Advance before each host callback:
// cleanup may re-enter destroy or throw, but no step can execute twice.
#[unsafe(no_mangle)]
pub fn release_next(owner: usize, bash: bool) -> u32 {
    session(owner, |s| {
        let a = &mut s.activation;
        if !s.dead || a.release >= 11 { return 0; }
        a.release += 1;
        if a.release == 3 && !bash { a.release += 1; }
        if a.release == 6 {
            a.leases = 0;
            s.workers = Default::default();
        }
        a.release
    })
}

// Both slash-command and RPC reload use the same sequence. Only explicit
// RPC reload can restart the wrapper. The handover must survive a failed boot.
#[unsafe(no_mangle)]
pub fn reload_step(last: u32, value: bool) -> i32 {
    match last {
        0 if value => 1, // list Lab extensions
        1 if value => 2, // changed: verify the backing file
        2 if !value => -1,
        2 => 3, // check idle after async access
        3 if !value => -2,
        3 => 4, // park streams and shut down
        4 => 5, // start replacement
        5 => 6, // restarted
        0 | 1 => 7, // reset extension UI and reload in place
        7 => 8, // refresh skills
        8 => 9, // restore prompt policy and invalidate models
        _ => unreachable!(),
    }
}

// The review is local to its own async request. A missing answer is never
// an approval. A changed file is persisted even if refinement was requested.
#[unsafe(no_mangle)]
pub fn review_step(last: i32, value: u32) -> i32 {
    match (last, value) {
        (3, 1) => 4, // explicit approval: keep reference
        (4, _) => 5, // unlink proposal handler and clear plan mode
        (5, _) => 6, // append none
        (6, _) => 7, // approved
        (3, 2) => 8, // move plan path
        (8, _) => 9, // append plan
        (3, _) | (9, _) => 10, // refine
        _ => unreachable!(),
    }
}
