use crate::{
    client::{Client, Snapshot},
    response,
};
use anyhow::{ensure, Context, Result};
use tauri::{http::Response, AppHandle, Url, Wry};
#[cfg(any(target_os = "android", test))]
use uuid::Uuid;

pub fn pdf(file: &str) -> bool {
    file.rsplit_once('.')
        .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("pdf"))
}

#[cfg(any(target_os = "android", test))]
pub fn answer_id(scope: Uuid, session: &str, message: &str) -> Result<String> {
    ensure!(
        response::id(session, "ses_") && response::id(message, "msg_"),
        "Invalid answer ID"
    );
    // One URL segment so the Android document can restrict its CSP to this answer.
    Ok(format!("{scope}.{session}.{message}"))
}

pub fn document_url(id: &str, file: &str) -> Result<Url> {
    ensure!(
        response::path(file) && (file.ends_with(".html") || pdf(file)),
        "Invalid page path"
    );
    let file = if pdf(file) { "viewer.html" } else { file };
    let origin = if cfg!(target_os = "android") {
        "https://answer.localhost"
    } else if cfg!(windows) {
        "http://answer.localhost"
    } else {
        "answer://localhost"
    };
    Ok(Url::parse(&format!("{origin}/{id}/{file}"))?)
}

// A PDF gets an exclusive namespace. Never answer requests for scripts, styles
// or fonts from the artifact snapshot, even if a filename matches a viewer asset.
fn pdf_asset<'a>(id: &str, path: &'a str) -> Result<&'a str> {
    let name = path.strip_prefix(&format!("/{id}/")).context("Wrong PDF")?;
    ensure!(response::path(name), "Invalid PDF resource");
    ensure!(
        matches!(
            name,
            "viewer.html"
                | "document.pdf"
                | "viewer.js"
                | "viewer.css"
                | "worker.js"
                | "renderer.js"
        ) || matches!(
            name.split_once('/'),
            Some(("cmaps" | "standard_fonts" | "wasm" | "iccs", _))
        ),
        "Unknown PDF resource"
    );
    Ok(name)
}

pub async fn serve_pdf(
    app: &AppHandle,
    api: &Client,
    session: &str,
    snapshot: &Snapshot,
    id: &str,
    file: &str,
    path: &str,
) -> Result<Response<Vec<u8>>> {
    let name = pdf_asset(id, path)?;
    let (kind, bytes) = match name {
        "viewer.html" => (
            "text/html; charset=utf-8",
            include_bytes!("../frontend/pdf.html").to_vec(),
        ),
        "document.pdf" => ("application/pdf", api.file(session, snapshot, file).await?),
        _ => {
            let asset = app
                .asset_resolver()
                .get(format!("dist/pdf/{name}"))
                // Tauri falls back to the shell's index.html for missing files.
                .filter(|asset| asset.csp_header.is_none())
                .context("Missing PDF asset")?;
            let kind = match name {
                "viewer.js" => "application/javascript",
                "viewer.css" => "text/css",
                _ => "application/octet-stream",
            };
            (kind, asset.bytes)
        }
    };
    let origin = if cfg!(target_os = "android") {
        "https://answer.localhost"
    } else {
        "'self'"
    };
    let policy = format!(
        "default-src 'none'; script-src {origin} 'wasm-unsafe-eval'; worker-src blob:; \
         connect-src {origin}; style-src {origin} 'unsafe-inline'; img-src data: blob:; \
          font-src {origin} data: blob:; base-uri 'none'; form-action 'none'"
    );
    let builder = Response::builder()
        .header("Content-Type", kind)
        .header("Content-Security-Policy", policy)
        .header("Cache-Control", "no-store")
        .header("Referrer-Policy", "no-referrer")
        .header("X-Content-Type-Options", "nosniff");
    // The sandboxed Android frame has an opaque origin.
    #[cfg(target_os = "android")]
    let builder = builder.header("Access-Control-Allow-Origin", "null");
    Ok(builder.body(bytes)?)
}

