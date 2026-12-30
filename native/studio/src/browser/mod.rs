//! DOM host for the same Rune scene used in the native desktop window.
//! Rune owns the elements, callbacks, transactions, virtual rows and edit
//! state; the browser owns shaping, selection, IME and compositor scrolling.
mod events;
mod markdown;
mod scroll;
mod style;
mod tree;

use crate::{
    state::{Panel, Workspace},
    view,
    wire::Frame,
};
use js_sys::Array;
use rune::Tx;
use tree::{Node, Render};
use wasm_bindgen::{JsCast, prelude::*};
use web_sys::{Document, Event, FocusOptions, HtmlElement};

#[wasm_bindgen]
pub struct Mounted {
    state: Workspace,
    host: HtmlElement,
    doc: Document,
    root: Node,
    outbox: Array,
    size: (f32, f32),
    dark: bool,
    clipboard: Option<String>,
    anchor: Option<scroll::Anchor>,
    last_commit: Option<f64>,
    editor_view: Option<(i32, bool)>,
    menu_selection: Option<(u32, u32)>,
}

#[wasm_bindgen(start)]
pub fn start() {
    rune_highlights::set_web_highlights_url("/studio/highlights.wasm");
    rune_highlights::set_web_waker(|| {
        if let Some(window) = web_sys::window()
            && let Ok(event) = Event::new("studio-syntax-ready")
        {
            let _ = window.dispatch_event(&event);
        }
    });
}

fn dimensions(host: &HtmlElement) -> (f32, f32) {
    (
        host.client_width().max(1) as f32,
        host.client_height().max(1) as f32,
    )
}

#[wasm_bindgen]
pub fn mount_rune_island(host: HtmlElement, json: &str, dark: bool) -> Result<Mounted, JsValue> {
    let frame = Frame::parse(json)?;
    let doc = host.owner_document().ok_or("Detached workspace document")?;
    let outbox = Array::new();
    let commands = outbox.clone();
    let state = Workspace::new(
        frame,
        Box::new(move |action| {
            let json = serde_json::to_string(action).map_err(|e| e.to_string())?;
            commands.push(&JsValue::from_str(&json));
            Ok(())
        }),
    );
    // No DOM callbacks can call the host application inside a borrowed Rune
    // transaction. The transport drains the outbox only after this returns.
    let surface = doc.create_element("div")?.dyn_into::<HtmlElement>()?;
    surface.set_attribute("data-studio", "")?;
    let sheet = doc.create_element("style")?;
    sheet.set_text_content(Some(include_str!("host.css")));
    surface.append_child(&sheet)?;
    host.append_child(&surface)?;
    let size = dimensions(&surface);
    let mut tx = Tx::default();
    let mut state = state;
    state.poll(0., &mut tx);
    let scene = view::build(&state, size, dark, [0.; 4]);
    let root = Node::new(&doc, &scene)?;
    surface.append_child(&root.dom)?;
    let mut app = Mounted {
        doc,
        host: surface,
        root,
        state,
        outbox,
        size,
        dark,
        clipboard: None,
        anchor: None,
        last_commit: None,
        editor_view: None,
        menu_selection: None,
    };
    if let Err(err) = app.paint(&scene, &tx) {
        app.host.remove();
        return Err(err);
    }
    Ok(app)
}

#[wasm_bindgen]
impl Mounted {
    pub fn update(&mut self, json: &str) -> Result<(), JsValue> {
        let mut tx = Tx::default();
        if json == r#"{"navigation":"back"}"# {
            self.state.navigate_back(&mut tx);
        } else {
            let next = Frame::parse(json)?;
            let restore = next.question.is_none()
                && self.state.data.question.is_some()
                && self.state.data.key() == next.key()
                && self.root.by_key("question").is_some_and(|panel| {
                    self.doc.active_element().is_some_and(|el| {
                        panel.dom.contains(Some(&el))
                            || self.state.waiting_answer.is_some() && el.tag_name() == "BODY"
                    })
                });
            self.state.apply(next, &mut tx);
            if restore {
                tx.focus("composer", false);
            }
        }
        self.render(tx)
    }

    pub fn event(&mut self, event: Event) -> Result<(), JsValue> {
        self.handle(event)
    }

    pub fn take_draft(&mut self, ticket: &str) -> Result<(), JsValue> {
        if !self.state.take_draft(ticket) {
            return Err(JsValue::from_str(
                "Draft no longer belongs to this submission",
            ));
        }
        self.render(Tx::default())
    }

    pub fn resize(&mut self, dark: bool, refresh: bool) -> Result<(), JsValue> {
        let size = dimensions(&self.host);
        if refresh || self.size != size || self.dark != dark {
            self.size = size;
            self.dark = dark;
            self.render(Tx::default())?;
        }
        Ok(())
    }

    pub fn actions(&self) -> Array {
        let copy = self.outbox.slice(0, self.outbox.length());
        self.outbox.set_length(0);
        copy
    }

    pub fn copy_text(&mut self) -> Option<String> {
        self.clipboard.take()
    }

    pub fn copy_failed(&mut self, manual_selection: bool) -> Result<(), JsValue> {
        self.state.copied = None;
        if !manual_selection {
            self.state.notice = Some(
                self.state
                    .tr(
                        "클립보드에 복사하지 못했습니다.",
                        "Could not copy to clipboard.",
                    )
                    .to_owned(),
            );
        }
        self.render(Tx::default())
    }

    pub fn unmount(&mut self) {
        self.state.flush_draft();
        self.host.remove();
    }
}

