//! The SDK exposes mutable JS entries, including lazy getters. Keep those
//! references intact across a scan, branch navigation and compaction.
use js_sys::{Array, JsString, Map, Promise};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('../../lib/session-reader').DirectoryIO")]
    pub type Directory;
    #[wasm_bindgen(method, getter)]
    fn files(this: &Directory) -> Map;
    #[wasm_bindgen(method, getter)]
    fn ids(this: &Directory) -> Map;
    #[wasm_bindgen(method)]
    fn key(this: &Directory, path: &JsValue) -> JsValue;
    #[wasm_bindgen(method)]
    fn normalize(this: &Directory, path: &JsValue) -> JsValue;
    #[wasm_bindgen(method, catch)]
    async fn exists(this: &Directory, path: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn scan(this: &Directory) -> Result<Array, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn discover(this: &Directory) -> Result<Array, JsValue>;
    #[wasm_bindgen(method)]
    fn prune(this: &Directory, paths: &Map);
    #[wasm_bindgen(method, catch)]
    fn metadata(this: &Directory, entry: &JsValue, parent: JsValue) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn projects(this: &Directory, entries: Array) -> Result<Array, JsValue>;

    type Entry;
    #[wasm_bindgen(method, getter)]
    fn id(this: &Entry) -> JsValue;
    #[wasm_bindgen(method, getter)]
    fn path(this: &Entry) -> JsValue;
    #[wasm_bindgen(method, getter, js_name = parentSessionPath)]
    fn parent_path(this: &Entry) -> JsValue;
    #[wasm_bindgen(method, getter, js_name = firstKeptEntryId)]
    fn kept(this: &Entry) -> JsValue;
}

impl Directory {
    fn owns(&self, id: &JsValue, path: &JsValue) -> bool {
        self.files().get(id) == *path && self.ids().get(&self.key(path)) == *id
    }

    fn forget(&self, id: &JsValue) {
        let files = self.files();
        let path = files.get(id);
        files.delete(id);
        if path.is_truthy() {
            let ids = self.ids();
            let key = self.key(&path);
            if ids.get(&key) == *id {
                ids.delete(&key);
            }
        }
    }

    fn register(&self, id: &JsValue, path: &JsValue, key: &JsValue) {
        let files = self.files();
        let ids = self.ids();
        let old_path = files.get(id);
        if old_path == *path && ids.get(key) == *id {
            return;
        }
        if old_path.is_truthy() {
            let old_key = self.key(&old_path);
            if old_key != *key && ids.get(&old_key) == *id {
                ids.delete(&old_key);
            }
        }
        let owner = ids.get(key);
        if owner.is_truthy() && owner != *id {
            let previous = files.get(&owner);
            if previous.is_truthy() && self.key(&previous) == *key {
                files.delete(&owner);
            }
        }
        files.set(id, path);
        ids.set(key, id);
    }
}

#[wasm_bindgen(js_name = rememberPath)]
pub fn remember(io: &Directory, id: JsString, path: JsString) {
    let path = io.normalize(&path);
    io.register(&id, &path, &io.key(&path));
}

#[wasm_bindgen(js_name = forgetPath)]
pub fn forget(io: &Directory, id: JsString) {
    io.forget(&id);
}

#[wasm_bindgen(js_name = ownsPath)]
pub fn owns_path(io: &Directory, id: JsString, path: JsString) -> bool {
    io.owns(&id, &io.normalize(&path))
}

#[wasm_bindgen(js_name = locateSession, unchecked_return_type = "string | null")]
pub async fn locate(io: Directory, id: JsString) -> Result<JsValue, JsValue> {
    // Check a replacement registration too, but never spin if a caller is
    // continuously moving a session between files.
    for _ in 0..2 {
        let cached = io.files().get(&id);
        if !cached.is_truthy() {
            break;
        }
        let exists = io.exists(&cached).await?.is_truthy();
        // A different session may have registered this exact file while
        // access() was pending. Neither return it nor evict its new owner.
        if !io.owns(&id, &cached) {
            let replacement = io.files().get(&id);
            if !replacement.is_truthy() || replacement == cached {
                return Ok(JsValue::NULL);
            }
            continue;
        }
        if exists {
            return Ok(cached);
        }
        io.forget(&id);
        break;
    }
    io.scan().await?;
    let path = io.files().get(&id);
    Ok(if !path.is_truthy() || !io.owns(&id, &path) {
        JsValue::NULL
    } else {
        path
    })
}

