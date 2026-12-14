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
      powershell -ExecutionPolicy Bypass -File desktop\win\make-icon.ps1 -Android android-tv-app\app,cast-receiver-app\app

    To change the picture every one of these wears: replace assets\logo-black.png with the new
    artwork (square, at least 1024px) and run the three lines above. Nothing else has to be touched.
#>
param(
    [string]$OutFile = "",
    [string]$Mark = "",
    # Folder to also write the website's icons into (favicon + the two app-icon sizes).
    [string]$Web = "",
    # Android app folders (the ones holding src\main\res) to draw launcher icons and the TV tile into.
    # May be given more than once; a relative one is taken from the project folder.
    [string[]]$Android = @()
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

function Draw-Icon([int]$size, [string]$file, [double]$fill, $back = $null, [switch]$Circle) {
    # $fill = how much of the tile the artwork may take. On a black tile it can be nearly all of it,
    # because the artwork's own background is the same black, so there is no seam to see.
    # $back is the tile behind it: the black the artwork was supplied with unless told otherwise, and
    # Color\Transparent for a layer the launcher is going to paint its own background behind.
    # -Circle cuts the square away, because some launchers ask for a round icon as a second file.
    if ($null -eq $back) { $back = $Black }
    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
        Set-Sharp $g
        $g.Clear($back)
        if ($Circle) {
            $ring = New-Object System.Drawing.Drawing2D.GraphicsPath
            $ring.AddEllipse(0, 0, $size, $size)
            $g.SetClip($ring, [System.Drawing.Drawing2D.CombineMode]::Replace)
            $ring.Dispose()
        }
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
    $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
}

# A launcher tile on a television is a wide strip, not a square, so it is drawn on its own: the mark
# at the height of the strip, centred, with black room at both ends for whatever the launcher writes
# beside it. The old one was the square artwork shoved into a wide box.
function Draw-Banner([string]$file, [int]$w, [int]$h, [double]$fill) {
    $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
        Set-Sharp $g
        $g.Clear($Black)
        $long = [int][Math]::Max(1, [Math]::Round($h * $fill))
        if ($Ink[2] -ge $Ink[3]) {
            $dw = $long
            $dh = [int][Math]::Max(1, [Math]::Round($long * ($Ink[3] / [double]$Ink[2])))
        } else {
            $dh = $long
            $dw = [int][Math]::Max(1, [Math]::Round($long * ($Ink[2] / [double]$Ink[3])))
        }
        $step = Step-Down $long
        try {
            $g.DrawImage($step, [int][Math]::Round(($w - $dw) / 2.0), [int][Math]::Round(($h - $dh) / 2.0), $dw, $dh)
        } finally {
            if (-not [object]::ReferenceEquals($step, $Master)) { $step.Dispose() }
        }
    } finally { $g.Dispose() }
    $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
}

