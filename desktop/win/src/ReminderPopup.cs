using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Text;
using System.Windows.Forms;

namespace NexoraSmartCast
{
    /// <summary>
    /// The reminder itself: a small card Nexora draws at the bottom right of the screen.
    ///
    /// This used to be Windows' own balloon tip (NotifyIcon.ShowBalloonTip), and on the laptops it has
    /// been tested on that channel cannot be trusted: Windows accepted the request, wrote nothing on
    /// the screen and left nothing in the notification centre - not for this app, not for a two-line
    /// test program, not even for a native Windows toast. A teacher cannot be told "your reminder
    /// arrived" about something that never appeared, so the app now draws the notification itself.
    /// That also buys the one thing a balloon never gave: the card is a window, so clicking it does
    /// something (it opens the Faculty Portal, which is what the reminder is for).
    ///
    /// Three details that matter on a lectern:
    ///  - it never takes the focus (WS_EX_NOACTIVATE), so a reminder cannot minimise a projector feed
    ///    or interrupt a slide that is being presented;
    ///  - it holds while the mouse is over it, so a card that appears while somebody is reaching for
    ///    the laptop does not disappear under their hand;
    ///  - it keeps its own record (ShownAt, and reminders-shown.txt beside the settings), so "did it
    ///    fire today?" has an answer that is not a guess.
    /// </summary>
    internal static class ReminderPopup
    {
        const int HoldMilliseconds = 18000;      // how long a reminder stays up
        const int RepeatSeconds = 180;           // the same words twice in this window is one reminder
        const int MaxVisible = 4;
        const string LogName = "reminders-shown.txt";

        static readonly object fileGate = new object();
        static readonly List<PopupForm> live = new List<PopupForm>();
        static string lastKey = "";
        static DateTime lastAt = DateTime.MinValue;

        static DateTime shownAt;
        static string shownTitle = "";
        static int shownCount;
        static bool readBack;

        /// When the last card was drawn today and what it said. Read from the day's log the first time
        /// anything asks, so a laptop that was restarted still knows its own morning.
        public static DateTime ShownAt { get { ReadBack(); return shownAt; } private set { shownAt = value; } }
        public static string ShownTitle { get { ReadBack(); return shownTitle; } private set { shownTitle = value; } }
        public static int ShownCount { get { ReadBack(); return shownCount; } private set { shownCount = value; } }

        /// "last one at 09:47" for the tray menu, empty when nothing has been drawn today.
        public static string LastShownLabel()
        {
            if (ShownCount == 0) return "";
            return "last one at " + ShownAt.ToString("HH:mm");
        }

        /** "2026-12-13 09:47:12  Lecture starting soon  |  ..." — the file is written one line per card. */
        static void ReadBack()
        {
            if (readBack) return;
            readBack = true;
            try
            {
                string path = Path.Combine(Settings.SettingsDir, LogName);
                if (!File.Exists(path)) return;
                string today = DateTime.Now.ToString("yyyy-MM-dd");
                string[] lines;
                lock (fileGate) lines = File.ReadAllLines(path, Encoding.UTF8);
                foreach (string raw in lines)
                {
                    if (!raw.StartsWith(today + " ", StringComparison.Ordinal) || raw.Length < 16) continue;
                    DateTime at;
                    if (!DateTime.TryParseExact(today + " " + raw.Substring(11, 5),
                            "yyyy-MM-dd HH:mm", null, System.Globalization.DateTimeStyles.None, out at)) continue;
                    shownCount++;
                    if (at >= shownAt)
                    {
                        shownAt = at;
                        string rest = raw.Length > 19 ? raw.Substring(19) : "";
                        int cut = rest.IndexOf("  |  ", StringComparison.Ordinal);
                        shownTitle = cut > 0 ? rest.Substring(0, cut) : rest;
                    }
                }
            }
            catch { }
        }

        /// Draws one reminder. Returns false when it was a repeat of the card already on screen.
        public static bool Show(string title, string body, Action onClick)
        {
            return Show(title, body, onClick, HoldMilliseconds);
        }

