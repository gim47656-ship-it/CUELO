//! Only the scroll port and the visible Rune rows are retained. The browser
//! pans between commits; a new window is built before it reaches a spacer.
use super::tree::{Node, Render};
use crate::state::Workspace;
use rune::{El, el::virtual_rows::RowSource, states::StatesRef};
use std::ops::Range;
use web_sys::HtmlElement;

pub struct Anchor {
    scope: String,
    row: String,
    delta: f64,
}

#[derive(Default)]
pub struct Rows {
    heights: Vec<f64>,
    offsets: Vec<f64>,
    pub(super) range: Range<usize>,
    estimate: f64,
    width: i32,
    port: Option<HtmlElement>,
    next: Position,
    sticky: bool,
    uniform: bool,
    pinned: bool,
    padding: f64,
}

#[derive(Default)]
enum Position {
    #[default]
    End,
    // Keep this row at the same screen position while estimates are replaced
    // by measured heights. This is independent of CSS scroll anchoring.
    At(usize, f64),
    Center(usize),
}

impl Rows {
    fn index(&self, y: f64) -> usize {
        self.offsets
            .partition_point(|&p| p <= y - self.padding)
            .saturating_sub(1)
            .min(self.heights.len().saturating_sub(1))
    }

    fn bounds(&self, y: f64, height: f64) -> Range<usize> {
        self.index(y)..(self.index(y + height) + 1).min(self.heights.len())
    }

    fn sum_from(&mut self, index: usize) {
        self.offsets.resize(self.heights.len() + 1, 0.);
        for i in index..self.heights.len() {
            self.offsets[i + 1] = self.offsets[i] + self.heights[i];
        }
    }

    fn target(&self, height: f64) -> f64 {
        let end = (self.offsets[self.heights.len()] + 2. * self.padding - height).max(0.);
        match self.next {
            Position::End => end,
            Position::At(n, delta) => self.offsets[n] + delta,
            Position::Center(n) => self.padding + self.offsets[n] + (self.heights[n] - height) / 2.,
        }
        .clamp(0., end)
    }

    pub fn anchor(&self, s: &Workspace) -> Option<Anchor> {
        let port = self.port.as_ref()?;
        if !self.sticky || Self::at_end(port) {
            return None;
        }
        let y = port.scroll_top().max(0) as f64;
        let n = self.index(y);
        Some(Anchor {
            scope: s.scroll_key.clone(),
            row: s.timeline.get(n)?.clone(),
            delta: y - self.offsets[n],
        })
    }

