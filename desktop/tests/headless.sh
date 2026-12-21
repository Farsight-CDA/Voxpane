#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
cargo build --locked --features integration-test "$@"
out=$(mktemp -d)
echo "Screenshots: $out"
cp target/debug/voxpane tests/headless.py "$out"
cd "$out"
user=()
if [[ $(id -u) == 0 ]]; then
    chown nobody "$out"
    user=(runuser -u nobody --)
fi
"${user[@]}" env -i PATH="$PATH" HOME="$out" LANG=C.UTF-8 \
    xvfb-run -a -s '-screen 0 1280x800x24' dbus-run-session -- python3 headless.py