        public static bool Show(string title, string body, Action onClick, int holdMilliseconds)
        {
            string clean = (title ?? "").Trim();
            if (clean.Length == 0) clean = Settings.AppName;
            string text = (body ?? "").Trim();
            string key = clean + "|" + text;

            // The page and this app can both hand over the same class, and the server repeats a
            // reminder every couple of minutes while a class is not being cast. Identical words inside
            // this window are the same reminder, not a second one.
            if (key == lastKey && (DateTime.Now - lastAt).TotalSeconds < RepeatSeconds) return false;
            lastKey = key;
            lastAt = DateTime.Now;

            var card = new PopupForm(clean, text, onClick, holdMilliseconds);
            lock (live)
            {
                while (live.Count >= MaxVisible)
                {
                    var oldest = live[0];
                    live.RemoveAt(0);
                    try { oldest.CloseQuietly(); } catch { }
                }
                live.Add(card);
                RestackAll();
            }
            card.ShowAbove();

            ShownAt = DateTime.Now;
            ShownTitle = clean;
            ShownCount++;
            Log(clean, text);
            return true;
        }

        /// A card finished with (timed out, clicked or dismissed): it stops holding its place.
        internal static void Retired(PopupForm card)
        {
            lock (live)
            {
                int at = live.IndexOf(card);
                if (at < 0) return;
                live.RemoveAt(at);
                RestackAll();
            }
        }

        /// Where this card goes: the newest card sits just above the taskbar, older ones above it.
        ///
        /// A card's place depends only on the cards NEWER than it (which already hold the space nearest
        /// the taskbar) and never on its own current position. The first version looked at every other
        /// card in the list, which included the card being moved: each re-layout nudged it up by the
        /// gap, so three reminders that should have sat in the corner ended up creeping into the middle
        /// of the screen. Restack() therefore runs newest first.
        internal static Rectangle BottomUp(PopupForm card, int width, int height)
        {
            Screen screen = Screen.PrimaryScreen;
            Rectangle area = screen.WorkingArea;
            int gap = 8;
            int bottom = area.Bottom - 12;
            lock (live)
            {
                int at = live.IndexOf(card);
                for (int i = live.Count - 1; i > at; i--)
                {
                    int above = live[i].Top;
                    if (above > 0) bottom = Math.Min(bottom, above - gap);
                }
            }
            int top = bottom - height;
            int floor = area.Top + 8;
            if (top < floor) top = floor;
            return new Rectangle(area.Right - width - 12, top, width, height);
        }

        /// One line per card, kept beside the settings so a campus can be told whether a reminder
        /// really reached a laptop without watching for it. Only today's lines are kept.
        static void Log(string title, string body)
        {
            try
            {
                string folder = Settings.SettingsDir;
                Directory.CreateDirectory(folder);
                string path = Path.Combine(folder, LogName);
                string today = DateTime.Now.ToString("yyyy-MM-dd");
                lock (fileGate)
                {
                    var keep = new List<string>();
                    if (File.Exists(path))
                    {
                        foreach (string raw in File.ReadAllLines(path, Encoding.UTF8))
                        {
                            if (raw.StartsWith(today + " ", StringComparison.Ordinal)) keep.Add(raw);
                        }
                    }
                    keep.Add(today + " " + DateTime.Now.ToString("HH:mm:ss") + "  " + title + "  |  " + body);
                    File.WriteAllLines(path, keep.ToArray(), Encoding.UTF8);
                }
            }
            catch { }
        }

        /// <summary>
        /// Puts every open card back in its place, newest first: a card is placed above the cards
        /// nearer the taskbar than itself, so those have to be settled before it is measured.
        /// (Locks are nested on purpose - the same thread already holds the list.)
        static void RestackAll()
        {
            lock (live)
            {
                for (int i = live.Count - 1; i >= 0; i--) live[i].Restack();
            }
        }

