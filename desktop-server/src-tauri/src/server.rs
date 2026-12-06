//! Runs the cloud itself.
//!
//! The server pane starts two Node processes — the API (`server/src/index.ts`)
//! and the local admin panel (`admin/server.ts`) — from the copy of the app
//! that ships inside the installer, so someone who ran the `.exe` or the
//! `.AppImage` never needs a checkout, npm, or a terminal.
//!
//! Nothing was added on the server side for this: the settings below are the
//! same environment variables `.env.example` already documents, passed to the
//! child instead of written to a file. `server/src/config.ts` reads every one
//! of them once at import, so a change only takes effect on restart — which is
//! why the pane offers "Save & restart" and never a silent save.
//!
//! The admin screens are not reimplemented here either. `admin/public` is that
//! UI; the pane opens it in a window pointed at the admin process.

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::config::ServerConfig;

/// Kept in memory only — enough to see why a start failed, small enough to
/// hand to the UI on every poll.
const LOG_LINES: usize = 400;
const READY_TIMEOUT: Duration = Duration::from_secs(45);

pub struct Supervisor {
    state: Mutex<Running>,
    logs: Arc<Mutex<VecDeque<String>>>,
}

#[derive(Default)]
struct Running {
    api: Option<Child>,
    admin: Option<Child>,
    /// Set for the whole of [`Supervisor::start`], which runs without holding
    /// the state lock (readiness can take seconds) — so a second click, or a
    /// poll arriving mid-start, has something to see.
    starting: bool,
    since: Option<Instant>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    running: bool,
    starting: bool,
    uptime_secs: u64,
    api_url: String,
    admin_url: String,
    /// False in a dev run, where the server comes from the repo instead of the
    /// bundle. The pane shows it so "it works here" is never a mystery.
    packaged: bool,
    config: ServerConfig,
    logs: Vec<String>,
}

