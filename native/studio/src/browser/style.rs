//! The browser is the layout and glyph engine. Only the subset of Rune layout
//! properties used by the shared workspace needs a CSS representation.
use crate::state::Workspace;
use rune::{El, Family};
use rune_layout::{
    CompactLength,
    types::{AlignItems, JustifyContent},
};
use std::fmt::Write;

fn length(css: &mut String, property: &str, value: CompactLength) {
    if value.is_length() {
        write!(css, "{property}:{}px;", value.value()).unwrap();
    } else if value.is_percent() {
        write!(css, "{property}:{}%;", value.value() * 100.).unwrap();
    }
}

fn artwork<'a>(s: &'a Workspace, key: &str) -> Option<&'a str> {
    let art = s.data.art.as_ref()?;
    let url = match key {
        "art" => art.image.as_deref()?,
        "portrait" => art.portrait.as_deref()?,
        "backdrop" => art.background.as_deref()?,
        _ => return None,
    };
    crate::artwork::resource(url).map(|_| url)
}

pub fn css(s: &Workspace, el: &El, key: &str) -> String {
    let mut out = String::with_capacity(208);
    let l = &el.style;
    let v = &el.vis;
    let size = l.size();
    let min = l.min_size();
    let max = l.max_size();
    let pad = l.padding();
    let gap = l.gap();
    length(&mut out, "width", size.width.into_raw());
    length(&mut out, "height", size.height.into_raw());
    length(&mut out, "min-width", min.width.into_raw());
    length(&mut out, "min-height", min.height.into_raw());
    length(&mut out, "max-width", max.width.into_raw());
    length(&mut out, "max-height", max.height.into_raw());
    for (name, dim) in [
        ("padding-top", pad.top),
        ("padding-right", pad.right),
        ("padding-bottom", pad.bottom),
        ("padding-left", pad.left),
        ("row-gap", gap.height),
        ("column-gap", gap.width),
    ] {
        if dim.value() != 0. {
            length(&mut out, name, dim.into_raw());
        }
    }
    if l.flex_grow() != 0. {
        write!(out, "flex-grow:{};", l.flex_grow()).unwrap();
    }
    if l.flex_shrink() != 0. {
        write!(out, "flex-shrink:{};", l.flex_shrink()).unwrap();
    }
    length(&mut out, "flex-basis", l.flex_basis().into_raw());
    if !l.flex_direction().is_row() {
        out.push_str("flex-direction:column;");
    }
    if l.align_items() == AlignItems::CENTER {
        out.push_str("align-items:center;");
    }
    if l.justify_content() == JustifyContent::CENTER {
        out.push_str("justify-content:center;");
    }
    if v.fill.a != 0. {
        write!(out, "background-color:{};", v.fill.hex()).unwrap();
    }
    if v.radius != 0. {
        write!(out, "border-radius:{}px;", v.radius).unwrap();
    }
    if v.opacity != 1. {
        write!(out, "opacity:{};", v.opacity).unwrap();
    }
    if let Some(color) = v.cold.hover_fill {
        write!(out, "--ru-hover:{};", color.hex()).unwrap();
    }
    if let Some(color) = v.cold.press_fill {
        write!(out, "--ru-down:{};", color.hex()).unwrap();
    }
    if let Some(url) = artwork(s, key) {
        let fit = if key == "portrait" {
            "contain"
        } else {
            "cover"
        };
        write!(out, "background-image:url('{url}');background-size:{fit};background-position:center;background-repeat:no-repeat;").unwrap();
    }
    if let Some(text) = &el.text {
        let font = &text.style;
        let height = if font.line_height > 0. {
            font.line_height
        } else {
            (1.35 * font.size).ceil()
        };
        write!(
            out,
            "font-size:{}px;font-weight:{};line-height:{height}px;color:{};",
            font.size,
            font.weight,
            text.color.hex()
        )
        .unwrap();
        if matches!(font.family, Family::Mono) {
            out.push_str("font-family:ui-monospace,monospace;");
        }
        if el.cold.input.is_none() {
            out.push_str("display:block;");
            if text.truncate {
                out.push_str("overflow:hidden;text-overflow:ellipsis;white-space:nowrap;");
            } else if text.wrap && !matches!(key, "markdown" | "preview-markdown") {
                out.push_str("overflow-wrap:anywhere;white-space:pre-wrap;");
            }
            if text.selectable {
                out.push_str("user-select:text;-webkit-user-select:text;");
            }
        }
    }
    if let Some(input) = &el.cold.input {
        write!(
            out,
            "--ru-hint:{};caret-color:{};",
            input.placeholder_color.hex(),
            input.caret.hex()
        )
        .unwrap();
    }
    if el.cold.scroll.is_some() {
        out.push_str("overflow:auto;overscroll-behavior:contain;contain:layout style paint;overflow-anchor:none;");
    }
    if key == "workspace" {
        let accent = s
            .data
            .accent
            .as_deref()
            .and_then(rune::hex)
            .map(|a| a.hex());
        write!(
            out,
            "--ru-accent:{};color-scheme:{};",
            accent.as_deref().unwrap_or(if v.fill.luminance() > 0.4 {
                "#286870"
            } else {
                "#7fb7bd"
            }),
            if v.fill.luminance() > 0.4 {
                "light"
            } else {
                "dark"
            }
        )
        .unwrap();
    }
    out
}