        /// <summary>
        /// The card window: no title bar, no taskbar button, no Alt-Tab entry, no focus when it
        /// appears - only the message, drawn here rather than handed to the Windows shell.
        /// </summary>
        internal sealed class PopupForm : Form
        {
            const int ExNoActivate = 0x08000000;
            const int ExToolWindow = 0x00000080;
            /// The soft shadow under the card. Note which half of the number pair this is: the drop
            /// shadow is a CLASS style (0x00020000), and the extended style with that same value
            /// (WS_EX_LAYERED) is the one that made the first version of this card invisible -
            /// a layered window draws nothing at all until someone sets its alpha, and nothing here
            /// ever does. Windows draws the shadow for a plain window on its own.
            const int ClassDropShadow = 0x00020000;

            readonly Action onClick;
            readonly string title, body;
            readonly int hold;
            readonly float scale;

            int remaining;
            bool done;
            Rectangle dismiss;
            Rectangle card;
            readonly Timer ticker = new Timer();

            readonly Font titleFont, bodyFont, footFont;
            static readonly Color Ink = Color.FromArgb(41, 0, 68);        // headings
            static readonly Color Body = Color.FromArgb(59, 42, 80);      // the message
            static readonly Color Brand = Color.FromArgb(138, 42, 120);   // "click to open"
            static readonly Color Edge = Color.FromArgb(224, 216, 230);
            static readonly Color Tile = Color.FromArgb(41, 0, 68);

            public PopupForm(string title, string body, Action onClick, int holdMilliseconds)
            {
                this.title = title;
                this.body = body;
                this.onClick = onClick;
                this.hold = holdMilliseconds;
                this.remaining = holdMilliseconds;

                using (var probe = Graphics.FromHwnd(IntPtr.Zero)) scale = probe.DpiX / 96f;
                if (scale < 1f) scale = 1f;

                // Points scale with the display on their own; the pixel layout below is scaled to match.
                titleFont = new Font("Segoe UI", 11.5f, FontStyle.Bold, GraphicsUnit.Point);
                bodyFont = new Font("Segoe UI", 10f, FontStyle.Regular, GraphicsUnit.Point);
                footFont = new Font("Segoe UI", 9f, FontStyle.Italic, GraphicsUnit.Point);

                SuspendLayout();
                FormBorderStyle = FormBorderStyle.None;
                StartPosition = FormStartPosition.Manual;
                ShowInTaskbar = false;
                TopMost = true;
                BackColor = Color.White;
                Cursor = Cursors.Hand;
                DoubleBuffered = true;
                KeyPreview = true;
                ClientSize = Measure();
                ResumeLayout(false);
                ApplyShape();

                ticker.Interval = 250;
                ticker.Tick += delegate { Tick(); };
            }

            protected override CreateParams CreateParams
            {
                get
                {
                    CreateParams cp = base.CreateParams;
                    cp.ExStyle |= ExNoActivate | ExToolWindow;
                    cp.ClassStyle |= ClassDropShadow;
                    return cp;
                }
            }

            int Pad { get { return (int)(16 * scale); } }
            int Bar { get { return Math.Max(4, (int)(5 * scale)); } }
            /// How round the corners are. Rounded enough to read as a card rather than a message box,
            /// not so round that the first line of text starts crowding the edge.
            int Radius { get { return Math.Max(6, (int)(16 * scale)); } }

            /// A rectangle with all four corners replaced by quarter circles. Used twice: as the window
            /// region (so the corners are really not there - the desktop shows through and a click on a
            /// clipped corner goes to the window underneath) and as the drawn edge.
            static GraphicsPath RoundPath(Rectangle r, int radius)
            {
                int d = radius * 2;
                if (d > r.Width) d = r.Width;
                if (d > r.Height) d = r.Height;
                var path = new GraphicsPath();
                path.AddArc(r.X, r.Y, d, d, 180, 90);
                path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
                path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
                path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
                path.CloseFigure();
                return path;
            }

            /// Cuts the window itself to the card shape. Without this the corners are only painted
            /// white, which on any wallpaper that is not white is a square card with a square shadow.
            void ApplyShape()
            {
                try
                {
                    using (var path = RoundPath(new Rectangle(0, 0, ClientSize.Width, ClientSize.Height), Radius))
                        Region = new Region(path);
                }
                catch { }   // a card that cannot be rounded is still a card
            }

