//! Google Takeout sidecars.
//!
//! A Takeout export pairs every photo with a JSON sidecar that carries the real
//! capture time. The pixels often do not: a `FB_IMG_*.jpg` saved out of a chat
//! has no EXIF, and unzipping stamps every file with today's mtime — so without
//! the sidecar a 2020 export lands in the gallery as if it were shot today.
//!
//! Two jobs: recognise sidecars so they are not uploaded to Drive as junk, and
//! read `photoTakenTime` back out for the media file that owns them.
//!
//! Not every photo gets a sidecar — 194 of 4887 in the export this was written
//! against had none — so the file name is read as a last resort: chat and
//! screenshot exports stamp the capture time into it, which covered all but two
//! of those.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};

/// Media extensions as they appear *inside* a sidecar's name, which keeps the
/// original file name whole: `IMG_0001.jpg.supplemental-metadata.json`.
const MEDIA_MARKERS: &[&str] = &[
    ".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".heif", ".dng", ".cr2", ".nef", ".arw",
    ".tif", ".tiff", ".mp4", ".mov", ".m4v", ".3gp", ".avi", ".mkv", ".webm",
];

/// Takeout truncates the whole sidecar name to 51 characters, cutting into the
/// `.supplemental-metadata` part first. 46 is what is left of the media name in
/// the worst case, and the prefix the fallback lookup matches on.
const TRUNCATED_PREFIX: usize = 46;

/// True for a Takeout metadata JSON. Only files whose name still contains the
/// media file's extension count, so an ordinary `config.json` in a watched
/// folder keeps syncing to Drive.
pub fn is_sidecar(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(OsStr::to_str) else {
        return false;
    };
    let lower = name.to_lowercase();
    let Some(stem) = lower.strip_suffix(".json") else {
        return false;
    };
    MEDIA_MARKERS.iter().any(|marker| stem.contains(marker))
}

/// Remembers one directory's JSON listing, because the truncated-name fallback
/// would otherwise re-read a folder once per photo — and a Takeout year folder
/// holds thousands. The worker walks a folder at a time, so one entry is enough.
#[derive(Default)]
pub struct Sidecars {
    dir: PathBuf,
    jsons: Vec<String>,
}

impl Sidecars {
    /// Capture time in epoch milliseconds: what the sidecar says, or failing
    /// that what the file name admits.
    pub fn taken_at_ms(&mut self, media: &Path) -> Option<u64> {
        let name = media.file_name()?.to_str()?;
        self.from_sidecar(media, name)
            .or_else(|| date_from_name(name))
    }

    fn from_sidecar(&mut self, media: &Path, name: &str) -> Option<u64> {
        let dir = media.parent()?;

        for candidate in exact_candidates(name) {
            if let Some(ms) = read_taken_at(&dir.join(candidate)) {
                return Some(ms);
            }
        }

        // ponytail: a prefix match, so two files agreeing for 46 characters
        // would take each other's date. Compare full stems if that ever shows up.
        let prefix: String = name.chars().take(TRUNCATED_PREFIX).collect();
        self.refresh(dir);
        let hit = self
            .jsons
            .iter()
            .find(|json| json.starts_with(&prefix))?
            .clone();
        read_taken_at(&dir.join(hit))
    }

    fn refresh(&mut self, dir: &Path) {
        if self.dir == dir {
            return;
        }
        self.jsons = std::fs::read_dir(dir)
            .map(|entries| {
                entries
                    .filter_map(Result::ok)
                    .map(|entry| entry.file_name().to_string_lossy().to_string())
                    .filter(|name| name.to_lowercase().ends_with(".json"))
                    .collect()
            })
            .unwrap_or_default();
        self.dir = dir.to_path_buf();
    }
}

/// The sidecar names Takeout produces when nothing had to be truncated.
fn exact_candidates(name: &str) -> Vec<String> {
    let mut candidates = vec![
        format!("{name}.supplemental-metadata.json"),
        format!("{name}.json"),
    ];
    // A duplicate's counter moves behind the extension in the sidecar's name:
    // `IMG_0001(1).jpg` is described by `IMG_0001.jpg(1).json`.
    if let Some((stem, ext, index)) = numbered(name) {
        candidates.push(format!("{stem}.{ext}({index}).supplemental-metadata.json"));
        candidates.push(format!("{stem}.{ext}({index}).json"));
    }
    candidates
}

/// `IMG_0001(1).jpg` becomes `("IMG_0001", "jpg", "1")`.
fn numbered(name: &str) -> Option<(&str, &str, &str)> {
    let (base, ext) = name.rsplit_once('.')?;
    let base = base.strip_suffix(')')?;
    let (stem, index) = base.rsplit_once('(')?;
    if index.is_empty() || !index.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some((stem, ext, index))
}

/// Capture time recovered from the file name itself, for the photos Takeout
/// exported without a sidecar. Two shapes cover practically all of them:
/// `FB_IMG_1608562313522.jpg` (epoch milliseconds, what messengers write) and
/// `Screenshot_20230606_173322_Chrome.png` (civil date, then time).
///
/// ponytail: the civil form is local time read as UTC, so an evening photo can
/// land on the neighbouring day. Fixing it needs chrono's `clock` feature and a
/// guess at which zone the phone was in — not worth it for a fallback.
fn date_from_name(name: &str) -> Option<u64> {
    let runs: Vec<&str> = name
        .split(|character: char| !character.is_ascii_digit())
        .filter(|run| !run.is_empty())
        .collect();

    for (index, run) in runs.iter().enumerate() {
        // Checked before the epoch form: `20230606173322` is 14 digits and its
        // first 13 would read as a plausible timestamp in 2034.
        if run.len() >= 8 && run.starts_with("20") {
            let time = if run.len() >= 14 {
                &run[8..14]
            } else {
                runs.get(index + 1)
                    .filter(|next| next.len() >= 6)
                    .map(|next| &next[..6])
                    .unwrap_or("000000")
            };
            if let Some(ms) = civil_ms(&run[..8], time) {
                return Some(ms);
            }
        }
        if run.len() == 13 {
            if let Ok(ms) = run.parse::<i64>() {
                // 2001-09-09 to 2100: anything outside is not a capture time.
                if (1_000_000_000_000..=4_102_444_800_000).contains(&ms) {
                    return Some(ms as u64);
                }
            }
        }
    }
    None
}

