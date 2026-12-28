//! Message text is never HTML, CSS or a URL to fetch. Browser navigation goes
//! through Workspace::link and the originating application's capability check.
use rune_highlights::{Highlighter, Lang};
use rune_markdown::{CodeBlockKind, Event, Options, Parser, Tag, TagEnd};
use wasm_bindgen::JsValue;
use web_sys::{Document, Element};

fn text(doc: &Document, parent: &Element, value: &str) -> Result<(), JsValue> {
    parent.append_child(&doc.create_text_node(value))?;
    Ok(())
}

fn code(doc: &Document, pre: &Element, lang: Option<Lang>, source: &str) -> Result<(), JsValue> {
    // Very large tool dumps remain selectable without a DOM node per token.
    let Some(lang) = lang.filter(|_| source.len() <= 32 * 1024) else {
        return text(doc, pre, source);
    };
    let mut cursor = 0;
    let tokens = Highlighter::new().highlight(lang, source);
    for (range, token) in tokens {
        let class = match token.name().split('.').next() {
            Some("comment") => "ru-comment",
            Some("keyword" | "operator") => "ru-keyword",
            Some("function" | "type" | "property" | "tag") => "ru-name",
            Some("string" | "number" | "boolean" | "constant") => "ru-string",
            _ => continue,
        };
        if range.start < cursor {
            continue;
        }
        let Some(value) = source.get(range.clone()) else {
            continue;
        };
        if range.start > cursor {
            text(doc, pre, &source[cursor..range.start])?;
        }
        let span = doc.create_element("span")?;
        span.set_class_name(class);
        span.set_text_content(Some(value));
        pre.append_child(&span)?;
        cursor = range.end;
    }
    text(doc, pre, &source[cursor..])
}

pub fn source(doc: &Document, root: &Element, lang: &str, value: &str) -> Result<(), JsValue> {
    root.set_text_content(None);
    code(doc, root, Lang::from_name(lang), value)
}

fn open(tag: &Tag<'_>) -> &'static str {
    match tag {
        Tag::Paragraph => "p",
        Tag::Heading { level, .. } => ["h1", "h2", "h3", "h4", "h5", "h6"][*level as usize - 1],
        Tag::BlockQuote(_) => "blockquote",
        Tag::CodeBlock(_) => "pre",
        Tag::List(Some(_)) => "ol",
        Tag::List(None) => "ul",
        Tag::Item => "li",
        Tag::Table(_) => "table",
        Tag::TableHead | Tag::TableRow => "tr",
        Tag::TableCell => "td",
        Tag::Emphasis => "em",
        Tag::Strong => "strong",
        Tag::Strikethrough => "del",
        Tag::Link { .. } => "a",
        Tag::HtmlBlock => "pre",
        // A remote image cannot observe message views. Keep its alt text.
        Tag::Image { .. } | Tag::FootnoteDefinition(_) => "span",
    }
}

pub fn render(doc: &Document, root: &Element, value: &str, links: bool) -> Result<(), JsValue> {
    root.set_text_content(None);
    let flags = Options::ENABLE_TABLES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_AUTOLINKS;
    let masked = crate::tildes::Masked::new(value, flags);
    let mut stack = vec![root.clone()];
    let mut block = None;
    let mut header = false;
    for event in Parser::new_ext(&masked.source, flags) {
        let parent = stack.last().unwrap();
        match event {
            Event::Start(tag) => {
                let name = if !links && matches!(tag, Tag::Link { .. }) {
                    "span"
                } else if header && matches!(tag, Tag::TableCell) {
                    "th"
                } else {
                    open(&tag)
                };
                let node = doc.create_element(name)?;
                match tag {
                    Tag::Link {
                        dest_url, title, ..
                    } if links => {
                        let dest_url = masked.restore(&dest_url);
                        if dest_url.starts_with("https://")
                            || dest_url.starts_with("http://")
                            || dest_url.starts_with("mailto:")
                        {
                            node.set_attribute("data-link", &dest_url)?;
                            node.set_attribute("role", "link")?;
                            node.set_attribute("tabindex", "0")?;
                            node.set_attribute(
                                "title",
                                if title.is_empty() { &dest_url } else { &title },
                            )?;
                        }
                    }
                    Tag::TableHead => header = true,
                    Tag::List(Some(start)) if start != 1 => {
                        node.set_attribute("start", &start.to_string())?
                    }
                    Tag::CodeBlock(kind) => {
                        let lang = match kind {
                            CodeBlockKind::Fenced(info) => {
                                info.split_whitespace().next().and_then(Lang::from_name)
                            }
                            CodeBlockKind::Indented => None,
                        };
                        block = Some((lang, String::new()));
                    }
                    _ => {}
                }
                parent.append_child(&node)?;
                stack.push(node);
            }
            Event::End(tag) => {
                if tag == TagEnd::TableHead {
                    header = false;
                }
                if tag == TagEnd::CodeBlock
                    && let Some((lang, source)) = block.take()
                {
                    code(doc, parent, lang, &source)?;
                }
                stack.pop();
            }
            Event::Text(value) => {
                if let Some((_, source)) = &mut block {
                    source.push_str(&value);
                } else {
                    text(doc, parent, &masked.restore(&value))?;
                }
            }
            Event::InlineMath(value)
            | Event::DisplayMath(value)
            | Event::InlineHtml(value)
            | Event::Html(value)
            | Event::FootnoteReference(value) => text(doc, parent, &value)?,
            Event::Code(value) => {
                let node = doc.create_element("code")?;
                node.set_text_content(Some(&value));
                parent.append_child(&node)?;
            }
            Event::Rule | Event::SoftBreak | Event::HardBreak => {
                let node = doc.create_element(if matches!(event, Event::Rule) {
                    "hr"
                } else {
                    "br"
                })?;
                parent.append_child(&node)?;
            }
            Event::TaskListMarker(done) => {
                let indicator = doc.create_element("span")?;
                indicator.set_class_name("ru-task");
                indicator.set_attribute("role", "checkbox")?;
                indicator.set_attribute("aria-disabled", "true")?;
                indicator.set_attribute("aria-checked", if done { "true" } else { "false" })?;
                parent.append_child(&indicator)?;
                text(doc, parent, " ")?;
            }
        }
    }
    Ok(())
}
