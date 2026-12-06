<#
  Windows only. Copies everything the server needs on another machine onto an
  external disk: data\ (database + files) and .env (secrets). Nothing else is
  tied to this PC.

  Run it ONLY while the server is stopped — during operation gallery.sqlite-wal
  is inconsistent and a copy of the database can come out corrupted.

    .\scripts\migrate-to-usb.ps1
    .\scripts\migrate-to-usb.ps1 -Dest F:\gallery-migration
#>
param([string]$Dest = "E:\gallery-migration")

$ErrorActionPreference = "Stop"
$src = Split-Path -Parent $PSScriptRoot

# The server is deliberately NOT killed here - that is the user's call.
foreach ($port in 4000, 4002) {
  if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) {
    throw "Something is listening on port $port. Stop the server and the admin panel, then run again."
  }
}

$driveRoot = [System.IO.Path]::GetPathRoot($Dest)
if (-not (Test-Path $driveRoot)) { throw "Drive $driveRoot is not mounted." }
$fs = (Get-Volume -DriveLetter $driveRoot[0]).FileSystem
if ($fs -eq "FAT32") { throw "$driveRoot is FAT32 - files over 4 GB will not fit. You need exFAT or NTFS." }

New-Item -ItemType Directory -Force -Path $Dest | Out-Null

# /J = unbuffered I/O (faster for large files). /XD tmp_uploads skips unfinished
# uploads; /XF skips the native-ok marker so the new machine makes its own
# database backup on first start.
Write-Host "==> copying data\ to $Dest (this takes a while)"
$roboArgs = @(
  "/E", "/J", "/R:2", "/W:5", "/NP", "/NFL", "/NDL",
  "/XD", "tmp_uploads",
  "/XF", "gallery.sqlite.native-ok", "gallery.sqlite.bak-*"
)
robocopy "$src\data" "$Dest\data" @roboArgs
if ($LASTEXITCODE -ge 8) { throw "robocopy reported an error (code $LASTEXITCODE)." }

Write-Host "==> copying .env"
Copy-Item "$src\.env" "$Dest\.env" -Force

Write-Host "==> verifying the copy on the disk"
$originalRecoveryKeyPath = $env:FILE_ENCRYPTION_KEY_FILE
try {
    if (-not $originalRecoveryKeyPath -and (Test-Path "$src\data.omnio-file-key")) {
        $env:FILE_ENCRYPTION_KEY_FILE = "$src\data.omnio-file-key"
    }
    node "$PSScriptRoot\verify-data.js" "$Dest\data"
} finally {
    $env:FILE_ENCRYPTION_KEY_FILE = $originalRecoveryKeyPath
}
if ($LASTEXITCODE -ne 0) { throw "The copy is incomplete - do NOT unplug the disk, read the output above." }

@'
MOVING THE GALLERY SERVER TO ANOTHER MACHINE

On this disk:
  data\  - SQLite database + all files (originals, thumbnails, drive, albums)
  .env   - secrets. WITHOUT it every phone is logged out (JWT_SECRET) and the
           admin panel stops working (its fingerprint = sha256 of the password)

On the new machine:

1) git clone <repo> /srv/gallery && cd /srv/gallery
2) cp -r /run/media/<user>/<disk>/gallery-migration/data /srv/gallery/data
   cp    /run/media/<user>/<disk>/gallery-migration/.env /srv/gallery/.env
3) sudo chown -R $USER:$USER /srv/gallery/data    # NTFS carries no ownership
   chmod 600 /srv/gallery/.env
4) Install FFmpeg with the new machine's package manager.
   npm ci            # better-sqlite3 / sharp build for this platform
   npm run build:web
5) If you use Secure file encryption, restore the original recovery key from
   its separate backup. Then run node scripts/verify-data.js (must say "all OK").
6) Point the DNS record at the new machine, open ports 80 and 443
7) Caddy: copy deploy/Caddyfile and put your domain in it. Do NOT copy the
   certificates - Caddy issues fresh ones once the domain resolves here.
8) ./deploy/deploy.sh

Do NOT copy node_modules from Windows - those are Windows binaries.
The phones need no change: the server URL stays the same.
'@ | Set-Content -Path "$Dest\INSTRUCTIONS.txt" -Encoding ascii

Write-Host ""
Write-Host "==> done. On the disk: data\, .env, INSTRUCTIONS.txt" -ForegroundColor Green
