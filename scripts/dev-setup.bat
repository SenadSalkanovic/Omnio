@echo off
rem First-time setup on Windows. Assumes the machine has nothing: it installs
rem whatever is missing (via winget) instead of telling you to go and get it.
rem
rem   Double-click it, or: scripts\dev-setup.bat
rem
rem The window never closes on its own — every exit goes through a pause, so a
rem failure is readable instead of a flash of black. Safe to re-run: each step
rem checks first, and re-running is the normal fix after a reboot.
setlocal
cd /d "%~dp0.."
set "REPO=%CD%"
set "RESTART="

echo(
echo   ============================================
echo     OblakNest - first-time setup
echo   ============================================
echo(
echo   Missing pieces get installed automatically. Windows will ask for
echo   permission a few times - say yes. This takes 10-20 minutes on a bare
echo   machine, most of it the Visual Studio C++ tools.
echo(

rem --- winget: the one thing that cannot be bootstrapped from here -----------
where winget >nul 2>nul
if errorlevel 1 (
  echo   MISSING: winget, which everything below is installed with.
  echo(
  echo   It ships with Windows 11 and current Windows 10. If it is not there,
  echo   install "App Installer" from the Microsoft Store and run this again:
  echo     https://apps.microsoft.com/detail/9nblggh4nns1
  goto :die
)
set "WG=winget install -e --accept-source-agreements --accept-package-agreements --id"

rem --- Node -----------------------------------------------------------------
echo(
echo   --- Node ---
where node >nul 2>nul
if errorlevel 1 (
  echo   installing...
  %WG% OpenJS.NodeJS.LTS
  rem winget's own install location; the current shell's PATH is stale until a
  rem new terminal, so point at it directly for the rest of this run.
  set "PATH=%PATH%;%ProgramFiles%\nodejs"
  set "RESTART=1"
) else (
  for /f "delims=" %%v in ('node -v') do echo   ok - Node %%v
)

rem --- Rust -----------------------------------------------------------------
echo(
echo   --- Rust ---
where cargo >nul 2>nul
if errorlevel 1 (
  echo   installing...
  %WG% Rustlang.Rustup
  set "PATH=%PATH%;%USERPROFILE%\.cargo\bin"
  set "RESTART=1"
) else (
  for /f "delims=" %%v in ('rustc --version') do echo   ok - %%v
)

rem --- Visual Studio C++ build tools ---------------------------------------
rem The MSVC linker. Rust's Windows toolchain links through it, and npm needs
rem it whenever a native package has no prebuilt binary. vswhere is the
rem supported way to ask whether the C++ workload is really there — the
rem installer being present says nothing about which workloads it added.
echo(
echo   --- Visual Studio C++ build tools ---
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
set "VCTOOLS="
if exist "%VSWHERE%" (
  for /f "usebackq delims=" %%p in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2^>nul`) do set "VCTOOLS=%%p"
)
if defined VCTOOLS (
  echo   ok - installed
) else (
  echo   installing... this is the slow one, several GB.
  %WG% Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
  set "RESTART=1"
)

rem --- WebView2 -------------------------------------------------------------
rem The renderer both desktop apps draw into. Windows 11 has it; Windows 10 may
rem not. Checked in all three places it can be registered, matching what the
rem NSIS installer itself looks at.
echo(
echo   --- WebView2 runtime ---
set "WV2GUID={F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
set "WV2="
reg query "HKLM\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\%WV2GUID%" /v pv >nul 2>nul && set "WV2=1"
reg query "HKLM\SOFTWARE\Microsoft\EdgeUpdate\Clients\%WV2GUID%" /v pv >nul 2>nul && set "WV2=1"
reg query "HKCU\SOFTWARE\Microsoft\EdgeUpdate\Clients\%WV2GUID%" /v pv >nul 2>nul && set "WV2=1"
if defined WV2 (
  echo   ok - installed
) else (
  echo   installing...
  %WG% Microsoft.EdgeWebView2Runtime
)

rem --- did the fresh installs actually become usable? -----------------------
rem A brand-new install often needs a new terminal before its PATH is visible.
rem Stopping here with a clear instruction beats npm failing with something
rem cryptic three minutes later.
where node >nul 2>nul || goto :needRestart
where npm  >nul 2>nul || goto :needRestart
where cargo >nul 2>nul || goto :needRestart

rem --- FFmpeg ---------------------------------------------------------------
echo(
echo   --- FFmpeg ---
where ffmpeg >nul 2>nul
if errorlevel 1 (
  echo   installing...
  %WG% Gyan.FFmpeg
  set "RESTART=1"
) else (
  for /f "delims=" %%v in ('ffmpeg -version ^| findstr /b /c:"ffmpeg version"') do echo   ok - %%v
)

rem --- the project itself ---------------------------------------------------
echo(
echo   --- Dependencies ---
call npm ci || goto :die
pushd desktop && call npm install || (popd & goto :die)
popd
pushd desktop-server && call npm install || (popd & goto :die)
popd

echo(
echo   --- Configuration ---
if exist .env (
  echo   .env already exists - left alone.
) else (
  copy /y .env.example .env >nul
  echo   Created .env from .env.example. Edit JWT_SECRET and ADMIN_PASSWORD
  echo   before running with NODE_ENV=production.
)

echo(
echo   --- Web app ---
call npm run build:web || goto :die

echo(
echo   --- Checks ---
call npm run check:server || goto :die
call npm run check:quota || goto :die

echo(
echo   ============================================
echo     Done.
echo   ============================================
echo(
echo   From %REPO%:
echo(
echo     npm run server                     API + web app on http://127.0.0.1:4000
echo     npm run admin                      admin panel on http://127.0.0.1:4002
echo     cd desktop ^&^& npm run dev          desktop client (gallery + folder sync)
echo     cd desktop-server ^&^& npm run dev   desktop server app (server + admin)
echo(
echo   Installers (.exe lands in each app's src-tauri\target\release\bundle\nsis):
echo(
echo     cd desktop        ^&^& npm run build -- --bundles nsis
echo     cd desktop-server ^&^& npm run build -- --bundles nsis
echo(
if defined RESTART (
  echo   Something was installed just now. Open a NEW terminal before using the
  echo   commands above, so it picks up the changed PATH.
  echo(
)
pause
exit /b 0

:needRestart
echo(
echo   Installed, but this window still cannot see it - Windows only hands the
echo   new PATH to newly opened terminals.
echo(
echo   Close this window, open a new one, and run scripts\dev-setup.bat again.
echo   It will skip everything that is already done.
echo(
pause
exit /b 1

:die
echo(
echo   Setup stopped at the step above. Nothing is half-done that re-running
echo   cannot fix - read the last error, deal with it, and start this again.
echo(
pause
exit /b 1
