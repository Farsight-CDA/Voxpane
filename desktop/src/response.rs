use anyhow::{bail, ensure, Context, Result};
use regex::Regex;
use serde::Serialize;
use std::{collections::HashMap, sync::LazyLock};

pub const MAX_CARD_BYTES: usize = 1024 * 1024;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ViewSize {
    #[default]
    Small,
    Large,
    Full,
}

#[derive(Default, Debug, Serialize)]
pub struct Answer {
    pub title: Option<String>,
    pub resume: Vec<String>,
    pub html: Option<String>,
    pub size: Option<ViewSize>,
}

pub fn id(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(|s| {
        (1..=128).contains(&s.len())
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    })
}

pub fn path(value: &str) -> bool {
    static SEGMENT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$").unwrap());
    value.len() <= 512 && value.split('/').all(|s| SEGMENT.is_match(s))
}

pub fn title(s: &str) -> bool {
    !s.trim().is_empty() && s.encode_utf16().count() <= 100 && !s.chars().any(char::is_control)
}

// Only parse the directive prefix. HTML is not necessarily XML.
pub fn parse(input: &str) -> Result<Answer> {
    parse_answer(input, false)
}

// Older inline answers may predate mandatory titles and the view wrapper.
pub fn parse_history(input: &str) -> Result<Answer> {
    parse_answer(input, true)
}

fn parse_answer(input: &str, history: bool) -> Result<Answer> {
    static TAG: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^<(rename|resume|view)\b").unwrap());
    static ATTR: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"^\s+([a-zA-Z]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')"#).unwrap());
    let mut text = input.trim();
    ensure!(
        !text.is_empty() && !text.contains('\0') && text.len() <= MAX_CARD_BYTES,
        "Invalid answer size or content"
    );
    let mut answer = Answer::default();
    while let Some(tag) = TAG.captures(text) {
        text = &text[tag[0].len()..];
        let mut attrs = HashMap::new();
        while let Some(a) = ATTR.captures(text) {
            let key = a.get(1).unwrap().as_str();
            let value = a.get(2).or(a.get(3)).unwrap().as_str();
            ensure!(attrs.insert(key, value).is_none(), "Duplicate attribute");
            text = &text[a[0].len()..];
        }
        text = text.trim_start();
        let empty = text.starts_with("/>");
        text = text
            .strip_prefix(if empty { "/>" } else { ">" })
            .context("Malformed directive")?
            .trim_start();
        match &tag[1] {
            "rename" if history && empty && answer.title.is_none() && attrs.len() == 1 => {
                let name = attrs.get("title").context("Missing title")?.trim();
                ensure!(title(name), "Invalid title");
                answer.title = Some(name.into());
            }
            "resume" if empty && attrs.len() == 1 => {
                let session = *attrs.get("sessionId").context("Missing session ID")?;
                ensure!(id(session, "ses_"), "Invalid session ID");
                if !answer.resume.iter().any(|s| s == session) {
                    answer.resume.push(session.into())
                }
            }
            "view" if !empty => {
                if let Some(name) = attrs.remove("title") {
                    ensure!(title(name.trim()), "Invalid view title");
                    answer.title = Some(name.trim().into());
                }
                ensure!(history || answer.title.is_some(), "Missing view title");
                let width = history && attrs.remove("width").is_some();
                answer.size = match attrs.remove("size") {
                    None if !width => None,
                    Some("small") => Some(ViewSize::Small),
                    Some("full") => Some(ViewSize::Full),
                    _ => Some(ViewSize::Large),
                };
                let html = text
                    .strip_suffix("</view>")
                    .context("Unclosed view")?
                    .trim();
                ensure!(
                    attrs.is_empty() && !html.is_empty() && !html.contains("</view>"),
                    "Invalid view"
                );
                answer.html = Some(html.into());
                return Ok(answer);
            }
            _ => bail!("Invalid directive"),
        }
    }
    if !text.is_empty() {
        ensure!(history, "Expected an inline view with a title");
        answer.html = Some(text.into())
    }
    Ok(answer)
}

#[test]
fn view_limit_counts_utf8_bytes_including_markup() {
    let mut view = String::from("<view title='✓'></view>");
    let end = view.len() - "</view>".len();
    view.insert_str(end, &"a".repeat(1024 * 1024 - view.len()));
    assert!(parse(&view).is_ok());
    view.insert(end, 'b');
    assert!(parse(&view).is_err());
}

#[test]
fn legacy_inline_history() {
    assert_eq!(
        parse_history("<p>Old</p>").unwrap().html.as_deref(),
        Some("<p>Old</p>")
    );
    let old = parse_history("<rename title='Old'/><view>Text</view>").unwrap();
    assert_eq!(old.title.as_deref(), Some("Old"));
    assert_eq!(old.html.as_deref(), Some("Text"));
}

#[test]
fn shared_protocol_cases() {
    use serde_json::Value;
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../tests/responses.json")).unwrap();
    for mut case in cases {
        let text = case["text"].take();
        let result = parse(text.as_str().unwrap());
        if case["invalid"] == true {
            assert!(result.is_err(), "{text}");
            continue;
        }
        let mut actual = serde_json::to_value(result.unwrap()).unwrap();
        actual
            .as_object_mut()
            .unwrap()
            .retain(|_, v| !v.is_null() && !v.as_array().is_some_and(Vec::is_empty));
        case.as_object_mut().unwrap().remove("text");
        assert_eq!(actual, case, "{text}");
    }
    assert!(parse("<rename foo='bar'/>").is_err());
}