            protected override void OnSizeChanged(EventArgs e)
            {
                base.OnSizeChanged(e);
                ApplyShape();
            }

            /// How tall one line of this font is, in screen pixels at this display's scaling. Asked of
            /// the dpi rather than of a Graphics, because the card is measured before it has a handle.
            int LineH(Font f) { return (int)Math.Ceiling(f.GetHeight(96f * scale)); }

            /// Card size, from the words in it: the width is a share of the screen, the height is
            /// whatever the message needs (title + message + footer), never more than half the screen.
            Size Measure()
            {
                Rectangle area = Screen.PrimaryScreen.WorkingArea;
                int width = (int)(380 * scale);
                int widest = area.Width - 60;
                if (width > widest) width = widest;
                int content = width - Pad * 2;
                int titleHeight = LineH(titleFont) + 2;

                var flags = TextFormatFlags.WordBreak | TextFormatFlags.TextBoxControl
                    | TextFormatFlags.NoPrefix | TextFormatFlags.EndEllipsis;
                Size text = TextRenderer.MeasureText(body.Length > 0 ? body : " ", bodyFont,
                    new Size(content - (int)(38 * scale), 0), flags);

                int height = Pad + titleHeight + (int)(6 * scale) + Math.Max((int)(38 * scale), text.Height)
                    + (int)(12 * scale) + LineH(footFont) + Pad + Bar;
                int cap = area.Height / 2;
                if (height > cap) height = cap;
                return new Size(width, height);
            }

            /// Places the card and shows it without taking the focus from whatever is being presented.
            public void ShowAbove()
            {
                Restack();
                Show();
                ticker.Start();
            }

            /// Moves to the current place in the stack (called when another card opens above or closes).
            public void Restack()
            {
                card = ReminderPopup.BottomUp(this, ClientSize.Width, ClientSize.Height);
                Location = new Point(card.X, card.Y);
            }

            void Tick()
            {
                if (done) { ticker.Stop(); return; }
                // Re-assert topmost: a full-screen presentation is itself topmost, and a reminder that
                // hides behind it is a reminder nobody sees.
                TopMost = true;
                if (RectangleToScreen(ClientRectangle).Contains(Cursor.Position)) return;  // held
                remaining -= ticker.Interval;
                if (remaining <= 0) Finish(false);
            }

            protected override void OnMouseDown(MouseEventArgs e)
            {
                base.OnMouseDown(e);
                if (dismiss.Contains(e.Location)) { Finish(false); return; }
                Finish(true);
            }

            protected override void OnKeyDown(KeyEventArgs e)
            {
                base.OnKeyDown(e);
                if (e.KeyCode == Keys.Escape) Finish(false);
                else if (e.KeyCode == Keys.Enter || e.KeyCode == Keys.Space) Finish(true);
            }

            /// Clicked (open the portal) or simply finished. The action runs before the card goes away,
            /// so a slow portal start cannot be blamed on the card closing.
            void Finish(bool opened)
            {
                if (done) return;
                done = true;
                ticker.Stop();
                ReminderPopup.Retired(this);
                try { Close(); } catch { }
                if (opened && onClick != null)
                {
                    try { onClick(); } catch { }
                }
            }

            /// Called by the stack when too many cards are open at once.
            public void CloseQuietly()
            {
                if (done) return;
                done = true;
                ticker.Stop();
                try { Close(); } catch { }
            }

            protected override void OnPaintBackground(PaintEventArgs e)
            {
                e.Graphics.Clear(Color.White);
            }

