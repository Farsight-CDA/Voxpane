fn main() {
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
        "ui/index.html",
        "ui/android.html",
        "ui/android.css",
        "ui/attachments.css",
        "ui/picker.css",
        "ui/providers",
        "ui/recording.html",
        "ui/style.css",
        "ui/icon.png",
        "assets",
        "Cargo.toml",
        "Cargo.lock",
        "frontend/src",
        "frontend/package.json",
        "frontend/package-lock.json",
        "frontend/tsconfig.json",
    ] {
        println!("cargo:rerun-if-changed={path}");
    }
    tauri_build::build()
}
