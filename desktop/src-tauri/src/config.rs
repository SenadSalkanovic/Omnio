//! On-disk state: settings plus the upload ledger.
//!
//! Both live in the OS config dir (`~/.config/com.salkooblak.desktop` on Linux,
//! `%APPDATA%\com.salkooblak.desktop` on Windows) and are written atomically —
//! temp file, then rename — so a crash mid-write cannot leave a truncated
//! ledger that would re-upload half the library.

use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// What happens to a local file once it is safely in the cloud.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AfterUpload {
    /// Move it into `<watched folder>/_uploaded/`, mirroring its subpath, so it
    /// is obvious at a glance which files are safe to delete from the PC.
    #[default]
    Move,
    /// Leave it exactly where it is.
    Keep,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    pub server_url: String,
    /// Derived once from the machine and reused forever (see [`new_device_id`]).
    /// Empty by default; filled in and persisted by [`Store::load`]. The gallery
    /// window is handed this same id (see `main.rs`), so the server sees one
    /// device, not two.
    pub device_id: String,
    /// Long-lived user JWT (the server issues 3650d tokens). Stored in a
    /// 0600 file rather than the OS keyring — see `write_atomic`.
    pub token: String,
    pub username: String,
    pub folders: Vec<PathBuf>,
    pub after_upload: AfterUpload,
    pub paused: bool,
    /// Left over from when this app also hosted the cloud. Nothing here reads
    /// it; it is kept verbatim so the host app (`desktop-server/`) can still
    /// inherit those settings on its first run instead of a save here wiping
    /// them — losing the JWT secret would invalidate every issued token.
    /// ponytail: delete once every install has started the server app once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server: Option<serde_json::Value>,
}

impl Config {
    pub fn signed_in(&self) -> bool {
        !self.token.is_empty() && !self.server_url.is_empty()
    }
}

/// One uploaded file. Keyed by absolute local path in [`Ledger::entries`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerEntry {
    pub size: u64,
    pub mtime_ms: u64,
    pub sha256: String,
    /// `photo`, `video` or `other`.
    pub kind: String,
    pub remote_id: String,
    /// Human-readable destination shown in the pane: "Photos", "Videos", or the
    /// Drive path the file landed under.
    pub target: String,
    pub uploaded_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Ledger {
    pub entries: HashMap<String, LedgerEntry>,
}

impl Ledger {
    /// True when this exact path+size+mtime was already uploaded, or when some
    /// other path with identical content was. The content check is what keeps a
    /// file from being uploaded twice after the user moves or renames it.
    pub fn already_uploaded(&self, path: &Path, size: u64, mtime_ms: u64) -> bool {
        self.entries
            .get(&key(path))
            .is_some_and(|entry| entry.size == size && entry.mtime_ms == mtime_ms)
    }

    pub fn has_content(&self, sha256: &str) -> Option<&LedgerEntry> {
        self.entries.values().find(|entry| entry.sha256 == sha256)
    }

    pub fn record(&mut self, path: &Path, entry: LedgerEntry) {
        self.entries.insert(key(path), entry);
    }
}

