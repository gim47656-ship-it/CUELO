//! Page policy is pure: the host owns file handles, validates identities and
//! samples the deadline. No cursor or authorization state survives a call.
use super::PLAN;

const COMPLETE: u32 = 0;
const TIME: u32 = 1;
const BYTES: u32 = 2;
const RESULTS: u32 = 3;
const CHANGED: u32 = 4;
const UNREADABLE: u32 = 5;

/// Ctrl+K can use a complete-line prefix. Recall instead needs a verified
/// whole file, so even an empty remaining page can still visit an empty file.
#[unsafe(no_mangle)]
pub extern "C" fn begin_file(room: f64, expired: bool, bytes: f64, recall: bool) -> u32 {
    if room <= 0.0 { RESULTS }
    else if expired { TIME }
    else if !recall && bytes <= 0.0 { BYTES }
    else { COMPLETE }
}

/// Snapshot classification is ordered. A cancelled visitor can have read its
/// entire last block without visiting all of the records it contained.
#[unsafe(no_mangle)]
pub extern "C" fn snapshot(size: f64, consumed: f64, expired: bool, same: bool) -> u32 {
    if expired { TIME }
    else if consumed < size || !same { CHANGED }
    else { COMPLETE }
}

const ATTEMPT: u32 = 1;
const STOP: u32 = 2;
const OVERSIZE: u32 = 8;
const VERIFY_BRANCH: u32 = 16;

/// [gap, flags, number to publish or withhold]. On recall a byte stop does
/// not count as a scan. Time does, even though both must withhold all hits.
/// An oversize file cannot fit on an empty page, so never retry it forever.
#[unsafe(no_mangle)]
pub extern "C" fn settle_file(recall: bool, gap: u32, matches: u32, room: f64,
                               size: f64, max_bytes: f64, projecting: bool) {
    let plan = unsafe { &mut *(&raw mut PLAN) };
    let mut flags = ATTEMPT;
    let mut count = matches;
    let mut reason = gap;
    if recall {
        match gap {
            TIME | BYTES => {
                flags = STOP;
                if size > max_bytes { flags |= OVERSIZE; }
                if gap == TIME { flags |= ATTEMPT; }
            }
            COMPLETE => {
                if matches != 0 || projecting { flags |= VERIFY_BRANCH; }
                count = 0;
            }
            CHANGED => {}
            UNREADABLE => count = 0,
            _ => unreachable!(),
        }
    } else {
        // Preserve fractional custom quotas: JS admitted a hit while the
        // count was strictly less than the limit. A read stop has priority.
        if room < matches as f64 {
            let whole = room as u32;
            count = whole + u32::from(room > whole as f64);
            if gap == COMPLETE { reason = RESULTS; }
        }
        if reason != COMPLETE { flags |= STOP; }
    }
    plan[0] = reason;
    plan[1] = flags;
    plan[2] = count;
}

/// Projection budget in the caller's units. Recall caches only small files
/// or sparse speech (at most one eighth of the source bytes). Ctrl+K charges
/// UTF-16 units and protects newest-first admission across the entire pass.
#[unsafe(no_mangle)]
pub extern "C" fn projection_limit(remaining: f64, files: usize, size: f64, recall: bool) -> f64 {
    if files == 0 { return 0.0; }
    if recall { remaining.min((size / 8.0).max(16_384.0)) } else { remaining }
}

/// Plan the next stream operation without rounding file offsets into u32.
/// A zero-byte read finalizes the unterminated tail only after confirmed EOF.
#[unsafe(no_mangle)]
pub extern "C" fn read_size(remaining: f64, capacity: f64, position: f64, length: f64) -> f64 {
    if remaining > 0.0 { capacity.min(remaining) }
    else if position < length { -1.0 }
    else { 0.0 }
}
