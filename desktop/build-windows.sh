#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
target=x86_64-pc-windows-msvc
cargo xwin build --locked --release --target "$target"
exe="${CARGO_TARGET_DIR:-target}/$target/release/voxpane.exe"
imports=$(llvm-readobj --coff-imports "$exe")
if grep -Ei 'Name: (WebView2Loader|vcruntime|msvcp[0-9]|libgcc|libwinpthread)' <<<"$imports"; then
    echo "Unexpected runtime dependency in Windows release" >&2
    exit 1
fi
install -Dm755 "$exe" ../artifacts/tauri/voxpane.exe
