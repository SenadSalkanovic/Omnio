//! The sync engine: shared state, the stability gate, and the upload worker.
//!
//! Shape of the pipeline:
//!
//! ```text
//! watcher.rs ──candidate paths──▶ stability gate ──stable files──▶ queue ──▶ worker ──▶ API
//! ```
//!
//! The gate exists because a create event fires when a file *starts* appearing.
//! Uploading then would ship a half-copied file, so a path only becomes a job
//! once its size and mtime have held still for a few seconds.
//!
//! One worker runs at a time. The server allows two concurrent Drive sessions
//! per user, but sequential uploads keep ordering, progress and error reporting
//! obvious, and the bottleneck is the network either way.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::sync::mpsc::UnboundedReceiver;
use tokio::sync::Notify;

use crate::api::{hash_file, Api, ApiError, DriveUpload, MediaUpload, ProgressFn};
use crate::classify::{classify, mime_type, Kind};
use crate::config::{AfterUpload, LedgerEntry, Store};
use crate::takeout::Sidecars;
use crate::watcher::{WatchHandle, UPLOADED_DIR};

/// Ticks of unchanged size+mtime before a file is considered finished.
const STABLE_TICKS: u8 = 3;
const TICK: Duration = Duration::from_secs(1);
const MAX_ATTEMPTS: u32 = 3;
/// The ledger is the durable record; these caps only bound what the pane shows.
const DONE_ROWS: usize = 200;
const FAILED_ROWS: usize = 100;

pub const STATE_EVENT: &str = "sync://state";

#[derive(Debug, Clone)]
pub struct Job {
    pub root: PathBuf,
    pub path: PathBuf,
    pub size: u64,
    pub mtime_ms: u64,
    pub kind: Kind,
}

impl Job {
    fn row(&self) -> Row {
        Row {
            path: self.path.to_string_lossy().to_string(),
            name: file_name(&self.path),
            kind: self.kind.as_str().to_string(),
            size: self.size,
            sent: 0,
            target: String::new(),
            error: String::new(),
        }
    }
}

/// One line in any of the pane's four lists.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub path: String,
    pub name: String,
    pub kind: String,
    pub size: u64,
    pub sent: u64,
    /// Where it landed: "Photos", "Videos", or the Drive folder path.
    pub target: String,
    pub error: String,
}

#[derive(Default)]
pub struct Queue {
    pending: VecDeque<Job>,
    /// Membership guard: the watcher happily reports the same path twice.
    queued: HashSet<PathBuf>,
    active: Option<Row>,
    done: VecDeque<Row>,
    failed: VecDeque<Row>,
    /// Set when the whole queue is stuck (signed out, device revoked, no quota).
    blocked: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    server_url: String,
    username: String,
    signed_in: bool,
    folders: Vec<String>,
    after_upload: AfterUpload,
    paused: bool,
    blocked: Option<String>,
    uploaded_dir: &'static str,
    active: Option<Row>,
    pending: Vec<Row>,
    done: Vec<Row>,
    failed: Vec<Row>,
    pending_count: usize,
    done_count: usize,
}

pub struct Engine {
    pub store: Mutex<Store>,
    pub queue: Mutex<Queue>,
    /// Wakes the worker when work arrives, sync resumes, or a block clears.
    pub wake: Notify,
    pub app: AppHandle,
    pub watch: WatchHandle,
}

impl Engine {
    pub fn new(app: AppHandle, store: Store, watch: WatchHandle) -> Self {
        Self {
            store: Mutex::new(store),
            queue: Mutex::new(Queue::default()),
            wake: Notify::new(),
            app,
            watch,
        }
    }

    /* ---------- state for the pane ---------- */

