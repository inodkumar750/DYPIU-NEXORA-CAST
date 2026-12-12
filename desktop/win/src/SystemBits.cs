using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using Microsoft.Win32;

namespace NexoraSmartCast
{
    /// <summary>Opens the portal the way a faculty member expects: one clean window, no address bar.</summary>
    internal static class Browser
    {
        static readonly string[] Candidates =
        {
            @"Microsoft\Edge\Application\msedge.exe",
            @"Google\Chrome\Application\chrome.exe",
        };

        public static string Find()
        {
            foreach (string candidate in Candidates)
            {
                foreach (string root in new[]
                {
                    Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                    Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                })
                {
                    if (string.IsNullOrEmpty(root)) continue;
                    string path = Path.Combine(root, candidate);
                    if (File.Exists(path)) return path;
                }
            }
            return "";
        }

        /// <summary>
        /// --app gives an own window with no tabs and no address bar, and its own taskbar button,
        /// which is what makes the portal feel like a program rather than a website. It is still the
        /// normal browser profile, so the faculty member stays signed in exactly as before.
        /// If neither Edge nor Chrome is present the default browser opens a normal tab instead.
        /// </summary>
        public static void OpenPortal(string url)
        {
            if (string.IsNullOrEmpty(url)) return;
            string exe = Find();
            try
            {
                if (exe.Length > 0)
                {
                    Process.Start(new ProcessStartInfo(exe, "--app=\"" + url + "\"") { UseShellExecute = false });
                    return;
                }
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            }
            catch { }
        }
    }

    /// <summary>HKCU → Run, so the app comes back by itself at logon without any admin rights.</summary>
    internal static class Autostart
    {
        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        const string ValueName = "NexoraSmartCast";

        public static bool IsEnabled()
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(RunKey))
                {
                    return key != null && key.GetValue(ValueName) != null;
                }
            }
            catch { return false; }
        }

        static string ExecutablePath()
        {
            try { return Process.GetCurrentProcess().MainModule.FileName; }
            catch { return typeof(Autostart).Assembly.Location; }
        }

        public static bool Set(bool on)
        {
            try
            {
                using (var key = Registry.CurrentUser.CreateSubKey(RunKey))
                {
                    if (key == null) return false;
                    if (on) key.SetValue(ValueName, "\"" + ExecutablePath() + "\" /min");
                    else key.DeleteValue(ValueName, false);
                    return true;
                }
            }
            catch { return false; }
        }
    }

    /// <summary>
    /// The picture in the tray corner, in the reminder bubbles and on the taskbar button.
    ///
    /// It is the same Nexora mark the program's own icon carries: build.ps1 embeds
    /// assets\appicon-64.png (drawn by make-icon.ps1 from the college's logo) into the .exe as
    /// "NexoraAppIcon.png", and it is scaled down here to the tray's size, so the corner of the
    /// screen and the Desktop shortcut can never show two different pictures.
    ///
    /// The hand-drawn purple tile below is kept as a fallback: the installer compiles this same file
    /// without that resource, and a tray with nothing in it would look like a broken app.
    /// </summary>
    internal static class AppIcon
    {
        public static Icon Make()
        {
            return FromArtwork() ?? FromShapes();
        }

        static Icon FromArtwork()
        {
            using (var small = Artwork(32))
            {
                if (small == null) return null;
                using (small) return Icon.FromHandle(small.GetHicon());
            }
        }

        /// <summary>
        /// The mark as a picture at any size, for the reminder card, which is drawn rather than
        /// handed to Windows and so needs a bitmap and not a tray icon. Null when this build has no
        /// artwork embedded, in which case the caller draws its own purple tile.
        /// </summary>
        public static Bitmap Artwork(int side)
        {
            if (side < 8) side = 8;
            try
            {
                using (var stream = typeof(AppIcon).Assembly.GetManifestResourceStream("NexoraAppIcon.png"))
                {
                    if (stream == null) return null;
                    using (var art = new Bitmap(stream)) return Scaled(art, side);
                }
            }
            catch { return null; }
        }

        /// <summary>
        /// Shrinks the artwork to the tray's size properly. The mark is thin curved lines, and a
        /// careless shrink breaks them into speckles. It is laid over the tile's own purple rather
        /// than left transparent: a tray icon made from a bitmap loses its semi-transparency and the
        /// see-through corners would come back as black notches.
        /// </summary>
        static Bitmap Scaled(Image art, int side)
        {
            var bmp = new Bitmap(side, side, System.Drawing.Imaging.PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(bmp))
            {
                using (var back = new SolidBrush(Color.FromArgb(41, 0, 68))) g.FillRectangle(back, 0, 0, side, side);
                g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
                g.DrawImage(art, 0, 0, side, side);
            }
            return bmp;
        }

        static Icon FromShapes()
        {
            using (var bmp = new Bitmap(32, 32))
            {
                using (var g = Graphics.FromImage(bmp))
                {
                    g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                    using (var back = new SolidBrush(Color.FromArgb(41, 0, 68))) g.FillRectangle(back, 0, 0, 32, 32);
                    using (var gold = new SolidBrush(Color.FromArgb(230, 178, 0)))
                    {
                        g.FillRectangle(gold, 6, 7, 20, 13);
                        using (var pen = new Pen(Color.FromArgb(230, 178, 0), 2.5f))
                        {
                            g.DrawLine(pen, 16, 21, 16, 25);
                            g.DrawLine(pen, 10, 25, 22, 25);
                        }
                    }
                    using (var white = new SolidBrush(Color.White)) g.FillRectangle(white, 9, 10, 14, 7);
                }
                return Icon.FromHandle(bmp.GetHicon());
            }
        }
    }
}
