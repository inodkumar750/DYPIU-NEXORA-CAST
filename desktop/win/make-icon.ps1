<#
    Draws the Nexora icon into a real .ico file (and, with -Web, the PNGs the website uses), so the
    program itself has an icon instead of the one Windows invents for an unknown program.

    Why a file at all: the tray icon used to be drawn while the app runs, which needs nothing to
    build - but a program with no icon inside it is shown by Windows with the generic coloured tile.
    That is what made the Desktop shortcut, the taskbar button and "Installed apps" look like some
    unknown tool rather than Nexora. An .ico embedded at compile time (/win32icon) fixes all three.

    The artwork is the college's own Nexora mark (arcs + graduation cap) EXACTLY as supplied, on the
    black background it was supplied with: assets\logo-black.png is the supplied file itself, byte for
    byte. Nothing here recolours it, rounds it or puts it on a coloured tile. (An earlier version
    knocked the black out to transparent and floated the mark on a purple rounded tile; on a desktop
    that read as a different logo, and the thin arcs lost their detail in the extra margin, so the
    icon looked blurry. That is gone.)

    Two things are done to it, both mechanical and neither a change to the artwork:
      - the black margins the supplied file has around the mark (about 5% at the sides, more top and
        bottom) are measured and trimmed off, so the mark fills the tile instead of shrinking inside
        it - this is most of what "blurry" was; and
      - every size is drawn on its own from one high-resolution master, stepping down by halves, so a
        16px tray corner is a real 16px drawing rather than a 1254px picture squashed in one go.

      powershell -ExecutionPolicy Bypass -File desktop\win\make-icon.ps1
      powershell -ExecutionPolicy Bypass -File desktop\win\make-icon.ps1 -Web public