    pub fn snapshot(&self) -> Snapshot {
        let store = self.store.lock().expect("store lock");
        let config = store.config.clone();
        let done_count = store.ledger.entries.len();
        drop(store);
        let queue = self.queue.lock().expect("queue lock");
        let signed_in = config.signed_in();
        let folders = config
            .folders
            .iter()
            .map(|folder| folder.to_string_lossy().to_string())
            .collect();
        Snapshot {
            server_url: config.server_url,
            username: config.username,
            signed_in,
            folders,
            after_upload: config.after_upload,
            paused: config.paused,
            blocked: queue.blocked.clone(),
            uploaded_dir: UPLOADED_DIR,
            active: queue.active.clone(),
            pending: queue.pending.iter().take(50).map(Job::row).collect(),
            done: queue.done.iter().rev().cloned().collect(),
            failed: queue.failed.iter().rev().cloned().collect(),
            pending_count: queue.pending.len(),
            done_count,
        }
    }

    pub fn emit(&self) {
        let _ = self.app.emit(STATE_EVENT, self.snapshot());
    }

    /* ---------- settings ---------- */

    pub fn set_folders(&self, folders: Vec<PathBuf>) {
        {
            let mut store = self.store.lock().expect("store lock");
            store.config.folders = folders.clone();
            let _ = store.save_config();
        }
        self.watch.rewatch(folders);
        self.emit();
    }

    pub fn set_paused(&self, paused: bool) {
        {
            let mut store = self.store.lock().expect("store lock");
            store.config.paused = paused;
            let _ = store.save_config();
        }
        self.wake.notify_one();
        self.emit();
    }

    pub fn set_after_upload(&self, after_upload: AfterUpload) {
        let mut store = self.store.lock().expect("store lock");
        store.config.after_upload = after_upload;
        let _ = store.save_config();
        drop(store);
        self.emit();
    }

    /// Called after a successful sign-in: clears whatever was blocking the queue
    /// and lets the worker pick up where it stopped.
    pub fn unblock(&self) {
        self.queue.lock().expect("queue lock").blocked = None;
        self.wake.notify_one();
        self.emit();
    }

    /// Puts every failed row back in the queue.
    pub fn retry_failed(&self) {
        let paths: Vec<PathBuf> = {
            let mut queue = self.queue.lock().expect("queue lock");
            queue.blocked = None;
            queue
                .failed
                .drain(..)
                .map(|row| PathBuf::from(row.path))
                .collect()
        };
        for path in paths {
            if let Ok(meta) = std::fs::metadata(&path) {
                self.enqueue(path, meta.len(), mtime_ms(&meta));
            }
        }
        self.wake.notify_one();
        self.emit();
    }

    pub fn api(&self) -> Result<Api, ApiError> {
        let store = self.store.lock().expect("store lock");
        Api::new(
            &store.config.server_url,
            &store.config.device_id,
            &store.config.token,
        )
    }

    /* ---------- queueing ---------- */

    /// Adds a stable file to the queue unless the ledger already has it, it is
    /// already queued, or it no longer sits under a watched folder.
    pub fn enqueue(&self, path: PathBuf, size: u64, mtime_ms: u64) {
        let root = {
            let store = self.store.lock().expect("store lock");
            if store.ledger.already_uploaded(&path, size, mtime_ms) {
                return;
            }
            match store
                .config
                .folders
                .iter()
                .find(|root| path.starts_with(root))
            {
                Some(root) => root.clone(),
                None => return,
            }
        };

        {
            let mut queue = self.queue.lock().expect("queue lock");
            if !queue.queued.insert(path.clone()) {
                return;
            }
            let (kind, _) = classify(&path);
            queue.pending.push_back(Job {
                root,
                path,
                size,
                mtime_ms,
                kind,
            });
        }
        self.wake.notify_one();
        self.emit();
    }

    /* ---------- the one job at a time ---------- */

