//! One process-wide catalog. JS promises and SDK entries are handles, not a
//! second serialized transcript. Old scans can never publish over a mutation.
use js_sys::{Date, Function, Promise};
use std::{cell::RefCell, rc::Rc};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{JsFuture, future_to_promise};

#[wasm_bindgen(raw_module = "../../lib/native/server.rules")]
extern "C" {
    #[wasm_bindgen(js_name = listingAction)]
    fn action(fresh: i32, loading: i32, current: i32) -> Option<i32>;
}

#[derive(Default)]
struct Generation {
    active: Option<Promise>,
    data: Option<(f64, JsValue)>,
    number: u64,
}

#[wasm_bindgen]
#[derive(Default, Clone)]
pub struct Catalog(Rc<RefCell<Generation>>);

#[wasm_bindgen]
impl Catalog {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn invalidate(&self) {
        let mut state = self.0.borrow_mut();
        *state = Generation {
            number: state.number.wrapping_add(1),
            ..Generation::default()
        };
    }

    #[wasm_bindgen(unchecked_return_type = "Promise<import('../../lib/types').SessionInfo[]>")]
    pub fn list(
        &self,
        #[wasm_bindgen(
            unchecked_param_type = "() => Promise<import('../../lib/types').SessionInfo[]>"
        )]
        scan: Function,
        force: bool,
    ) -> Result<Promise, JsValue> {
        if force {
            self.invalidate();
        }
        let mut state = self.0.borrow_mut();
        let number = state.number;
        let fresh = state
            .data
            .as_ref()
            .is_some_and(|(at, _)| Date::now() - at < 30_000.0);
        match action(fresh.into(), state.active.is_some().into(), 1) {
            Some(1) if let Some((_, rows)) = &state.data => return Ok(Promise::resolve(rows)),
            Some(2) if let Some(active) = &state.active => return Ok(active.clone()),
            Some(3) => (),
            _ => return Err(JsError::new("Invalid catalog rule").into()),
        }
        let book = self.clone();
        let promise = future_to_promise(async move {
            let result = match scan.call0(&JsValue::UNDEFINED) {
                Ok(pending) => JsFuture::from(Promise::resolve(&pending)).await,
                Err(e) => Err(e),
            };
            let mut now = book.0.borrow_mut();
            let current = now.number == number;
            if current {
                now.active = None;
            }
            let rows = result?;
            match action(0, 0, current.into()) {
                Some(0) => {
                    drop(now);
                    Ok(book.list(scan, false)?.into())
                }
                Some(3) => {
                    now.data = Some((Date::now(), rows.clone()));
                    Ok(rows)
                }
                _ => Err(JsError::new("Invalid catalog commit rule").into()),
            }
        });
        state.active = Some(promise.clone());
        Ok(promise)
    }
}
