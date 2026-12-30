//! A single child view per card. Each navigation gets a fresh URL prefix,
//! bound to that card and the selected answer's immutable snapshot.
use crate::{resources, state};
use anyhow::{ensure, Context, Result};
use serde_json::Value;
use tauri::{
    http::Response,
    webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder},
    AppHandle, LogicalPosition, LogicalSize, Manager, Rect, Url, Webview, WebviewUrl, Window,
};
use uuid::Uuid;

const POLICY: &str = concat!(
    "default-src 'none'; script-src 'none'; style-src 'self' 'unsafe-inline'; ",
    "img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-src 'none'"
);

// The shell stays exposed on either side of the answer to resize the window.
const EDGE: f64 = 4.;

#[derive(Default)]
pub struct Content {
    document: Option<Document>,
    top: f64,
    bottom: f64,
    modal: bool,
    // The width of the window once the loading answer has its height.
    width: Option<f64>,
    // Chosen by the user for all HTML answers of this card. The PDF viewer has its own.
    zoom: Option<f64>,
}

impl Content {
    #[cfg(windows)]
    pub fn covered(&self) -> bool {
        self.modal
    }
}

struct Document {
    id: String,
    index: usize,
    url: Url,
    pdf: Option<String>,
    html: String,
    revision: u64,
    y: u32,
    hash: String,
}

pub async fn resource(app: AppHandle, label: String, path: String) -> Result<Response<Vec<u8>>> {
    let (api, snapshot, id, pdf) = {
        let s = state(&app);
        let card = s
            .cards
            .get(label.strip_prefix("answer-").context("Unknown view")?)
            .context("Closed")?;
        let doc = card.content.document.as_ref().context("No document")?;
        if doc.pdf.is_none() && path == doc.url.path() {
            return Ok(Response::builder()
                .header("Content-Type", "text/html; charset=utf-8")
                .header("Cache-Control", "no-store")
                .header("Referrer-Policy", "no-referrer")
                .header("Content-Security-Policy", POLICY)
                .body(doc.html.as_bytes().to_vec())?);
        }
        let page = card.pages.get(doc.index).context("Missing answer")?;
        (
            s.client.clone().context("Disconnected")?,
            page.snapshot.clone(),
            doc.id.clone(),
            doc.pdf.clone(),
        )
    };
    if let Some(file) = pdf {
        return resources::serve_pdf(&app, &api, &snapshot, &id, &file, &path).await;
    }
    resources::serve(&api, &snapshot, &id, &path).await
}

pub fn resize(window: &Window) -> Result<()> {
    let size = window
        .inner_size()?
        .to_logical::<f64>(window.scale_factor()?);
    if size.width <= 1. || size.height <= 1. {
        return Ok(());
    }
    // Tauri scales the shell with the window on Linux. Setting its size before GTK
    // has resized the window would leave it at the wrong scale.
    #[cfg(not(target_os = "linux"))]
    if let Some(shell) = window.get_webview(window.label()) {
        shell.set_size(size)?;
    }
    if let Some(view) = window.get_webview(&format!("answer-{}", window.label())) {
        let (top, bottom, width) = {
            let s = state(window.app_handle());
            let content = &s.cards.get(window.label()).context("Closed")?.content;
            (
                content.top,
                content.bottom,
                content.width.unwrap_or(size.width),
            )
        };
        view.set_bounds(Rect {
            position: LogicalPosition::new(EDGE, top).into(),
            size: LogicalSize::new(
                (width - 2. * EDGE).max(1.),
                (size.height - top - bottom).max(1.),
            )
            .into(),
        })?;
    }
    Ok(())
}

// The new document replaces the previous one now. Give it the width it will be shown at.
fn prepare_width(window: &Window) -> Result<()> {
    let index = {
        let s = state(window.app_handle());
        let content = &s.cards.get(window.label()).context("Closed")?.content;
        content.document.as_ref().context("No document")?.index
    };
    let width = crate::windows::next_width(window, index)?;
    set_width(window, width)
}

