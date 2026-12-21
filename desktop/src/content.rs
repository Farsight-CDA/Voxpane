//! A single child view per card. Each navigation gets a fresh URL prefix,
//! bound to that card and the selected answer's immutable file manifest.
use crate::{connected, state};
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;
use tauri::{
    http::Response,
    webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder},
    AppHandle, LogicalPosition, LogicalSize, Manager, Rect, Url, Webview, WebviewUrl, Window, Wry,
};
use uuid::Uuid;

const POLICY: &str = concat!(
    "default-src 'none'; script-src 'none'; style-src 'self' 'unsafe-inline'; ",
    "img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-src 'none'"
);

#[derive(Default)]
pub struct Content {
    document: Option<Document>,
    top: f64,
    bottom: f64,
}

struct Document {
    id: Uuid,
    index: usize,
    url: Url,
    html: String,
    revision: u64,
    y: u32,
    hash: String,
}

fn origin() -> &'static str {
    if cfg!(windows) {
        "http://answer.localhost"
    } else {
        "answer://localhost"
    }
}

fn mime(path: &str) -> Option<&'static str> {
    Some(
        match path.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
            "css" => "text/css",
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "avif" => "image/avif",
            "svg" => "image/svg+xml",
            "woff" => "font/woff",
            "woff2" => "font/woff2",
            _ => return None,
        },
    )
}

async fn resource(app: AppHandle, label: String, path: String) -> Result<Response<Vec<u8>>> {
    let (session, message, file, kind) = {
        let s = state(&app);
        let card = s
            .cards
            .get(label.strip_prefix("answer-").context("Unknown view")?)
            .context("Closed")?;
        let doc = card.content.document.as_ref().context("No document")?;
        if path == doc.url.path() {
            return Ok(Response::builder()
                .header("Content-Type", "text/html; charset=utf-8")
                .header("Cache-Control", "no-store")
                .header("Referrer-Policy", "no-referrer")
                .header("Content-Security-Policy", POLICY)
                .body(doc.html.as_bytes().to_vec())?);
        }
        let file = path
            .strip_prefix(&format!("/{}/", doc.id))
            .context("Wrong document")?;
        let kind = mime(file).context("Unsupported resource")?;
        let page = card.pages.get(doc.index).context("Missing answer")?;
        // Inline pages have no manifest. Resolve resources on demand against
        // this message's immutable snapshot, including when browsing history.
        if page.source.is_some() {
            ensure!(
                page.files.iter().any(|name| name == file),
                "Unknown resource"
            );
        } else {
            ensure!(crate::response::path(file), "Invalid resource path");
        }
        (
            card.session.clone().context("No session")?,
            page.message.clone(),
            file.to_owned(),
            kind,
        )
    };
    let data = connected(&app)?.file(&session, &message, &file).await?;
    Ok(Response::builder()
        .header("Content-Type", kind)
        .header("X-Content-Type-Options", "nosniff")
        .header(
            "Content-Security-Policy",
            "default-src 'none'; style-src 'unsafe-inline'",
        )
        .body(STANDARD.decode(data)?)?)
}

pub fn register(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder.register_asynchronous_uri_scheme_protocol("answer", |ctx, req, responder| {
        let request = resource(
            ctx.app_handle().clone(),
            ctx.webview_label().to_owned(),
            req.uri().path().to_owned(),
        );
        tauri::async_runtime::spawn(async move {
            responder.respond(
                request
                    .await
                    .unwrap_or_else(|_| Response::builder().status(404).body(vec![]).unwrap()),
            );
        });
    })
}

pub fn resize(window: &Window) -> Result<()> {
    let size = window
        .inner_size()?
        .to_logical::<f64>(window.scale_factor()?);
    if size.width <= 1. || size.height <= 1. {
        return Ok(());
    }
    if let Some(shell) = window.get_webview(window.label()) {
        shell.set_size(size)?;
    }
    if let Some(view) = window.get_webview(&format!("answer-{}", window.label())) {
        let (top, bottom) = {
            let s = state(window.app_handle());
            let content = &s.cards.get(window.label()).context("Closed")?.content;
            (content.top, content.bottom)
        };
        view.set_bounds(Rect {
            position: LogicalPosition::new(4., top).into(),
            size: LogicalSize::new(
                (size.width - 8.).max(1.),
                (size.height - top - bottom).max(1.),
            )
            .into(),
        })?;
    }
    Ok(())
}

