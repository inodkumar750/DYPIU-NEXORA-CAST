# Builds the Windows faculty app and its installer with nothing but what is already on Windows.
#
#   powershell -ExecutionPolicy Bypass -File desktop\win\build.ps1
#
# The compiler is csc.exe from .NET Framework 4.8, which is part of every Windows 10 and 11 install,
# so there is no SDK to install, no npm package and no bundled browser: the result is two small .exe
# files that run against the .NET Framework the machine already has.
# Output: desktop\win\dist\NexoraSmartCast.exe        the tray app
#         desktop\win\dist\NexoraSmartCastSetup.exe   the installer (per-user, no admin prompt)

param(
    # Campus address to bundle inside the installer. Empty = this machine's own LAN address.
    [string]$Server = '',
    # Your own settings file (serverUrl + campusName) instead of settings.sample.json.
    [string]$Settings = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$src = Join-Path $root 'src'
$out = Join-Path $root 'dist'

if (Test-Path $out) { Remove-Item $out -Recurse -Force }
New-Item -ItemType Directory -Path $out | Out-Null

$csc = Join-Path ${env:WINDIR} 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) {
    $csc = Join-Path ${env:WINDIR} 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
}
if (-not (Test-Path $csc)) { throw 'No C# compiler found: this needs .NET Framework 4.x (already on Windows 10/11).' }

$references = @(
    '/reference:System.dll',
    '/reference:System.Core.dll',
    '/reference:System.Drawing.dll',
    '/reference:System.Windows.Forms.dll',
    '/reference:Microsoft.CSharp.dll'
)
$common = @('/nologo', '/optimize+', '/platform:anycpu', '/warn:1', '/nowarn:0649')

# The tray app. Program.cs owns Main, so Installer.cs is deliberately not in this list.
$appFiles = @('Settings.cs', 'Notifier.cs', 'SystemBits.cs', 'PortalAddress.cs', 'TrayApp.cs', 'Program.cs') |
    ForEach-Object { Join-Path $src $_ }
& $csc @common @references /target:winexe ("/out:" + (Join-Path $out 'NexoraSmartCast.exe')) @appFiles
if ($LASTEXITCODE -ne 0) { throw 'NexoraSmartCast.exe did not compile.' }

# The campus address that goes INSIDE the installer, so a faculty member who downloads one file from
# the Faculty Portal needs nothing else beside it. By default it is this machine's own LAN address -
# the machine that runs the campus server - so the address in the installer is the real one and not
# the sample. Pass -Server to name another, or -Settings to use your own file.
$sample = Get-Content (Join-Path $root 'settings.sample.json') -Raw | ConvertFrom-Json
$campusName = if ($Settings) { (Get-Content $Settings -Raw | ConvertFrom-Json).campusName } else { $sample.campusName }
if (-not $Server) {
    $lan = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.PrefixOrigin -ne 'WellKnown' } |
        Select-Object -First 1).IPAddress
    if ($lan) { $Server = "http://${lan}:5000" }
}
if ($Server) {
    $bundled = @{ serverUrl = $Server; campusName = $campusName } | ConvertTo-Json -Compress
    Write-Host "Campus address inside the installer: $Server"
} else {
    $bundled = (Get-Content (Join-Path $root 'settings.sample.json') -Raw)
    Write-Host 'No LAN address found: the installer carries the sample address (set it from the tray).'
}
$settingsOut = Join-Path $out 'settings.json'
Set-Content -Path $settingsOut -Value $bundled -Encoding ASCII
if ($Server -and $Server -ne ($sample.serverUrl)) {
    Write-Host "  (settings.sample.json still says $($sample.serverUrl) - edit it if you want that as the default)"
}

# The installer (installs and uninstalls the app above). It carries the app and the campus address as
# embedded resources, so the downloaded setup is ONE file that is enough on its own.
$setupFiles = @('Settings.cs', 'SystemBits.cs', 'Installer.cs') | ForEach-Object { Join-Path $src $_ }
# The names are given through a response file: csc.exe splits a comma inside a command-line argument
# differently depending on the shell, and a response file always reads one option per line.
$rsp = Join-Path $out 'installer.rsp'
@(
    '/resource:' + (Join-Path $out 'NexoraSmartCast.exe') + ',NexoraSmartCast.exe',
    '/resource:' + $settingsOut + ',NexoraSettings.json'
) | Set-Content -Path $rsp -Encoding ASCII
& $csc @common @references /target:exe ("/out:" + (Join-Path $out 'NexoraSmartCastSetup.exe')) ('@' + $rsp) @setupFiles
if ($LASTEXITCODE -ne 0) { throw 'NexoraSmartCastSetup.exe did not compile.' }
Remove-Item $rsp -Force

# Publish it: the campus server offers whatever is in desktop\installs as a download on the Faculty
# Portal page (Smart Cast -> Class reminders), so faculty can fetch it themselves instead of being
# handed a file. Copying is a copy, not a move - the build folder keeps its own copy.
$publish = Join-Path $root '..\installs'
if (-not (Test-Path $publish)) { New-Item -ItemType Directory -Path $publish | Out-Null }
Copy-Item (Join-Path $out 'NexoraSmartCastSetup.exe') (Join-Path $publish 'NexoraSmartCastSetup.exe') -Force
Write-Host 'Published for download:' (Join-Path $publish 'NexoraSmartCastSetup.exe')

Write-Host ''
Write-Host 'Built with' (Split-Path -Leaf $csc)
Get-ChildItem $out | ForEach-Object {
    Write-Host ('  {0,-30} {1,7:N0} KB' -f $_.Name, ($_.Length / 1024))
}
Write-Host ''
Write-Host 'Check it on this PC:'
Write-Host "  `"$((Join-Path $out 'NexoraSmartCast.exe'))`" /selftest"
Write-Host 'Give it to faculty: one file is enough (the app is inside it).'
Write-Host '  They download NexoraSmartCastSetup.exe from the Faculty Portal and run it.'
Write-Host "  To point it somewhere else:  NexoraSmartCastSetup.exe /server=http://<campus-ip>:5000 /name=`"<campus>`""
