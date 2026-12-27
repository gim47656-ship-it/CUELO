//! Session transactions keep SDK leases, cold message getters and response
//! bodies on the host heap. Only identifiers and query options cross as text.
use js_sys::{Array, JsString, Object, Reflect, Set};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;
use web_sys::{Request, Response, ResponseInit, Url, UrlSearchParams};

type ResultJs<T> = Result<T, JsValue>;

#[wasm_bindgen(raw_module = "../../lib/native/server.rules")]
extern "C" {
    #[wasm_bindgen(js_name = keepHistory)]
    fn keep_history(large: i32, live: i32, stable: i32, complete: i32) -> Option<i32>;
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('../../lib/server/sessions').HistoryIO")]
    pub type History;
    #[wasm_bindgen(method, catch)]
    async fn rows(this: &History, force: bool) -> Result<Array, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn archived(this: &History) -> Result<Set, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn headline(this: &History, row: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn listing(this: &History, rows: Array, partial: bool) -> Result<Response, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn attach(this: &History) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn locate(this: &History) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn state(this: &History) -> Result<Response, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn version(this: &History, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn key(this: &History, path: &str, flags: &Object) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn cached(this: &History, key: &JsValue, version: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn open(this: &History, path: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn close(this: &History) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn context(
        this: &History,
        flags: &Object,
        leaf: Option<String>,
    ) -> Result<Response, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn snapshot(this: &History, path: &str, flags: &Object) -> Result<Snapshot, JsValue>;
    type Snapshot;
    #[wasm_bindgen(method, getter)]
    fn complete(this: &Snapshot) -> bool;
    #[wasm_bindgen(method, getter)]
    fn json(this: &Snapshot) -> JsValue;
    #[wasm_bindgen(method, catch)]
    async fn store(
        this: &History,
        key: &JsValue,
        path: &str,
        version: &JsValue,
        json: JsValue,
    ) -> Result<Response, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn reply(this: &History, json: JsValue) -> Result<Response, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn path(this: &History) -> Result<Option<String>, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn exists(this: &History, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name = renameLive)]
    async fn rename_live(this: &History, name: &JsString) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn rename(this: &History, name: &JsString) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn archive(this: &History, path: &str, archived: bool) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn invalidate(this: &History, path: Option<String>, removed: bool) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn reserve(this: &History, idle: bool) -> Result<Option<Lease>, JsValue>;
    type Lease;
    #[wasm_bindgen(method, catch)]
    fn release(this: &Lease) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn lock(this: &History, path: &str) -> Result<Lease, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn siblings(this: &History, path: &str) -> Result<Array, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn child(this: &History, path: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn reparent(this: &History, path: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn shutdown(this: &History) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn remove(this: &History, path: &str) -> Result<(), JsValue>;
}

fn answer(status: u16, body: &str) -> ResultJs<Response> {
    let init = ResponseInit::new();
    init.set_status(status);
    let response = Response::new_with_opt_str_and_init(Some(body), &init)?;
    response.headers().set("Content-Type", "application/json")?;
    Ok(response)
}

fn missing() -> ResultJs<Response> {
    answer(404, r#"{"error":"Session not found"}"#)
}
fn ok() -> ResultJs<Response> {
    answer(200, r#"{"ok":true}"#)
}
fn enabled(params: &UrlSearchParams, key: &str) -> bool {
    params.get(key).as_deref() == Some("1")
}

#[wasm_bindgen(js_name = listHistory)]
pub async fn list_history(io: History, req: Request) -> ResultJs<Response> {
    let query = Url::new(&req.url())?.search_params();
    let rows = io.rows(enabled(&query, "force")).await?;
    let archives = io.archived()?;
    let archived = enabled(&query, "archived");
    let recent = enabled(&query, "recent");
    let output = Array::new();
    let id = JsValue::from_str("id");
    for row in rows.iter() {
        if archives.has(&Reflect::get(&row, &id)?) != archived {
            continue;
        }
        if recent && output.length() == 40 {
            return io.listing(output, true);
        }
        output.push(&io.headline(&row)?);
    }
    io.listing(output, false)
}

#[wasm_bindgen]
pub enum View {
    Detail,
    Context,
    State,
}

#[wasm_bindgen(js_name = readHistory)]
pub async fn read_history(io: History, req: Request, view: View) -> ResultJs<Response> {
    let live = io.attach()?;
    let path = if live {
        String::new()
    } else {
        let Some(file) = io.locate().await?.as_string() else {
            return missing();
        };
        file
    };
    if matches!(view, View::State) {
        return io.state().await;
    }
    let query = Url::new(&req.url())?.search_params();
    let flags = Object::new();
    for (key, present) in [
        ("deferThinking", query.has("deferThinking")),
        ("deferToolResultImages", query.has("deferMedia")),
    ] {
        Reflect::set(&flags, &key.into(), &present.into())?;
    }
    if matches!(view, View::Context) {
        if !live {
            io.open(&path).await?;
        }
        let result = io.context(&flags, query.get("leafId")).await;
        if !live {
            io.close().await?;
        }
        return result;
    }
    for key in ["omitBashTrace", "brief"] {
        Reflect::set(&flags, &key.into(), &enabled(&query, key).into())?;
    }
    // Only a stopped, large file has a cache version. An in-memory session
    // can be ahead of its last flush, even when its on-disk mtime matches.
    let before = if live {
        JsValue::UNDEFINED
    } else {
        io.version(&path).await?
    };
    let large = !before.is_null_or_undefined();
    let key = if large {
        let key = io.key(&path, &flags)?;
        let hit = io.cached(&key, &before).await?;
        if !hit.is_null_or_undefined() {
            return hit.dyn_into();
        }
        key
    } else {
        JsValue::UNDEFINED
    };
    if !live {
        io.open(&path).await?;
    }
    let result = async {
        let snapshot = io.snapshot(&path, &flags).await?;
        let complete = snapshot.complete();
        let stable = large && complete && io.version(&path).await? == before;
        match keep_history(large.into(), live.into(), stable.into(), complete.into()) {
            Some(1) => io.store(&key, &path, &before, snapshot.json()).await,
            Some(0) => io.reply(snapshot.json()),
            _ => Err(JsError::new("Invalid history cache policy").into()),
        }
    }
    .await;
    if !live {
        io.close().await?;
    }
    result
}

#[wasm_bindgen(js_name = editHistory)]
pub async fn edit_history(io: History, req: Request) -> ResultJs<Response> {
    let body = JsFuture::from(req.json()?).await?;
    let name = if body.is_object() {
        Reflect::get(&body, &"name".into())?
            .dyn_into::<JsString>()
            .ok()
            .map(|s| s.trim())
    } else {
        None
    };
    let archive = if body.is_object() {
        Reflect::get(&body, &"archived".into())?.as_bool()
    } else {
        None
    };
    if name.is_none() && archive.is_none() {
        return answer(400, r#"{"error":"name or archived is required"}"#);
    }
    if name.as_ref().is_some_and(|s| s.length() == 0) {
        return answer(400, r#"{"error":"Session name cannot be empty"}"#);
    }
    let live = io.attach()?;
    let path = if live {
        io.path()?
    } else {
        io.locate().await?.as_string()
    };
    // Validate the entire mutation before renaming a transient draft.
    if !live && path.is_none() {
        return missing();
    }
    if archive.is_some() {
        let Some(path) = path.as_deref() else {
            return missing();
        };
        if io.exists(path).await?.as_bool() != Some(true) {
            return missing();
        }
    }
    if let Some(name) = name {
        if live {
            io.rename_live(&name).await?;
        } else if let Some(path) = &path {
            io.open(path).await?;
            let result = io.rename(&name).await;
            io.close().await?;
            result?;
        }
    }
    if let (Some(archive), Some(path)) = (archive, &path) {
        io.archive(path, archive)?;
    }
    io.invalidate(path, false)?;
    ok()
}

async fn reparent(io: &History, path: &str) -> ResultJs<()> {
    for file in io.siblings(path).await?.iter() {
        if io.child(&file).await?.as_bool() != Some(true) {
            continue;
        }
        // Under the SDK append lock a concurrent append causes a size
        // conflict. Re-read all bytes before every new publish attempt.
        for attempt in 1..=4 {
            if io.reparent(&file).await?.as_bool() == Some(true) {
                break;
            }
            if attempt == 4 {
                return Err(
                    JsError::new("Child session changed repeatedly while reparenting").into(),
                );
            }
        }
    }
    Ok(())
}

#[wasm_bindgen(js_name = removeHistory)]
pub async fn remove_history(io: History, req: Request) -> ResultJs<Response> {
    let Some(path) = io.locate().await?.as_string() else {
        return missing();
    };
    let idle = enabled(&Url::new(&req.url())?.search_params(), "skipRunning");
    let Some(reservation) = io.reserve(idle)? else {
        return answer(409, r#"{"error":"Session is running","running":true}"#);
    };
    let result = async {
        let lock = io.lock(&path).await?;
        let rewrite = reparent(&io, &path).await;
        lock.release()?;
        rewrite?;
        io.shutdown().await?;
        io.remove(&path).await?;
        io.invalidate(Some(path), true)?;
        ok()
    }
    .await;
    reservation.release()?;
    result
}
