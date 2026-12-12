# Builds the Windows faculty app and its installer with nothing but what is already on Windows.
#
#   powershell -ExecutionPolicy Bypass -File desktop\win\build.ps1
#
# The compiler is csc.exe from .NET Framework 4.8, which is part of every Windows 10 and 11 install,
# so there is no SDK to install, no npm package and no bundled browser: the result is two small .exe
# files that run against the .NET Framework the machine already has.
# Output: desktop\win\dist\NexoraSmartCast.exe        the tray app
#         desktop\win\dist\NexoraSmartCastSetup.exe   the installer (per-user, no admin prompt)
#
# Both carry a real Nexora icon (assets\app.ico, drawn by make-icon.ps1). Without it Windows shows a
# program it does not know with the generic coloured tile, which is how the Desktop shortcut and the
# taskbar button ended up looking like some unknown tool instead of Nexora.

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

# Empty the output folder instead of deleting it. Some other program (a terminal left open inside
# it, Explorer, an antivirus scan) can hold the folder itself open, which stops the folder being
# removed while the files inside go away without trouble. The files are what matter: an old .exe
# surviving into a new build would be far worse than an old folder name. If a file really is stuck,
# say which one instead of failing with a message about the folder.
if (Test-Path $out) {
    Get-ChildItem -LiteralPath $out -Force | ForEach-Object {
        $leftover = $_.FullName
        try { Remove-Item -LiteralPath $leftover -Recurse -Force -ErrorAction Stop }
        catch { throw "Close the program using '$leftover' and run this again: $($_.Exception.Message)" }
    }
}
New-Item -ItemType Directory -Path $out -ErrorAction SilentlyContinue | Out-Null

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
    '/reference:System.Security.dll',
    '/reference:Microsoft.CSharp.dll'
)
$common = @('/nologo', '/optimize+', '/platform:anycpu', '/warn:1', '/nowarn:0649')

# The program's own icon, drawn fresh from the same shapes as the tray icon so the two can never
# disagree. It goes into the .exe at compile time; dist is wiped on every build, so it lives in
# assets\ beside this script rather than in the build output.
$icon = Join-Path $root 'assets\app.ico'
$iconPng = Join-Path $root 'assets\appicon-64.png'   # the same mark, for the tray balloon / taskbar
# The same mark again, big enough for the setup window's banner: a 32px icon frame stretched into a
# banner on a 150%-scaled laptop is what made the logo look pixelated there.
$bannerPng = Join-Path $root 'assets\appicon-128.png'
if (-not (Test-Path $icon) -or -not (Test-Path $iconPng) -or -not (Test-Path $bannerPng)) {
    & (Join-Path $root 'make-icon.ps1')
    if (-not (Test-Path $icon)) { throw 'The app icon could not be drawn: ' + $icon }
    # make-icon.ps1 writes these two from the same artwork, so a stale copy of it is worth naming.
    if (-not (Test-Path $iconPng)) { throw 'The tray picture could not be drawn: ' + $iconPng }
    if (-not (Test-Path $bannerPng)) { throw 'The setup banner picture could not be drawn: ' + $bannerPng }
}
$win32icon = '/win32icon:' + $icon

# The version, read off the one line in Settings.cs that states it, and stamped into the .exe files as
# ordinary Windows file information (right-click -> Properties -> Details): a description, a publisher,
# a product name and a version number.
#
# It matters. A .exe that reports no description, no company and version 0.0.0.0 is indistinguishable
# from a nameless dropper, which is exactly what the download warning in the browser and the "Windows
# protected your PC" screen look for. It also gives campus IT something to read when they ask which
# build is on a laptop, instead of guessing from the file's date.
$version = $null
if ((Get-Content (Join-Path $src 'Settings.cs') -Raw) -match 'AppVersion\s*=\s*"([^"]+)"') {
    $version = $Matches[1]
}
if (-not $version) { throw 'Settings.cs must state the version: public const string AppVersion = "1.0.0";' }

function Write-InfoFile([string]$path, [string]$description) {
    @(
        'using System.Reflection;',
        '[assembly: AssemblyTitle("Nexora Smart Cast")]',
        ('[assembly: AssemblyDescription("' + $description + '")]'),
        '[assembly: AssemblyCompany("D.Y. Patil International University")]',
        '[assembly: AssemblyProduct("Nexora Smart Cast")]',
        '[assembly: AssemblyCopyright("D.Y. Patil International University")]',
        ('[assembly: AssemblyVersion("' + $version + '")]'),
        ('[assembly: AssemblyFileVersion("' + $version + '")]')
    ) | Set-Content -Path $path -Encoding UTF8
}

