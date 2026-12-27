use crate::empty;
use crate::encoding::{Coding, preferred};
use js_sys::{Array, Object, Reflect, decode_uri_component};
use matchit::Router;
use std::cell::Cell;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::spawn_local;
use web_sys::{Request, Response, Url};

#[wasm_bindgen(raw_module = "../../lib/native/server.rules")]
extern "C" {
    #[wasm_bindgen(js_name = guardAtIngress)]
    fn guard_at_ingress(kind: i32, post: i32, options: i32) -> Option<i32>;
    #[wasm_bindgen(js_name = requestAction)]
    fn request_action(implemented: i32, get: i32, head: i32, options: i32) -> Option<i32>;
}

#[wasm_bindgen(raw_module = "../../lib/compressed-json")]
extern "C" {
    #[wasm_bindgen(js_name = acceptsGzip)]
    fn accepts_gzip(header: Option<String>) -> bool;
}

#[wasm_bindgen]
extern "C" {
    #[derive(Clone)]
    #[wasm_bindgen(typescript_type = "import('../../lib/server/services').Services")]
    pub type Services;
    #[wasm_bindgen(method, catch)]
    async fn attachments(this: &Services) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn activity(this: &Services) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn wakes(this: &Services) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn usage(this: &Services) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn sidechat(this: &Services) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn recover(this: &Services) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn worktrees(this: &Services) -> Result<(), JsValue>;
    #[wasm_bindgen(js_namespace = console, js_name = error)]
    fn report(label: &str, error: JsValue);

    #[wasm_bindgen(typescript_type = "import('../../lib/server/http').Transport")]
    pub type Transport;
    #[wasm_bindgen(method, catch)]
    fn listen(this: &Transport, port: u16) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn drain(this: &Transport) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn authorize(this: &Transport, request: &Request, path: &str) -> Result<Grant, JsValue>;
    type Grant;
    #[wasm_bindgen(method, getter)]
    fn rejection(this: &Grant) -> Option<Response>;
    #[wasm_bindgen(method, getter, js_name = setCookie)]
    fn cookie(this: &Grant) -> Option<String>;
    #[wasm_bindgen(method, getter, js_name = corsHeaders)]
    fn cors(this: &Grant) -> Option<Object>;
    #[wasm_bindgen(method, catch)]
    async fn invoke(
        this: &Transport,
        index: u32,
        method: &str,
        request: &Request,
        params: Object,
    ) -> Result<Response, JsValue>;
    type Asset;
    #[wasm_bindgen(method, getter)]
    fn mime(this: &Asset) -> String;
    #[wasm_bindgen(method, getter)]
    fn tag(this: &Asset) -> String;
    #[wasm_bindgen(method, getter)]
    fn gzip(this: &Asset) -> JsValue;
    #[wasm_bindgen(method, getter)]
    fn brotli(this: &Asset) -> JsValue;
    #[wasm_bindgen(method)]
    fn asset(this: &Transport, key: &str) -> Option<Asset>;
    #[wasm_bindgen(method, catch)]
    fn file(this: &Transport, asset: &Asset, coding: u8, status: u16) -> Result<Response, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn manifest(this: &Transport) -> Result<Response, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn head(this: &Transport, response: Response) -> Result<Response, JsValue>;
}

// A crash recovery must finish before sweeping worktrees; neither delays the
// first request. Independently failing services must not disable one another.
#[wasm_bindgen(js_name = startServices)]
pub async fn start_services(io: Services) -> Result<(), JsValue> {
    io.attachments().await?;
    if let Err(e) = io.activity().await {
        report("[session-busy-state] startup failed", e);
    }
    let wakes = io.clone();
    spawn_local(async move {
        if let Err(e) = wakes.wakes().await {
            report("[push-wakes] startup failed", e);
        }
    });
    let usage = io.clone();
    spawn_local(async move {
        if let Err(e) = usage.usage().await {
            report("[usage] startup failed", e);
        }
    });
    let sidechat = io.clone();
    spawn_local(async move {
        if let Err(e) = sidechat.sidechat().await {
            report("[sidechat] startup failed", e);
        }
    });
    spawn_local(async move {
        if let Err(e) = io.recover().await {
            report("[startup] recovery failed", e);
            return;
        }
        if let Err(e) = io.worktrees().await {
            report("[startup] worktree cleanup failed", e);
        }
    });
    Ok(())
}

#[derive(Clone, Copy, PartialEq)]
enum Phase {
    Created,
    Starting,
    Serving,
    Draining,
    Closed,
}