    /// `folders` is the worker's Drive folder-path → id cache; it is threaded
    /// through rather than shared, because only this task ever touches it.
    async fn run_job(
        self: &Arc<Self>,
        job: Job,
        folders: &mut HashMap<String, String>,
        sidecars: &mut Sidecars,
    ) {
        // The file may have been moved or deleted while it sat in the queue.
        let Ok(meta) = std::fs::metadata(&job.path) else {
            let mut queue = self.queue.lock().expect("queue lock");
            queue.queued.remove(&job.path);
            queue.active = None;
            drop(queue);
            self.emit();
            return;
        };
        let job = Job {
            size: meta.len(),
            mtime_ms: mtime_ms(&meta),
            ..job
        };
        self.queue.lock().expect("queue lock").active = Some(job.row());
        self.emit();

        let checksum = match hash_file(&job.path).await {
            Ok(checksum) => checksum,
            Err(error) => {
                self.fail(&job, &format!("Could not read the file: {error}"));
                return;
            }
        };

        // `job.kind` was already classified when the file was queued; only the
        // MIME type is still needed here.
        let mime = mime_type(&job.path);
        let mut attempt = 0;
        loop {
            attempt += 1;
            let result = if job.kind.is_media() {
                self.send_media(&job, &mime, &checksum, sidecars).await
            } else {
                self.send_drive(&job, &mime, &checksum, folders).await
            };
            match result {
                Ok((remote_id, target)) => {
                    self.complete(&job, remote_id, target, checksum);
                    return;
                }
                Err(error) if error.is_retryable() && attempt < MAX_ATTEMPTS => {
                    tokio::time::sleep(backoff(attempt)).await;
                }
                Err(ApiError::MissingParent(_)) if attempt < MAX_ATTEMPTS => {
                    // A folder we had cached was deleted in Drive: forget the
                    // cache and let the next attempt recreate the chain.
                    folders.clear();
                }
                Err(error) if error.blocks_queue() => {
                    self.block(&job, error.message());
                    return;
                }
                Err(error) => {
                    self.fail(&job, error.message());
                    return;
                }
            }
        }
    }

    async fn send_media(
        self: &Arc<Self>,
        job: &Job,
        mime: &str,
        checksum: &str,
        sidecars: &mut Sidecars,
    ) -> Result<(String, String), ApiError> {
        let api = self.api()?;
        // An unzipped Takeout carries today's mtime on a photo from 2020, so the
        // sidecar's capture time wins wherever there is one.
        let taken_at_ms = sidecars.taken_at_ms(&job.path).unwrap_or(job.mtime_ms);
        let remote_id = api
            .upload_media(MediaUpload {
                path: &job.path,
                name: file_name(&job.path),
                mime: mime.to_string(),
                size: job.size,
                checksum: checksum.to_string(),
                taken_at: iso8601(taken_at_ms),
                on_progress: self.progress_reporter(),
            })
            .await?;
        let target = if job.kind == Kind::Video {
            "Videos"
        } else {
            "Photos"
        };
        Ok((remote_id, target.to_string()))
    }

    async fn send_drive(
        self: &Arc<Self>,
        job: &Job,
        mime: &str,
        checksum: &str,
        folders: &mut HashMap<String, String>,
    ) -> Result<(String, String), ApiError> {
        let api = self.api()?;
        let existing = {
            let store = self.store.lock().expect("store lock");
            store
                .ledger
                .has_content(checksum)
                .filter(|entry| entry.kind == "other")
                .cloned()
        };
        if let Some(entry) = existing {
            if api.drive_file_exists(&entry.remote_id).await? {
                return Ok((
                    entry.remote_id,
                    format!("{} — same file was already uploaded", entry.target),
                ));
            }
        }
        // The watched folder becomes a Drive folder of the same name, and
        // subdirectories are mirrored underneath it.
        let segments = drive_segments(&job.root, &job.path);
        let parent_id = api.ensure_folder_chain(folders, &segments).await?;

        let remote_id = api
            .upload_drive(DriveUpload {
                path: &job.path,
                name: file_name(&job.path),
                mime: mime.to_string(),
                size: job.size,
                checksum: checksum.to_string(),
                parent_id,
                on_progress: self.progress_reporter(),
            })
            .await?;
        Ok((remote_id, format!("Drive / {}", segments.join(" / "))))
    }