            protected override void OnPaint(PaintEventArgs e)
            {
                Graphics g = e.Graphics;
                int w = ClientSize.Width, h = ClientSize.Height;
                int r = Radius;

                // The whole card is one rounded shape. Text draws with its own smoothing, so the
                // antialiasing here is only switched on while the shape itself is painted.
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.PixelOffsetMode = PixelOffsetMode.Half;
                using (var shape = RoundPath(new Rectangle(0, 0, w, h), r))
                {
                    using (var back = new SolidBrush(Color.White)) g.FillPath(back, shape);

                    // The Nexora purple band along the top: the card is recognisable as ours before it
                    // is readable. Clipped to the shape, so its top corners curve with the card.
                    var saved = g.Save();
                    g.SetClip(shape);
                    using (var accent = new SolidBrush(Color.FromArgb(80, 0, 113)))
                        g.FillRectangle(accent, 0, 0, w, Bar);
                    g.Restore(saved);

                    // The pale edge, drawn just inside the cut line. The window region clips pixel hard,
                    // so a stroke sitting exactly on that line loses its smooth outer pixels and the
                    // corner comes out jagged; a pixel or two inside, and the curve stays clean.
                    int inset = Math.Max(1, (int)Math.Round(scale));
                    using (var edge = RoundPath(
                            new Rectangle(inset, inset, w - inset * 2 - 1, h - inset * 2 - 1),
                            Math.Max(3, r - inset)))
                    using (var pen = new Pen(Edge, Math.Max(1f, scale)))
                        g.DrawPath(pen, edge);
                }
                g.SmoothingMode = SmoothingMode.None;
                g.PixelOffsetMode = PixelOffsetMode.Default;

                int iconSide = (int)(34 * scale);
                int x = Pad, y = Bar + Pad;
                Bitmap mark = AppIcon.Artwork((int)(iconSide * scale));
                if (mark != null)
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.DrawImage(mark, x, y, iconSide, iconSide);
                    mark.Dispose();
                }
                else
                {
                    using (var tile = new SolidBrush(Tile)) g.FillRectangle(tile, x, y, iconSide, iconSide);
                }

                int textX = x + iconSide + (int)(10 * scale);
                var flags = TextFormatFlags.NoPrefix | TextFormatFlags.TextBoxControl;
                TextRenderer.DrawText(g, title, titleFont, new Rectangle(textX, y - 2, w - textX - (int)(26 * scale), LineH(titleFont) + 4),
                    Ink, Color.Transparent, flags | TextFormatFlags.EndEllipsis);

                int bodyY = y + LineH(titleFont) + (int)(6 * scale);
                var bodyFlags = flags | TextFormatFlags.WordBreak | TextFormatFlags.EndEllipsis;
                Size bodyBox = new Size(w - textX - Pad, h - bodyY - (int)(34 * scale));
                TextRenderer.DrawText(g, body, bodyFont, new Rectangle(textX, bodyY, bodyBox.Width, bodyBox.Height),
                    Body, Color.Transparent, bodyFlags);

                string foot = onClick != null
                    ? "Click this card to open the Faculty Portal"
                    : "Click to close";
                int footY = h - Pad - LineH(footFont);
                TextRenderer.DrawText(g, foot, footFont, new Rectangle(Pad, footY, w - Pad * 2, LineH(footFont) + 2),
                    Brand, Color.Transparent, flags | TextFormatFlags.EndEllipsis);

                // The corner cross, for somebody who wants it gone without opening anything.
                int cross = (int)(16 * scale);
                dismiss = new Rectangle(w - Pad - cross, Bar + Pad - (int)(2 * scale), cross, cross);
                using (var pen = new Pen(Color.FromArgb(150, 130, 160), Math.Max(1, (int)(scale))))
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.DrawLine(pen, dismiss.Left, dismiss.Top, dismiss.Right, dismiss.Bottom);
                    g.DrawLine(pen, dismiss.Right, dismiss.Top, dismiss.Left, dismiss.Bottom);
                    g.SmoothingMode = SmoothingMode.None;
                }
            }

            protected override void Dispose(bool disposing)
            {
                if (disposing)
                {
                    try { ticker.Dispose(); } catch { }
                    try { titleFont.Dispose(); } catch { }
                    try { bodyFont.Dispose(); } catch { }
                    try { footFont.Dispose(); } catch { }
                }
                base.Dispose(disposing);
            }
        }
    }
}