struct Endpoint {
    index: u32,
    methods: Vec<String>,
    allow: String,
    rest: Option<String>,
}

impl Endpoint {
    fn has(&self, verb: &str) -> bool {
        self.methods.iter().any(|m| m == verb)
    }
}

#[wasm_bindgen]
pub struct Server {
    network: Transport,
    routes: Router<Endpoint>,
    phase: Cell<Phase>,
}

#[wasm_bindgen]
impl Server {
    #[wasm_bindgen(constructor)]
    pub fn new(network: Transport) -> Self {
        Self {
            network,
            routes: Router::new(),
            phase: Cell::new(Phase::Created),
        }
    }

    // The build enumerates route exports, never request data. Literal paths
    // take priority over parameters, then catch-alls, regardless of insertion order.
    pub fn mount(
        &mut self,
        index: u32,
        pattern: &str,
        methods: Vec<String>,
    ) -> Result<(), JsValue> {
        if self.phase.get() != Phase::Created || !pattern.starts_with("/api/") || methods.is_empty()
        {
            return Err(JsError::new("Invalid route registration").into());
        }
        let mut rest = None;
        let mut path = String::new();
        for part in pattern[1..].split('/') {
            path.push('/');
            if let Some(key) = part.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
                path.push('{');
                if let Some(name) = key.strip_prefix("...") {
                    rest = Some(name.to_owned());
                    path.push('*');
                    path.push_str(name);
                } else {
                    path.push_str(key);
                }
                path.push('}');
            } else {
                path.push_str(part);
            }
        }
        let mut allow = methods.clone();
        if methods.iter().any(|m| m == "GET") {
            allow.push("HEAD".into());
        }
        allow.push("OPTIONS".into());
        allow.sort_unstable();
        allow.dedup();
        self.routes
            .insert(
                path,
                Endpoint {
                    index,
                    methods,
                    allow: allow.join(", "),
                    rest,
                },
            )
            .map_err(|e| JsError::new(&format!("{pattern}: {e}")))?;
        Ok(())
    }

    pub async fn start(&self, services: Services, port: f64) -> Result<(), JsValue> {
        if self.phase.get() != Phase::Created || port != port as u16 as f64 || port < 1.0 {
            return Err(JsError::new("Invalid server start or port").into());
        }
        self.phase.set(Phase::Starting);
        start_services(services).await?;
        if self.phase.get() == Phase::Starting {
            self.network.listen(port as u16)?;
            self.phase.set(Phase::Serving);
        }
        Ok(())
    }

    pub async fn stop(&self) -> Result<(), JsValue> {
        if matches!(self.phase.get(), Phase::Draining | Phase::Closed) {
            return Ok(());
        }
        self.phase.set(Phase::Draining);
        self.network.drain().await?;
        self.phase.set(Phase::Closed);
        Ok(())
    }

    pub async fn respond(&self, request: Request) -> Result<Response, JsValue> {
        let response = match self.dispatch(&request).await {
            Ok(reply) => reply,
            Err(error) => {
                report("[server] request failed", error);
                empty(500)?
            }
        };
        let headers = response.headers();
        headers.set("X-Content-Type-Options", "nosniff")?;
        headers.set("Referrer-Policy", "strict-origin-when-cross-origin")?;
        if !headers.has("Cache-Control")? {
            headers.set("Cache-Control", "no-store")?;
        }
        if request.method() == "HEAD" {
            self.network.head(response)
        } else {
            Ok(response)
        }
    }
}

impl Server {
    async fn dispatch(&self, req: &Request) -> Result<Response, JsValue> {
        if self.phase.get() != Phase::Serving {
            return empty(503);
        }
        let url = Url::new(&req.url())?;
        let path = url.pathname();
        let method = req.method();
        if path.len() > 1 && (path.ends_with('/') || path.contains("//")) {
            let normalized = path
                .split('/')
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("/");
            let reply = empty(308)?;
            reply
                .headers()
                .set("Location", &format!("/{normalized}{}", url.search()))?;
            return Ok(reply);
        }
        let kind = match path.as_str() {
            "/" | "/recover" => 1,
            "/api/attachments" => 3,
            "/api" => 2,
            s if s.starts_with("/api/") => 2,
            _ => 0,
        };
        let grant = match guard_at_ingress(
            kind,
            (method == "POST").into(),
            (method == "OPTIONS").into(),
        ) {
            Some(1) => {
                let grant = self.network.authorize(req, &path).await?;
                if let Some(reply) = grant.rejection() {
                    return Ok(reply);
                }
                Some(grant)
            }
            Some(0) => None,
            _ => return empty(503),
        };
        let reply = if kind >= 2 {
            self.api(req, &path, &method).await?
        } else if method != "GET" && method != "HEAD" {
            empty(405)?
        } else if path == "/manifest.webmanifest" {
            self.network.manifest()?
        } else {
            self.representation(&path, req, kind == 1)?
        };
        if let Some(grant) = grant {
            let headers = reply.headers();
            if let Some(cookie) = grant.cookie() {
                headers.append("Set-Cookie", &cookie)?;
            }
            if let Some(cors) = grant.cors() {
                for key in Object::keys(&cors).iter() {
                    let value = Reflect::get(&cors, &key)?;
                    if let (Some(name), Some(value)) = (key.as_string(), value.as_string()) {
                        headers.append(&name, &value)?;
                    }
                }
            }
        }
        Ok(reply)
    }

