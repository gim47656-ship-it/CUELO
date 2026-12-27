use super::{
    markdown,
    scroll::{Anchor, Rows},
    style,
};
use crate::state::Workspace;
use rune::{
    El, Tx,
    el::{EditFn, PressFn},
    states::StatesRef,
};
use wasm_bindgen::{JsCast, JsValue};
use web_sys::{Document, Element, HtmlElement, HtmlInputElement, HtmlTextAreaElement};

pub struct Render<'a> {
    pub doc: &'a Document,
    pub state: &'a Workspace,
    pub tx: &'a Tx,
    pub height: f64,
    pub highlight: u64,
    pub restore: Option<&'a Anchor>,
}

#[derive(Default)]
pub struct Control {
    pub press: Option<PressFn>,
    pub edit: Option<EditFn>,
    pub submit: Option<PressFn>,
}

struct Virtual {
    rows: Rows,
    source: El,
}

pub struct Node {
    pub dom: HtmlElement,
    pub key: String,
    tag: &'static str,
    css: String,
    label: Option<String>,
    help: Option<String>,
    placeholder: Option<String>,
    selected: bool,
    disabled: bool,
    text: String,
    generation: u64,
    pub action: Control,
    children: Vec<Node>,
    list: Option<Box<Virtual>>,
}

fn tag(el: &El) -> &'static str {
    if let Some(input) = &el.cold.input {
        if input.single_line {
            "input"
        } else {
            "textarea"
        }
    } else if el.handlers.on_press.is_some() {
        "button"
    } else if el.text.is_some() && !matches!(el.key_ref(), Some("markdown" | "preview-markdown")) {
        "span"
    } else {
        "div"
    }
}

fn attr(
    dom: &Element,
    name: &str,
    previous: &mut Option<String>,
    next: Option<&str>,
) -> Result<(), JsValue> {
    if previous.as_deref() != next {
        if let Some(value) = next {
            dom.set_attribute(name, value)?;
        } else {
            dom.remove_attribute(name)?;
        }
        *previous = next.map(str::to_owned);
    }
    Ok(())
}

impl Node {
    pub fn new(doc: &Document, el: &El) -> Result<Self, JsValue> {
        let tag = tag(el);
        let dom = doc.create_element(tag)?.dyn_into::<HtmlElement>()?;
        let key = el.key_ref().unwrap_or_default().to_owned();
        dom.set_attribute(
            "data-ru",
            if key == "preview-markdown" {
                "markdown"
            } else {
                &key
            },
        )?;
        if tag == "button" {
            dom.set_attribute("type", "button")?;
        }
        if tag == "textarea" {
            dom.set_attribute("rows", "1")?;
        }
        if el.cold.input.is_some() {
            dom.set_attribute("autocomplete", "off")?;
        }
        if tag == "div" {
            if let Some(role) = el.role.name() {
                dom.set_attribute("role", role)?;
            }
            if el.cold.focus.enabled {
                dom.set_tab_index(0);
            }
        }
        if el.cold.scroll.is_some() {
            dom.set_attribute("data-scroll", "")?;
        }
        Ok(Self {
            dom,
            key,
            tag,
            css: String::new(),
            label: None,
            help: None,
            placeholder: None,
            selected: false,
            disabled: false,
            text: String::new(),
            generation: 0,
            action: Control::default(),
            children: vec![],
            list: None,
        })
    }

    pub fn by_key(&self, key: &str) -> Option<&Node> {
        if self.key == key {
            Some(self)
        } else {
            self.children.iter().find_map(|n| n.by_key(key))
        }
    }

    pub fn by_key_mut(&mut self, key: &str) -> Option<&mut Node> {
        if self.key == key {
            Some(self)
        } else {
            self.children.iter_mut().find_map(|n| n.by_key_mut(key))
        }
    }

    pub fn control(&self, element: &Element) -> Option<&Node> {
        if (self.action.press.is_some() || self.action.edit.is_some())
            && self.dom.is_same_node(Some(element))
        {
            return Some(self);
        }
        self.children.iter().find_map(|n| n.control(element))
    }

