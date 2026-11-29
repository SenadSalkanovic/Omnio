// Entry point: wires the feature modules together and boots the shell.
// - js/core.js      shared state + API plumbing (no DOM)
// - js/dom.js       every element reference
// - js/shell.js     language/theme, login + device enrollment, view routing
// - js/gallery.js   photo grid + uploads
// - js/timeline.js  year scrubber
// - js/drive.js     drive listing + chunked transfers
// - js/albums.js    shared albums (owner)
// - js/selection.js multi-select + bulk actions
// - js/viewer.js    full-screen viewer
import { state } from "./js/core.js";
import { serverUrl, deviceId } from "./js/dom.js";
import { initLanguage, initTheme, showLogin, refreshDeviceStatus, adoptDesktopSession } from "./js/shell.js";
import "./js/gallery.js";
import "./js/timeline.js";
import "./js/drive.js";
import "./js/albums.js";
import "./js/selection.js";
import "./js/viewer.js";

// Tokens were once persisted here; clear the legacy key so old sessions die.
localStorage.removeItem("galleryToken");
serverUrl.value = state.apiBase;
deviceId.value = state.deviceId;

initLanguage();
initTheme();
showLogin();
// The device gate has to answer before anything else can be called, so the
// desktop hand-off waits on it rather than racing it.
refreshDeviceStatus().then(adoptDesktopSession);