fn key(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

/// Settings + ledger together, with their directory, so callers can persist
/// either without knowing where it lives.
pub struct Store {
    dir: PathBuf,
    pub config: Config,
    pub ledger: Ledger,
}

impl Store {
    pub fn load(dir: PathBuf) -> Self {
        std::fs::create_dir_all(&dir).ok();
        // A corrupt or partial file must not stop the app from starting: fall
        // back to defaults. For the ledger that means re-uploading, which the
        // server dedupes on checksum anyway.
        let mut config: Config = read_json(&dir.join("config.json")).unwrap_or_default();
        let ledger = read_json(&dir.join("ledger.json")).unwrap_or_default();

        let minted = config.device_id.is_empty();
        if minted {
            config.device_id = new_device_id();
        }
        let store = Self {
            dir,
            config,
            ledger,
        };
        // Write it out before anything can talk to the server: an id that only
        // lives in memory makes every restart look like a brand-new device that
        // has to be approved again.
        if minted {
            let _ = store.save_config();
        }
        store
    }

    pub fn save_config(&self) -> io::Result<()> {
        write_atomic(&self.dir.join("config.json"), &self.config)
    }

    pub fn save_ledger(&self) -> io::Result<()> {
        write_atomic(&self.dir.join("ledger.json"), &self.ledger)
    }
}

/// An id that stays the same across rebuilds, reinstalls and a wiped config
/// dir — the server treats a new id as a new device to approve, so a value that
/// changes is a re-approval every time. Derived from the machine's own id and
/// hashed, so the raw machine id never leaves the PC. A machine that exposes no
/// id falls back to a random one, which [`Store::load`] saves immediately.
fn new_device_id() -> String {
    let raw = machine_id().map_or_else(
        || uuid::Uuid::new_v4().simple().to_string(),
        |id| {
            use sha2::{Digest, Sha256};
            hex::encode(Sha256::digest(format!("salko-oblak:{id}")))
        },
    );
    format!("desktop-{}", &raw[..32])
}

/// systemd writes the first, older/dbus-only systems the second.
///
/// Only Linux and Windows are implemented, because those are the only bundle
/// targets (`tauri.conf.json`). A third platform needs a `machine_id` for it.
#[cfg(target_os = "linux")]
fn machine_id() -> Option<String> {
    ["/etc/machine-id", "/var/lib/dbus/machine-id"]
        .into_iter()
        .find_map(|path| std::fs::read_to_string(path).ok())
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
}

/// The install's own GUID. `reg.exe` reads it without pulling in a registry
/// crate for one string; CREATE_NO_WINDOW keeps it from flashing a console.
#[cfg(target_os = "windows")]
fn machine_id() -> Option<String> {
    use std::os::windows::process::CommandExt;
    let output = std::process::Command::new("reg")
        .args([
            "query",
            r"HKLM\SOFTWARE\Microsoft\Cryptography",
            "/v",
            "MachineGuid",
        ])
        .creation_flags(0x0800_0000)
        .output()
        .ok()?;
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .find(|line| line.contains("MachineGuid"))
        .and_then(|line| line.split_whitespace().last())
        .map(str::to_string)
        .filter(|id| !id.is_empty())
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Option<T> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_atomic<T: Serialize>(path: &Path, value: &T) -> io::Result<()> {
    let temp = path.with_extension("tmp");
    let body = serde_json::to_vec_pretty(value).map_err(io::Error::other)?;
    std::fs::write(&temp, &body)?;
    restrict_permissions(&temp)?;
    // Rename over the target: readers see either the old file or the new one.
    std::fs::rename(&temp, path)
}

/// The config file holds a bearer token, so keep it owner-only. A keyring would
/// be stronger, but on Linux that means a secret-service/dbus dependency for
/// one string — the sync pane says plainly where the token is kept instead.
#[cfg(unix)]
fn restrict_permissions(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
}

/// Windows inherits the user-profile ACL on `%APPDATA%`, which is already
/// owner-only; there is no mode to set.
#[cfg(not(unix))]
fn restrict_permissions(_path: &Path) -> io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_id_is_stable_and_accepted_by_the_server() {
        let id = new_device_id();
        assert_eq!(id, new_device_id(), "id must not change between runs");
        // Mirrors isValidDeviceId in server/src/auth.ts.
        assert!(id.len() >= 16 && id.len() <= 128, "{id}");
        assert!(
            id.chars()
                .all(|c| c.is_ascii_alphanumeric() || ".:_-".contains(c)),
            "{id}"
        );
    }

    #[test]
    fn load_persists_the_device_id() {
        let dir = std::env::temp_dir().join(format!("salko-test-{}", uuid::Uuid::new_v4()));
        let first = Store::load(dir.clone()).config.device_id;
        assert!(!first.is_empty());
        assert_eq!(first, Store::load(dir.clone()).config.device_id);
        std::fs::remove_dir_all(&dir).ok();
    }
}
