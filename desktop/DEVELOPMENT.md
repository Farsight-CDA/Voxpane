# Voxpane desktop

The Rust/Tauri desktop client uses the `voxpane` plugin. Only one client
can advertise presence on an OpenCode server at a time.

## Running

Install the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/),
Rust stable and Node.js LTS with npm. On Linux use an X11 desktop with
WebKitGTK 4.1, Ayatana AppIndicator and ALSA development packages. On Windows,
use WebView2. In Settings, choose a running local OpenCode service, or paste
the HTTPS link from `opencode pair --url https://your-server`. Install the
voxpane plugin and configure an audio model on that server first.
Local reads `$XDG_STATE_HOME/opencode/service.json` (default
`~/.local/state/opencode/service.json`) and checks the PID and version
against `/api/info` on loopback. It never launches OpenCode. A failed
connection or dropped stream stays disconnected until you connect again.
The Windows passkey relying party is `voxpane.farsight-cda.de`. Keep this domain
under your control. Forks must set their own relying party and HTTPS origin in
`src/passkey.rs` before enrolling credentials.

Remote connections are session-only unless you choose Save with passkey on
Windows. Select a PRF-capable provider and confirm the second prompt to
encrypt the origin and token. Unlock in Settings on subsequent launches.
Manage saved connections under Connection or switch from the Connections
tray menu. Only one server receives recordings at a time. Finish active
turns before switching. Each profile remembers its model and reasoning
effort. The client keeps inactive window positions and session IDs in memory
until you quit or update. Profile names and model selections are stored locally
in plain text, so avoid sensitive names. Disconnect keeps saved profiles.
Use the inactive profile's menu to forget it. This does not revoke server
access or remove the passkey from the provider.

From `desktop/`, install the frontend dependencies before the first build
and whenever `frontend/package-lock.json` changes:

```sh
npm ci --prefix frontend
cargo run --locked --release
```

Cargo runs the strict TypeScript check and bundles the shell, recording
indicator and answer event handlers with esbuild before embedding the assets.
Use `npm run check --prefix frontend` for type checking alone or
`npm run build --prefix frontend` to regenerate `ui/dist/` without Cargo.
Edit `frontend/src/` directly. Node.js is only needed on the build host.

The shell bundles Tailwind CSS v4 locally. For each answer or linked HTML
page, it collects class names in an inert template and compiles utilities
before sending the document to the answer view. The default theme is included
without Preflight. Utilities override Voxpane base styles, while unlayered
author CSS retains precedence. `dark:` follows the always-dark answer view.
Class names longer than 256 characters are skipped. The page falls back to
its regular HTML and CSS if compilation fails, the number of distinct
candidates exceeds 1,024 or generated CSS exceeds 512 Ki UTF-16 code units.

The Windows x64 release is a single EXE. The MSVC target links the WebView2
loader and the C runtime statically. Windows still needs the WebView2 Runtime.

### Multi-WebView client

Each popup uses a separate answer view via Tauri's unstable API. Quit the other
tray client first. Release builds use the normal installation and update path.

Run `bash tests/headless.sh` on Linux to test with a simulated service. Check the
Windows scenarios in `tests/README.md` on a WebView2 machine before rollout.
The host observes the answer size and handles clicks and keyboard events. Page
scripts are blocked by the protocol response policy. Keep the engine enabled
for host-installed event listeners and measurements on both platforms.

### Windows x64 release from Linux

Install Clang, LLD and LLVM (including `llvm-rc` and `llvm-readobj`). Review
the [Microsoft SDK terms](https://go.microsoft.com/fwlink/?LinkId=2086102)
before using cargo-xwin. From `desktop/`:

```sh
rustup target add x86_64-pc-windows-msvc
cargo install cargo-xwin --version 0.25.0 --locked
bash build-windows.sh
```

The script checks the PE imports and publishes `artifacts/tauri/voxpane.exe`.
On a native Windows MSVC build host use `cargo build --locked --release --target
x86_64-pc-windows-msvc` from the same directory.

## Updating from a local build

On Windows, run the downloaded EXE directly. On Linux, extract and run the
binary. Launch from outside the installation directory. This installs the current build under `%LOCALAPPDATA%\Voxpane\current`
or `$XDG_DATA_HOME/Voxpane/current` (default `~/.local/share`).
The installed path stays stable
for login. Debug builds run directly. macOS installation is separate.

Each later release compares the package version and then the build timestamp
stored in `current/build`. This allows successive builds of the same version on the
same build host. Older or identical packages launch the installed copy.
There is no background download. Only run builds from a trusted source.

The installer stages the package before requesting a handover. While busy,
the running client keeps accepting follow-ups. When idle it briefly blocks
new work and sends window metadata to the installer through a Windows named
pipe or Linux abstract Unix socket. The installer validates the transfer
(64 MiB limit) and forwards it via the new process's standard input. The
installer retains it in memory for rollback. Files on disk coordinate
installation, but contain no window data. Session cards transfer only IDs,
geometry, selection and scroll offsets. The new client loads titles, models,
answers and artifacts from OpenCode after reconnecting. Standalone push
cards have no server history and transfer their contents in memory.
Settings refresh the model and
microphone lists on open and save changes immediately.

Hold **Ctrl+Shift+K** to record and release to send. A quick tap cancels.
The tray icon changes during capture. Select a different keyboard combination,
microphone or audio model in Settings. Click an answer to direct the next
recording to that conversation. Use the footer to change models or review
answers. A recording made with another application focused starts a new session.

Generated markup is shown in a separate webview. The answer protocol serves
relative images and stylesheet resources from the message's snapshot
manifest. Click an HTTP(S) link to open the system browser. Relative links
to HTML pages navigate within the same snapshot. Other files and explicit
download links open a save dialog.
Linux needs a file chooser portal and `paplay` for sound cues.

## Desktop features and manual checks

| Area | Tauri behavior | Verification still needed |
| --- | --- | --- |
| Connection | Local discovery, pairing link validation, vault integrity, RPC, events and presence | Windows PRF enrollment, cancellation, unlock, provider without PRF, revocation and reconnect |
| Tray | Settings, connections, quit, autostart, single instance | Windows tray activation and login |
| Input | Keyboard shortcuts; Windows also supports Middle, Mouse4, Mouse5, F1–F24, click then hold and F13–F24 forwarding | Physical buttons, lost releases, conflicts with other programs |
| Recording | Device selection, silence filtering, mono WAV, sounds, overlay, Escape | Physical devices, playback bleed and Windows overlay |
| Conversations | Create, steer while waiting, stop, rename, resume, switch model and effort | Interrupt during upload and real model changes |
| Cards | Dynamic sizing, history arrows, scroll position, elapsed time, links, downloads and push cards | Mixed DPI, manual resizing, native save dialog |
| Installation | Per-user release installation, local update and window handover | Windows file locks, login and mixed-DPI restoration |

With **Click, then hold**, tap once and hold the next press within the system
double-click interval. A focused conversation accepts a single hold. Close a
running card to hide it until completion. **Stop** requests cancellation instead.

## Testing

```sh
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
bun test ../tests/voxpane.test.mjs
bash tests/headless.sh
```

The last command builds the Linux test binary and runs it against a local HTTP
fixture on Xvfb with a synthetic PulseAudio microphone. It needs Python 3 with
Pillow, Xvfb, xauth, xdotool, xset, dbus-run-session, Openbox, stalonetray,
ImageMagick, PulseAudio and its utilities. Use an isolated test machine with
no existing user audio daemon. Screenshots are written to the printed temporary
directory. Release builds should use the default features.
