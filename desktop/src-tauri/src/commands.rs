//! The `invoke` surface used by `ui/sync.js`.
//!
//! Only `sync_state` returns a snapshot, to seed the first paint. Everything
//! else returns nothing: each of these goes through [`Engine`], which already
//! broadcasts the new state on `sync://state`, and the pane renders from that
//! one path. Errors come back as plain strings — they are shown verbatim.

use std::path::PathBuf;
use std::sync::Arc;

use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::config::AfterUpload;
use crate::queue::{Engine, Snapshot};

type Engines<'a> = State<'a, Arc<Engine>>;

#[tauri::command]
pub fn sync_state(engine: Engines<'_>) -> Snapshot {
    engine.snapshot()
}

/// Signs in and stores the token. The server issues long-lived tokens, so this
/// is normally a once-per-install step for the sync engine.
#[tauri::command]
pub async fn sign_in(
    app: AppHandle,
    engine: Engines<'_>,
    server_url: String,
    username: String,
    password: String,
    new_password: String,
) -> Result<(), String> {
    let device_id = {
        let mut store = engine.store.lock().expect("store lock");
        store.config.server_url = server_url.trim().trim_end_matches('/').to_string();
        store.config.username = username.trim().to_string();
        store.save_config().map_err(|error| error.to_string())?;
        store.config.device_id.clone()
    };

    let api =
        crate::api::Api::new(&server_url, &device_id, "").map_err(|error| error.to_string())?;
    let token = api
        .login(username.trim(), &password, &new_password)
        .await
        .map_err(|error| match error {
            crate::api::ApiError::PasswordChangeRequired(_) => {
                "PASSWORD_CHANGE_REQUIRED".to_string()
            }
            _ => error.to_string(),
        })?;

    {
        let mut store = engine.store.lock().expect("store lock");
        store.config.token = token;
        store.save_config().map_err(|error| error.to_string())?;
    }
    engine.unblock();
    // The gallery window is handed the server address once, in an
    // initialization script that only runs when the window is built. If one is
    // already open it is pointed at whatever the address was before this
    // sign-in, so drop it — the next open rebuilds it against the new server.
    if let Some(window) = app.get_webview_window("gallery") {
        let _ = window.destroy();
    }
    Ok(())
}

/// Async, and it drops the gallery window: that window was handed this token
/// when it was built, so leaving it open would leave one half of the app signed
/// in after the other half signed out.
#[tauri::command]
pub async fn sign_out(app: AppHandle, engine: Engines<'_>) -> Result<(), String> {
    {
        let mut store = engine.store.lock().expect("store lock");
        store.config.token.clear();
        let _ = store.save_config();
    }
    engine.emit();
    if let Some(window) = app.get_webview_window("gallery") {
        let _ = window.destroy();
    }
    Ok(())
}

/// `approved`, `pending` or `unknown` — drives the enrolment hint in the pane.
#[tauri::command]
pub async fn device_status(engine: Engines<'_>) -> Result<String, String> {
    let api = engine.api().map_err(|error| error.to_string())?;
    api.device_status().await.map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn request_device(engine: Engines<'_>, server_url: String) -> Result<String, String> {
    let (device_id, username) = {
        let mut store = engine.store.lock().expect("store lock");
        store.config.server_url = server_url.trim().trim_end_matches('/').to_string();
        let _ = store.save_config();
        (
            store.config.device_id.clone(),
            store.config.username.clone(),
        )
    };
    let api =
        crate::api::Api::new(&server_url, &device_id, "").map_err(|error| error.to_string())?;
    api.request_device(&username)
        .await
        .map_err(|error| error.to_string())
}

/// Opens the native folder picker and starts watching whatever comes back.
#[tauri::command]
pub async fn add_folder(app: AppHandle, engine: Engines<'_>) -> Result<(), String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = app.dialog().file();
    // Parented so the picker is modal to the pane that opened it instead of
    // being free to end up behind it, which on Windows looks like a hang.
    if let Some(window) = app.get_webview_window("sync") {
        dialog = dialog.set_parent(&window);
    }
    dialog.pick_folder(move |picked| {
        let _ = tx.send(picked);
    });
    let picked = rx
        .await
        .map_err(|_| "The folder picker closed.".to_string())?;
    let Some(folder) = picked else {
        return Ok(());
    };
    let folder: PathBuf = folder
        .into_path()
        .map_err(|error| format!("That folder cannot be used: {error}"))?;

    let mut folders = {
        let store = engine.store.lock().expect("store lock");
        store.config.folders.clone()
    };
    // Watching a folder and its parent would upload everything twice.
    if folders
        .iter()
        .any(|existing| folder.starts_with(existing) || existing.starts_with(&folder))
    {
        return Err("That folder overlaps one you are already syncing.".to_string());
    }
    folders.push(folder);
    engine.set_folders(folders);
    Ok(())
}

#[tauri::command]
pub fn remove_folder(engine: Engines<'_>, path: String) {
    let folders = {
        let store = engine.store.lock().expect("store lock");
        store
            .config
            .folders
            .iter()
            .filter(|folder| folder.to_string_lossy() != path)
            .cloned()
            .collect()
    };
    engine.set_folders(folders);
}

#[tauri::command]
pub fn set_paused(engine: Engines<'_>, paused: bool) {
    engine.set_paused(paused);
}

#[tauri::command]
pub fn set_after_upload(engine: Engines<'_>, mode: String) {
    let mode = if mode == "keep" {
        AfterUpload::Keep
    } else {
        AfterUpload::Move
    };
    engine.set_after_upload(mode);
}

#[tauri::command]
pub fn retry_failed(engine: Engines<'_>) {
    engine.retry_failed();
}

// Both are `async` for one reason: building a webview window deadlocks on
// Windows when it happens on the main thread with the event loop running, which
// is exactly where a synchronous command runs ("Known issues" on
// WebviewWindowBuilder). The symptom is a white window that cannot even be
// closed, because the whole event loop is stuck behind it.
#[tauri::command]
pub async fn open_gallery(app: AppHandle) -> Result<(), String> {
    crate::open_gallery_window(&app).map_err(|error| error.to_string())
}

/// The tray covers this too, but a desktop without a tray must still be able to
/// get from one pane to the other.
#[tauri::command]
pub async fn open_sync(app: AppHandle) -> Result<(), String> {
    crate::open_sync_window(&app).map_err(|error| error.to_string())
}
