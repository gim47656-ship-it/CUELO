//! GFM also strikes text between single tildes, which removes the marks from
//! ranges such as `40~100` and from paths such as `~/src`. Only `~~text~~`
//! strikes here, as in the React renderer (`singleTilde: false`).
use rune_markdown::{Event, LinkType, Options, Parser, Tag};
use std::borrow::Cow;
use std::ops::Range;

fn ranges(source: &str, options: Options, wanted: fn(&Tag<'_>) -> bool) -> Vec<Range<usize>> {
    Parser::new_ext(source, options)
        .into_offset_iter()
        .filter(|(event, _)| matches!(event, Event::Start(tag) if wanted(tag)))
        .map(|(_, range)| range)
        .collect()
}

/// Escapes the tildes that the parser, run with `options`, would take for a
/// single-tilde strike or for a strike that begins or ends inside a bare URL.
/// Only delimiters it reports are touched, so code and link targets stay as written.
/// `mark` stands in for a tilde in a bare URL, which a backslash would cut short.
fn literal(source: &str, options: Options, mark: Option<char>) -> Cow<'_, str> {
    let mut result = Cow::Borrowed(source);
    // One pass settles plain text. Around a bare URL an escape can leave
    // another tilde to pair, so go on until the parser reports none.
    while let Some(escaped) = pass(&result, options, mark) {
        result = Cow::Owned(escaped);
    }
    result
}

/// One round of `literal`; `None` when there is nothing to escape.
fn pass(source: &str, options: Options, mark: Option<char>) -> Option<String> {
    source.matches('~').nth(1)?;
    let strikes = ranges(source, options, |tag| matches!(tag, Tag::Strikethrough));
    if strikes.is_empty() {
        return None;
    }
    let plain = options.difference(Options::ENABLE_STRIKETHROUGH) | Options::ENABLE_AUTOLINKS;
    let urls = ranges(source, plain, |tag| {
        matches!(
            tag,
            Tag::Link {
                link_type: LinkType::Autolink,
                ..
            }
        )
    });
    let in_url = |at: usize| {
        let next = urls.partition_point(|url| url.start <= at);
        next > 0 && at < urls[next - 1].end
    };
    let mut tildes = vec![];
    for strike in strikes {
        let run = if source[strike.start..].starts_with("~~") { 2 } else { 1 };
        let close = strike.end - run;
        // Both ends of a single-tilde strike: a closer left as it is could
        // open the next pair, and each such pair would cost another pass.
        for at in [strike.start, close] {
            let url = in_url(at);
            if url || run == 1 {
                tildes.extend((at..at + run).map(|at| (at, url)));
            }
        }
    }
    if tildes.is_empty() {
        return None;
    }
    tildes.sort_unstable();
    tildes.dedup_by_key(|(at, _)| *at);
    let mut escaped = String::with_capacity(source.len() + 3 * tildes.len());
    let mut from = 0;
    for (at, url) in tildes {
        escaped.push_str(&source[from..at]);
        match mark {
            Some(mark) if url => escaped.push(mark),
            _ => escaped.push_str("\\~"),
        }
        from = at + 1;
    }
    escaped.push_str(&source[from..]);
    Some(escaped)
}

/// Source for the browser renderer, which puts the marked tildes back in text
/// and link targets.
#[cfg(any(target_arch = "wasm32", test))]
pub(crate) struct Masked<'a> {
    pub source: Cow<'a, str>,
    mark: Option<char>,
}

#[cfg(any(target_arch = "wasm32", test))]
impl<'a> Masked<'a> {
    pub fn new(source: &'a str, options: Options) -> Self {
        let mark = if source.contains('~') {
            ('\u{e000}'..='\u{f8ff}').find(|&mark| !source.contains(mark))
        } else {
            None
        };
        Self {
            source: literal(source, options, mark),
            mark,
        }
    }

    pub fn restore<'b>(&self, value: &'b str) -> Cow<'b, str> {
        match self.mark {
            Some(mark) if value.contains(mark) => Cow::Owned(value.replace(mark, "~")),
            _ => Cow::Borrowed(value),
        }
    }
}

