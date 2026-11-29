//! The `invoke` surface used by `ui/server.js`.
//!
//! The pane polls `server_state` once a second and paints whatever comes back,
//! so these commands return nothing but errors — shown verbatim.

use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::config::{ServerConfig, Store};
use crate::server::{Snapshot, Supervisor};

pub type Stores<'a> = State<'a, Arc<Mutex<Store>>>;
type Supervisors<'a> = State<'a, Arc<Supervisor>>;

/// Also the only place the stored settings are handed out, so the form and the
/// running process cannot disagree.
#[tauri::command]
pub fn server_state(app: AppHandle, store: Stores<'_>, supervisor: Supervisors<'_>) -> Snapshot {
    let config = store.lock().expect("store lock").config.clone();
    supervisor.snapshot(&app, config)
}

#[tauri::command]
pub fn server_start(
    app: AppHandle,
    store: Stores<'_>,
    supervisor: Supervisors<'_>,
) -> Result<(), String> {
    let config = prepare(&app, &store)?;
    supervisor.start(&app, &config)
}

#[tauri::command]
pub fn server_stop(supervisor: Supervisors<'_>) {
    supervisor.stop();
}

/// Saves and restarts in one step. Every value is read once when the server
/// starts (`server/src/config.ts` is all top-level constants), so a save that
/// left the old process running would silently do nothing.
#[tauri::command]
pub fn server_save(
    app: AppHandle,
    store: Stores<'_>,
    supervisor: Supervisors<'_>,
    config: ServerConfig,
) -> Result<(), String> {
    {
        let mut store = store.lock().expect("store lock");
        store.config = config;
        store.save().map_err(|error| error.to_string())?;
    }
    let config = prepare(&app, &store)?;
    let was_running = supervisor.is_running();
    supervisor.stop();
    if was_running {
        supervisor.start(&app, &config)?;
    }
    Ok(())
}

/// Fills in what the user should not have to think about (the signing secret,
/// where the files go) and refuses the two things the server itself refuses to
/// boot with, so that failure is a sentence in the form instead of a crash in
/// the log pane.
pub(crate) fn prepare(app: &AppHandle, store: &Arc<Mutex<Store>>) -> Result<ServerConfig, String> {
    let mut store = store.lock().expect("store lock");
    let config = &mut store.config;
    if config.admin_username.trim().is_empty() {
        return Err("Set an admin username first.".into());
    }
    if config.admin_password.len() < 8 || config.admin_password == "admin123" {
        return Err("Set an admin password of at least 8 characters first.".into());
    }
    if config.jwt_secret.trim().is_empty() || config.jwt_secret == crate::config::DEFAULT_JWT_SECRET
    {
        config.jwt_secret = crate::server::new_secret();
    }
    if config.data_root.trim().is_empty() {
        config.data_root = crate::server::default_data_root(app)?
            .to_string_lossy()
            .to_string();
    }
    let config = config.clone();
    store.save().map_err(|error| error.to_string())?;
    Ok(config)
}

#[tauri::command]
pub async fn pick_data_folder(app: AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = app.dialog().file();
    // Parented so the picker is modal to the pane that opened it instead of
    // being free to end up behind it, which on Windows looks like a hang.
    if let Some(window) = app.get_webview_window("server") {
        dialog = dialog.set_parent(&window);
    }
    dialog.pick_folder(move |picked| {
        let _ = tx.send(picked);
    });
    let picked = rx
        .await
        .map_err(|_| "The folder picker closed.".to_string())?;
    picked
        .map(|folder| {
            folder
                .into_path()
                .map(|path| path.to_string_lossy().to_string())
                .map_err(|error| format!("That folder cannot be used: {error}"))
        })
        .transpose()
}

/// `async` for one reason: building a webview window deadlocks on Windows when
/// it happens on the main thread with the event loop running, which is exactly
/// where a synchronous command runs ("Known issues" on WebviewWindowBuilder).
/// The symptom is a white window that cannot even be closed, because the whole
/// event loop is stuck behind it.
#[tauri::command]
pub async fn open_admin(app: AppHandle, store: Stores<'_>) -> Result<(), String> {
    let config = store.lock().expect("store lock").config.clone();
    crate::open_admin_window(&app, &config).map_err(|error| error.to_string())
}
