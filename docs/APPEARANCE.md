# Appearance

The gallery retains its existing API calls, authentication, device approval,
upload flows, selection, albums, viewer and day-based virtual loading. The new
shell and appearance rules live in `web/public/redesign.css`; the previous
stylesheet remains intact.

## Branding and preferences

- `APP_NAME`, `APP_ICON`, `{{APP_NAME}}`, icon generators, package identifiers,
  signing configuration and release versions retain their existing meaning.
  Palette names do not hardcode the application's display name.
- `branding/appearance.json` is the palette/style source. Run
  `node scripts/generate-appearance.mjs` after changing it. The web build runs it
  automatically. Generated CSS, browser catalog and Compose color schemes are
  checked in so development and Android builds work without running Node first.
- The existing `galleryTheme` preference remains compatible. `system` follows
  the OS; `galleryPalette` and `galleryStyle` are separate local preferences.
  Browser/Tauri windows on the same origin follow changes through storage events.
- The main web and Tauri gallery default to Sidebar, Monochrome and Dark.
  Settings → Appearance lets users change each choice independently.
- Android retains `themeMode` and adds local palette/style preferences. Its
  original navigation, photo loading, uploads and update flow remain in place.
  Compose applies the palette, typography and shared control shapes; this is
  not an HTML wrapper. Preferences do not sync between devices.
- Tauri's gallery uses the same web build. Sync and server panes retain their
  separate layouts and command handlers, and receive the shared appearance
  assets. The separate administration panel retains its existing interface.

The optional **Dark green** palette pairs near-black green surfaces with green
text and accents for the Terminal style. Select Dark mode for that treatment;
a readable light variant remains available. The palette and style stay
independent, and existing preferences are not changed automatically.

## Files

Grid and list views use the existing Drive endpoints. Visible small image/text
files receive previews; PDF cards and the existing PDF viewer use the browser's
PDF support. Unsupported formats retain a type icon and an explicit download.
Text is displayed with `textContent`. Preview requests are cancelled and blob
URLs revoked when their view is replaced. Cards do not fetch files over 8 MiB;
these keep a type icon. No PDF/Office renderer or new dependency was installed.
Office formats require downloading; native PDF support varies by browser.

## Navigation and file-card corrections

The media upload button sits outside sidebar flow. Media and Drive retain their
existing separate file pickers, presented as fixed 56 px plus buttons with
translated accessible labels. The buttons sit above content and above mobile
navigation, with space reserved for upload status messages and the date scrubber.
The extra margin before Albums was removed. File-card buttons use automatic
height and their preview surfaces do not flex-shrink; this overrides the old
46 px icon-button height that collapsed previews into 8 px strips.

The browser check now asserts navigation stability, uniform tab gaps, upload
picker routing, fixed button bounds and 190 px desktop / 160 px mobile previews
across the interface styles. It waits for each target view to be visible before
measuring it.

## Validation on 2026-10-26

- `npm run check`: server type-check and existing auth, albums, classification,
  quota, CORS, media, ML, deduplication, timeline, viewer, branding and release
  checks, plus the appearance compatibility/validation/parity self-check.
- `node desktop/build-ui.mjs` and `node desktop-server/build-ui.mjs`: successful.
- `./gradlew :app:assembleDebug :app:testDebugUnitTest`: successful; no APK was
  installed or published, and no release version was changed.
- Browser checks of source and built assets: 320 palette/style/mode/width cases
  plus 100 main-view/style/width cases. Also checked actual login wiring against
  an isolated API fixture, custom escaped application name, reserved dates and
  virtual loading, rapid viewer navigation, safe text/PDF preview, PDF download,
  local persistence, system changes and cross-window propagation. Desktop
  session hand-off is covered by the same browser check.
- Both built Tauri panes loaded with a mock command bridge and shared palette,
  style and mode. Native window/runtime interaction was not exercised.
- Hallmark static check of the new CSS: 0 FAIL, 0 REFLEX, 0 WARN. Its Puppeteer
  render tier was unavailable; the browser checks used bundled Playwright and
  Chromium instead.

Optional browser check (uses an existing Playwright installation):

```sh
node --import tsx web/checks/design.check.mjs
DESIGN_ROOT=web/dist node --import tsx web/checks/design.check.mjs
```

`PLAYWRIGHT_MODULE` and `CHROMIUM_PATH` can point at bundled runtime locations.
The check starts its own loopback server with synthetic fixtures and does not
connect to the user's library. It is intentionally separate from `npm run check`
so installing Playwright is not required to run the standard checks.