impl Mounted {
    fn render(&mut self, mut tx: Tx) -> Result<(), JsValue> {
        // The next host frame replaces the transcript after Back or Open.
        // Skip repainting the outgoing chat, but keep keyboard reveals.
        if std::mem::take(&mut self.state.navigation_queued) && tx.cold().is_none() {
            return Ok(());
        }
        self.state.poll(0., &mut tx);
        self.project(&tx)
    }

    fn project(&mut self, tx: &Tx) -> Result<(), JsValue> {
        let scene = view::build(&self.state, self.size, self.dark, [0.; 4]);
        self.paint(&scene, tx)
    }

    fn paint(&mut self, scene: &rune::El, tx: &Tx) -> Result<(), JsValue> {
        // A tool palette hides the editor without unmounting it. Remember the
        // browser's UTF-16 range, including non-collapsed Android selections.
        let returning = if self.state.panel == Panel::Tools {
            if self.menu_selection.is_none()
                && let Some(node) = self.root.by_key("composer")
                && let Some(field) = node.dom.dyn_ref::<web_sys::HtmlTextAreaElement>()
                && (self
                    .doc
                    .active_element()
                    .is_some_and(|el| node.dom.is_same_node(Some(&el)))
                    || self.state.data.touch && !self.state.editor.text.is_empty())
            {
                self.menu_selection = field.selection_start()?.zip(field.selection_end()?);
            }
            None
        } else {
            self.menu_selection.take()
        };
        // Keep the logical row stable as panels and the viewport change size.
        if !self.state.tail
            && let Some(port) = self.root.by_key(&self.state.scroll_key)
        {
            self.anchor = port.anchor(&self.state);
        } else if self.state.tail {
            self.anchor = None;
        }
        let cx = Render {
            doc: &self.doc,
            state: &self.state,
            tx,
            height: self.size.1 as f64,
            highlight: rune_highlights::web_ready_generation(),
            restore: self.anchor.as_ref(),
        };
        self.root.sync(&cx, scene)?;
        self.root.settle(&cx)?;
        self.editor_view = self
            .root
            .by_key("composer")
            .filter(|_| {
                !self.state.data.can_complete
                    || !self.state.editor.text.trim_start().starts_with('!')
            })
            .map(|control| (control.dom.client_height(), self.state.sendable()));
        if tx.blur
            && let Some(focused) = self
                .doc
                .active_element()
                .filter(|el| self.host.contains(Some(el)))
        {
            focused.unchecked_into::<HtmlElement>().blur()?;
        }
        if let Some(cold) = tx.cold() {
            if let Some(copy) = &cold.copy {
                self.clipboard = Some(copy.content().text().to_owned());
            }
            for offset in &cold.scroll_offsets {
                if let (Some(port), Some(y)) = (self.root.by_key(&offset.key), offset.y) {
                    port.dom.set_scroll_top(y as i32);
                }
            }
            for reveal in &cold.scroll_to {
                // Virtual lists applied these requests before materialising
                // their children. Non-virtual menus only need nearest scroll.
                if reveal.scope.is_none()
                    && let Some(node) = self.root.by_key(&reveal.key)
                    && let Some(port) = node.dom.closest("[data-scroll]")?
                {
                    let item = node.dom.get_bounding_client_rect();
                    let area = port.get_bounding_client_rect();
                    let shift =
                        (item.top() - area.top()).min(0.) + (item.bottom() - area.bottom()).max(0.);
                    if shift != 0. {
                        port.set_scroll_top(port.scroll_top() + shift.round() as i32);
                    }
                }
            }
            if let Some((_, requested, _, _)) = &cold.focus_to {
                let selection = returning.filter(|_| requested == "tools");
                let key = if selection.is_some() {
                    "composer"
                } else {
                    requested.as_str()
                };
                if let Some(target) = self.root.by_key(key) {
                    let options = FocusOptions::new();
                    options.set_prevent_scroll(true);
                    target.dom.focus_with_options(&options)?;
                    if let Some((start, end)) = selection
                        && let Some(field) = target.dom.dyn_ref::<web_sys::HtmlTextAreaElement>()
                    {
                        field.set_selection_range(start, end)?;
                    } else if key == "composer"
                        && self.state.data.can_complete
                        && let Some(field) = target.dom.dyn_ref::<web_sys::HtmlTextAreaElement>()
                    {
                        let offset = self.state.editor.text[..self.state.editor.focus]
                            .encode_utf16()
                            .count() as u32;
                        field.set_selection_range(offset, offset)?;
                    }
                }
            }
        }
        Ok(())
    }

    fn scroll(&mut self, scope: &str) -> Result<(), JsValue> {
        let Some(port) = self.root.by_key_mut(scope) else {
            return Ok(());
        };
        let at_end = self.state.tail;
        let (redraw, reading) = port.scroll(&mut self.state);
        let mut tx = Tx::default();
        if at_end != self.state.tail {
            return self.render(tx);
        }
        if !redraw && !reading {
            return Ok(());
        }
        self.state.poll(0., &mut tx);
        let cx = Render {
            doc: &self.doc,
            state: &self.state,
            tx: &tx,
            height: self.size.1 as f64,
            highlight: rune_highlights::web_ready_generation(),
            restore: None,
        };
        if redraw {
            port.refresh_rows(&cx)?;
        }
        if reading && let Some(strip) = self.root.by_key_mut("question-strip") {
            strip.refresh_rows(&cx)?;
        }
        Ok(())
    }
}
