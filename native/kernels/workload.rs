//! Run inspector and upkeep. Numeric projections address f64 slots in one
//! page. Text parsers share that scratch page during separate synchronous calls.
#![no_std]

#[path = "workload/failure.rs"]
mod failure;
#[path = "workload/timeline.rs"]
mod timeline;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

const CELLS: usize = 128 * 1024;
#[unsafe(no_mangle)]
pub static mut PAGE: [f64; CELLS] = [0.0; CELLS];

// A host entry point borrows only one slice. No callbacks, nested calls or
// growth are possible in this import-free synchronous module.
fn page(n: usize) -> Option<&'static mut [f64]> {
    if n > CELLS { return None; }
    Some(unsafe { core::slice::from_raw_parts_mut(core::ptr::addr_of_mut!(PAGE).cast(), n) })
}

fn text(n: usize) -> Option<&'static [u16]> {
    if n > CELLS * 4 { return None; }
    Some(unsafe { core::slice::from_raw_parts(core::ptr::addr_of!(PAGE).cast(), n) })
}

// The start of a page contains accumulator seeds, followed by a packed event
// stream. The host never calls us with overlapping pages or retains a borrow;
// there are no host imports, memory growth, or callbacks during reduction.
#[unsafe(no_mangle)]
pub extern "C" fn reduce(seeds: usize, end: usize) -> u32 {
    let Some((state, events)) = page(end).and_then(|data| data.split_at_mut_checked(seeds)) else { return 0 };
    u32::from(replay(state, events).is_some())
}

fn take<'a, const N: usize>(rest: &mut &'a [f64]) -> Option<&'a [f64; N]> {
    let (row, tail) = rest.split_first_chunk()?;
    *rest = tail;
    Some(row)
}

fn slot<const N: usize>(state: &mut [f64], at: f64) -> Option<&mut [f64; N]> {
    state.get_mut(at as usize..)?.first_chunk_mut()
}

fn replay(state: &mut [f64], mut events: &[f64]) -> Option<()> {
    let stream = events;
    while let Some((&kind, tail)) = events.split_first() {
        events = tail;
        match kind as u32 {
            1 => message(state, take(&mut events)?)?,
            2 => {
                let &[window, from, to] = take(&mut events)?;
                cover(slot(state, window)?, from, to);
            }
            3 => {
                let &[session, at, tool, error, outcome] = take(&mut events)?;
                observe(slot(state, session)?, at, at);
                let row = slot::<6>(state, tool)?;
                row[0] += 1.0;
                // A refusal or script error overrides the database flag. Other
                // failures only count if the core itself marked the call bad.
                match outcome as u32 {
                    k @ (4 | 5) => row[k as usize] += 1.0,
                    k @ (0..=3) if error != 0.0 => row[k.max(1) as usize] += 1.0,
                    _ => (),
                }
            }
            4 => {
                let event = take(&mut events)?;
                for &[window, key] in route(stream, event[0])? {
                    usage(state, window, key, event)?;
                }
            }
            // Consecutive events normally share all the same split/range
            // destinations. Decode the address list once per key, not per row.
            5 => {
                let &[count] = take(&mut events)?;
                events = events.get((count as usize).checked_mul(2)?..)?;
            }
            6 => {
                let &[offset, order, action, chars] = take(&mut events)?;
                for &[window, key] in route(stream, offset)? {
                    let row = slot::<17>(state, key)?;
                    if row[10] == 0.0 { row[10] = order; }
                    match action as u32 {
                        0 => {
                            row[12] += 1.0;
                            slot::<45>(state, window)?[44] += 1.0;
                        }
                        1 | 2 => {
                            row[13] += 1.0;
                            row[14] += chars;
                            if action == 1.0 { row[15] += 1.0; }
                        }
                        3 => row[16] += 1.0,
                        _ => return None,
                    }
                }
            }
            7 => verdict(state, take(&mut events)?)?,
            8 => completion(state, take(&mut events)?)?,
            9 => {
                let &[summary, clock, start, end, status, calls] = take(&mut events)?;
                // A recording time is not a request start. Missing or
                // reversed clocks stay unmeasured; zero is a real duration.
                slot::<1>(state, clock)?[0] = if end >= start { end - start } else { f64::NAN };
                let row = slot::<6>(state, summary)?;
                if status < 0.0 {
                    row[0] += 1.0;
                    row[1] += calls;
                } else {
                    // Tool outcomes use the same codes as the run inspector.
                    match status as u32 {
                        1 => row[2] += 1.0,
                        4 => row[3] += 1.0,
                        5 => row[4] += 1.0,
                        _ => (),
                    }
                }
            }
            10 => {
                let &[summary, source] = take(&mut events)?;
                slot::<6>(state, summary)?[5] += 1.0;
                slot::<1>(state, source)?[0] += 1.0;
            }
            11 => timeline::close(state, take(&mut events)?)?,
            12 => timeline::role(state, take(&mut events)?)?,
            _ => return None,
        }
    }
    Some(())
}