pub fn insets(window: &Window, value: &Value) -> Result<()> {
    {
        let mut s = state(window.app_handle());
        let content = &mut s.cards.get_mut(window.label()).context("Closed")?.content;
        content.top = value["top"].as_f64().context("Missing header")?;
        content.bottom = value["bottom"].as_f64().context("Missing footer")?;
    }
    resize(window)
}

pub fn display(window: &Window, value: &Value) -> Result<()> {
    let index = value["index"].as_u64().context("Missing index")? as usize;
    let revision = value["revision"].as_u64().context("Missing revision")?;
    let id = Uuid::new_v4();
    let file = value["source"].as_str().unwrap_or("inline.html");
    let url = Url::parse(&format!("{}/{id}/{file}", origin()))?;
    let label = window.label().to_owned();
    {
        let mut s = state(window.app_handle());
        let card = s.cards.get_mut(&label).context("Closed")?;
        let page = card.pages.get(index).context("Missing answer")?;
        if !value["source"].is_null() {
            ensure!(
                crate::response::path(file)
                    && file.ends_with(".html")
                    && page.files.iter().any(|f| f == file),
                "Unknown page"
            );
        }
        if card
            .content
            .document
            .as_ref()
            .is_some_and(|doc| doc.revision >= revision)
        {
            return Ok(());
        }
        card.content.document = Some(Document {
            id,
            index,
            url: url.clone(),
            html: value["html"].as_str().context("Missing HTML")?.to_owned(),
            revision,
            y: value["y"].as_u64().unwrap_or_default() as u32,
            hash: value["hash"].as_str().unwrap_or("").to_owned(),
        });
    }
    let child = format!("answer-{label}");
    if let Some(view) = window.get_webview(&child) {
        view.navigate(url)?;
    } else {
        let app = window.app_handle().clone();
        let builder = WebviewBuilder::new(&child, WebviewUrl::External(url))
            .focused(false)
            .incognito(cfg!(windows))
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .on_download(|_, _| false)
            .on_navigation(move |target| {
                state(&app)
                    .cards
                    .get(&label)
                    .and_then(|c| c.content.document.as_ref())
                    .is_some_and(|doc| target == &doc.url)
            })
            .on_page_load(|view, load| {
                if load.event() == PageLoadEvent::Finished {
                    crate::windows::set_card_focus(
                        &view,
                        view.window().is_focused().unwrap_or(false),
                    );
                    let _ = view.eval(include_str!("../ui/dist/content.js"));
                }
            });
        // Keep host-installed event listeners active on WebView2 and WebKitGTK.
        // POLICY blocks document scripts, including inline event attributes.
        window.add_child(
            builder,
            LogicalPosition::new(4., 46.),
            LogicalSize::new(1., 1.),
        )?;
    }
    insets(window, value)
}

// Only forward structured events to the trusted shell. A content view cannot
// issue shell commands or address any other card.
pub fn event(view: &Webview, op: &str, value: Value) -> Result<Value> {
    ensure!(op == "content", "Shell only");
    let window = view.window();
    let (revision, y, hash) = {
        let s = state(view.app_handle());
        let doc = s
            .cards
            .get(window.label())
            .and_then(|c| c.content.document.as_ref())
            .context("Closed")?;
        ensure!(value["path"] == doc.url.path(), "Stale page");
        (doc.revision, doc.y, doc.hash.clone())
    };
    window
        .get_webview(window.label())
        .context("Closed")?
        .eval(format!("window.contentEvent({revision},{value})"))?;
    if value["type"] == "ready" {
        let anchor = serde_json::to_string(hash.trim_start_matches('#'))?;
        view.eval(format!("requestAnimationFrame(()=>{{scrollTo(0,{y}); if ({anchor}) document.getElementById({anchor})?.scrollIntoView()}})"))?;
    }
    Ok(Value::Null)
}

#[test]
fn subresources_are_not_documents() {
    assert_eq!(mime("sub/style.css"), Some("text/css"));
    assert_eq!(mime("assets/Chart.PNG"), Some("image/png"));
    assert_eq!(mime("font.woff2"), Some("font/woff2"));
    for path in [
        "index.html",
        "sub/other.html",
        "script.js",
        "image.png.exe",
        "data",
    ] {
        assert_eq!(mime(path), None);
    }
}
