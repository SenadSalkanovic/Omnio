# Omnio Server for Android

Install the **Omnio Server** APK on Android 10 or later. It bundles the
existing API, web app and administration panel, along with Android builds of
Node, SQLite, Sharp, ONNX Runtime, FFmpeg and FFprobe. The APK supports ARM64 and
x86-64 devices.

1. Open **Omnio Server**, set an administration password and tap **Start server**.
2. Tap **Open Administration** and sign in with those credentials. Create a
   library user under **Users**.
3. Tap **Open Gallery**, request device access with that user, approve it under
   **Devices** in Administration, then sign in to Gallery.

The Android notification has a **Stop** action. Hosting continues when you
leave the app. If Android stops the service, open the app and start it again.
Installing an update with the same signing key keeps your settings and library.

## Settings and library location

Stop the server to edit its settings. **Server settings** includes the display
name, Gallery icon, environment, bind address, ports, JWT secret, CORS origins,
per-user storage roots, FFmpeg path and temporary-share settings. Set the
administration credentials on the main screen. The default name is **Omnio**.
A custom name appears in the host, notification and hosted pages. Android's
launcher label and icon are set at APK build time. For `APP_ICON`, enter the
absolute path to a readable PNG or SVG to change the hosted Gallery's icon.

**Choose storage directory** sets `DATA_ROOT` for the database, media, Drive,
updates and search models. Use the private default, an app folder on an
available storage volume, or browse to a folder on phone storage or an SD
card. Android 11 and later asks for All files access when browsing shared
storage so Node and SQLite can use direct paths. The selected volume must
remain mounted while serving. Choose a directory you trust with library
contents and metadata.

Changing directories opens an existing Omnio library there or starts a new
one. Your previous library stays in its original directory. Keep a backup
before uninstalling, which removes app-specific storage.

## Connect other devices

Stop the server and choose **Choose HTTPS certificate**. Select a PEM file
containing the certificate chain followed by its unencrypted private key.
Start the server and enter `https://your-hostname:4443` in the other device or
client. Use a certificate trusted by that device and an address that resolves
to the phone on the network. The Administration panel uses the configured local port. It defaults to
`http://127.0.0.1:4002`. Use production mode when exposing the server over
HTTPS. Development mode permits plain HTTP on the configured bind address.

**Download search models** enables optional content search and face grouping.
Shared albums work with the same HTTPS address. Password-protected 24-hour
download links require the separate [isolated Linux reader](../docs/TEMPORARY_SHARES.md)
and are unavailable on an Android host.

## Build

On Linux x86-64, use Node 22 or later, npm dependencies installed with
`npm ci`, Python 3.11 or later, JDK 21, Android SDK 36.1, NDK r29
(`29.0.14206865`), and the `curl`, `gpgv`, `bsdtar`, `readelf` and
`patchelf` tools. Use `ANDROID_NDK_HOME` with an NDK outside the SDK directory.

```sh
./gradlew :android-server:assembleDebug :android-server:lintDebug
```

The installable APK is `android-server/build/outputs/apk/debug/android-server-debug.apk`.
The build verifies Termux package signatures and hashes, compiles the native
npm bindings against the bundled runtime, and packages both ABIs. Runtime
provenance and notices are included under `assets/licenses`. Review the
upstream terms before distributing the APK publicly.

For the HTTP smoke test, start the app on a test device and forward ports
`44000` and `44002` with `adb forward tcp:44000 tcp:4000` and
`adb forward tcp:44002 tcp:4002`. Set `OBLAK_TEST_ADMIN_PASSWORD` to the test
administration password and `OBLAK_TEST_APP_NAME` if you changed the name.
Run `python3 scripts/check-host.py` from the repository root. After using
**Stop** and **Start server**, run the script with `--after-restart` to check
the same signed-in session and files. See the [compatibility guide](../docs/COMPATIBILITY.md)
to exercise each client against the APK.