fn route(stream: &[f64], offset: f64) -> Option<&[[f64; 2]]> {
    let (&count, data) = stream.get(offset as usize..)?.split_first()?;
    let count = count as usize;
    let cells = data.get(..count.checked_mul(2)?)?;
    Some(cells.as_chunks::<2>().0)
}

// Sorted by (timestamp, id) upstream. Keep the open component separate so a
// page boundary never splits a union or changes floating-point addition order.
fn cover(window: &mut [f64; 6], start: f64, end: f64) {
    if start.is_nan() || end.is_nan() {
        return;
    }
    let from = start.max(window[0]);
    let to = end.min(window[1]);
    if to <= from {
        return;
    }
    if window[3] == window[2] || from > window[3] {
        window[4] += window[3] - window[2];
        window[2] = from;
        window[3] = to;
        return;
    }
    window[3] = window[3].max(to);
}

// The last recorded timestamp caps effort changes; a request may continue
// beyond that timestamp. Keep that later endpoint for elapsed time only.
fn observe(clock: &mut [f64; 2], at: f64, end: f64) {
    clock[0] = clock[0].max(at);
    clock[1] = clock[1].max(end);
}

// role: requests, busy, first, last, input, output, read, write, total, cost,
// unpriced, untimed, ttft, ttft samples, errors, aborted.
fn message(state: &mut [f64], event: &[f64; 16]) -> Option<()> {
    let &[session, window, role, helper, parent, at, duration, ttft, reason, input, output, read, write,
        total, price, unknown] = event;
    let elapsed = if duration.is_nan() { 0.0 } else { duration };
    let end = at + elapsed;
    observe(slot(state, session)?, at, end);
    let unpriced = total > 0.0 && price == 0.0 && unknown != 0.0;
    let cost = if unpriced { 0.0 } else { price };
    let failed = reason == 2.0;
    let run = slot(state, window)?;
    cover(run, at, end);
    // Only a conversational parent reply settles a run. A later helper stop
    // must not hide interruption or an unfinished parent tool call.
    if parent != 0.0 && helper == -1.0 {
        run[5] = reason;
    }
    let row = slot::<16>(state, role)?;
    row[2] = row[2].min(at);
    row[3] = row[3].max(end);
    let values = [input, output, read, write, total, cost, unpriced as u8 as f64];
    for (dest, value) in row[4..11].iter_mut().zip(values) {
        *dest += value;
    }
    // Include helper tokens and cost in the parent once but never mix helper
    // timings, missing-duration flags, or stop reasons with model responses.
    // Lists and comparisons need only the inclusive role total, not the
    // individual helper rows. -1 is a conversation; -2 is such a helper.
    if helper == -2.0 { return Some(()); }
    if helper >= 0.0 {
        let sub = slot::<9>(state, helper)?;
        sub[0] += 1.0;
        for (dest, value) in sub[1..8].iter_mut().zip(values) {
            *dest += value;
        }
        sub[8] += failed as u8 as f64;
    } else {
        row[0] += 1.0;
        row[1] += elapsed;
        row[11] += duration.is_nan() as u8 as f64;
        if !ttft.is_nan() {
            row[12] += ttft;
            row[13] += 1.0;
        }
        row[14] += failed as u8 as f64;
        row[15] += (reason == 3.0) as u8 as f64;
    }
    Some(())
}

