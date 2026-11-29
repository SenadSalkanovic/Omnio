//! HTTP client for the Gallery API.
//!
//! Nothing here is new protocol: it is the same call sequence the browser makes
//! in `web/public/js/gallery.js` (media) and `web/public/js/drive.js` (chunked
//! Drive uploads), including honouring a 409 `expectedOffset`. Every request
//! carries `X-Device-Id`; approved devices are exempt from the server's rate
//! limiter (`server/src/security.ts`), so a long upload run will not 429.

use std::collections::HashMap;
use std::io;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use reqwest::{Client, Method, RequestBuilder, Response, StatusCode};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

/// Read size for hashing and for feeding the multipart body.
const STREAM_CHUNK: usize = 256 * 1024;

pub type ProgressFn = Arc<dyn Fn(u64) + Send + Sync>;

#[derive(Debug, Clone)]
pub enum ApiError {
    /// 401 — token rejected. The user has to sign in again; retrying is futile.
    Unauthorized(String),
    /// 403 — the device is not (or no longer) approved in the admin panel.
    DeviceBlocked(String),
    /// 413 — out of quota. Nothing uploads until space is freed.
    QuotaFull(String),
    /// The temporary password was valid, but cannot mint a normal session.
    PasswordChangeRequired(String),
    /// The Drive parent folder vanished; the folder cache is stale.
    MissingParent(String),
    /// Any other 4xx: this file will never succeed (415 non-media, bad name, …).
    Rejected(String),
    /// Network trouble, 5xx or 429 — worth retrying.
    Transient(String),
}

impl ApiError {
    pub fn is_retryable(&self) -> bool {
        matches!(self, ApiError::Transient(_))
    }

    /// True when the whole queue should stop, not just this file.
    pub fn blocks_queue(&self) -> bool {
        matches!(
            self,
            ApiError::Unauthorized(_) | ApiError::DeviceBlocked(_) | ApiError::QuotaFull(_)
        )
    }

    pub fn message(&self) -> &str {
        match self {
            ApiError::Unauthorized(message)
            | ApiError::DeviceBlocked(message)
            | ApiError::QuotaFull(message)
            | ApiError::PasswordChangeRequired(message)
            | ApiError::MissingParent(message)
            | ApiError::Rejected(message)
            | ApiError::Transient(message) => message,
        }
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.message())
    }
}

impl From<reqwest::Error> for ApiError {
    fn from(error: reqwest::Error) -> Self {
        // Connection refused, DNS failure, TLS handshake, dropped socket: all
        // conditions that a retry can plausibly clear.
        ApiError::Transient(error.to_string())
    }
}

impl From<io::Error> for ApiError {
    fn from(error: io::Error) -> Self {
        ApiError::Rejected(format!("Could not read the file: {error}"))
    }
}

pub struct Api {
    http: Client,
    base: String,
    token: String,
}

pub struct MediaUpload<'a> {
    pub path: &'a Path,
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub checksum: String,
    /// File mtime as ISO-8601; the server stores it as `takenAt` so the item
    /// lands in the right place on the timeline instead of at "now".
    pub taken_at: String,
    pub on_progress: ProgressFn,
}

pub struct DriveUpload<'a> {
    pub path: &'a Path,
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub checksum: String,
    pub parent_id: Option<String>,
    pub on_progress: ProgressFn,
}