#>
param(
    [string]$OutFile = "",
    [string]$Mark = "",
    # Folder to also write the website's icons into (favicon + the two app-icon sizes).
    [string]$Web = ""
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing

$root = $PSScriptRoot
$assetDir = Join-Path $root "assets"
if (-not $OutFile) { $OutFile = Join-Path $assetDir "app.ico" }
if (-not $Mark) { $Mark = Join-Path $assetDir "logo-black.png" }
if (-not (Test-Path $Mark)) { throw "The Nexora artwork is missing: $Mark" }
New-Item -ItemType Directory -Force -Path $assetDir | Out-Null

$sizes = @(16, 20, 24, 32, 40, 48, 64, 128, 256)
# Web sizes: the tab and desktop shortcut favicon, plus the two the manifests ask for.
$webSizes = @(32, 192, 512)

$Black = [System.Drawing.Color]::FromArgb(255, 0, 0, 0)

# Where the coloured artwork actually sits inside the supplied file, measured once from the file
# itself rather than hardcoded, so the same script works if the artwork is re-supplied at any size.
function Get-InkBox([string]$file) {
    $src = [System.Drawing.Image]::FromFile($file)
    try {
        # The artwork is found by eye on a small copy: any pixel clearly above black is artwork.
        # (The sizes are worked out first: a comma in a PowerShell argument list binds tighter than *.)
        $pw = 200
        $ph = [int][Math]::Max(1, [Math]::Round($src.Height * ($pw / [double]$src.Width)))
        $probe = New-Object System.Drawing.Bitmap($pw, $ph)
        $pg = [System.Drawing.Graphics]::FromImage($probe)
        try {
            $pg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $pg.DrawImage($src, 0, 0, $probe.Width, $probe.Height)
        } finally { $pg.Dispose() }
        $minX = $probe.Width; $minY = $probe.Height; $maxX = -1; $maxY = -1
        for ($y = 0; $y -lt $probe.Height; $y++) {
            for ($x = 0; $x -lt $probe.Width; $x++) {
                $p = $probe.GetPixel($x, $y)
                if ($p.R -gt 26 -or $p.G -gt 26 -or $p.B -gt 26) {
                    if ($x -lt $minX) { $minX = $x }
                    if ($x -gt $maxX) { $maxX = $x }
                    if ($y -lt $minY) { $minY = $y }
                    if ($y -gt $maxY) { $maxY = $y }
                }
            }
        }
        $probe.Dispose()
        if ($maxX -lt 0) { return @(0, 0, $src.Width, $src.Height) }   # an all-black file: use it whole
        # Back to the real resolution, one source pixel of slack each side so nothing is clipped.
        # (Divided by the size asked for, not by probe.Width: the probe is already disposed by here.)
        $k = $src.Width / $pw
        $x0 = [int][Math]::Max(0, [Math]::Floor(($minX - 1) * $k))
        $y0 = [int][Math]::Max(0, [Math]::Floor(($minY - 1) * $k))
        $x1 = [int][Math]::Min($src.Width - 1, [Math]::Ceiling(($maxX + 1) * $k))
        $y1 = [int][Math]::Min($src.Height - 1, [Math]::Ceiling(($maxY + 1) * $k))
        return @($x0, $y0, ($x1 - $x0 + 1), ($y1 - $y0 + 1))
    } finally { $src.Dispose() }
}

$Ink = Get-InkBox $Mark
Write-Host ("artwork " + (Split-Path -Leaf $Mark) + ": the mark occupies x=" + $Ink[0] + " y=" + $Ink[1] +
    " w=" + $Ink[2] + " h=" + $Ink[3] + " of the supplied file")

function Set-Sharp($g) {
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
}

# The artwork once, at high resolution, cropped to the box its own colours occupy. Every size below
# comes from this, so the trimming is measured once and cannot drift between sizes.
function New-Master() {
    $src = [System.Drawing.Image]::FromFile($Mark)
    try {
        $scale = 1024.0 / [Math]::Max($Ink[2], $Ink[3])
        $w = [int][Math]::Max(1, [Math]::Round($Ink[2] * $scale))
        $h = [int][Math]::Max(1, [Math]::Round($Ink[3] * $scale))
        $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        try {
            Set-Sharp $g
            $dest = New-Object System.Drawing.Rectangle(0, 0, $w, $h)
            # The last six arguments crop: the supplied file's black margins are dropped here.
            $g.DrawImage($src, $dest, $Ink[0], $Ink[1], $Ink[2], $Ink[3], [System.Drawing.GraphicsUnit]::Pixel)
        } finally { $g.Dispose() }
        return $bmp
    } finally { $src.Dispose() }
}

$Master = New-Master

# Reducing a 1024px picture to 16px in one go throws away the thin arcs, which is the "blurry" the
# tray corner and the taskbar showed. Halving first - each step about 2:1, where good resampling does
# its best work - keeps them, and the last step is the only one that has to fit the exact size.
function Step-Down([int]$targetLong) {
    $cur = $Master
    while ($cur.Width -gt $targetLong * 2 -and $cur.Width -gt 2) {
        $nextW = [int][Math]::Max(1, [Math]::Floor($cur.Width / 2))
        $nextH = [int][Math]::Max(1, [Math]::Round($cur.Height * ($nextW / [double]$cur.Width)))
        $next = New-Object System.Drawing.Bitmap($nextW, $nextH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
        $g = [System.Drawing.Graphics]::FromImage($next)
        try { Set-Sharp $g; $g.DrawImage($cur, 0, 0, $nextW, $nextH) } finally { $g.Dispose() }
        if (-not [object]::ReferenceEquals($cur, $Master)) { $cur.Dispose() }
        $cur = $next
    }
    return $cur
}

function Draw-Icon([int]$size, [string]$path, [double]$fill) {
    # $fill = how much of the tile the artwork may take. On a black tile it can be nearly all of it,
    # because the artwork's own background is the same black, so there is no seam to see.
    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
        Set-Sharp $g
        $g.Clear($Black)
        # The artwork keeps its own proportions (it is wider than tall): fitted by its longer side and
        # centred, the black above and below being the same black as the tile.
        $long = [int][Math]::Max(1, [Math]::Round($size * $fill))
        if ($Ink[2] -ge $Ink[3]) {
            $dw = $long
            $dh = [int][Math]::Max(1, [Math]::Round($long * ($Ink[3] / [double]$Ink[2])))
        } else {
            $dh = $long
            $dw = [int][Math]::Max(1, [Math]::Round($long * ($Ink[2] / [double]$Ink[3])))
        }
        $step = Step-Down $long
        try {
            $dx = [int][Math]::Round(($size - $dw) / 2.0)
            $dy = [int][Math]::Round(($size - $dh) / 2.0)
            $g.DrawImage($step, $dx, $dy, $dw, $dh)
        } finally {
            if (-not [object]::ReferenceEquals($step, $Master)) { $step.Dispose() }
        }
    } finally {
        $g.Dispose()
    }
    $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
}

# --- the .ico ------------------------------------------------------------------
function Fill-For([int]$size) {
    # A maskable web icon is cropped to a circle by the launcher, so the artwork has to stay inside
    # the middle of that tile. Every other tile wears the black as it was given, edge to edge.
    if ($size -ge 512) { return 0.7 }
    return 0.97
}

$parts = @()
foreach ($size in $sizes) {
    $tmp = Join-Path $env:TEMP ("nexora-icon-" + $size + ".png")
    Draw-Icon $size $tmp (Fill-For $size)
    $parts += , @($size, [System.IO.File]::ReadAllBytes($tmp))
    if ($size -eq 64) {
        # The tray icon is drawn while the app runs (it needs an Icon object, not a file), so it gets
        # this one PNG embedded in the .exe and scales it down. Same artwork as the .ico, a few KB.
        Copy-Item $tmp (Join-Path $assetDir "appicon-64.png") -Force
    }
    if ($size -eq 128) {
        # The setup window's banner. It is bigger than a tray corner: on a laptop set to 150% display
        # scaling the banner is about 60 real pixels, and the .ico's 32px frame stretched into that is
        # what read as a blurred smudge instead of the Nexora mark. A PNG this size is drawn DOWN at
        # any scaling short of 3x, which is what keeps the thin arcs readable.
        Copy-Item $tmp (Join-Path $assetDir "appicon-128.png") -Force
    }
    Remove-Item $tmp -Force -ErrorAction SilentlyContinue
}

# Assemble the sizes into one .ico. Vista and later accept PNG-compressed images inside an icon file,
# which keeps the file small and the corners smooth (a 256px BMP entry alone would be ~250 KB).
$body = New-Object System.IO.MemoryStream
$write = New-Object System.IO.BinaryWriter($body)
$write.Write([Int16]0)              # reserved
$write.Write([Int16]1)              # type 1 = icon
$write.Write([Int16]$parts.Count)
$offset = 6 + (16 * $parts.Count)
foreach ($part in $parts) {
    $size = $part[0]
    $bytes = $part[1]
    # 256 is written as 0, the field being a single byte.
    $write.Write([Byte]$(if ($size -ge 256) { 0 } else { $size }))
    $write.Write([Byte]$(if ($size -ge 256) { 0 } else { $size }))
    $write.Write([Byte]0)           # palette colours: none used
    $write.Write([Byte]0)           # reserved
    $write.Write([Int16]1)          # colour planes
    $write.Write([Int16]32)         # bits per pixel
    $write.Write([Int32]$bytes.Length)
    $write.Write([Int32]$offset)
    $offset += $bytes.Length
}
foreach ($part in $parts) { $write.Write($part[1]) }
$write.Flush()
[System.IO.File]::WriteAllBytes($OutFile, $body.ToArray())
$write.Dispose(); $body.Dispose()
Write-Host ("icon -> " + $OutFile + "  (" + $parts.Count + " sizes, " + ((Get-Item $OutFile).Length) + " bytes)")

# --- the website's copies ------------------------------------------------------
if ($Web) {
    # A relative -Web is taken from the project folder, the one that holds index.html and public\.
    if (-not [System.IO.Path]::IsPathRooted($Web)) {
        $Web = Join-Path (Split-Path -Parent (Split-Path -Parent $root)) $Web
    }
    New-Item -ItemType Directory -Force -Path $Web | Out-Null
    foreach ($size in $webSizes) {
        $name = if ($size -eq 32) { "favicon-32.png" } else { "nexora-appicon-$size.png" }
        $target = Join-Path $Web $name
        Draw-Icon $size $target (Fill-For $size)
        Write-Host ("  web  -> " + $target + "  (" + (Get-Item $target).Length + " bytes)")
    }
}
