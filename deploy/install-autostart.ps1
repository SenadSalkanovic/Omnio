<#
  Windows only. Registers three scheduled tasks that start at boot and restart
  after a crash (Task Scheduler instead of nodemon/nssm): Caddy, the API and
  the admin panel.

  Run as Administrator:
    powershell -ExecutionPolicy Bypass -File deploy\install-autostart.ps1 -CaddyExe C:\caddy\caddy.exe

  Skip -CaddyExe if you terminate HTTPS somewhere else; only the two Node
  tasks are then registered.
#>
param(
  [string]$CaddyExe,
  [string]$CaddyConfig = (Join-Path $PSScriptRoot 'Caddyfile')
)

$ErrorActionPreference = 'Stop'
$gallery = Split-Path -Parent $PSScriptRoot
$user    = "$env:USERDOMAIN\$env:USERNAME"

$tasks = @(
  @{ Name = 'Gallery API';   Exe = "$env:SystemRoot\System32\cmd.exe"; Args = '/c npm run server'; Dir = $gallery },
  @{ Name = 'Gallery Admin'; Exe = "$env:SystemRoot\System32\cmd.exe"; Args = '/c npm run admin';  Dir = $gallery }
)

if ($CaddyExe) {
  if (-not (Test-Path $CaddyExe)) { throw "caddy.exe not found at $CaddyExe" }
  $tasks = @(
    @{ Name = 'Caddy'; Exe = $CaddyExe; Args = "run --config `"$CaddyConfig`""; Dir = (Split-Path -Parent $CaddyExe) }
  ) + $tasks
}

# S4U = runs without a login and without a stored password, but inside the
# user's profile (Caddy needs its certificates from %AppData%\Roaming\Caddy).
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Highest
$trigger   = New-ScheduledTaskTrigger -AtStartup
$settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit 0 `
  -RestartInterval (New-TimeSpan -Minutes 1) -RestartCount 999

foreach ($t in $tasks) {
  $action = New-ScheduledTaskAction -Execute $t.Exe -Argument $t.Args -WorkingDirectory $t.Dir
  Register-ScheduledTask -TaskName $t.Name -Action $action -Trigger $trigger `
    -Principal $principal -Settings $settings -Force | Out-Null
  "registered: $($t.Name)"
}
