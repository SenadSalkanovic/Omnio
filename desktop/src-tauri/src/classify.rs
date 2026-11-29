//! Decides which section of the cloud a file belongs to.
//!
//! This is a deliberate port of `classifyMedia` in `server/src/mediaIngest.ts`
//! (the same extension sets, the same precedence: video wins over image). The
//! server has the final say — `POST /api/media` answers 415 for anything it
//! does not consider media — so this copy exists only to route a file to the
//! right endpoint without a round trip. `web/public/js/gallery.js:64` keeps a
//! third copy for the browser; if you change one, change all three.

use std::path::Path;

/// Extensions browsers and OSes report with an empty or generic MIME type.
const RAW_IMAGE_EXTENSIONS: &[&str] = &[
    "dng", "cr2", "cr3", "nef", "nrw", "arw", "srf", "sr2", "orf", "rw2", "raf", "pef", "srw",
    "raw", "heic", "heif", "avif", "tif", "tiff", "bmp", "jxl",
];

const VIDEO_EXTENSIONS: &[&str] = &[
    "mp4", "mov", "m4v", "mkv", "webm", "avi", "3gp", "3g2", "wmv", "mts", "m2ts", "ts", "mpg",
    "mpeg", "flv",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Photo,
    Video,
    /// Everything else: goes to Drive rather than the gallery.
    Other,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Photo => "photo",
            Kind::Video => "video",
            Kind::Other => "other",
        }
    }

    pub fn is_media(self) -> bool {
        matches!(self, Kind::Photo | Kind::Video)
    }
}

/// Lowercased extension, or empty when it is missing or implausible. Mirrors
/// `fileExtension` on the server, including the `[a-z0-9]{1,8}` guard.
pub fn file_extension(path: &Path) -> String {
    let ext = path
        .extension()
        .map(|value| value.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let plausible = !ext.is_empty()
        && ext.len() <= 8
        && ext
            .chars()
            .all(|character| character.is_ascii_alphanumeric());
    if plausible {
        ext
    } else {
        String::new()
    }
}

pub fn mime_type(path: &Path) -> String {
    mime_guess::from_path(path)
        .first_raw()
        .unwrap_or("application/octet-stream")
        .to_string()
}

pub fn classify(path: &Path) -> (Kind, String) {
    let mime = mime_type(path);
    let ext = file_extension(path);
    let kind = if mime.starts_with("video/") || VIDEO_EXTENSIONS.contains(&ext.as_str()) {
        Kind::Video
    } else if mime.starts_with("image/") || RAW_IMAGE_EXTENSIONS.contains(&ext.as_str()) {
        Kind::Photo
    } else {
        Kind::Other
    };
    (kind, mime)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn routes_by_extension() {
        let cases = [
            ("holiday.JPG", Kind::Photo),
            ("clip.mp4", Kind::Video),
            ("clip.MKV", Kind::Video),
            ("raw.dng", Kind::Photo),
            ("phone.heic", Kind::Photo),
            ("invoice.pdf", Kind::Other),
            ("archive.zip", Kind::Other),
            ("no-extension", Kind::Other),
        ];
        for (name, expected) in cases {
            let (kind, _) = classify(&PathBuf::from(name));
            assert_eq!(kind, expected, "{name}");
        }
    }

    #[test]
    fn rejects_implausible_extensions() {
        assert_eq!(file_extension(&PathBuf::from("backup.tar.gz~")), "");
        assert_eq!(file_extension(&PathBuf::from("photo.jpeg")), "jpeg");
    }
}