    fn matches(&self, el: &El) -> bool {
        self.tag == tag(el) && self.key == el.key_ref().unwrap_or_default()
    }

    // Never reinsert a surviving field to remove a sibling. Detaching the
    // focused textarea for even one commit cancels the Android input method.
    fn children(&mut self, cx: &Render, elements: &[El]) -> Result<(), JsValue> {
        for (i, el) in elements.iter().enumerate() {
            if !self.children.get(i).is_some_and(|n| n.matches(el)) {
                let next = self.children[i..].iter().position(|n| n.matches(el));
                if let Some(gap) = next {
                    if self.children[i..i + gap]
                        .iter()
                        .all(|n| !elements[i + 1..].iter().any(|e| n.matches(e)))
                    {
                        for child in self.children.drain(i..i + gap) {
                            child.dom.remove();
                        }
                    } else {
                        let node = self.children.remove(i + gap);
                        self.dom
                            .insert_before(&node.dom, Some(&self.children[i].dom))?;
                        self.children.insert(i, node);
                    }
                } else {
                    let node = Self::new(cx.doc, el)?;
                    self.dom
                        .insert_before(&node.dom, self.children.get(i).map(|c| c.dom.as_ref()))?;
                    self.children.insert(i, node);
                }
            }
            self.children[i].sync(cx, el)?;
        }
        for retired in self.children.drain(elements.len()..) {
            retired.dom.remove();
        }
        Ok(())
    }

    fn content(&mut self, cx: &Render, el: &El) -> Result<(), JsValue> {
        if let Some(input) = &el.cold.input {
            self.action.edit.clone_from(&input.access);
            self.action.submit.clone_from(&input.submit);
            attr(
                &self.dom,
                "placeholder",
                &mut self.placeholder,
                Some(&input.placeholder),
            )?;
            if !input.edit.is_composing() {
                let value = input.edit.text.as_str();
                if let Some(field) = self.dom.dyn_ref::<HtmlTextAreaElement>() {
                    if field.value() != value {
                        field.set_value(value);
                    }
                } else if let Some(field) = self.dom.dyn_ref::<HtmlInputElement>() {
                    if field.value() != value {
                        field.set_value(value);
                    }
                }
            }
        } else if let Some(spec) = &el.text {
            let value = spec.content.as_str();
            let rich = matches!(self.key.as_str(), "markdown" | "preview-markdown");
            let language = self.key.strip_prefix("syntax-");
            if value != self.text || (rich || language.is_some()) && cx.highlight != self.generation
            {
                if rich {
                    markdown::render(cx.doc, &self.dom, value, self.key == "markdown")?;
                    self.generation = cx.highlight;
                } else if let Some(lang) = language {
                    markdown::source(cx.doc, &self.dom, lang, value)?;
                    self.generation = cx.highlight;
                } else {
                    self.dom.set_text_content(Some(value));
                }
                self.text.clear();
                self.text.push_str(value);
            }
        }
        Ok(())
    }

    pub fn sync(&mut self, cx: &Render, el: &El) -> Result<(), JsValue> {
        let css = style::css(cx.state, el, &self.key);
        if self.css != css {
            self.dom.style().set_css_text(&css);
            self.css = css;
        }
        attr(
            &self.dom,
            "aria-label",
            &mut self.label,
            el.cold.label.as_deref(),
        )?;
        attr(&self.dom, "title", &mut self.help, el.cold.help.as_deref())?;
        if self.disabled != el.cold.a11y.disabled {
            self.disabled = el.cold.a11y.disabled;
            if self.disabled {
                self.dom.set_attribute("disabled", "")?;
            } else {
                self.dom.remove_attribute("disabled")?;
            }
        }
        if let Some(role @ ("radio" | "checkbox")) = el.role.name() {
            self.dom.set_attribute("role", role)?;
            self.dom.set_attribute(
                "aria-checked",
                if el.cold.focus.selected {
                    "true"
                } else {
                    "false"
                },
            )?;
        } else if self.selected != el.cold.focus.selected {
            self.selected = el.cold.focus.selected;
            if self.selected {
                self.dom.set_attribute("aria-current", "true")?;
            } else {
                self.dom.remove_attribute("aria-current")?;
            }
        }
        self.action.press = if self.disabled {
            None
        } else {
            el.handlers.on_press.clone()
        };
        if el.cold.input.is_some() || el.text.is_some() {
            return self.content(cx, el);
        }
        if el.cold.virtual_rows.is_some() {
            let rows = self.list.take().map(|v| v.rows).unwrap_or_default();
            self.list = Some(Box::new(Virtual {
                rows,
                source: el.clone(),
            }));
            Ok(())
        } else {
            self.children(cx, &el.children)
        }
    }