impl Supervisor {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(Running::default()),
            logs: Arc::new(Mutex::new(VecDeque::new())),
        }
    }

    pub fn start(&self, app: &AppHandle, config: &ServerConfig) -> Result<(), String> {
        {
            let mut state = self.state.lock().expect("supervisor lock");
            if state.starting || state.api.is_some() {
                return Err("The server is already running.".into());
            }
            state.starting = true;
        }
        let started = self.spawn_pair(app, config);
        let mut state = self.state.lock().expect("supervisor lock");
        state.starting = false;
        let (api, admin) = started?;
        state.api = Some(api);
        state.admin = Some(admin);
        state.since = Some(Instant::now());
        Ok(())
    }

    fn spawn_pair(&self, app: &AppHandle, config: &ServerConfig) -> Result<(Child, Child), String> {
        let root = app_root(app)?;
        if !root.join("web/dist/index.html").exists() {
            return Err(
                "The web app has not been built. Run `npm run build:web` in the project."
                    .to_string(),
            );
        }
        // Checked before spawning so a busy port reads as one sentence instead
        // of a Node stack trace in the log pane.
        port_free(config.api_port)?;
        port_free(config.admin_port)?;

        let node = node_binary(&root);
        let env = child_env(app, config)?;
        let mut api = self.spawn(&node, &root, "server/src/index.ts", &env)?;
        if let Err(error) = self.wait_ready(&mut api, config.api_port) {
            kill(api);
            return Err(error);
        }
        let admin = match self.spawn(&node, &root, "admin/server.ts", &env) {
            Ok(child) => child,
            Err(error) => {
                kill(api);
                return Err(error);
            }
        };
        Ok((api, admin))
    }

    fn spawn(
        &self,
        node: &Path,
        root: &Path,
        entry: &str,
        env: &[(String, String)],
    ) -> Result<Child, String> {
        let mut command = Command::new(node);
        command
            .current_dir(root)
            // tsx, not a compiled dist: it is how the server already runs, and
            // it keeps the bundle a copy of the repo rather than a build of it.
            .args(["--import", "tsx", entry])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (key, value) in env {
            command.env(key, value);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }

        let mut child = command
            .spawn()
            .map_err(|error| format!("Could not start Node ({}): {error}", node.display()))?;
        self.pump(child.stdout.take(), entry);
        self.pump(child.stderr.take(), entry);
        Ok(child)
    }

    /// One thread per stream, ending on EOF when the child dies.
    fn pump<R: Read + Send + 'static>(&self, stream: Option<R>, tag: &str) {
        let Some(stream) = stream else { return };
        let logs = Arc::clone(&self.logs);
        let tag = tag.split('/').next().unwrap_or(tag).to_string();
        std::thread::spawn(move || {
            for line in BufReader::new(stream).lines().map_while(Result::ok) {
                let mut logs = logs.lock().expect("log lock");
                if logs.len() == LOG_LINES {
                    logs.pop_front();
                }
                logs.push_back(format!("[{tag}] {line}"));
            }
        });
    }

    /// Polls the port the API says it will listen on, and gives up early if the
    /// child exits first — a bad JWT_SECRET or a missing data folder is a crash
    /// two seconds in, and waiting the full timeout for it helps nobody.
    fn wait_ready(&self, child: &mut Child, port: u16) -> Result<(), String> {
        let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
        let deadline = Instant::now() + READY_TIMEOUT;
        loop {
            if let Ok(Some(status)) = child.try_wait() {
                return Err(format!(
                    "The server stopped straight away ({status}).\n{}",
                    self.tail(12)
                ));
            }
            if TcpStream::connect_timeout(&addr, Duration::from_millis(400)).is_ok() {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(format!(
                    "The server did not answer on port {port} within {}s.\n{}",
                    READY_TIMEOUT.as_secs(),
                    self.tail(12)
                ));
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }

    pub fn is_running(&self) -> bool {
        self.state.lock().expect("supervisor lock").api.is_some()
    }

    pub fn stop(&self) {
        let mut state = self.state.lock().expect("supervisor lock");
        for child in [state.admin.take(), state.api.take()].into_iter().flatten() {
            kill(child);
        }
        state.since = None;
    }

    pub fn snapshot(&self, app: &AppHandle, config: ServerConfig) -> Snapshot {
        let mut state = self.state.lock().expect("supervisor lock");
        // A server that died on its own (drive unplugged, OOM) must not keep
        // showing as running until the next click.
        if let Some(api) = state.api.as_mut() {
            if matches!(api.try_wait(), Ok(Some(_))) {
                for child in [state.admin.take(), state.api.take()].into_iter().flatten() {
                    kill(child);
                }
                state.since = None;
            }
        }
        Snapshot {
            running: state.api.is_some(),
            starting: state.starting,
            uptime_secs: state.since.map_or(0, |since| since.elapsed().as_secs()),
            api_url: format!("http://127.0.0.1:{}", config.api_port),
            admin_url: format!("http://127.0.0.1:{}", config.admin_port),
            packaged: app_root(app).is_ok_and(|root| !root.join(".git").exists()),
            config,
            logs: self
                .logs
                .lock()
                .expect("log lock")
                .iter()
                .cloned()
                .collect(),
        }
    }

    /// Puts a message from the app itself (not a child) in the same pane.
    pub fn log(&self, line: &str) {
        let mut logs = self.logs.lock().expect("log lock");
        if logs.len() == LOG_LINES {
            logs.pop_front();
        }
        logs.push_back(format!("[panel] {line}"));
    }

    fn tail(&self, lines: usize) -> String {
        let logs = self.logs.lock().expect("log lock");
        logs.iter()
            .skip(logs.len().saturating_sub(lines))
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    }
}

/// ponytail: kills the process, not its descendants — a transcode that sharp or
/// ffmpeg started can outlive the stop by a few seconds. Reach for a job object
/// (Windows) / process group (Unix) if that ever shows up as a held file lock.
fn kill(mut child: Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// The directory holding `server/`, `admin/`, `web/dist` and `node_modules`.
/// An installed build carries its own copy in the bundle's resources; a dev run
/// falls back to the repo this binary was compiled from.
fn app_root(app: &AppHandle) -> Result<PathBuf, String> {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    // A dev run has to serve the checkout, and the resource check below cannot
    // tell it apart: `tauri dev` copies server-app into target/debug too, so
    // without this the app silently runs whatever `npm run bundle` last staged
    // — edits to server/ or admin/public never take effect.
    if tauri::is_dev() && repo.join("server/src/index.ts").exists() {
        return Ok(repo);
    }
    if let Ok(dir) = app.path().resource_dir() {
        let bundled = dir.join("server-app");
        if bundled.join("server/src/index.ts").exists() {
            return Ok(bundled);
        }
    }
    if repo.join("server/src/index.ts").exists() {
        return Ok(repo);
    }
    Err("The server files are missing from this install.".into())
}

/// The bundled runtime, or whatever `node` is on PATH during development.
fn node_binary(root: &Path) -> PathBuf {
    let bundled = root.join(if cfg!(windows) { "node.exe" } else { "node" });
    if bundled.exists() {
        bundled
    } else {
        PathBuf::from("node")
    }
}

fn port_free(port: u16) -> Result<(), String> {
    TcpListener::bind((Ipv4Addr::LOCALHOST, port))
        .map(drop)
        .map_err(|_| format!("Port {port} is already in use by another program."))
}

/// Exactly the variables in `.env.example`. `DATA_ROOT` is the one that must
/// never be empty: unset, the server writes into its own folder, which inside
/// an installed app is read-only (and would be wiped by the next update).
fn child_env(app: &AppHandle, config: &ServerConfig) -> Result<Vec<(String, String)>, String> {
    let data_root = if config.data_root.trim().is_empty() {
        default_data_root(app)?
    } else {
        PathBuf::from(config.data_root.trim())
    };
    Ok(vec![
        ("NODE_ENV".into(), "production".into()),
        ("JWT_SECRET".into(), config.jwt_secret.clone()),
        ("ADMIN_USERNAME".into(), config.admin_username.clone()),
        ("ADMIN_PASSWORD".into(), config.admin_password.clone()),
        ("API_HOST".into(), config.api_host.clone()),
        ("API_PORT".into(), config.api_port.to_string()),
        ("ADMIN_PORT".into(), config.admin_port.to_string()),
        ("CORS_ORIGINS".into(), config.cors_origins.clone()),
        (
            "STORAGE_ROOT_ALLOWLIST".into(),
            config.storage_root_allowlist.clone(),
        ),
        ("DATA_ROOT".into(), data_root.to_string_lossy().to_string()),
        (
            "FILE_ENCRYPTION_KEY_FILE".into(),
            app.path()
                .app_config_dir()
                .map_err(|error| error.to_string())?
                .join("file-recovery-key")
                .to_string_lossy()
                .to_string(),
        ),
    ])
}

pub fn default_data_root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("data"))
        .map_err(|error| format!("No place to keep the data: {error}"))
}

/// 256 bits out of the OS RNG (uuid v4 draws from it), hashed to hex so it is
/// one safe-to-paste token. Generated on first run; the user only ever sees it
/// if they open Advanced.
pub fn new_secret() -> String {
    use sha2::{Digest, Sha256};
    let seed = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    hex::encode(Sha256::digest(seed))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_are_strong_enough_for_the_server_to_accept() {
        let secret = new_secret();
        // server/src/index.ts refuses to boot on the placeholder value.
        assert_eq!(secret.len(), 64);
        assert_ne!(secret, crate::config::DEFAULT_JWT_SECRET);
        assert_ne!(secret, new_secret());
    }

    #[test]
    fn a_busy_port_is_reported_rather_than_spawned_into() {
        let held = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind");
        let port = held.local_addr().expect("addr").port();
        assert!(port_free(port).is_err());
        drop(held);
        assert!(port_free(port).is_ok());
    }
}