impl Api {
    pub fn new(server_url: &str, device_id: &str, token: &str) -> Result<Self, ApiError> {
        let base = server_url.trim().trim_end_matches('/').to_string();
        if base.is_empty() {
            return Err(ApiError::Rejected("No server address configured.".into()));
        }
        let mut headers = HeaderMap::new();
        headers.insert(
            "X-Device-Id",
            HeaderValue::from_str(device_id)
                .map_err(|_| ApiError::Rejected("Invalid device id.".into()))?,
        );
        let http = Client::builder()
            .default_headers(headers)
            .user_agent("OblakNestDesktop/0.1")
            // No overall timeout: a multi-gigabyte video may legitimately take
            // hours. Only the connect phase is bounded.
            .connect_timeout(Duration::from_secs(20))
            .build()?;
        Ok(Self {
            http,
            base,
            token: token.to_string(),
        })
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.base, path)
    }

    fn request(&self, method: Method, path: &str) -> RequestBuilder {
        let builder = self.http.request(method, self.url(path));
        if self.token.is_empty() {
            builder
        } else {
            builder.header(AUTHORIZATION, format!("Bearer {}", self.token))
        }
    }

    /* ---------- device enrolment + sign in ---------- */

    /// `approved`, `pending` or `unknown`. Exempt from the device gate, so this
    /// works before approval — it is how the pane knows what to show.
    pub async fn device_status(&self) -> Result<String, ApiError> {
        let response = self
            .request(Method::GET, "/api/device-requests/status")
            .send()
            .await?;
        let body = interpret(response).await?;
        Ok(body
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string())
    }

    pub async fn request_device(&self, username: &str) -> Result<String, ApiError> {
        let label = if username.is_empty() {
            "Desktop".to_string()
        } else {
            format!("Desktop - {username}")
        };
        let response = self
            .request(Method::POST, "/api/device-requests")
            .json(&json!({
                "label": label,
                "deviceName": "OblakNest desktop",
                "platform": format!("{} {}", std::env::consts::OS, std::env::consts::ARCH),
                "userAgent": "OblakNestDesktop/0.1",
                "locale": std::env::var("LANG").unwrap_or_default(),
            }))
            .send()
            .await?;
        let body = interpret(response).await?;
        Ok(body
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("pending")
            .to_string())
    }

    /// Returns the bearer token. Callers persist it — the server issues 3650d
    /// tokens (`server/src/config.ts:jwtExpiresIn`), so sync survives restarts
    /// without keeping the password around.
    pub async fn login(
        &self,
        username: &str,
        password: &str,
        new_password: &str,
    ) -> Result<String, ApiError> {
        let response = self
            .request(Method::POST, "/api/auth/login")
            .json(
                &json!({ "username": username, "password": password, "newPassword": new_password }),
            )
            .send()
            .await?;
        let body = interpret(response).await?;
        body.get("token")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| ApiError::Rejected("Server did not return a token.".into()))
    }

    /* ---------- gallery uploads (photos + videos) ---------- */

    /// One multipart POST, streamed straight off disk so a 4K video never sits
    /// in memory. The server classifies the file itself and files it under
    /// Photos or Videos; there is no chunked media endpoint, so a failure here
    /// means starting this file over.
    pub async fn upload_media(&self, upload: MediaUpload<'_>) -> Result<String, ApiError> {
        let body = streamed_file(upload.path, upload.on_progress.clone()).await?;
        let part = reqwest::multipart::Part::stream_with_length(body, upload.size)
            .file_name(upload.name.clone())
            .mime_str(&upload.mime)
            .map_err(|_| ApiError::Rejected(format!("Unusable MIME type: {}", upload.mime)))?;
        // Text fields first, file last — the shape multer expects. No mediaType
        // field: the server classifies the file itself and never reads one.
        let form = reqwest::multipart::Form::new()
            .text("takenAt", upload.taken_at.clone())
            .text("checksum", upload.checksum.clone())
            .part("file", part);

        let response = self
            .request(Method::POST, "/api/media")
            .multipart(form)
            .send()
            .await?;
        let body = interpret(response).await?;
        Ok(body
            .get("item")
            .and_then(|item| item.get("id"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string())
    }

    /* ---------- Drive uploads (everything else) ---------- */

    /// Resolves `segments` to a Drive folder id, creating folders as needed, and
    /// remembers the answer in `cache` (keyed by joined path). Returns `None`
    /// for an empty chain, meaning "Drive root".
    pub async fn ensure_folder_chain(
        &self,
        cache: &mut HashMap<String, String>,
        segments: &[String],
    ) -> Result<Option<String>, ApiError> {
        let mut parent: Option<String> = None;
        let mut walked: Vec<String> = Vec::new();
        for segment in segments {
            walked.push(segment.clone());
            let cache_key = walked.join("/");
            if let Some(known) = cache.get(&cache_key) {
                parent = Some(known.clone());
                continue;
            }
            let id = self
                .find_or_create_folder(segment, parent.as_deref())
                .await?;
            cache.insert(cache_key, id.clone());
            parent = Some(id);
        }
        Ok(parent)
    }

    async fn find_or_create_folder(
        &self,
        name: &str,
        parent_id: Option<&str>,
    ) -> Result<String, ApiError> {
        let path = match parent_id {
            Some(id) => format!("/api/drive?parentId={id}"),
            None => "/api/drive".to_string(),
        };
        let listing = interpret(self.request(Method::GET, &path).send().await?).await?;
        let existing = listing
            .get("items")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .find(|item| {
                item.get("isFolder")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                    && item
                        .get("originalName")
                        .and_then(Value::as_str)
                        .is_some_and(|existing| existing.eq_ignore_ascii_case(name))
            })
            .and_then(|item| item.get("id"))
            .and_then(Value::as_str)
            .map(str::to_string);
        if let Some(id) = existing {
            return Ok(id);
        }

        let created = interpret(
            self.request(Method::POST, "/api/drive/folders")
                .json(&json!({ "name": name, "parentId": parent_id }))
                .send()
                .await?,
        )
        .await?;
        created
            .get("item")
            .and_then(|item| item.get("id"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| ApiError::Rejected("Server did not return the new folder.".into()))
    }

    pub async fn drive_file_exists(&self, id: &str) -> Result<bool, ApiError> {
        let response = self
            .request(Method::HEAD, &format!("/api/drive/{id}/file"))
            .send()
            .await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(false);
        }
        interpret(response).await?;
        Ok(true)
    }

    /// Session → chunks → complete, the same three steps as the web client.
    /// Chunk size comes from the server so its limits stay authoritative.
    pub async fn upload_drive(&self, upload: DriveUpload<'_>) -> Result<String, ApiError> {
        // A deleted parent folder comes back as 404, which `interpret` already
        // turns into MissingParent so the caller can drop its folder cache.
        let session = interpret(
            self.request(Method::POST, "/api/drive/uploads")
                .json(&json!({
                    "originalName": upload.name,
                    "mimeType": upload.mime,
                    "sizeBytes": upload.size,
                    "parentId": upload.parent_id,
                }))
                .send()
                .await?,
        )
        .await?;

        let upload_id = session
            .get("uploadId")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::Rejected("Server did not open an upload session.".into()))?
            .to_string();
        let chunk_size = session
            .get("chunkSize")
            .and_then(Value::as_u64)
            .unwrap_or(8 * 1024 * 1024)
            .max(64 * 1024) as usize;

        // Any failure past this point leaves a half-written session on the
        // server; abandon it so it does not sit against the user's session cap.
        if let Err(error) = self.push_chunks(&upload_id, &upload, chunk_size).await {
            self.abort_drive_upload(&upload_id).await;
            return Err(error);
        }

        let completed = match interpret(
            self.request(
                Method::POST,
                &format!("/api/drive/uploads/{upload_id}/complete"),
            )
            .json(&json!({ "checksum": upload.checksum }))
            .send()
            .await?,
        )
        .await
        {
            Ok(body) => body,
            Err(error) => {
                self.abort_drive_upload(&upload_id).await;
                return Err(error);
            }
        };
        Ok(completed
            .get("item")
            .and_then(|item| item.get("id"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string())
    }

    async fn push_chunks(
        &self,
        upload_id: &str,
        upload: &DriveUpload<'_>,
        chunk_size: usize,
    ) -> Result<(), ApiError> {
        let mut file = tokio::fs::File::open(upload.path).await?;
        let mut offset: u64 = 0;
        let mut buffer = vec![0u8; chunk_size];
        while offset < upload.size {
            let wanted = std::cmp::min(chunk_size as u64, upload.size - offset) as usize;
            // Seek every time because a 409 can move `offset` forwards. A short
            // read means the file shrank mid-upload, which read_exact reports as
            // UnexpectedEof and `?` turns into a plain "could not read" failure.
            file.seek(io::SeekFrom::Start(offset)).await?;
            file.read_exact(&mut buffer[..wanted]).await?;

            let response = self
                .request(
                    Method::PUT,
                    &format!("/api/drive/uploads/{upload_id}/chunk"),
                )
                .header(CONTENT_TYPE, "application/octet-stream")
                .header("X-Chunk-Offset", offset.to_string())
                .body(buffer[..wanted].to_vec())
                .send()
                .await?;

            // The server knows better than we do where the file is up to: a
            // retried chunk it already stored answers 409 with the real offset.
            if response.status() == StatusCode::CONFLICT {
                let body = response.json::<Value>().await.unwrap_or(Value::Null);
                let expected = body.get("expectedOffset").and_then(Value::as_u64);
                match expected {
                    Some(next) if next > offset && next <= upload.size => {
                        offset = next;
                        (upload.on_progress)(offset);
                        continue;
                    }
                    _ => {
                        return Err(ApiError::Rejected(
                            body.get("error")
                                .and_then(Value::as_str)
                                .unwrap_or("Chunk offset rejected.")
                                .to_string(),
                        ))
                    }
                }
            }

            let body = interpret(response).await?;
            let uploaded = body
                .get("uploadedBytes")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            offset = std::cmp::max(offset + wanted as u64, uploaded);
            (upload.on_progress)(offset);
        }
        Ok(())
    }

    async fn abort_drive_upload(&self, upload_id: &str) {
        // Best effort: the server expires stale sessions on its own.
        let _ = self
            .request(Method::DELETE, &format!("/api/drive/uploads/{upload_id}"))
            .send()
            .await;
    }
}

/* ---------- helpers ---------- */

async fn interpret(response: Response) -> Result<Value, ApiError> {
    let status = response.status();
    let body = response.json::<Value>().await.unwrap_or(Value::Null);
    if status.is_success() {
        return Ok(body);
    }
    let message = body
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or("The server rejected the request.")
        .to_string();
    if body.get("passwordChangeRequired").and_then(Value::as_bool) == Some(true) {
        return Err(ApiError::PasswordChangeRequired(message));
    }
    Err(match status.as_u16() {
        401 => ApiError::Unauthorized(message),
        403 => ApiError::DeviceBlocked(message),
        404 => ApiError::MissingParent(message),
        413 => ApiError::QuotaFull(message),
        429 => ApiError::Transient(message),
        code if code >= 500 => ApiError::Transient(message),
        _ => ApiError::Rejected(message),
    })
}

/// A `reqwest::Body` that pulls the file off disk in `STREAM_CHUNK` pieces and
/// reports how many bytes have gone out, so the pane can show real progress.
async fn streamed_file(path: &Path, on_progress: ProgressFn) -> Result<reqwest::Body, ApiError> {
    let file = tokio::fs::File::open(path).await?;
    let stream = futures_util::stream::try_unfold((file, 0u64), move |(mut file, sent)| {
        let on_progress = on_progress.clone();
        async move {
            let mut buffer = vec![0u8; STREAM_CHUNK];
            let read = file.read(&mut buffer).await?;
            if read == 0 {
                return Ok::<_, io::Error>(None);
            }
            buffer.truncate(read);
            let sent = sent + read as u64;
            on_progress(sent);
            Ok(Some((buffer, (file, sent))))
        }
    });
    Ok(reqwest::Body::wrap_stream(stream))
}

pub async fn hash_file(path: &Path) -> io::Result<String> {
    let mut file = tokio::fs::File::open(path).await?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; STREAM_CHUNK];
    loop {
        let read = file.read(&mut buffer).await?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex::encode(hasher.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    #[tokio::test]
    async fn ledger_requires_an_existing_remote_file() {
        for (status, expected) in [
            (200, Some(true)),
            (404, Some(false)),
            (401, None),
            (500, None),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let server = std::thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                let mut buffer = [0; 4096];
                let count = socket.read(&mut buffer).unwrap();
                let request = std::str::from_utf8(&buffer[..count]).unwrap();
                assert!(request.starts_with("HEAD /api/drive/remote-id/file HTTP/1.1"));
                write!(
                    socket,
                    "HTTP/1.1 {status} Test\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                )
                .unwrap();
            });
            let result = Api::new(&url, "test-device", "token")
                .unwrap()
                .drive_file_exists("remote-id")
                .await;
            match expected {
                Some(exists) => assert_eq!(result.unwrap(), exists),
                None => assert!(
                    result.is_err(),
                    "auth and server failures must not confirm a ledger entry"
                ),
            }
            server.join().unwrap();
        }
    }
}