    fn window(&mut self, cx: &Render, port: &HtmlElement, scrolling: bool) -> Result<(), JsValue> {
        let Some(mut list) = self.list.take() else {
            return Ok(());
        };
        let source = list.source.cold.virtual_rows.as_ref().unwrap();
        let previous = list.rows.range.clone();
        let range = list.rows.plan(cx, &list.source, source, port);
        let (before, after) = list.rows.spacers();
        let top = rune::el().key("before").h(before as f32);
        let bottom = rune::el().key("after").h(after as f32);
        let shared = previous.start.max(range.start)..previous.end.min(range.end);
        if scrolling
            && !shared.is_empty()
            && matches!(self.key.as_str(), "turns" | "question-rows")
            && self.children.len() == previous.len() + 2
        {
            // A pan has no new host snapshot. Keep the overlapping DOM rows,
            // handlers and text selection; only the two reading ticks can
            // change inside that interval. A real update always reconciles all.
            for node in self
                .children
                .drain(1 + shared.end - previous.start..1 + previous.len())
            {
                node.dom.remove();
            }
            for node in self.children.drain(1..1 + shared.start - previous.start) {
                node.dom.remove();
            }
            self.children[0].sync(cx, &top)?;
            for (j, i) in range.enumerate() {
                let pos = j + 1;
                if shared.contains(&i) {
                    if self.key != "question-rows"
                        || self.children[pos].selected == (cx.state.reading == Some(i))
                    {
                        continue;
                    }
                    self.children[pos].sync(
                        cx,
                        &source.build_row_unrecorded(StatesRef::one(cx.state), i),
                    )?;
                } else {
                    let row = source.build_row_unrecorded(StatesRef::one(cx.state), i);
                    let mut node = Self::new(cx.doc, &row)?;
                    node.sync(cx, &row)?;
                    self.dom
                        .insert_before(&node.dom, Some(&self.children[pos].dom))?;
                    self.children.insert(pos, node);
                }
            }
            self.children.last_mut().unwrap().sync(cx, &bottom)?;
        } else {
            let mut next = Vec::with_capacity(range.len() + 2);
            next.push(top);
            next.extend(range.map(|i| source.build_row_unrecorded(StatesRef::one(cx.state), i)));
            next.push(bottom);
            self.children(cx, &next)?;
        }
        list.rows.settle(&self.children)?;
        self.list = Some(list);
        Ok(())
    }

    // A newly inserted inbox may have only a pixel of height until the
    // outgoing chat and composer are removed. Window it after reconciliation.
    pub fn settle(&mut self, cx: &Render) -> Result<(), JsValue> {
        for child in &mut self.children {
            if child.list.is_some() {
                child.window(cx, &self.dom, false)?;
            } else {
                child.settle(cx)?;
            }
        }
        Ok(())
    }

    pub fn anchor(&self, state: &Workspace) -> Option<Anchor> {
        self.children.first()?.list.as_ref()?.rows.anchor(state)
    }

    pub fn scroll(&mut self, state: &mut Workspace) -> (bool, bool) {
        self.children
            .first_mut()
            .and_then(|node| node.list.as_mut())
            .map_or((false, false), |v| v.rows.moved(state))
    }

    pub fn refresh_rows(&mut self, cx: &Render) -> Result<(), JsValue> {
        if let Some(rows) = self.children.first_mut() {
            rows.window(cx, &self.dom, true)?;
        }
        Ok(())
    }
}
