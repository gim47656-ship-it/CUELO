//! CUELO's application server. The network listener and SDK objects live in
//! Bun's heap; Rust drives them in-process without a second port or RPC hop.
mod catalog;
mod directory;
mod encoding;
mod http;
mod projection;
mod sessions;
mod snapshots;

use wasm_bindgen::prelude::*;
use web_sys::{Response, ResponseInit};

fn empty(status: u16) -> Result<Response, JsValue> {
    let init = ResponseInit::new();
    init.set_status(status);
    Response::new_with_opt_str_and_init(None, &init)
}