# The corner of a notification is not a tile. Android throws the colours away there and keeps only
# the shape, painted flat white on the bar, so a full-colour launcher icon in that slot arrives as
# one white blob - which is what the apps showed for years, because the only picture they carried
# was the launcher's. This is the same mark cut as a silhouette: drawn on the black it was supplied
# with, every pixel clearly above black turned white, everything at or under black let through. The
# ramp starts where Get-InkBox decides artwork begins, so an anti-aliased edge stays an edge.
function Draw-Stat([int]$size, [string]$file, [double]$fill) {
    $tmp = Join-Path $env:TEMP ("nexora-stat-" + $size + ".png")
    Draw-Icon $size $tmp $fill
    $bmp = New-Object System.Drawing.Bitmap($tmp)
    try {
        for ($y = 0; $y -lt $bmp.Height; $y++) {
            for ($x = 0; $x -lt $bmp.Width; $x++) {
                $p = $bmp.GetPixel($x, $y)
                $lum = [Math]::Max($p.R, [Math]::Max($p.G, $p.B))
                $a = [int][Math]::Round(($lum - 12) * (255.0 / 20.0))
                if ($a -lt 0) { $a = 0 } elseif ($a -gt 255) { $a = 255 }
                $bmp.SetPixel($x, $y, [System.Drawing.Color]::FromArgb($a, 255, 255, 255))
            }
        }
        $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
    } finally {
        $bmp.Dispose()
        Remove-Item $tmp -Force -ErrorAction SilentlyContinue
    }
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

# --- the Android apps' copies ---------------------------------------------------
#
# A phone, a tablet and a television ask for three different shapes, and one picture cannot be all
# three. The apps used to carry a single 654x844 portrait of the university logo, name and tagline,
# for both the launcher icon and the television's tile: a launcher draws that at 48 to 192 pixels
# square, so the whole name became a smear of grey and the picture was cut off wherever the launcher
# decided to round it. What goes in now, all of it from the same master as the desktop icon:
#   - one square tile per screen density (mipmap-mdpi .. xxxhdpi), the mark alone, because a person
#     is meant to recognise this app by the mark, not read a sentence off it;
#   - the round tile the launchers that ask for one ask for;
#   - an adaptive icon for Android 8 and later, where the launcher cuts the tile into a circle, a
#     squircle or a teardrop of its own choosing and paints the background itself, so the artwork is
#     handed over as a transparent layer that keeps to the middle of the sheet;
#   - a wide strip for the television's home screen, which is not square and never was;
#   - a white silhouette for the corner of a notification, where Android keeps no colour at all.
if ($Android) {
    # The launcher sizes, in dp, that each density bucket draws. 48dp is the smallest tile it shows.
    $densities = [ordered]@{ mdpi = 48; hdpi = 72; xhdpi = 96; xxhdpi = 144; xxxhdpi = 192 }
    # Passed with -File, "-Android a,b" arrives as ONE string: the comma is PowerShell's own array
    # syntax and only splits when the script is dot-sourced. Split it here so the line at the top of
    # this file is the line that works.
    $appDirs = @()
    foreach ($given in $Android) { foreach ($one in ($given -split ",")) { if ($one.Trim()) { $appDirs += $one.Trim() } } }
    foreach ($appDir in $appDirs) {
        if (-not [System.IO.Path]::IsPathRooted($appDir)) {
            $appDir = Join-Path (Split-Path -Parent (Split-Path -Parent $root)) $appDir
        }
        $res = Join-Path $appDir "src\main\res"
        if (-not (Test-Path $res)) { throw "That is not an Android app (no src\main\res): $appDir" }
        # The mark sits inside the tile rather than edge to edge: a launcher that cuts corners takes
        # the outer ring of every square, and the arcs are the thinnest part of this artwork.
        foreach ($d in $densities.Keys) {
            $dir = Join-Path $res ("mipmap-" + $d)
            New-Item -ItemType Directory -Force -Path $dir | Out-Null
            Draw-Icon $densities[$d] (Join-Path $dir "ic_launcher.png") 0.72
            Draw-Icon $densities[$d] (Join-Path $dir "ic_launcher_round.png") 0.70 -Circle
        }
        # Android 8+ draws the layers itself. The sheet is 108dp wide and the mask keeps the middle
        # 66dp of it, so the artwork is fitted to 46% of the sheet: measured off the drawn file, its
        # outermost pixel then sits about 30dp from the centre against the 33dp a circle mask keeps,
        # and no launcher shape - circle, squircle, teardrop - can reach an arc. The mark still fills
        # most of the visible circle; fitted any larger and the thin arcs are the part that goes.
        # Checked by counting the drawn layer's own pixels against each shape rather than by eye: a
        # circle or a squircle hides none of it, even on a launcher that zooms the layer. Only the
        # Pixel launcher's teardrop takes anything - the tip of one arc, about 3% of the mark - because
        # its point reaches inside the 66dp zone Google calls safe, which no artwork inside that zone
        # escapes. These two apps run on televisions, where the launcher wears the wide strip below
        # instead of a tile, so that tip is the whole cost of the shape.
        $any = Join-Path $res "mipmap-anydpi-v26"
        $nodpi = Join-Path $res "drawable-nodpi"
        New-Item -ItemType Directory -Force -Path $any, $nodpi | Out-Null
        Draw-Icon 432 (Join-Path $nodpi "ic_launcher_foreground.png") 0.46 -back ([System.Drawing.Color]::Transparent)
        Draw-Banner (Join-Path $nodpi "tv_banner.png") 1280 720 0.60
        # The apps' persistent notification (auto-launch and remote wake are on, and a television that
        # is being kept awake says so) sat in the status bar as a solid white square, because it was
        # pointed at the launcher tile and Android paints that slot from the alpha channel alone. This
        # is the same mark as a shape it can use. 72px in drawable-nodpi: the bar is about 24dp high
        # on every screen, so the densest television wants 3x that and the system should not rescale it
        # again by density. Filled slightly larger than the tile so the strokes survive at that size.
        Draw-Stat 72 (Join-Path $nodpi "ic_stat_nexora.png") 0.80
        $sheet = @'
<?xml version="1.0" encoding="utf-8"?>
<!-- Drawn by desktop\win\make-icon.ps1 -Android. The two layers are pictures it drew from the same
     artwork as the desktop icon; the background is a colour, so the launcher may tint or animate it. -->
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/ic_launcher_background" />
    <foreground android:drawable="@drawable/ic_launcher_foreground" />
</adaptive-icon>
'@
        Set-Content -Path (Join-Path $any "ic_launcher.xml") -Value $sheet -Encoding ASCII
        Set-Content -Path (Join-Path $any "ic_launcher_round.xml") -Value $sheet -Encoding ASCII
        Set-Content -Path (Join-Path $res "values\ic_launcher_background.xml") -Encoding ASCII -Value @'
<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="ic_launcher_background">#FF000000</color>
</resources>
'@
        # The portrait picture that used to do all four jobs. Left in place it stays the one Android
        # picks for anything the new files do not name, which is how an icon change half happens.
        foreach ($stale in @("drawable\ic_launcher.png", "drawable\tv_banner.png")) {
            $gone = Join-Path $res $stale
            if (Test-Path $gone) { Remove-Item $gone -Force }
        }
        Write-Host ("  android -> " + $appDir + "  (" + $densities.Count + " tiles, round tiles, adaptive layers, TV strip, status-bar shape)")
    }
}
