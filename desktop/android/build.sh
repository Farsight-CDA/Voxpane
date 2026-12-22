#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ ! -f gen/android/gradlew ]]; then
  tauri android init --ci --skip-targets-install
fi
main=gen/android/app/src/main
# Use the desktop artwork for legacy launchers and the adaptive foreground.
mkdir -p "$main/res/mipmap-nodpi" "$main/res/mipmap-anydpi-v26" "$main/res/drawable-nodpi"
cp assets/icon.png "$main/res/mipmap-nodpi/voxpane.png"
cp assets/icon.png "$main/res/drawable-nodpi/voxpane_artwork.png"
cp android/launcher.xml "$main/res/mipmap-anydpi-v26/voxpane.xml"
cp android/voxpane_mark.xml "$main/res/drawable/"
sed -i -E 's|@mipmap/ic_launcher(_round)?"|@mipmap/voxpane"|g' "$main/AndroidManifest.xml"
if ! grep -q REQUEST_INSTALL_PACKAGES "$main/AndroidManifest.xml"; then
  sed -i '/android.permission.INTERNET/a\    <uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />' "$main/AndroidManifest.xml"
fi
sed -i -E 's/(compileSdk|targetSdk) = 37$/\1 = 36/' gen/android/app/build.gradle.kts
cp android/VoicePlugin.kt "$main/java/de/farsightcda/voxpane/"
if ! grep -q RECORD_AUDIO "$main/AndroidManifest.xml"; then
  sed -i '/android.permission.INTERNET/a\    <uses-permission android:name="android.permission.RECORD_AUDIO" />' "$main/AndroidManifest.xml"
fi
sed -i 's/<application$/<application android:allowBackup="false"/' "$main/AndroidManifest.xml"
rules=gen/android/app/proguard-rules.pro
grep -q VoicePlugin "$rules" || printf '\n-keep class de.farsightcda.voxpane.VoicePlugin { *; }\n' >> "$rules"
export CARGO_PROFILE_DEV_STRIP=debuginfo
export CARGO_PROFILE_RELEASE_OPT_LEVEL=s
export CARGO_PROFILE_RELEASE_LTO=fat
export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1
tauri android build --apk --target aarch64 "$@"