fn loading_width(window: &Window) -> Option<f64> {
    let s = state(window.app_handle());
    let width = s.cards.get(window.label())?.content.width?;
    Some(width - 2. * EDGE)
}

// The zoom of the current document, unless the user never changed it.
fn answer_zoom(window: &Window) -> Option<f64> {
    let s = state(window.app_handle());
    let content = &s.cards.get(window.label())?.content;
    let pdf = content.document.as_ref()?.pdf.is_some();
    content.zoom.map(|zoom| if pdf { 1. } else { zoom })
}

// The shell has the keyboard until the user clicks the answer.
pub fn zoom(window: &Window, step: &Value) -> Result<()> {
    let step = step.as_f64().context("Missing step")?;
    if let Some(view) = window.get_webview(&format!("answer-{}", window.label())) {
        view.eval(format!("window.zoomAnswer?.({step})"))?;
    }
    Ok(())
}

pub fn settle_width(window: &Window) -> Result<()> {
    set_width(window, None)
}

fn set_width(window: &Window, width: Option<f64>) -> Result<()> {
    {
        let mut s = state(window.app_handle());
        let card = s.cards.get_mut(window.label()).context("Closed")?;
        card.content.width = width;
    }
    resize(window)
}

pub fn insets(window: &Window, value: &Value) -> Result<()> {
    let modal = value["modal"] == true;
    let (was_modal, hidden) = {
        let mut s = state(window.app_handle());
        let card = s.cards.get_mut(window.label()).context("Closed")?;
        // WebView2 would render an answer that arrives in a hidden window.
        let hidden = cfg!(windows) && card.hidden;
        let content = &mut card.content;
        content.top = value["top"].as_f64().context("Missing header")?;
        content.bottom = value["bottom"].as_f64().context("Missing footer")?;
        (std::mem::replace(&mut content.modal, modal), hidden)
    };
    if modal || was_modal || hidden {
        if let Some(view) = window.get_webview(&format!("answer-{}", window.label())) {
            if modal || hidden {
                view.hide()?;
                // A hidden view would keep the keyboard, including Escape.
                if modal && !was_modal && window.is_focused()? {
                    if let Some(shell) = window.get_webview(window.label()) {
                        shell.set_focus()?;
                    }
                }
            } else {
                view.show()?;
            }
        }
    }
    resize(window)
}

// Native child views sit above the shell's dialog. Capture just this answer's
// visible viewport before hiding it, keeping the live document and scroll intact.
pub async fn preview(window: &Window) -> Option<Vec<u8>> {
    let view = window.get_webview(&format!("answer-{}", window.label()))?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    view.with_webview(move |webview| capture(webview, tx))
        .ok()?;
    tokio::time::timeout(std::time::Duration::from_millis(350), rx)
        .await
        .ok()?
        .ok()
}

#[cfg(target_os = "linux")]
fn capture(webview: tauri::webview::PlatformWebview, tx: tokio::sync::oneshot::Sender<Vec<u8>>) {
    use webkit2gtk::{gio, SnapshotOptions, SnapshotRegion, WebViewExt};
    webview.inner().snapshot(
        SnapshotRegion::Visible,
        SnapshotOptions::NONE,
        None::<&gio::Cancellable>,
        move |result| {
            if let Ok(surface) = result {
                let mut png = Vec::new();
                if !tx.is_closed() && surface.write_to_png(&mut png).is_ok() {
                    let _ = tx.send(png);
                }
            }
        },
    );
}

#[cfg(windows)]
fn capture(webview: tauri::webview::PlatformWebview, tx: tokio::sync::oneshot::Sender<Vec<u8>>) {
    use webview2_com::{
        CapturePreviewCompletedHandler,
        Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
    };
    use windows::Win32::UI::Shell::{IStream_Read, IStream_Reset, IStream_Size, SHCreateMemStream};
    // Both the controller and the COM completion callback run on the UI thread.
    unsafe {
        let Ok(view) = webview.controller().CoreWebView2() else {
            return;
        };
        let Some(stream) = SHCreateMemStream(None) else {
            return;
        };
        let data = stream.clone();
        let done = CapturePreviewCompletedHandler::create(Box::new(move |result| {
            result?;
            let size = IStream_Size(&data)?;
            if !tx.is_closed() && size > 0 && size <= 16 * 1024 * 1024 {
                let mut png = vec![0u8; size as usize];
                IStream_Reset(&data)?;
                IStream_Read(&data, png.as_mut_ptr().cast(), size as u32)?;
                let _ = tx.send(png);
            }
            Ok(())
        }));
        let _ = view.CapturePreview(
            COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
            &stream,
            &done,
        );
    }
}

