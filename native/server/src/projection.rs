//! Drive navigation from the shape of the SDK tree. Do not deserialize or
//! copy the tree: message content can be a lazy read from the cold store.
use wasm_bindgen::prelude::*;

/// One parent ordinal per original entry. `n` denotes a root (including
/// missing parents), `n+1` a superseded duplicate. The SDK's tree builder
/// assumes a forest; processing the flat index here keeps damaged sessions
/// readable without mutating them or hydrating their message bodies.
#[wasm_bindgen(js_name = projectBranches)]
pub fn project_branches(
    mut parents: Vec<u32>,
    times: &[f64],
    depth_limit: usize,
) -> Result<Vec<u32>, JsError> {
    let n = parents.len();
    if times.len() != n || parents.iter().any(|&p| p as usize > n + 1) {
        return Err(JsError::new("Invalid branch index"));
    }
    // Cut one edge per cycle, including in components with no natural root.
    let mut visited = vec![0u8; n];
    for start in 0..n {
        if visited[start] != 0 || parents[start] as usize > n {
            continue;
        }
        let mut at = start;
        while at < n && visited[at] == 0 {
            visited[at] = 1;
            at = parents[at] as usize;
        }
        if at < n && visited[at] == 1 {
            parents[at] = n as u32;
        }
        at = start;
        while at < n && visited[at] == 1 {
            visited[at] = 2;
            at = parents[at] as usize;
        }
    }
    // Store all siblings in one allocation. Walk backwards to preserve file
    // order within equal timestamps and the SDK's unsorted order of roots.
    let mut offsets = vec![0usize; n + 2];
    for &p in &parents {
        offsets[p as usize] += 1;
    }
    for i in 1..offsets.len() {
        offsets[i] += offsets[i - 1];
    }
    let mut edges = vec![0u32; n];
    for (i, &parent) in parents.iter().enumerate().rev() {
        let slot = &mut offsets[parent as usize];
        *slot -= 1;
        edges[*slot] = i as u32;
    }
    let mut stack: Vec<u32> = edges[offsets[n]..offsets[n + 1]]
        .iter()
        .rev()
        .copied()
        .collect();
    let mut order = Vec::with_capacity(n + 1);
    order.push(0);
    let mut counts = Vec::with_capacity(n);
    while let Some(index) = stack.pop() {
        let i = index as usize;
        let children = &mut edges[offsets[i]..offsets[i + 1]];
        if children.len() > 1 {
            children.sort_by_key(|&child| {
                let t = times[child as usize];
                if t.is_finite() { t as i64 } else { i64::MAX }
            });
        }
        order.push(index);
        counts.push(children.len() as u32);
        stack.extend(children.iter().rev().copied());
    }
    // A single crossing: preorder length, ordinals, then compressed rows.
    order[0] = counts.len() as u32;
    order.extend(contract(&counts, depth_limit)?);
    Ok(order)
}

struct Parent {
    row: u32,
    remaining: u32,
}

/// Input is preorder child counts. Each output triple names a destination
/// list (0 = roots, k = children of row k), first contracted entry and
/// retained entry, inclusive. Chains are contiguous even in a deep forest.
fn contract(children: &[u32], depth_limit: usize) -> Result<Vec<u32>, JsError> {
    if depth_limit == 0 {
        return Err(JsError::new("No branch levels available"));
    }
    let mut rows = Vec::new();
    let mut parents = Vec::<Parent>::new();
    let mut at = 0;
    while at < children.len() {
        let first = at;
        let destination = if parents.is_empty() {
            0
        } else {
            // Beyond the navigator's recursion limit keep the same sibling
            // order, attaching all retained descendants to the last safe row.
            let parent = parents[parents.len().min(depth_limit) - 1].row;
            parents.last_mut().unwrap().remaining -= 1;
            while children.get(at) == Some(&1) {
                at += 1;
            }
            parent
        };
        let Some(&count) = children.get(at) else {
            return Err(JsError::new("Incomplete session branch"));
        };
        rows.extend([destination, first as u32, at as u32]);
        if count != 0 {
            parents.push(Parent {
                row: (rows.len() / 3) as u32,
                remaining: count,
            });
        } else {
            while parents.last().is_some_and(|p| p.remaining == 0) {
                parents.pop();
            }
        }
        at += 1;
    }
    if !parents.is_empty() {
        return Err(JsError::new("Incomplete session tree"));
    }
    Ok(rows)
}

/// All branches share one append-only clock, even across compaction. User
/// messages and completed user shell commands end an unmeasurable idle gap.
#[wasm_bindgen(js_name = sessionDuration)]
pub fn session_duration(times: &[f64], kinds: &[u8]) -> f64 {
    let mut previous = f64::NAN;
    let mut total = 0.;
    for (&time, &kind) in times.iter().zip(kinds) {
        if !time.is_finite() || kind == 0 {
            continue;
        }
        if !matches!(kind, 2 | 3) && time > previous {
            total += time - previous;
        }
        previous = time;
    }
    total
}