/// Source for the native Markdown view, which takes text, parses it itself and
/// finds bare URLs afterwards in the unescaped text.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn escape(source: &str) -> Cow<'_, str> {
    // The options rune-kit-core parses with.
    let options =
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    literal(source, options, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune_kit_core::markdown::{Block, Style, parse};
    use rune_markdown::TagEnd;

    /// Rendered text with `<del>` around struck text and link targets in brackets.
    fn web(source: &str) -> String {
        let options = Options::ENABLE_TABLES
            | Options::ENABLE_STRIKETHROUGH
            | Options::ENABLE_TASKLISTS
            | Options::ENABLE_AUTOLINKS;
        let masked = Masked::new(source, options);
        let mut out = String::new();
        for event in Parser::new_ext(&masked.source, options) {
            match event {
                Event::Start(Tag::Strikethrough) => out.push_str("<del>"),
                Event::End(TagEnd::Strikethrough) => out.push_str("</del>"),
                Event::Start(Tag::Link { dest_url, .. }) => {
                    out.push_str(&format!("[{}]", masked.restore(&dest_url)))
                }
                Event::Text(value) => out.push_str(&masked.restore(&value)),
                Event::Code(value) => out.push_str(&value),
                _ => {}
            }
        }
        out
    }

    /// The same notation from the paragraph or code block the native view draws.
    fn desktop(source: &str) -> String {
        let inline = match parse(&escape(source)).remove(0) {
            Block::Para(inline) => inline,
            Block::Code(code) => return code,
            block => panic!("{block:?}"),
        };
        let mut marks = vec![];
        for (start, end, style) in &inline.spans {
            if *style == Style::Strike {
                marks.push((*start as usize, "<del>".to_owned()));
                marks.push((*end as usize, "</del>".to_owned()));
            }
        }
        for (start, _, url) in &inline.links {
            marks.push((*start, format!("[{url}]")));
        }
        marks.sort_by_key(|mark| mark.0);
        let mut out = inline.text;
        for (at, mark) in marks.iter().rev() {
            out.insert_str(*at, mark);
        }
        // The view pads inline code and wraps it in bidi isolates.
        out.replace(['\u{202f}', '\u{2066}', '\u{2069}'], "")
    }

    fn check(source: &str, expected: &str) {
        assert_eq!(web(source).trim_end(), expected, "web: {source}");
        assert_eq!(desktop(source).trim_end(), expected, "desktop: {source}");
    }

    #[test]
    fn single_tildes_stay_literal() {
        for source in [
            "5~7U 保证金 × 100~200倍杠杆",
            "40~100자(출력 ~195~230토큰)",
            "80~100, headline 96~110 → pickInTok ~11,000 → ~4,500~5,500토큰",
            "~/src/CUELO-private와 ~/cuelo-run",
            "~a ~b ~c c~ b~ a~",
            "1~2~3~4~5~6~7~8~9",
            "\u{e000} 1~2 3~4",
            "처리 시간이 548~581ms에서 225~249ms로 줄었고",
        ] {
            check(source, source);
        }
        check("**1~2** 와 *3~4*", "1~2 와 3~4");
        check(r"\~a~ 1~2 \\~b~", r"~a~ 1~2 \~b~");
        check(r"\~~a\~~", "~~a~~");
        let glyphs: String = ('\u{e000}'..='\u{f8ff}').collect();
        assert!(web(&format!("~gone~\n\n{glyphs}")).starts_with("~gone~"));
        let table = "| a |\n|---|\n| 1~2 3~4 |";
        assert_eq!(web(table), "a1~2 3~4");
        assert_eq!(escape(table), "| a |\n|---|\n| 1\\~2 3\\~4 |");
    }

    #[test]
    fn a_hundred_ranges_settle_in_one_pass() {
        let ranges: Vec<_> = (0..100).map(|n| format!("{}~{}", 2 * n + 1, 2 * n + 2)).collect();
        let source = ranges.join(" ");
        check(&source, &source);
        let options = Options::ENABLE_STRIKETHROUGH | Options::ENABLE_AUTOLINKS;
        let once = pass(&source, options, None).unwrap();
        assert_eq!(pass(&once, options, None), None);
        assert_eq!(once.replace("\\~", "~"), source);
    }

    #[test]
    fn double_tildes_still_strike() {
        check("~~gone~~", "<del>gone</del>");
        check(
            "~~deleted with 1~2 inside~~",
            "<del>deleted with 1~2 inside</del>",
        );
        check(
            "~~1~2 and 3~4~~ 5~6 7~8",
            "<del>1~2 and 3~4</del> 5~6 7~8",
        );
    }

    #[test]
    fn code_and_links_keep_their_source() {
        check("`a~b~c` 1~2 3~4", "a~b~c 1~2 3~4");
        for source in ["```\na~b~c\n```", "~~~\na~b~c\n~~~", "    a~b~c"] {
            check(source, "a~b~c");
        }
        check(
            "1~2 [u](https://example.com/~user) 3~4 <https://example.com/~a~b>",
            "1~2 [https://example.com/~user]u 3~4 [https://example.com/~a~b]https://example.com/~a~b",
        );
        check(
            "https://example.com/~user 1~2 https://example.com/~bob",
            "[https://example.com/~user]https://example.com/~user 1~2 [https://example.com/~bob]https://example.com/~bob",
        );
        for (source, expected) in [
            (
                "https://example.com/~~old~~/a",
                "[https://example.com/~~old~~/a]https://example.com/~~old~~/a",
            ),
            (
                "~https://example.com/a b~",
                "~[https://example.com/a]https://example.com/a b~",
            ),
            (
                "~~see https://example.com/~a 1~2~~",
                "<del>see [https://example.com/~a]https://example.com/~a 1~2</del>",
            ),
            (
                "~~a https://example.com/b~~c d~~",
                "<del>a [https://example.com/b~~c]https://example.com/b~~c d</del>",
            ),
        ] {
            check(source, expected);
        }
    }
}
