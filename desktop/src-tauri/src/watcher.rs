//! Filesystem watching for the configured folders.
//!
//! `notify` gives us inotify on Linux and ReadDirectoryChangesW on Windows. Two
//! deliberate properties:
//!
//! * **Deletes are ignored.** Removing a file from the PC must never remove it
//!   from the cloud, so only create/modify events produce candidates.
//! * **A new subdirectory is rescanned.** Recursive watches are added after the
//!   directory exists, so files dropped into it in the same instant can be
//!   missed; walking it once closes that race.

use std::path::{Path, PathBuf};

use notify::{EventKind, RecursiveMode, Watcher};
use tokio::sync::mpsc::UnboundedSender;
use walkdir::WalkDir;

/// Where uploaded files are parked. Excluded from watching, or moving a file
/// there would look like a brand-new file and upload it again.
pub const UPLOADED_DIR: &str = "_uploaded";

/// Half-written files: browsers, torrent clients and Office all use these while
/// a file is still being produced.
const IN_FLIGHT_SUFFIXES: &[&str] = &[
    ".part",
    ".crdownload",
    ".partial",
    ".tmp",
    ".temp",
    ".download",
    ".!ut",
];

enum Message {
    Fs(notify::Result<notify::Event>),
    /// Replace the watch set (the user added or removed folders) and rescan.
    Rewatch(Vec<PathBuf>),
}

/// Control handle for the watcher thread.
#[derive(Clone)]
pub struct WatchHandle(std::sync::mpsc::Sender<Message>);

impl WatchHandle {
    pub fn rewatch(&self, folders: Vec<PathBuf>) {
        let _ = self.0.send(Message::Rewatch(folders));
    }
}

/// True for paths sync must never touch. Only the part *below* `root` is judged:
/// the watched folder itself may well sit under a dotted path such as
/// `~/.local/share/photos`, and that must not disqualify everything in it.
pub fn is_ignored(root: &Path, path: &Path) -> bool {
    let relative = path.strip_prefix(root).unwrap_or(path);
    for component in relative.components() {
        let name = component.as_os_str().to_string_lossy();
        if name == UPLOADED_DIR {
            return true;
        }
        if name.starts_with('.') && name.len() > 1 {
            return true;
        }
    }
    let name = path
        .file_name()
        .map(|value| value.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if name.is_empty() || name.starts_with("~$") {
        return true;
    }
    // A Google Takeout sidecar belongs to the photo next to it, not in Drive.
    if crate::takeout::is_sidecar(path) {
        return true;
    }
    IN_FLIGHT_SUFFIXES
        .iter()
        .any(|suffix| name.ends_with(suffix))
}

/// Starts the watcher thread and returns its control handle.
pub fn spawn(initial: Vec<PathBuf>, candidates: UnboundedSender<PathBuf>) -> WatchHandle {
    let (tx, rx) = std::sync::mpsc::channel::<Message>();
    let event_tx = tx.clone();

    std::thread::Builder::new()
        .name("gallery-watcher".into())
        .spawn(move || {
            let mut watcher = match notify::recommended_watcher(move |event| {
                let _ = event_tx.send(Message::Fs(event));
            }) {
                Ok(watcher) => watcher,
                Err(error) => {
                    eprintln!("could not start the folder watcher: {error}");
                    return;
                }
            };

            let mut watched: Vec<PathBuf> = Vec::new();
            rewatch(&mut watcher, &mut watched, initial);
            for folder in watched.clone() {
                scan(&folder, &candidates);
            }

            for message in rx {
                match message {
                    Message::Rewatch(folders) => {
                        rewatch(&mut watcher, &mut watched, folders);
                        for folder in watched.clone() {
                            scan(&folder, &candidates);
                        }
                    }
                    Message::Fs(Ok(event)) => {
                        if !matches!(event.kind, EventKind::Create(_) | EventKind::Modify(_)) {
                            continue;
                        }
                        for path in event.paths {
                            let Some(root) =
                                watched.iter().find(|root| path.starts_with(root)).cloned()
                            else {
                                continue;
                            };
                            if is_ignored(&root, &path) {
                                continue;
                            }
                            if path.is_dir() {
                                scan(&path, &candidates);
                            } else {
                                let _ = candidates.send(path);
                            }
                        }
                    }
                    Message::Fs(Err(error)) => eprintln!("watcher error: {error}"),
                }
            }
        })
        .expect("spawn watcher thread");

    WatchHandle(tx)
}

fn rewatch(
    watcher: &mut notify::RecommendedWatcher,
    watched: &mut Vec<PathBuf>,
    folders: Vec<PathBuf>,
) {
    for folder in watched.iter() {
        let _ = watcher.unwatch(folder);
    }
    watched.clear();
    for folder in folders {
        match watcher.watch(&folder, RecursiveMode::Recursive) {
            Ok(()) => watched.push(folder),
            Err(error) => eprintln!("cannot watch {}: {error}", folder.display()),
        }
    }
}

/// Walks a directory and offers every file as a candidate. Used at startup, when
/// the folder list changes, and whenever a new subdirectory appears. `root` is
/// the walk's own base, which is what `is_ignored` measures against.
fn scan(root: &Path, candidates: &UnboundedSender<PathBuf>) {
    for entry in WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| entry.depth() == 0 || !is_ignored(root, entry.path()))
        .filter_map(Result::ok)
    {
        if entry.file_type().is_file() {
            let _ = candidates.send(entry.into_path());
        }
    }
}
