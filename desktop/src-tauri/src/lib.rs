//! OblakNest desktop — the client side.
//!
//! Two windows over one identity:
//!
//! * **gallery** loads the web app's own build output unchanged. An init script
//!   seeds the device id and server address into `localStorage` before the page
//!   boots, which is all the web app needs (`web/public/js/core.js` already
//!   reads both keys) — so nothing in `web/` had to change, and the server sees
//!   a single device for this install.
//! * **sync** is the desktop-only pane: pick folders, watch them upload.
//!
//! Hosting the cloud is a separate app (`desktop-server/`): this one only ever
//! talks to a server over HTTP, wherever it runs.
//!
//! Closing a window hides it. The app lives in the tray so watched folders keep
//! uploading, and only the tray's Quit really exits.

mod api;
mod classify;
mod commands;
mod config;
mod queue;
mod takeout;
mod watcher;

use std::sync::Arc;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

use config::Store;
use queue::Engine;

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let handle = app.handle().clone();
            let store = Store::load(app.path().app_config_dir()?);
            let signed_in = store.config.signed_in();
            let folders = store.config.folders.clone();

            // watcher thread → stability gate → queue → upload worker
            let (candidates_tx, candidates_rx) = tokio::sync::mpsc::unbounded_channel();
            let watch = watcher::spawn(folders, candidates_tx);
            let engine = Arc::new(Engine::new(handle.clone(), store, watch));
            app.manage(Arc::clone(&engine));
            tauri::async_runtime::spawn(queue::run_stability_gate(
                Arc::clone(&engine),
                candidates_rx,
            ));
            tauri::async_runtime::spawn(queue::run_worker(Arc::clone(&engine)));

            // A desktop without a system tray (bare WM, no appindicator) is no
            // reason to refuse to start — sync still runs, you just cannot
            // reopen the windows from the tray.
            if let Err(error) = build_tray(&handle) {
                eprintln!("no tray icon: {error}");
            }

            // A fresh install has nothing to show in the gallery yet, so start
            // where the setup actually happens.
            if signed_in {
                open_gallery_window(&handle)?;
            } else {
                open_sync_window(&handle)?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::sync_state,
            commands::sign_in,
            commands::sign_out,
            commands::device_status,
            commands::request_device,
            commands::add_folder,
            commands::remove_folder,
            commands::set_paused,
            commands::set_after_upload,
            commands::retry_failed,
            commands::open_gallery,
            commands::open_sync,
        ])
        .build(tauri::generate_context!())
        .expect("could not start OblakNest desktop")
        .run(|_app, event| {
            // Hiding the last window must not end the process — that is what
            // makes "drop a file in the folder and forget about it" work.
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                if code.is_none() {
                    api.prevent_exit();
                }
            }
        });
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let gallery = MenuItem::with_id(app, "gallery", "Open gallery", true, None::<&str>)?;
    let sync = MenuItem::with_id(app, "sync", "Folder sync…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[&gallery, &sync, &PredefinedMenuItem::separator(app)?, &quit],
    )?;

    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip(env!("APP_NAME"))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "gallery" => off_main_thread(app, open_gallery_window),
            "sync" => off_main_thread(app, open_sync_window),
            "quit" => app.exit(0),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    Ok(())
}

/// A tray menu event handler runs on the main thread, and building a webview
/// window there deadlocks on Windows with the event loop running — the same
/// reason the open_* commands are async. Failures only reach stderr because a
/// tray click has nowhere else to report.
fn off_main_thread(app: &AppHandle, open: fn(&AppHandle) -> tauri::Result<()>) {
    let app = app.clone();
    std::thread::spawn(move || {
        if let Err(error) = open(&app) {
            eprintln!("could not open the window: {error}");
        }
    });
}

/// Shows the gallery window, creating it on first use.
pub fn open_gallery_window(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("gallery") {
        window.show()?;
        window.set_focus()?;
        return Ok(());
    }

    let (server_url, device_id, token) = {
        let engine = app.state::<Arc<Engine>>();
        let store = engine.store.lock().expect("store lock");
        (
            store.config.server_url.clone(),
            store.config.device_id.clone(),
            store.config.token.clone(),
        )
    };

    // No server address yet: the seed below would leave the page falling back to
    // its own origin, and every request would go to the webview instead of the
    // API — a login screen that can never log in. The initialization script only
    // runs at creation, so that window would stay broken for the rest of the
    // session even after signing in. Send them where the address is entered.
    if server_url.is_empty() {
        return open_sync_window(app);
    }

    let window = WebviewWindowBuilder::new(app, "gallery", WebviewUrl::App("index.html".into()))
        .title(env!("APP_NAME"))
        .inner_size(1280.0, 860.0)
        .min_inner_size(880.0, 600.0)
        .initialization_script(&seed_script(&server_url, &device_id, &token))
        .build()?;
    hide_on_close(&window);
    Ok(())
}

pub fn open_sync_window(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("sync") {
        window.show()?;
        window.set_focus()?;
        return Ok(());
    }
    let window = WebviewWindowBuilder::new(app, "sync", WebviewUrl::App("sync.html".into()))
        .title("Folder sync")
        .inner_size(900.0, 760.0)
        .min_inner_size(720.0, 520.0)
        .build()?;
    hide_on_close(&window);
    Ok(())
}

fn hide_on_close(window: &tauri::WebviewWindow) {
    let handle = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = handle.hide();
        }
    });
}

/// Runs in the gallery window before any page script.
///
/// The server address and device id go into the two `localStorage` keys the web
/// app already reads, so it needs no desktop-specific code for those. The token
/// deliberately does not: it is handed over as a page global that dies with the
/// window, which is why `web/public/app.js` clears the legacy `galleryToken`
/// key. `web/public/js/shell.js` picks it up in `adoptDesktopSession` — without
/// it the same person would sign in twice on one machine, once in the sync pane
/// and again here.
fn seed_script(server_url: &str, device_id: &str, token: &str) -> String {
    // to_string escapes for a JS string literal; a token is opaque base64url
    // and a device id is validated, but neither is interpolated raw.
    let server = serde_json::to_string(server_url).unwrap_or_else(|_| "\"\"".into());
    let device = serde_json::to_string(device_id).unwrap_or_else(|_| "\"\"".into());
    let token = serde_json::to_string(token).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"try {{
  var base = {server};
  if (base) localStorage.setItem('galleryApiBase', base);
  localStorage.setItem('galleryDeviceId', {device});
  var token = {token};
  if (token) window.__salkoDesktopSession = {{ token: token }};
}} catch (error) {{
  console.warn('desktop: could not seed session keys', error);
}}"#
    )
}