    fn representation(&self, path: &str, req: &Request, page: bool) -> Result<Response, JsValue> {
        let headers = req.headers();
        let key = if page && headers.get("rsc")?.as_deref() == Some("1") {
            format!("rsc:{path}")
        } else {
            path.to_owned()
        };
        let found = self.network.asset(&key);
        let (asset, status) = match found {
            Some(asset) => (asset, 200),
            None => (
                self.network
                    .asset("error:404")
                    .ok_or_else(|| JsError::new("Missing 404 page"))?,
                404,
            ),
        };
        let tag = asset.tag();
        let unchanged = status == 200
            && headers
                .get("if-none-match")?
                .is_some_and(|tags| tags.split(',').map(str::trim).any(|t| t == "*" || t == tag));
        let compressible = asset.gzip().is_truthy();
        let coding = if !compressible || unchanged || headers.has("range")? {
            Coding::Identity
        } else {
            let accepted = headers.get("accept-encoding")?;
            if asset.brotli().is_truthy() {
                preferred(accepted.as_deref().unwrap_or_default())
            } else if accepts_gzip(accepted) {
                Coding::Gzip
            } else {
                Coding::Identity
            }
        };
        let reply = if unchanged {
            empty(304)?
        } else {
            self.network.file(&asset, coding as u8, status)?
        };
        let out = reply.headers();
        let cache = if status == 404 {
            "no-store"
        } else if page {
            "private, no-cache, max-age=0, must-revalidate"
        } else if path.starts_with("/_next/static/") {
            "public, max-age=31536000, immutable"
        } else {
            "public, max-age=0, must-revalidate"
        };
        out.set("Cache-Control", cache)?;
        out.set("Content-Type", &asset.mime())?;
        out.set("ETag", &tag)?;
        match coding {
            Coding::Identity => {}
            Coding::Gzip => out.set("Content-Encoding", "gzip")?,
            Coding::Brotli => out.set("Content-Encoding", "br")?,
        }
        if compressible {
            out.append("Vary", "Accept-Encoding")?;
        }
        if page {
            out.append(
                "Vary",
                "RSC, Next-Router-State-Tree, Next-Router-Prefetch, Next-Router-Segment-Prefetch",
            )?;
        }
        if path == "/sw.js" {
            out.set("Service-Worker-Allowed", "/")?;
        }
        Ok(reply)
    }

    async fn api(&self, req: &Request, path: &str, method: &str) -> Result<Response, JsValue> {
        let Ok(route) = self.routes.at(path) else {
            return empty(404);
        };
        let endpoint = route.value;
        let verb = match request_action(
            endpoint.has(method).into(),
            endpoint.has("GET").into(),
            (method == "HEAD").into(),
            (method == "OPTIONS").into(),
        ) {
            Some(1) => method,
            Some(2) => "GET",
            Some(3) => {
                let reply = empty(204)?;
                reply.headers().set("Allow", &endpoint.allow)?;
                return Ok(reply);
            }
            Some(0) => return empty(405),
            _ => return empty(503),
        };
        let params = Object::new();
        for (key, raw) in route.params.iter() {
            let value = if endpoint.rest.as_deref() == Some(key) {
                let values = Array::new();
                for part in raw.split('/') {
                    let Ok(decoded) = decode_uri_component(part) else {
                        return empty(400);
                    };
                    values.push(&decoded);
                }
                values.into()
            } else {
                let Ok(decoded) = decode_uri_component(raw) else {
                    return empty(400);
                };
                JsValue::from(decoded)
            };
            Reflect::set(&params, &key.into(), &value)?;
        }
        self.network.invoke(endpoint.index, verb, req, params).await
    }
}
