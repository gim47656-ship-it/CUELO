//! Only a completed, version-checked, stopped session enters this store.
//! Bodies stay in Bun's heap; a hit neither copies gzip bytes into Wasm nor
//! materialises the original JSON. At most 24 variants are kept by default.
use js_sys::{JsString, Uint8Array};
use std::collections::VecDeque;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[derive(Clone)]
    #[wasm_bindgen(typescript_type = "{etag: string; gzip: Uint8Array<ArrayBuffer>}")]
    pub type Body;
    #[wasm_bindgen(method, getter)]
    fn gzip(this: &Body) -> Uint8Array;
}

struct Entry {
    key: JsString,
    id: JsString,
    path: JsString,
    version: JsString,
    body: Body,
    size: u32,
}

#[wasm_bindgen]
pub struct Snapshots {
    entries: VecDeque<Entry>,
    bytes: u32,
    count_limit: usize,
    byte_limit: u32,
    generation: u32,
}

impl Snapshots {
    fn take(&mut self, key: &JsString) -> Option<Entry> {
        let index = self.entries.iter().rposition(|entry| &entry.key == key)?;
        let entry = self.entries.remove(index)?;
        self.bytes -= entry.size;
        Some(entry)
    }
}

#[wasm_bindgen]
impl Snapshots {
    #[wasm_bindgen(constructor)]
    pub fn new(count_limit: usize, byte_limit: u32) -> Self {
        Self {
            entries: VecDeque::new(),
            bytes: 0,
            count_limit,
            byte_limit,
            generation: 0,
        }
    }

    #[wasm_bindgen(getter)]
    pub fn size(&self) -> usize {
        self.entries.len()
    }

    #[wasm_bindgen(getter)]
    pub fn bytes(&self) -> u32 {
        self.bytes
    }

    #[wasm_bindgen(getter)]
    pub fn generation(&self) -> u32 {
        self.generation
    }

    pub fn lookup(&mut self, key: &JsString, version: &JsString) -> Option<Body> {
        let entry = self.take(key)?;
        if &entry.version != version {
            return None;
        }
        let body = entry.body.clone();
        self.bytes += entry.size;
        self.entries.push_back(entry);
        Some(body)
    }

    pub fn publish(
        &mut self,
        generation: u32,
        key: JsString,
        id: JsString,
        path: JsString,
        version: JsString,
        body: Body,
    ) {
        // gzip runs asynchronously. Never resurrect a body after clear,
        // deletion, rename or an explicit invalidation during compression.
        if self.generation != generation || self.count_limit == 0 {
            return;
        }
        self.take(&key);
        let size = body.gzip().byte_length();
        if size > self.byte_limit {
            return;
        }
        while self.entries.len() >= self.count_limit || self.bytes > self.byte_limit - size {
            let Some(oldest) = self.entries.pop_front() else {
                break;
            };
            self.bytes -= oldest.size;
        }
        self.entries.push_back(Entry {
            key,
            id,
            path,
            version,
            body,
            size,
        });
        self.bytes += size;
    }

    pub fn invalidate(&mut self, id: Option<JsString>, path: Option<JsString>) {
        self.generation = self.generation.wrapping_add(1);
        self.entries.retain(|entry| {
            if id.as_ref() == Some(&entry.id) || path.as_ref() == Some(&entry.path) {
                self.bytes -= entry.size;
                false
            } else {
                true
            }
        });
    }

    pub fn clear(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.entries.clear();
        self.bytes = 0;
    }
}
