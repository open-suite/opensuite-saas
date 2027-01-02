# Open Suite for Android

The web app in a small native app, for what a browser on Android can't do:

- Notifications over a connection of its own to your organisation's server.
  They arrive while the phone is idle and after a restart, and no push service
  (Google's or another's) is involved. Calls ring on a full screen.
- Open Suite in every app's share menu: to a chat, a new mail or Files.
- Your organisation's links open in the app. Android checks this only for the
  addresses in the manifest; for others, allow them under the app's "Open by
  default" settings.

It needs Android 9 or later and a server with `POST /api/push/app` (January
2027).

## Install

1. On the phone, open the latest release whose name starts with "Android":
   https://github.com/open-suite/opensuite-saas/releases
2. Download `opensuite-X.Y.apk` and open it. Android asks once to allow
   installs from the browser.
3. Enter the address you open Open Suite at, and sign in.
4. Turn on notifications on the home screen, and allow Open Suite to run in
   the background when Android asks: without that they can come late.

To check the download, compare `shasum -a 256 opensuite-X.Y.apk` with the
`.sha256` file beside it.

The app looks once a day, when it is opened, for a newer release here, and
offers it. Android installs an update only if it is signed with the same key.

"Force stop" in Android's settings ends the connection until the app is
opened again. What was missed then arrives, as after being offline.

## Build

JDK 17 and the Android SDK (platform 36):

    ./gradlew assembleDebug testDebugUnitTest

## Release

1. Raise `versionCode` and `versionName` in `app/build.gradle.kts`.
2. `JAVA_HOME=... ./release.sh` builds `build/release/opensuite-X.Y.apk` and its
   checksum, signed with the release key (see the script).
3. Publish both as the GitHub release `android-vX.Y`, marked latest: the app
   finds updates by that tag and file name (`Updater.kt`).

The certificate's SHA-256 is in `server/androidapp.go`.

## Check before a release

On a phone or emulator with the signed build: chat, mail and a call with the
app in the background, swiped away, in deep idle (`adb shell dumpsys
deviceidle force-idle deep`), and after a restart; three chat messages sent
while offline; a second call from the same person on the locked phone; Join
and Decline; text, a link, a picture and a file shared to chat, mail and
Files; a download, an export and printing; a meeting behind another app;
signing out. `tests/e2e-share.cjs` checks the web half.