    /// Progress callback for the API client. Emits only when the whole percent
    /// changes, so a large file produces ~100 events rather than thousands.
    fn progress_reporter(self: &Arc<Self>) -> ProgressFn {
        let engine = Arc::clone(self);
        Arc::new(move |sent| {
            let changed = {
                let mut queue = engine.queue.lock().expect("queue lock");
                match queue.active.as_mut() {
                    Some(active) => {
                        let before = percent(active.sent, active.size);
                        active.sent = sent;
                        percent(sent, active.size) != before
                    }
                    None => false,
                }
            };
            if changed {
                engine.emit();
            }
        })
    }

    /* ---------- terminal states ---------- */

    fn complete(&self, job: &Job, remote_id: String, target: String, checksum: String) {
        {
            let mut store = self.store.lock().expect("store lock");
            store.ledger.record(
                &job.path,
                LedgerEntry {
                    size: job.size,
                    mtime_ms: job.mtime_ms,
                    sha256: checksum,
                    kind: job.kind.as_str().to_string(),
                    remote_id,
                    target: target.clone(),
                    uploaded_at: iso8601(now_ms()),
                },
            );
            let _ = store.save_ledger();
        }

        let after_upload = self.store.lock().expect("store lock").config.after_upload;
        let mut row = job.row();
        row.sent = job.size;
        row.target = target;
        if after_upload == AfterUpload::Move {
            if let Err(error) = move_to_uploaded(&job.root, &job.path) {
                // The upload succeeded, so this is not a failure of the job —
                // say so on the row and leave the file where it is.
                row.error = format!("Uploaded, but could not move it aside: {error}");
            }
        }

        let mut queue = self.queue.lock().expect("queue lock");
        queue.queued.remove(&job.path);
        queue.active = None;
        queue.done.push_back(row);
        while queue.done.len() > DONE_ROWS {
            queue.done.pop_front();
        }
        drop(queue);
        self.emit();
    }

    fn fail(&self, job: &Job, message: &str) {
        let mut row = job.row();
        row.error = message.to_string();
        let mut queue = self.queue.lock().expect("queue lock");
        queue.queued.remove(&job.path);
        queue.active = None;
        queue.failed.push_back(row);
        while queue.failed.len() > FAILED_ROWS {
            queue.failed.pop_front();
        }
        drop(queue);
        self.emit();
    }

    /// Stops the whole queue and keeps the job at the head, so fixing the cause
    /// (sign in, get the device approved, free space) resumes exactly here.
    fn block(&self, job: &Job, message: &str) {
        let mut queue = self.queue.lock().expect("queue lock");
        queue.active = None;
        queue.blocked = Some(message.to_string());
        queue.pending.push_front(job.clone());
        drop(queue);
        self.emit();
    }
}

/* ---------- background tasks ---------- */

#[derive(Default)]
struct Settling {
    size: u64,
    mtime_ms: u64,
    ticks: u8,
}

/// Holds candidate paths until they stop changing, then queues them.
pub async fn run_stability_gate(engine: Arc<Engine>, mut candidates: UnboundedReceiver<PathBuf>) {
    let mut settling: HashMap<PathBuf, Settling> = HashMap::new();
    let mut ticker = tokio::time::interval(TICK);
    loop {
        tokio::select! {
            path = candidates.recv() => match path {
                Some(path) => { settling.entry(path).or_default(); }
                None => return,
            },
            _ = ticker.tick() => {
                let mut ready: Vec<(PathBuf, u64, u64)> = Vec::new();
                settling.retain(|path, state| {
                    let Ok(meta) = std::fs::metadata(path) else { return false };
                    if !meta.is_file() {
                        return false;
                    }
                    let size = meta.len();
                    let mtime = mtime_ms(&meta);
                    if size == state.size && mtime == state.mtime_ms {
                        state.ticks += 1;
                    } else {
                        state.size = size;
                        state.mtime_ms = mtime;
                        state.ticks = 0;
                    }
                    if state.ticks >= STABLE_TICKS {
                        ready.push((path.clone(), size, mtime));
                        return false;
                    }
                    true
                });
                for (path, size, mtime) in ready {
                    engine.enqueue(path, size, mtime);
                }
            }
        }
    }
}