#[wasm_bindgen(js_name = sessionAtPath, unchecked_return_type = "string | undefined")]
pub async fn session_at_path(io: Directory, path: JsString) -> Result<JsValue, JsValue> {
    let key = io.key(&path);
    let id = io.ids().get(&key);
    if id.is_truthy() {
        return Ok(id);
    }
    io.scan().await?;
    Ok(io.ids().get(&key))
}

// Publish parents from this scan alone. The global reverse lookup can also
// contain drafts and the paths of files removed since the previous listing.
#[wasm_bindgen(js_name = scanDirectory, unchecked_return_type = "import('../../lib/types').SessionInfo[]")]
pub async fn scan(io: Directory) -> Result<Array, JsValue> {
    let entries = io.discover().await?;
    let ids = Map::new();
    for item in entries.iter() {
        let entry = item.unchecked_ref::<Entry>();
        let path = io.normalize(&entry.path());
        let key = io.key(&path);
        let id = entry.id();
        ids.set(&key, &id);
        io.register(&id, &path, &key);
    }
    io.prune(&ids);
    let rows = Array::new_with_length(entries.length());
    let mut start = 0;
    while start < entries.length() {
        let end = entries.length().min(start.saturating_add(8));
        let pending = Array::new();
        for i in start..end {
            let item = entries.get(i);
            let path = item.unchecked_ref::<Entry>().parent_path();
            let parent = if path.is_truthy() {
                ids.get(&io.key(&path))
            } else {
                JsValue::UNDEFINED
            };
            pending.push(io.metadata(&item, parent)?.as_ref());
        }
        let batch = JsFuture::from(Promise::all(&pending)).await?;
        for i in start..end {
            rows.set(i, batch.unchecked_ref::<Array>().get(i - start));
        }
        start = end;
    }
    io.projects(rows).await
}

#[wasm_bindgen(typescript_custom_section)]
const LINKS: &str = r#"
export type Link = import('../../lib/session-reader').DisplayLink;
export function visibleFrom(entries: Link[], markers: Uint8Array, index: (rows: Link[], id: string) => number): number;
export function mergeRows(disk: import('../../lib/types').SessionInfo[], live: import('../../lib/types').SessionInfo[]): import('../../lib/types').SessionInfo[];
"#;

#[wasm_bindgen(skip_typescript, js_name = mergeRows)]
pub fn merge_rows(disk: &Array, live: &Array) -> Array {
    let rows = Map::new();
    for row in live.iter().chain(disk.iter()) {
        rows.set(&row.unchecked_ref::<Entry>().id(), &row);
    }
    Array::from(&rows.values())
}

// Return maximal contiguous ranges, newest range first. Walking a compact
// ordinal vector avoids allocating a JS Set and crossing Wasm for each parent.
#[wasm_bindgen]
pub fn branch(mut parents: Vec<u32>, leaf: u32) -> Vec<u32> {
    let mut ranges = Vec::new();
    let mut at = leaf;
    while let Some(slot) = parents.get_mut(at as usize) {
        if *slot == u32::MAX {
            break;
        }
        let next = std::mem::replace(slot, u32::MAX);
        if ranges.last().copied() == Some(at + 1) {
            *ranges.last_mut().unwrap() = at;
        } else {
            ranges.extend([at + 1, at]);
        }
        at = next;
    }
    ranges
}

// Only the last compaction supersedes history. The summary retains its
// chronological position after any prefix of messages the SDK kept.
#[wasm_bindgen(skip_typescript, js_name = visibleFrom)]
pub fn visible_from(
    path: &Array,
    markers: &[u8],
    index: &js_sys::Function,
) -> Result<u32, JsValue> {
    let Some(cut) = markers.iter().rposition(|kind| *kind != 0) else {
        return Ok(0);
    };
    let cut = cut as u32;
    let kept = path.get(cut).unchecked_ref::<Entry>().kept();
    // One host lookup keeps SDK IDs opaque. A missing or later row cannot
    // participate in the prefix covered by this summary.
    let first = index
        .call2(&JsValue::UNDEFINED, path, &kept)?
        .as_f64()
        .unwrap();
    Ok((first as u32).min(cut))
}