    pub fn plan(
        &mut self,
        cx: &Render,
        element: &El,
        source: &RowSource,
        port: &HtmlElement,
    ) -> Range<usize> {
        let s = cx.state;
        let scope = port.get_attribute("data-ru").unwrap_or_default();
        let width = port.client_width();
        let estimate = element.cold.virtual_estimate.unwrap_or(1.) as f64;
        let first = self.port.is_none();
        self.port = Some(port.clone());
        self.sticky = scope == s.scroll_key;
        let questions = scope == "question-strip";
        // Only project headers differ in height from the conversation rows.
        let uniform = questions || scope == "sessions" && !s.group_projects;
        self.padding = element.style.padding().top.value() as f64;
        let y = port.scroll_top().max(0) as f64;
        let h = port.client_height() as f64;
        let h = if h >= estimate {
            h
        } else {
            cx.height.max(estimate)
        };
        let old_index = self.index(y);
        let delta = y - self.offsets.get(old_index).copied().unwrap_or(0.);
        if self.estimate != estimate || self.width != width || self.uniform != uniform {
            self.heights.clear();
            self.uniform = uniform;
            self.estimate = estimate;
            self.width = width;
        }
        let old_len = self.heights.len();
        self.heights.resize(source.count, estimate);
        self.sum_from(old_len.min(source.count));
        self.next = if self.sticky && (first || self.pinned) {
            Position::End
        } else {
            Position::At(old_index.min(source.count), delta)
        };
        if first
            && let Some(anchor) = cx.restore.filter(|a| a.scope == scope)
            && let Some(n) = s.timeline.iter().position(|key| key == &anchor.row)
        {
            self.next = Position::At(n, anchor.delta);
        }
        if let Some(requests) = cx.tx.cold() {
            for offset in requests.scroll_offsets.iter().filter(|o| o.key == scope) {
                if let Some(value) = offset.y {
                    self.next = Position::At(0, value);
                }
            }
            if requests
                .scroll_bottom
                .iter()
                .any(|(target, _)| target == &scope)
            {
                self.next = Position::End;
            }
            for reveal in &requests.scroll_to {
                if reveal.scope.as_ref().is_some_and(|k| k != &scope) {
                    continue;
                }
                let state = StatesRef::one(s);
                let target = if self.sticky {
                    s.timeline.iter().position(|key| *key == reveal.key)
                } else if questions {
                    reveal
                        .key
                        .strip_prefix("question-jump-")
                        .and_then(|key| key.parse::<usize>().ok())
                        .filter(|&n| n < source.count)
                } else {
                    (0..source.count)
                        .find(|&i| source.key_mismatch(state, i, &reveal.key).is_none())
                };
                if let Some(n) = target {
                    let start = self.padding + self.offsets[n];
                    let end = start + self.heights[n];
                    if reveal.center && !(reveal.unless_visible && y <= start && end <= y + h) {
                        self.next = Position::Center(n);
                    } else if start < y {
                        self.next = Position::At(n, self.padding);
                    } else if end > y + h {
                        self.next = Position::At(n + 1, self.padding - h);
                    }
                }
            }
        }
        let top = self.target(h);
        let window = self.bounds(top - h, 3. * h);
        self.range = window.clone();
        window
    }

    pub fn spacers(&self) -> (f64, f64) {
        (
            self.offsets[self.range.start],
            self.offsets[self.heights.len()] - self.offsets[self.range.end],
        )
    }

    pub fn settle(&mut self, views: &[Node]) -> Result<(), wasm_bindgen::JsValue> {
        let mut dirty = None;
        // Uniform rows have the estimated height. Reading their DOM geometry
        // here forces layout even if only the selected row changed.
        let variable = if self.uniform {
            0..0
        } else {
            self.range.clone()
        };
        for (index, view) in variable.zip(&views[1..]) {
            let h = view.dom.get_bounding_client_rect().height();
            if h > 0. && self.heights[index] != h {
                self.heights[index] = h;
                dirty.get_or_insert(index);
            }
        }
        if let Some(first) = dirty {
            self.sum_from(first);
            let (a, b) = self.spacers();
            views[0]
                .dom
                .style()
                .set_property("height", &format!("{a}px"))?;
            views[views.len() - 1]
                .dom
                .style()
                .set_property("height", &format!("{b}px"))?;
        }
        let port = self.port.as_ref().unwrap();
        let y = if matches!(self.next, Position::End) {
            (port.scroll_height() - port.client_height()).max(0)
        } else {
            self.target(port.client_height() as f64).round() as i32
        };
        if y != port.scroll_top() {
            port.set_scroll_top(y);
        }
        self.pinned = self.sticky && Self::at_end(port);
        Ok(())
    }

    fn at_end(port: &HtmlElement) -> bool {
        port.scroll_height() - port.client_height() - port.scroll_top() <= 3
    }

    pub fn moved(&mut self, s: &mut Workspace) -> (bool, bool) {
        let Some(port) = &self.port else {
            return (false, false);
        };
        let y = port.scroll_top().max(0) as f64;
        let h = port.client_height() as f64;
        let mut redraw = self.range.start > 0 && y - self.offsets[self.range.start] < 0.35 * h
            || self.range.end < self.heights.len() && self.offsets[self.range.end] - y < 1.35 * h;
        let mut tick = false;
        if self.sticky {
            self.pinned = Self::at_end(port);
            let tail = port.scroll_height() - port.client_height() - port.scroll_top() <= 68;
            redraw |= s.tail != tail;
            s.tail = tail;
            tick = s.reading_at(self.bounds(y, h));
        }
        (redraw, tick)
    }
}
