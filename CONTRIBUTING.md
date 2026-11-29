# Contributing

Use Node 22 (`nvm install`, then `nvm use`) and install FFmpeg as described in the
[setup guide](README.md).
Run `npm ci`, `npm run check` and `npm run build:web` before submitting a change.
Use disposable data roots for tests; never test deletions against a real library.

Android: `./gradlew :app:testDebugUnitTest :app:assembleDebug`.
Desktop: first run `node desktop/build-ui.mjs` and `node desktop-server/build-ui.mjs`,
then `cargo test --locked` in each app's `src-tauri` directory. The Android
SDK, JDK 21 and Tauri's platform prerequisites are needed for those checks.

Open a GitHub pull request with the problem, change and checks performed.
For a bug report, include the app version, platform and steps to reproduce
with synthetic data. Keep credentials and private library content out of issues
and pull requests.

By contributing, you license your original contribution under
`AGPL-3.0-or-later`. Submit only material you can license. Preserve upstream
copyright, licenses and notices for third-party code and assets. Do not include
secrets, signing keys, personal media or generated installers.

See [publishing](docs/PUBLIC_RELEASE.md) for creating source archives and releases.
