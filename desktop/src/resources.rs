use crate::{client::Client, response};
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use tauri::{http::Response, Url, Wry};
use uuid::Uuid;

pub fn document_url(id: Uuid, file: &str) -> Result<Url> {
    ensure!(
        response::path(file) && file.ends_with(".html"),
        "Invalid page path"
    );
    let origin = if cfg!(target_os = "android") {
        "https://answer.localhost"
    } else if cfg!(windows) {
        "http://answer.localhost"
    } else {
        "answer://localhost"
    };
    Ok(Url::parse(&format!("{origin}/{id}/{file}"))?)
}

fn resolve(id: Uuid, path: &str) -> Result<(&str, &'static str)> {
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
    message: &str,
    id: Uuid,
    path: &str,
) -> Result<Response<Vec<u8>>> {
    let (file, kind) = resolve(id, path)?;
    let data = api.file(session, message, file).await?;
    let builder = Response::builder()
        .header("Content-Type", kind)
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .header(
            "Content-Security-Policy",
            "default-src 'none'; style-src 'unsafe-inline'",
        );
    // Android srcdoc inherits the app origin. Cross-origin font loads require CORS.
    #[cfg(target_os = "android")]
    let builder = builder.header("Access-Control-Allow-Origin", "https://tauri.localhost");
    Ok(builder.body(STANDARD.decode(data)?)?)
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
fn subresources_are_bound_to_the_document() {
    let id = Uuid::new_v4();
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
    assert!(resolve(Uuid::new_v4(), image.path()).is_err());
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