$infoApp = Join-Path $out 'info-app.cs'
$infoSetup = Join-Path $out 'info-setup.cs'
Write-InfoFile $infoApp 'Classroom reminders for the Nexora Faculty Portal'
Write-InfoFile $infoSetup 'Installs the Nexora Smart Cast classroom reminder app'

# Declares "this program does not need administrator rights" (see app.manifest), so Windows does not
# put a shield on the file and ask faculty for a password they do not have.
$manifest = Join-Path $root 'app.manifest'
$win32manifest = @()
if (Test-Path $manifest) { $win32manifest = @('/win32manifest:' + $manifest) }

# The tray app. Program.cs owns Main, so Installer.cs is deliberately not in this list. Session.cs and
# AlertPoller.cs are the reminders: the session the portal hands over, and the app asking the server
# with it, which is what lets a reminder arrive with every Nexora window closed.
# ReminderPopup.cs is the reminder itself: the card the app draws at the corner of the screen, because
# Windows' own balloon channel silently drops notifications for apps it was never introduced to.
$appFiles = @('Settings.cs', 'Notifier.cs', 'SystemBits.cs', 'PortalAddress.cs', 'Session.cs', 'AlertPoller.cs', 'ReminderPopup.cs', 'TrayApp.cs', 'Program.cs') |
    ForEach-Object { Join-Path $src $_ }
# The tray picture goes in as a resource as well: the tray needs an Icon object at run time, and
# reading the same artwork keeps the corner of the screen and the Desktop shortcut identical. It is
# named through a response file, for the same reason the installer below is (see that comment).
$appResources = @()
if (Test-Path $iconPng) {
    $appRsp = Join-Path $out 'app.rsp'
    @('/resource:' + $iconPng + ',NexoraAppIcon.png') | Set-Content -Path $appRsp -Encoding ASCII
    $appResources = @('@' + $appRsp)
}
& $csc @common @references $win32icon $win32manifest @appResources /target:winexe ("/out:" + (Join-Path $out 'NexoraSmartCast.exe')) @appFiles $infoApp
if ($appResources) { Remove-Item $appRsp -Force -ErrorAction SilentlyContinue }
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
$setupFiles = @('Settings.cs', 'SystemBits.cs', 'InstallUi.cs', 'Installer.cs') | ForEach-Object { Join-Path $src $_ }
# The names are given through a response file: csc.exe splits a comma inside a command-line argument
# differently depending on the shell, and a response file always reads one option per line.
$rsp = Join-Path $out 'installer.rsp'
@(
    '/resource:' + (Join-Path $out 'NexoraSmartCast.exe') + ',NexoraSmartCast.exe',
    '/resource:' + $settingsOut + ',NexoraSettings.json',
    # The same .ico that is compiled into both programs, carried a third time so the installer can
    # lay it down as a FILE beside the app. The Desktop shortcut points at that file instead of at the
    # .exe: Windows caches a shortcut's picture under the path it points at, so re-publishing the .exe
    # at its old path leaves an outdated picture on the Desktop. See InstallIcon in Installer.cs.
    '/resource:' + $icon + ',NexoraApp.ico',
    # The 128px picture of the same mark, for the setup window's banner. The .ico's small frames are
    # made for a tray corner; stretched into a banner on a laptop at 150% display scaling they went soft
    # and read as a pixelated smudge. A 128px PNG is drawn DOWN into the banner at any normal scaling.
    '/resource:' + $bannerPng + ',NexoraSetupArt.png'
) | Set-Content -Path $rsp -Encoding ASCII
# /target:winexe, not /target:exe: a console-subsystem program makes Windows open a black command
# window behind it, which is what made this look like a script rather than a setup. The window in
# InstallUi.cs is the interface now; /quiet still prints, by re-attaching to the console it came from.
& $csc @common @references $win32icon $win32manifest /target:winexe ("/out:" + (Join-Path $out 'NexoraSmartCastSetup.exe')) ('@' + $rsp) @setupFiles $infoSetup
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
