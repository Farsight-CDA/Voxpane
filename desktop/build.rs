fn git(args: &[&str]) -> Option<String> {
    let output = std::process::Command::new("git").args(args).output().ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

fn main() {
    // Refresh the displayed revision on checkout and on commits to the current branch.
    let branch = git(&["symbolic-ref", "-q", "HEAD"]);
    for name in ["HEAD", "packed-refs"].into_iter().chain(branch.as_deref()) {
        if let Some(path) = git(&["rev-parse", "--git-path", name]) {
            if std::path::Path::new(&path).exists() {
                println!("cargo:rerun-if-changed={path}");
            }
        }
    }
    let npm = if cfg!(windows) { "npm.cmd" } else { "npm" };
    let status = std::process::Command::new(npm)
        .current_dir("frontend")
        .args(["run", "build"])
        .status()
        .expect("Install Node.js and npm to build the desktop frontend");
    assert!(
        status.success(),
        "Frontend build failed. Run npm ci in desktop/frontend first."
    );

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis();
    println!("cargo:rustc-env=VOXPANE_BUILD={stamp}");
    // Watching ui/ recursively would trigger another build whenever esbuild writes ui/dist/.
    for path in [
        "src",
        "ui/audio-licenses.txt",
        "ui/connect.css",
        "ui/index.html",
        "ui/android.html",
        "ui/android.css",
        "ui/attachments.css",
        "ui/picker.html",
        "ui/picker.css",
        "ui/question.css",
        "ui/progress.css",
        "ui/message.svg",
        "ui/microphone.svg",
        "ui/providers",
        "ui/recording.html",
        "ui/settings.css",
        "ui/status.css",
        "ui/style.css",
        "ui/tray.css",
        "ui/tray.html",
        "ui/upload.css",
        "ui/icon.png",
        "assets",
        "Cargo.toml",
        "Cargo.lock",
        "frontend/src",
        "frontend/build.mjs",
        "frontend/pdf.html",
        "frontend/package.json",
        "frontend/package-lock.json",
        "frontend/tsconfig.json",
    ] {
        println!("cargo:rerun-if-changed={path}");
    }
    tauri_build::build()
}