fn resolve<'a>(id: &str, path: &'a str) -> Result<(&'a str, &'static str)> {
    let file = path
        .strip_prefix(&format!("/{id}/"))
        .context("Wrong document")?;
    ensure!(response::path(file), "Invalid resource path");
    let kind = match file
        .rsplit_once('.')
        .context("Missing extension")?
        .1
        .to_ascii_lowercase()
        .as_str()
    {
        "css" => "text/css",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        _ => anyhow::bail!("Unsupported resource"),
    };
    Ok((file, kind))
}

pub async fn serve(
    api: &Client,
    session: &str,
    snapshot: &Snapshot,
    id: &str,
    path: &str,
) -> Result<Response<Vec<u8>>> {
    let (file, kind) = resolve(id, path)?;
    let data = api.file(session, snapshot, file).await?;
    let policy = if cfg!(target_os = "android") && kind.starts_with("image/") {
        "private, max-age=300, immutable"
    } else {
        "no-store"
    };
    let builder = Response::builder()
        .header("Content-Type", kind)
        .header("Cache-Control", policy)
        .header("X-Content-Type-Options", "nosniff")
        .header(
            "Content-Security-Policy",
            "default-src 'none'; style-src 'unsafe-inline'",
        );
    // Android srcdoc inherits the app origin. Cross-origin font loads require CORS.
    #[cfg(target_os = "android")]
    let builder = builder.header("Access-Control-Allow-Origin", "https://tauri.localhost");
    Ok(builder.body(data)?)
}

pub fn register(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    #[cfg(not(target_os = "android"))]
    use crate::content::resource;
    #[cfg(target_os = "android")]
    use crate::resource;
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

#[test]
fn pdf_namespace_is_separate_from_answer_files() {
    let id = &Uuid::new_v4().to_string();
    let url = document_url(id, "reports/file.PDF").unwrap();
    assert_eq!(pdf_asset(id, url.path()).unwrap(), "viewer.html");
    for name in ["viewer.js", "document.pdf", "standard_fonts/FoxitSerif.pfb"] {
        let url = url.join(name).unwrap();
        assert_eq!(pdf_asset(id, url.path()).unwrap(), name);
        assert!(pdf_asset("other", url.path()).is_err());
        assert!(resolve(id, url.path()).is_err());
    }
    for name in [
        "../viewer.js",
        "answer.html",
        "file.pdf",
        "foo.js",
        "wasm/%2ffile",
    ] {
        assert!(pdf_asset(id, url.join(name).unwrap().path()).is_err());
    }
    assert!(document_url(id, "../file.pdf").is_err());
}

#[test]
fn subresources_are_bound_to_the_document() {
    let scope = Uuid::new_v4();
    let id = &answer_id(scope, "ses_a", "msg_a").unwrap();
    let page = document_url(id, "sub/index.html").unwrap();
    let css = page.join("style.css").unwrap();
    assert_eq!(
        resolve(id, css.path()).unwrap(),
        ("sub/style.css", "text/css")
    );
    let image = css.join("../assets/Chart.PNG?v=1").unwrap();
    assert_eq!(
        resolve(id, image.path()).unwrap(),
        ("assets/Chart.PNG", "image/png")
    );
    assert_eq!(
        resolve(id, css.join("font.woff2").unwrap().path())
            .unwrap()
            .1,
        "font/woff2"
    );
    let inline = document_url(&answer_id(scope, "ses_a", "msg_a").unwrap(), "inline.html").unwrap();
    assert_eq!(inline.join("assets/Chart.PNG?v=1").unwrap(), image);
    for other in [
        answer_id(scope, "ses_b", "msg_a").unwrap(),
        answer_id(scope, "ses_a", "msg_b").unwrap(),
        answer_id(Uuid::new_v4(), "ses_a", "msg_a").unwrap(),
    ] {
        assert!(resolve(&other, image.path()).is_err());
    }
    assert!(answer_id(scope, "ses_a", "msg_a/../b").is_err());
    for path in [
        "index.html",
        "sub/other.html",
        "script.js",
        "image.png.exe",
        "data",
        "../../escape.png",
        "%2fother.png",
    ] {
        assert!(resolve(id, page.join(path).unwrap().path()).is_err());
    }
}
