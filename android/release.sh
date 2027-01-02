#!/usr/bin/env bash
# Builds the signed release into android/build/release: the APK and its
# SHA-256. The version is versionName in app/build.gradle.kts.
#
# The signing key is the app's identity: Android installs an update only when
# it is signed with the same key, so a lost key means nobody can update. It is
# ~/.opensuite-android/opensuite-release.jks, with its password, and a copy of
# the file, in the macOS Keychain (service opensuite-android-signing).
set -euo pipefail
cd "$(dirname "$0")"
export OS_ANDROID_KEY="$HOME/.opensuite-android/opensuite-release.jks"
OS_ANDROID_KEY_PASSWORD="$(security find-generic-password -s opensuite-android-signing -a password -w)"
export OS_ANDROID_KEY_PASSWORD
# A Gradle daemon would keep this environment, password included.
./gradlew --no-daemon -q clean testDebugUnitTest assembleRelease
VERSION="$(sed -n 's/.*versionName = "\(.*\)".*/\1/p' app/build.gradle.kts)"
mkdir -p build/release
cp app/build/outputs/apk/release/app-release.apk "build/release/opensuite-$VERSION.apk"
cd build/release
shasum -a 256 "opensuite-$VERSION.apk" | tee "opensuite-$VERSION.apk.sha256"
