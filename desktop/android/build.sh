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
cp -r android/res/. "$main/res/"
sed -i -E 's|@mipmap/ic_launcher(_round)?"|@mipmap/voxpane"|g' "$main/AndroidManifest.xml"
if ! grep -q REQUEST_INSTALL_PACKAGES "$main/AndroidManifest.xml"; then
  sed -i '/android.permission.INTERNET/a\    <uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />' "$main/AndroidManifest.xml"
fi
gradle=gen/android/app/build.gradle.kts
sed -i -E 's/compileSdk = 36$/compileSdk = 37/;s/targetSdk = 37$/targetSdk = 36/' "$gradle"
sed -i '/com.yubico.yubikit:fido-android-ui:/d' "$gradle"
if ! grep -q androidx.biometric "$gradle"; then
  sed -i '/^dependencies {/a\
    implementation("androidx.biometric:biometric:1.1.0")\
    implementation("androidx.credentials:credentials:1.6.0")\
    implementation("androidx.credentials:credentials-play-services-auth:1.6.0")' "$gradle"
fi
if ! grep -q play-services-code-scanner "$gradle"; then
  sed -i '/^dependencies {/a\
    implementation("com.google.android.gms:play-services-code-scanner:16.1.0")' "$gradle"
fi
if ! grep -q 'com.yubico.yubikit:fido:' "$gradle"; then
  sed -i '/^dependencies {/a\
    implementation("com.yubico.yubikit:android:3.4.0")\
    implementation("com.yubico.yubikit:fido:3.4.0")' "$gradle"
fi
# Tauri builds the library before it starts Gradle, which would build it again.
if ! grep -q rustBuild "$gradle"; then
  printf '\ntasks.matching { it.name.startsWith("rustBuild") }.configureEach { enabled = false }\n' >> "$gradle"
fi
cp android/*.kt "$main/java/de/farsightcda/voxpane/"
if ! grep -q android.permission.NFC "$main/AndroidManifest.xml"; then
  sed -i '/android.permission.INTERNET/a\
    <uses-permission android:name="android.permission.NFC" />\
    <uses-feature android:name="android.hardware.nfc" android:required="false" />\
    <uses-feature android:name="android.hardware.usb.host" android:required="false" />' "$main/AndroidManifest.xml"
fi
if ! grep -q RECORD_AUDIO "$main/AndroidManifest.xml"; then
  sed -i '/android.permission.INTERNET/a\    <uses-permission android:name="android.permission.RECORD_AUDIO" />' "$main/AndroidManifest.xml"
fi
# Download the QR scanner together with the app.
if ! grep -q mlkit.vision.DEPENDENCIES "$main/AndroidManifest.xml"; then
  sed -i '/<\/application>/i\        <meta-data android:name="com.google.mlkit.vision.DEPENDENCIES" android:value="barcode_ui" />' "$main/AndroidManifest.xml"
fi
sed -i 's/<application$/<application android:allowBackup="false"/' "$main/AndroidManifest.xml"
rules=gen/android/app/proguard-rules.pro
grep -q VoicePlugin "$rules" || printf '\n-keep class de.farsightcda.voxpane.VoicePlugin { *; }\n' >> "$rules"
# The QR scanner creates these by name, but its own rules don't keep their constructors: googlesamples/mlkit#1018.
grep -q ComponentRegistrar "$rules" ||
  printf '\n-keep class * implements com.google.firebase.components.ComponentRegistrar { void <init>(); }\n' >> "$rules"
export CARGO_PROFILE_DEV_STRIP=debuginfo
# opusic-sys uses this variable to select the NDK's CMake toolchain.
export ANDROID_NDK_HOME="${NDK_HOME:-${ANDROID_NDK_HOME:-}}"
# Tauri only sets versionCode and versionName when its own config has a version.
version=$(sed -n 's/^version = "\(.*\)"$/\1/p' Cargo.toml)
tauri android build --apk --target aarch64 --config "{\"version\":\"$version\"}" "$@"
