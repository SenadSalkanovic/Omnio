#!/usr/bin/env python3
"""Exercise a disposable host through its API, web app and administration panel."""
import hashlib
import html
import json
import os
from pathlib import Path
import struct
import subprocess
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen
import uuid
import zlib

API = os.environ.get("OBLAK_TEST_API", "http://127.0.0.1:44000")
ADMIN = os.environ.get("OBLAK_TEST_ADMIN", "http://127.0.0.1:44002")
STATE = Path(os.environ.get("OBLAK_TEST_STATE", "build/host-smoke.json"))


def request(path, *, method=None, body=None, raw=None, headers=None, status=200, base=API):
    headers = dict(headers or {})
    if body is not None:
        raw = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    try:
        response = urlopen(Request(base + path, data=raw, headers=headers, method=method), timeout=15)
    except HTTPError as error:
        response = error
    with response:
        payload = response.read()
        assert response.status == status, (path, response.status, payload[:200])
        if response.headers.get_content_type() == "application/json":
            return json.loads(payload)
        return payload


def media(name, mime, body, session):
    boundary = uuid.uuid4().hex
    payload = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\n'
               f'Content-Type: {mime}\r\n\r\n').encode() + body + f"\r\n--{boundary}--\r\n".encode()
    return request("/api/media", raw=payload, headers={
        **session, "Content-Type": f"multipart/form-data; boundary={boundary}"
    }, status=201)["item"]["id"]


def png():
    def chunk(name, body):
        return struct.pack(">I", len(body)) + name + body + struct.pack(">I", zlib.crc32(name + body))
    color = os.urandom(3)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 128, 128, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress((b"\0" + color * 128) * 128)) + chunk(b"IEND", b""))


def read_after_restart():
    state = json.loads(STATE.read_text())
    session = state["session"]
    for kind in ("photo", "video"):
        payload = request(f"/api/media/{state[kind]}/file", headers=session)
        assert hashlib.sha256(payload).hexdigest() == state[f"{kind}Checksum"], kind
    assert request(f"/api/drive/{state['file']}/file", headers=session) == state["data"].encode()
    print("Photo, video, Drive file and signed-in device survived restart.")


def exercise():
    marker = uuid.uuid4().hex
    name = html.escape(os.environ.get("OBLAK_TEST_APP_NAME", "Omnio")).replace("&#x27;", "&#39;")
    assert f"<title>{name}</title>".encode() in request("/")
    assert f"<title>{name} Admin</title>".encode() in request("/", base=ADMIN)
    assert request("/metrics", base=ADMIN)["rss"] > 0
    assert request("/api/me", status=403)
    token = request("/admin-api/auth/login", body={
        "username": os.getenv("OBLAK_TEST_ADMIN_USERNAME", "admin"),
        "password": os.environ["OBLAK_TEST_ADMIN_PASSWORD"],
    })["token"]
    admin = {"Authorization": f"Bearer {token}"}
    username = f"host-smoke-{marker[:8]}"
    mode = os.getenv("OBLAK_TEST_FILE_ENCRYPTION", "none")
    request("/admin-api/users", headers=admin, body={
        "username": username, "password": "Temporary123", "quotaBytes": 64 * 1024**2,
        "fileEncryption": mode, "recoverySaved": mode == "secure",
    }, status=201)
    device = {"X-Device-Id": marker}
    request("/api/device-requests", headers=device, body={"label": "Host smoke test"}, status=202)
    request(f"/admin-api/device-requests/{marker}/approve", headers=admin, body={}, status=201)
    user = request("/api/auth/login", headers=device, body={
        "username": username, "password": "Temporary123", "newPassword": "NewLibraryPassword123",
    })["token"]
    session = {**device, "Authorization": f"Bearer {user}"}

    photo_bytes = png()
    photo = media("host-smoke.png", "image/png", photo_bytes, session)
    assert request(f"/api/media/{photo}/file", headers=session) == photo_bytes
    assert request(f"/api/media/{photo}/thumb", headers=session)[8:12] == b"WEBP"
    album = request("/api/albums", headers=session, body={"name": "Host smoke album"}, status=201)["album"]["id"]
    request(f"/api/albums/{album}/import", headers=session, body={"mediaIds": [photo]})
    assert len(request(f"/api/albums/{album}", headers=session)["items"]) == 1

    with tempfile.TemporaryDirectory() as work:
        clip = Path(work) / "host.mkv"
        track = Path(work) / "sample.srt"
        track.write_text("1\n00:00:00,000 --> 00:00:01,000\nHost smoke subtitles\n\n")
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=128x96:rate=5",
                        "-i", track, "-c:v", "mpeg4", "-c:s", "srt", "-t", "2", clip], check=True)
        video_bytes = clip.read_bytes()
        video = media("host.mkv", "video/x-matroska", video_bytes, session)
    deadline = time.monotonic() + 40
    while True:
        try:
            preview = request(f"/api/media/{video}/preview", headers=session)
            break
        except AssertionError as error:
            if time.monotonic() > deadline or error.args[0][1] != 404:
                raise
            time.sleep(0.5)
    assert preview[4:8] == b"ftyp"
    assert request(f"/api/media/{video}/thumb", headers=session)[8:12] == b"WEBP"
    track = request(f"/api/media/{video}/subtitles", headers=session)["tracks"][0]["id"]
    assert b"Host smoke subtitles" in request(f"/api/media/{video}/subtitles/{track}.vtt", headers=session)

    folder = request("/api/drive/folders", headers=session, body={"name": "Host smoke folder"}, status=201)["item"]["id"]
    content = b"Host smoke Drive file"
    upload = request("/api/drive/uploads", headers=session, body={
        "parentId": folder, "originalName": "host-smoke.txt", "mimeType": "text/plain", "sizeBytes": len(content)
    }, status=201)["uploadId"]
    for offset, chunk in [(0, content[:5]), (5, content[5:])]:
        request(f"/api/drive/uploads/{upload}/chunk", method="PUT", raw=chunk,
                headers={**session, "Content-Type": "application/octet-stream", "X-Chunk-Offset": str(offset)})
    file = request(f"/api/drive/uploads/{upload}/complete", headers=session,
                   body={"checksum": hashlib.sha256(content).hexdigest()}, status=201)["item"]["id"]
    assert request(f"/api/drive/{file}/file", headers=session) == content
    STATE.parent.mkdir(parents=True, exist_ok=True)
    with os.fdopen(os.open(STATE, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600), "w") as stream:
        json.dump({
            "session": session, "username": username,
            "photo": photo, "photoChecksum": hashlib.sha256(photo_bytes).hexdigest(),
            "video": video, "videoChecksum": hashlib.sha256(video_bytes).hexdigest(),
            "folder": folder, "file": file, "data": content.decode(),
        }, stream)
    print("Administration, device approval, login, photo upload, shared album, video derivatives and subtitles, and Drive upload passed.")


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--after-restart", action="store_true")
    args = parser.parse_args()
    (read_after_restart if args.after_restart else exercise)()
