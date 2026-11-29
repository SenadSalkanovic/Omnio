//! The host's settings on disk.
//!
//! One file, `config.json`, in the OS config dir
//! (`~/.config/com.salkooblak.server` on Linux, `%APPDATA%\com.salkooblak.server`
//! on Windows), written atomically — temp file, then rename — so a crash
//! mid-write cannot leave a half-written admin password behind.

use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// The placeholder in `server/src/config.ts` that the server refuses to boot
/// with. Mirrored here so the pane can never hand it one.
pub const DEFAULT_JWT_SECRET: &str = "dev-gallery-secret-change-me";

/// What the server pane runs the cloud with. One field per variable in
/// `.env.example` — no new server settings were invented, and the server keeps
/// reading them from the environment exactly as it does today.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ServerConfig {
    pub admin_username: String,
    pub admin_password: String,
    pub jwt_secret: String,
    /// Where photos, videos and the database live. Empty means "next to the
    /// settings", which `server.rs` resolves before every start.
    pub data_root: String,
    pub api_host: String,
    pub api_port: u16,
    pub admin_port: u16,
    pub cors_origins: String,
    pub storage_root_allowlist: String,
    /// Start the server as soon as the app launches.
    pub auto_start: bool,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            admin_username: "admin".into(),
            admin_password: String::new(),
            jwt_secret: String::new(),
            data_root: String::new(),
            api_host: "127.0.0.1".into(),
            api_port: 4000,
            admin_port: 4002,
            cors_origins: String::new(),
            storage_root_allowlist: String::new(),
            auto_start: false,
        }
    }
}

pub struct Store {
    dir: PathBuf,
    pub config: ServerConfig,
}

impl Store {
    pub fn load(dir: PathBuf) -> Self {
        std::fs::create_dir_all(&dir).ok();
        // A corrupt or partial file must not stop the app from starting.
        let inherited = read_json(&dir.join("config.json")).or_else(|| inherited_config(&dir));
        let store = Self {
            dir,
            config: inherited.clone().unwrap_or_default(),
        };
        if inherited.is_some() {
            // Writing it out now is what makes the inheritance a one-off: the
            // next start reads this app's own file and never looks back.
            let _ = store.save();
        }
        store
    }

    pub fn save(&self) -> io::Result<()> {
        write_atomic(&self.dir.join("config.json"), &self.config)
    }
}

/// Settings from the combined desktop app this one was split out of. Its
/// config.json is still there with a `server` block in it, and starting fresh
/// instead would mint a new JWT secret — invalidating every token the running
/// cloud ever issued — and point the server at an empty data folder.
fn inherited_config(dir: &Path) -> Option<ServerConfig> {
    #[derive(Deserialize)]
    struct Combined {
        server: ServerConfig,
    }
    let previous = dir
        .parent()?
        .join("com.salkooblak.desktop")
        .join("config.json");
    read_json::<Combined>(&previous).map(|combined| combined.server)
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

/// The file holds the admin password and the signing secret, so keep it
/// owner-only.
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
    fn settings_survive_a_restart() {
        let dir = std::env::temp_dir().join(format!("salko-server-{}", uuid::Uuid::new_v4()));
        let mut store = Store::load(dir.clone());
        store.config.admin_password = "hunter2hunter2".into();
        store.save().expect("save");
        assert_eq!(
            Store::load(dir.clone()).config.admin_password,
            "hunter2hunter2"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_combined_apps_server_block_is_inherited_once() {
        let root = std::env::temp_dir().join(format!("salko-split-{}", uuid::Uuid::new_v4()));
        let old = root.join("com.salkooblak.desktop");
        std::fs::create_dir_all(&old).expect("mkdir");
        std::fs::write(
            old.join("config.json"),
            r#"{"token":"t","server":{"jwtSecret":"kept","dataRoot":"/srv/photos","apiPort":4100}}"#,
        )
        .expect("write");

        let store = Store::load(root.join("com.salkooblak.server"));
        assert_eq!(store.config.jwt_secret, "kept");
        assert_eq!(store.config.data_root, "/srv/photos");
        assert_eq!(store.config.api_port, 4100);
        // Untouched fields still come from Default, not from nowhere.
        assert_eq!(store.config.admin_username, "admin");

        // Inherited once: a later edit here must not be re-overwritten by the
        // old file on the next start.
        let mut store = Store::load(root.join("com.salkooblak.server"));
        store.config.jwt_secret = "rotated".into();
        store.save().expect("save");
        assert_eq!(
            Store::load(root.join("com.salkooblak.server"))
                .config
                .jwt_secret,
            "rotated"
        );
        std::fs::remove_dir_all(&root).ok();
    }
}