/// Pulls one job at a time. Idles on `wake` when paused, blocked, signed out or
/// simply out of work.
pub async fn run_worker(engine: Arc<Engine>) {
    // Drive folder path → id, remembered for as long as the worker lives so a
    // folder chain costs one lookup per run rather than one per file.
    let mut folders: HashMap<String, String> = HashMap::new();
    let mut sidecars = Sidecars::default();
    loop {
        let ready = {
            let (paused, signed_in) = {
                let store = engine.store.lock().expect("store lock");
                (store.config.paused, store.config.signed_in())
            };
            let mut queue = engine.queue.lock().expect("queue lock");
            if paused || !signed_in || queue.blocked.is_some() {
                None
            } else {
                queue.pending.pop_front()
            }
        };
        match ready {
            Some(job) => engine.run_job(job, &mut folders, &mut sidecars).await,
            None => engine.wake.notified().await,
        }
    }
}

/* ---------- helpers ---------- */

fn backoff(attempt: u32) -> Duration {
    Duration::from_secs(2 * 3u64.pow(attempt.saturating_sub(1)))
}

fn percent(sent: u64, size: u64) -> u64 {
    if size == 0 {
        100
    } else {
        sent.saturating_mul(100) / size
    }
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| path.to_string_lossy().to_string())
}

/// Drive folder chain for a file: the watched folder's own name, then any
/// subdirectories between it and the file.
fn drive_segments(root: &Path, path: &Path) -> Vec<String> {
    let mut segments = vec![file_name(root)];
    if let Ok(relative) = path.strip_prefix(root) {
        if let Some(parent) = relative.parent() {
            segments.extend(
                parent
                    .components()
                    .map(|component| component.as_os_str().to_string_lossy().to_string()),
            );
        }
    }
    segments
}

/// Moves an uploaded file into `<root>/_uploaded/<same subpath>`. Never
/// overwrites: a clash gets a ` (2)` style suffix.
fn move_to_uploaded(root: &Path, path: &Path) -> std::io::Result<PathBuf> {
    let relative = path.strip_prefix(root).unwrap_or_else(|_| Path::new(""));
    let mut target = root.join(UPLOADED_DIR).join(relative);
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if target.exists() {
        let stem = target
            .file_stem()
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_default();
        let extension = target
            .extension()
            .map(|value| format!(".{}", value.to_string_lossy()))
            .unwrap_or_default();
        let parent = target.parent().map(Path::to_path_buf).unwrap_or_default();
        for index in 2..1000 {
            let candidate = parent.join(format!("{stem} ({index}){extension}"));
            if !candidate.exists() {
                target = candidate;
                break;
            }
        }
    }
    // `_uploaded` lives inside the watched folder, so a rename is normally just
    // a directory entry change. Some network and FUSE mounts still refuse it,
    // hence the copy + delete fallback.
    match std::fs::rename(path, &target) {
        Ok(()) => Ok(target),
        Err(_) => {
            std::fs::copy(path, &target)?;
            std::fs::remove_file(path)?;
            Ok(target)
        }
    }
}

fn mtime_ms(meta: &std::fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// UTC ISO-8601, which is what the server's `parseOptionalDate` feeds to
/// `new Date(...)`.
fn iso8601(ms: u64) -> String {
    chrono::DateTime::from_timestamp_millis(ms as i64)
        .unwrap_or_default()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Pins the exact shape the server parses: milliseconds, `Z`, no offset.
    #[test]
    fn formats_known_instants() {
        assert_eq!(iso8601(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso8601(1_709_210_096_789), "2024-02-29T12:34:56.789Z");
    }

    #[test]
    fn mirrors_subfolders_into_drive() {
        let root = Path::new("/home/me/Sync");
        assert_eq!(
            drive_segments(root, Path::new("/home/me/Sync/invoice.pdf")),
            vec!["Sync"]
        );
        assert_eq!(
            drive_segments(root, Path::new("/home/me/Sync/docs/2024/tax.pdf")),
            vec!["Sync", "docs", "2024"]
        );
    }
}
