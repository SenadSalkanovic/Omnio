//! OblakNest Server — the host side of the desktop.
//!
//! This app hosts the cloud on this PC and nothing else. Two windows:
//!
//! * **server** is the pane: one toggle plus the settings that used to be a
//!   hand-written `.env` (see `server.rs`).
//! * **admin** is the existing `admin/public` panel in a window, served by the
//!   process that pane starts — not reimplemented here.
//!
//! The client side (gallery + folder sync) is its own app in `desktop/`; the
//! two only ever meet over HTTP, like any other client would.
//!
//! Closing a window hides it. The app lives in the tray so the cloud keeps
//! serving with the pane closed, and only the tray's Quit really exits.

mod commands;
mod config;
mod server;

use std::sync::{Arc, Mutex};

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

use config::{ServerConfig, Store};
use server::Supervisor;

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let handle = app.handle().clone();
            let store = Store::load(app.path().app_config_dir()?);
            let auto_start = store.config.auto_start;
            app.manage(Arc::new(Mutex::new(store)));
            app.manage(Arc::new(Supervisor::new()));

            // On its own thread: waiting for the API to answer takes seconds,
            // and the window should be up while that happens.
            if auto_start {
                let handle = handle.clone();
                std::thread::spawn(move || start_server(&handle));
            }

            // A desktop without a system tray (bare WM, no appindicator) is no
            // reason to refuse to start — the server still runs, you just
            // cannot reopen the pane from the tray.
            if let Err(error) = build_tray(&handle) {
                eprintln!("no tray icon: {error}");
            }

            open_server_window(&handle)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::server_state,
            commands::server_start,
            commands::server_stop,
            commands::server_save,
            commands::pick_data_folder,
            commands::open_admin,
        ])
        .build(tauri::generate_context!())
        .expect("could not start OblakNest Server")
        .run(|app, event| match event {
            // Hiding the pane must not end the process — that is what keeps the
            // cloud up while nobody is looking at it.
            tauri::RunEvent::ExitRequested { api, code, .. } => {
                if code.is_none() {
                    api.prevent_exit();
                }
            }
            // Quitting for real takes the server with it: an orphaned Node
            // still holding port 4000 makes the next start fail.
            tauri::RunEvent::Exit => {
                if let Some(supervisor) = app.try_state::<Arc<Supervisor>>() {
                    supervisor.stop();
                }
            }
            _ => {}
        });
}

/// Shared by the tray item and the auto-start thread. Failures land in the log
/// pane rather than on a stderr nobody is reading.
fn start_server(app: &AppHandle) {
    let supervisor = app.state::<Arc<Supervisor>>();
    let store = app.state::<Arc<Mutex<Store>>>();
    let started =
        commands::prepare(app, store.inner()).and_then(|config| supervisor.start(app, &config));
    if let Err(error) = started {
        supervisor.log(&error);
        // Also on stderr: the pane shows this, but a start that fails before
        // anyone opens the pane would otherwise leave no trace at all.
        eprintln!("server did not start: {error}");
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let server = MenuItem::with_id(app, "server", "Server…", true, None::<&str>)?;
    let admin = MenuItem::with_id(app, "admin", "Administration", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[&server, &admin, &PredefinedMenuItem::separator(app)?, &quit],
    )?;

    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip(format!("{} Server", env!("APP_NAME")))
        .menu(&menu)
        .show_menu_on_left_click(false)
        // Both windows are built off the main thread: a tray menu event handler
        // runs on it, and building a webview window there deadlocks on Windows
        // with the event loop running — the same reason open_admin is async.
        // Failures only reach stderr because a tray click has nowhere else to
        // report.
        .on_menu_event(|app, event| {
            let app = app.clone();
            match event.id.as_ref() {
                "server" => {
                    std::thread::spawn(move || {
                        if let Err(error) = open_server_window(&app) {
                            eprintln!("could not open the server pane: {error}");
                        }
                    });
                }
                "admin" => {
                    std::thread::spawn(move || {
                        let config = app
                            .state::<Arc<Mutex<Store>>>()
                            .lock()
                            .expect("store lock")
                            .config
                            .clone();
                        if let Err(error) = open_admin_window(&app, &config) {
                            eprintln!("could not open the admin panel: {error}");
                        }
                    });
                }
                "quit" => app.exit(0),
                _ => {}
            }
        });
    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    Ok(())
}

pub fn open_server_window(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("server") {
        window.show()?;
        window.set_focus()?;
        return Ok(());
    }
    let window = WebviewWindowBuilder::new(app, "server", WebviewUrl::App("server.html".into()))
        .title(format!("{} Server", env!("APP_NAME")))
        .inner_size(980.0, 820.0)
        .min_inner_size(760.0, 560.0)
        .build()?;
    hide_on_close(&window);
    Ok(())
}

/// The admin screens are `admin/public`, served by the admin process this app
/// starts — so this window loads that URL rather than reimplementing any of it.
/// Closing destroys it, which is also how it picks up a port change.
fn open_admin_window(app: &AppHandle, config: &ServerConfig) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("admin") {
        window.show()?;
        window.set_focus()?;
        return Ok(());
    }
    let url = format!("http://127.0.0.1:{}", config.admin_port)
        .parse()
        .map_err(|_| tauri::Error::WebviewNotFound)?;
    let api_base = format!("http://127.0.0.1:{}", config.api_port);
    WebviewWindowBuilder::new(app, "admin", WebviewUrl::External(url))
        .title("Administration")
        .inner_size(1180.0, 860.0)
        .min_inner_size(820.0, 600.0)
        // The panel already reads this key (admin/public/app.js), so it starts
        // on the right API without the operator having to know the port.
        .initialization_script(&format!(
            "try {{ localStorage.setItem('adminApiBase', {}); }} catch (error) {{}}",
            serde_json::to_string(&api_base).unwrap_or_else(|_| "\"\"".into())
        ))
        .build()?;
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