// One projection per usage record, not per split/range. The host retains
// provider identities, credential policy, and the original evidence strings.
fn usage(state: &mut [f64], window: f64, key: f64, event: &[f64; 11]) -> Option<()> {
    let &[_, order, scope, flags, input, output, read, write, cost, write_cost, cause] = event;
    let flags = flags as u32;
    let scope = scope as usize;
    let cause = cause as usize;
    if scope > 2 || cause > 7 {
        return None;
    }
    let prompt = input + read + write;
    let counted = scope != 2 && prompt > 0.0;
    let row = slot::<17>(state, key)?;
    // A result can precede usage (or usage can have no prompt). Each report
    // table preserves its own first-observed order even across page changes.
    if counted && row[10] == 0.0 { row[10] = order; }
    if row[11] == 0.0 { row[11] = order; }
    row[0] += cost;
    row[1] += prompt;
    row[2] += write;
    row[3] += 1.0;
    if flags & 1 != 0 {
        row[4] += cost;
    } else if flags & 2 != 0 {
        row[5] += cost;
    }
    if flags & 4 != 0 { row[6] = 1.0; }
    if flags & 8 != 0 { row[7] = 1.0; }
    row[8] += read;
    row[9] += counted as u8 as f64;

    let w = slot::<45>(state, window)?;
    let tally = &mut w[scope * 6..][..6];
    tally[0] += 1.0;
    tally[1] += input;
    tally[2] += output;
    tally[3] += read;
    tally[4] += write;
    if flags & 16 != 0 { tally[5] = 1.0; }
    w[18] += cost;
    if flags & 4 != 0 { w[19] = 1.0; }
    if flags & 32 != 0 {
        w[20] += 1.0;
        w[21] += cost;
    }
    if scope == 2 { return Some(()); }
    w[22] += write_cost;
    if counted {
        w[23] += 1.0;
        if flags & 64 != 0 {
            w[24] += 1.0;
            if cause > 1 {
                w[25] += 1.0;
                w[26] += write_cost;
            }
        }
    }
    if cause != 0 {
        if cause > 1 && flags & 128 != 0 { w[27] = 1.0; }
        let at = 28 + (cause - 1) * 2;
        w[at] += 1.0;
        w[at + 1] += write_cost;
        if flags & 256 != 0 {
            w[42] += 1.0;
            w[43] += write_cost;
        }
    }
    Some(())
}

// Counts for current and previous periods. A held verdict is reported but
// isn't a judgement. Keep the ten most recent current reworks as stable
// source indices so that no ledger labels or reasons need to cross the ABI.
fn verdict(state: &mut [f64], event: &[f64; 6]) -> Option<()> {
    let &[summary, period, kind, reason, time, source] = event;
    let row = slot::<40>(state, summary)?;
    let period = period as usize;
    let kind = kind as usize;
    let reason = reason as usize;
    if period > 1 || kind > 3 || reason > 2 { return None; }
    let offset = period * 10;
    row[offset + kind] += 1.0;
    if kind != 2 { row[offset + 7] += 1.0; }
    if kind == 1 {
        row[offset + 4 + reason] += 1.0;
        if period == 0 {
            for i in (20..40).step_by(2) {
                if row[i + 1] == 0.0 || time > row[i] {
                    row.copy_within(i..38, i + 2);
                    row[i] = time;
                    row[i + 1] = source;
                    break;
                }
            }
        }
    }
    Some(())
}

// Directed partial results are not early exits. Samples for the report are
// the first ten early results in arrival order, not the most recent ten.
fn completion(state: &mut [f64], event: &[f64; 6]) -> Option<()> {
    let &[summary, model, period, partial, directed, source] = event;
    let early = partial != 0.0 && directed == 0.0;
    let offset = if period == 0.0 { 0 } else { 10 };
    let row = slot::<50>(state, summary)?;
    row[offset + 8] += 1.0;
    if early {
        let index = row[offset + 9] as usize;
        if offset == 0 && index < 10 { row[40 + index] = source; }
        row[offset + 9] += 1.0;
    }
    if offset == 0 {
        let counts = slot::<2>(state, model)?;
        counts[0] += early as u8 as f64;
        counts[1] += 1.0;
    }
    Some(())
}