#[cfg(not(any(windows, target_os = "linux")))]
fn capture(_: tauri::webview::PlatformWebview, _: tokio::sync::oneshot::Sender<Vec<u8>>) {}

pub fn display(window: &Window, value: &Value) -> Result<()> {
    let index = value["index"].as_u64().context("Missing index")? as usize;
    let revision = value["revision"].as_u64().context("Missing revision")?;
    let id = Uuid::new_v4().to_string();
    let file = value["source"].as_str().unwrap_or("inline.html");
    let url = resources::document_url(&id, file)?;
    let label = window.label().to_owned();
    {
        let mut s = state(window.app_handle());
        let card = s.cards.get_mut(&label).context("Closed")?;
        ensure!(index < card.pages.len(), "Missing answer");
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
            pdf: resources::pdf(file).then(|| file.to_owned()),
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
                // WebKit also asks about in-document fragment changes. Only
                // the fragment may vary; keep the exact document URL pinned.
                let mut url = target.clone();
                url.set_fragment(None);
                state(&app)
                    .cards
                    .get(&label)
                    .and_then(|c| c.content.document.as_ref())
                    .is_some_and(|doc| url == doc.url)
            })
            .on_page_load(|view, load| {
                if load.event() == PageLoadEvent::Started {
                    // The view keeps its zoom when it loads another document.
                    if let Some(zoom) = answer_zoom(&view.window()) {
                        let _ = view.set_zoom(zoom);
                    }
                    let _ = prepare_width(&view.window());
                } else {
                    crate::windows::set_card_focus(
                        &view,
                        view.window().is_focused().unwrap_or(false),
                    );
                    if let Some(width) = loading_width(&view.window()) {
                        let _ = view.eval(format!("window.answerWidth={width}"));
                    }
                    if let Some(zoom) = answer_zoom(&view.window()) {
                        let _ = view.eval(format!("window.answerZoom={zoom}"));
                    }
                    let _ = view.eval(include_str!("../ui/dist/content.js"));
                }
            });
        // Keep host-installed event listeners active on WebView2 and WebKitGTK.
        // POLICY blocks document scripts, including inline event attributes.
        window.add_child(
            builder,
            LogicalPosition::new(EDGE, 46.),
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
    let (revision, position) = {
        let mut s = state(view.app_handle());
        let doc = s
            .cards
            .get(window.label())
            .and_then(|c| c.content.document.as_ref())
            .context("Closed")?;
        ensure!(value["path"] == doc.url.path(), "Stale page");
        let revision = doc.revision;
        let position =
            (value["type"] == "ready").then(|| serde_json::json!({"y": doc.y, "hash": doc.hash}));
        if value["type"] == "zoom" {
            ensure!(doc.pdf.is_none(), "HTML only");
            let zoom = value["zoom"]
                .as_f64()
                .context("Missing zoom")?
                .clamp(0.5, 5.);
            let card = s.cards.get_mut(window.label()).context("Closed")?;
            card.content.zoom = Some(zoom);
            drop(s);
            view.set_zoom(zoom)?;
            return Ok(Value::Null);
        }
        // Don't round-trip through the shell while the hotkey may be released.
        if value["type"] == "key"
            && value["key"] == "Escape"
            && s.recording_target.as_deref() == Some(window.label())
            && s.cancel_recording(&view.state())
        {
            return Ok(Value::Null);
        }
        (revision, position)
    };
    window
        .get_webview(window.label())
        .context("Closed")?
        .eval(format!("window.contentEvent({revision},{value})"))?;
    Ok(position.unwrap_or(Value::Null))
}