/// `("20230606", "173322")` to epoch milliseconds, or `None` when the digits do
/// not spell a real instant.
fn civil_ms(date: &str, time: &str) -> Option<u64> {
    let number = |text: &str| text.parse::<u32>().ok();
    let day = chrono::NaiveDate::from_ymd_opt(
        number(&date[..4])? as i32,
        number(&date[4..6])?,
        number(&date[6..8])?,
    )?;
    let stamp = day
        .and_hms_opt(number(&time[..2])?, number(&time[2..4])?, number(&time[4..6])?)?
        .and_utc()
        .timestamp_millis();
    (stamp > 0).then_some(stamp as u64)
}

fn read_taken_at(path: &Path) -> Option<u64> {
    taken_at_from_json(&std::fs::read_to_string(path).ok()?)
}

/// `photoTakenTime.timestamp` is epoch seconds, quoted in every export seen so
/// far — but read a bare number too, since it costs one line.
fn taken_at_from_json(text: &str) -> Option<u64> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    let stamp = value.get("photoTakenTime")?.get("timestamp")?;
    let seconds = match stamp {
        serde_json::Value::String(text) => text.parse::<i64>().ok()?,
        other => other.as_i64()?,
    };
    // Zero is Takeout's "unknown", and the file's mtime is a better guess.
    if seconds <= 0 {
        return None;
    }
    Some(seconds as u64 * 1000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tells_sidecars_from_ordinary_json() {
        assert!(is_sidecar(Path::new(
            "/t/FB_IMG_1608562313522.jpg.supplemental-metadata.json"
        )));
        assert!(is_sidecar(Path::new("/t/IMG_0001.jpg.json")));
        assert!(is_sidecar(Path::new("/t/clip.MP4.supplemental-met.json")));
        assert!(!is_sidecar(Path::new("/t/config.json")));
        assert!(!is_sidecar(Path::new("/t/metadata.json")));
        assert!(!is_sidecar(Path::new("/t/FB_IMG_1608562313522.jpg")));
    }

    #[test]
    fn finds_the_counter_takeout_moved() {
        assert_eq!(
            exact_candidates("IMG_0001(1).jpg"),
            vec![
                "IMG_0001(1).jpg.supplemental-metadata.json",
                "IMG_0001(1).jpg.json",
                "IMG_0001.jpg(1).supplemental-metadata.json",
                "IMG_0001.jpg(1).json",
            ]
        );
        assert_eq!(numbered("IMG_0001.jpg"), None);
        assert_eq!(numbered("holiday(x).jpg"), None);
    }

    /// Real names out of the export: without these, 194 photos land on the day
    /// the zip was opened.
    #[test]
    fn recovers_the_date_from_the_file_name() {
        // 2020-12-21T16:11:53.522Z
        assert_eq!(
            date_from_name("FB_IMG_1608562313522.jpg"),
            Some(1_608_562_313_522)
        );
        // 2023-06-06T17:33:22Z
        assert_eq!(
            date_from_name("Screenshot_20230606_173322_Chrome.png"),
            Some(1_686_072_802_000)
        );
        assert_eq!(
            date_from_name("PXL_20230606_173322123.jpg"),
            Some(1_686_072_802_000)
        );
        // Date with no time reads as midnight, not as garbage.
        assert_eq!(date_from_name("IMG_20230606.jpg"), Some(1_686_009_600_000));
        // Neither shape: the caller keeps the file's mtime.
        assert_eq!(date_from_name("07b6828014c24a89158f209dbae9b535.jpg"), None);
        assert_eq!(
            date_from_name("Messenger_creation_722326F9-7730-42A0.jpeg"),
            None
        );
        // Not a real day, and an id that only looks like a timestamp.
        assert_eq!(date_from_name("20239931_120000.jpg"), None);
        assert_eq!(date_from_name("0000000000001.jpg"), None);
    }

    #[test]
    fn reads_the_capture_time() {
        let sidecar = r#"{
          "title": "FB_IMG_1608562313522.jpg",
          "creationTime": { "timestamp": "1735689600", "formatted": "1. 1. 2025" },
          "photoTakenTime": { "timestamp": "1608562313", "formatted": "21. 12. 2020" }
        }"#;
        assert_eq!(taken_at_from_json(sidecar), Some(1_608_562_313_000));
        assert_eq!(
            taken_at_from_json(r#"{"photoTakenTime":{"timestamp":1608562313}}"#),
            Some(1_608_562_313_000)
        );
        // Unknown or malformed: the caller keeps the file's mtime.
        assert_eq!(taken_at_from_json(r#"{"photoTakenTime":{"timestamp":"0"}}"#), None);
        assert_eq!(taken_at_from_json(r#"{"title":"x"}"#), None);
        assert_eq!(taken_at_from_json("not json"), None);
    }
}
