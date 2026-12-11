using System;
using System.Drawing;
using System.IO;
using System.Threading;
using System.Windows.Forms;

namespace NexoraSmartCast
{
    /// The work a progress window runs. It is handed the window so it can say which step it is on.
    internal delegate void SetupWork(InstallWindow window);

    /// <summary>
    /// The setup window itself: the Nexora banner at the top, one line saying what is happening right
    /// now, a green bar that fills up as the steps finish, and a Close button when it is over.
    ///
    /// This exists because a setup that scrolls text in a black command window does not look like
    /// software - faculty could not tell whether it had worked, whether it wanted an answer, or whether
    /// it had frozen. The window says the same thing in the order a person reads it: what is being
    /// installed, how far along it is, where it went, and how to take it out again.
    ///
    /// The work runs on its own thread (an STA one, because the shortcuts are made through Windows
    /// Script Host, which needs an apartment) so the window keeps painting while files are copied;
    /// every update comes back to the window's own thread.
    /// </summary>
    internal sealed class InstallWindow : Form
    {
        // Everything below is written in design units - the pixels this window wants on a plain 96dpi
        // screen - and multiplied by `scale` before it is used. That has to happen, because a laptop set
        // to 150% display scaling (the usual on a modern screen) makes Windows draw the TEXT one and a
        // half times bigger on its own, while hand-placed boxes stay the size they were written at. The
        // words then no longer fit: the closing sentence lost its last word and the line under it was
        // sliced in half. Scaling the boxes with the text keeps them matched at 100, 125, 150 and 200%.
        const int HeaderHeight = 80;
        const int CurrentRoom = 58;     // how far the "what is happening now" line may grow: three lines
        const int DetailRoom = 78;      // and the small grey block under the bar: four lines

        static readonly Color Brand = Color.FromArgb(41, 0, 68);
        static readonly Color Ink = Color.FromArgb(28, 20, 42);
        static readonly Color Muted = Color.FromArgb(104, 96, 118);
        static readonly Color Fail = Color.FromArgb(150, 26, 26);

        readonly float scale;
        readonly Label current;
        readonly Label count;
        readonly Label detail;
        readonly ProgressBar bar;
        readonly Button close;
        readonly System.Windows.Forms.Timer closing;
        readonly string heading;
        readonly string[] steps;
        int done;
        bool finished;
        int exitCode;

        InstallWindow(string heading, string subtitle, string[] steps)
        {
            this.heading = heading;
            this.steps = steps;
            scale = ScaleFactor();

            Text = heading;
            Font = new Font("Segoe UI", 9F);
            BackColor = Color.White;
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = true;
            StartPosition = FormStartPosition.CenterScreen;
            TopMost = true;
            ControlBox = false;              // until the work is over: nothing to click before then
            ClientSize = new Size(S(520), S(302));
            Icon = AppArt();

            var header = new Panel();
            header.SetBounds(0, 0, ClientSize.Width, S(HeaderHeight));
            header.BackColor = Brand;

            var picture = new PictureBox();
            picture.SetBounds(S(22), S(19), S(42), S(42));
            // Zoom, not Stretch: the mark is wider than tall, and stretching pulled it square, which is
            // the other half of why it looked wrong next to the name.
            picture.SizeMode = PictureBoxSizeMode.Zoom;
            picture.BackColor = Color.Transparent;
            picture.Image = BannerArt();
            if (picture.Image == null && Icon != null) picture.Image = Icon.ToBitmap();

            var title = new Label();
            title.Text = Settings.AppName;
            title.Font = new Font("Segoe UI", 12.75F, FontStyle.Bold);
            title.ForeColor = Color.White;
            title.AutoSize = false;
            title.SetBounds(S(76), S(14), S(420), S(26));

            var sub = new Label();
            sub.Text = subtitle;
            sub.ForeColor = Color.FromArgb(203, 192, 222);
            sub.AutoSize = false;
            sub.SetBounds(S(76), S(44), S(424), S(20));

            header.Controls.Add(picture);
            header.Controls.Add(title);
            header.Controls.Add(sub);

            current = new Label();
            current.Text = "Starting…";
            current.Font = new Font("Segoe UI", 9.75F);
            current.ForeColor = Ink;
            current.AutoSize = false;
            // Tall enough for three lines rather than one: a Windows error message is long, and the
            // point of this window is that the person can read what it said.
            current.SetBounds(S(24), S(92), S(366), S(22));

            count = new Label();
            count.Text = "of " + steps.Length;
            count.ForeColor = Muted;
            count.TextAlign = ContentAlignment.TopRight;
            count.AutoSize = false;
            count.SetBounds(S(398), S(95), S(98), S(20));

            bar = new ProgressBar();
            bar.Style = ProgressBarStyle.Continuous;
            bar.SetBounds(S(24), S(158), S(472), S(18));

            detail = new Label();
            detail.Text = "This takes a few seconds.";
            detail.ForeColor = Muted;
            detail.AutoSize = false;
            detail.SetBounds(S(24), S(184), S(472), S(20));

            close = new Button();
            close.Text = "Close";
            close.SetBounds(S(406), S(266), S(90), S(28));
            close.Enabled = false;
            close.Click += delegate { Close(); };

            closing = new System.Windows.Forms.Timer();
            closing.Interval = 9000;
            closing.Tick += delegate { Close(); };

            Controls.Add(header);
            Controls.Add(current);
            Controls.Add(count);
            Controls.Add(bar);
            Controls.Add(detail);
            Controls.Add(close);
        }

        /// <summary>
        /// Shows the window, runs the work, and returns the program's exit code (0 when it worked).
        /// The window is painted before the work starts, so even a fast install is seen.
        /// </summary>
        public static int Run(string heading, string subtitle, string[] steps, SetupWork work)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using (var window = new InstallWindow(heading, subtitle, steps))
            {
                window.HandleCreated += delegate
                {
                    var worker = new Thread(new ThreadStart(delegate { window.RunWork(work); }));
                    worker.IsBackground = true;
                    worker.SetApartmentState(ApartmentState.STA);
                    worker.Name = "nexora-setup-work";
                    worker.Start();
                };
                Application.Run(window);
                return window.exitCode;
            }
        }

        /// Says "step index of N: <text>". Steps are counted from one, the way the line reads.
        public void Report(int index, string text)
        {
            OnUi(delegate
            {
                int at = Math.Min(Math.Max(index, 0), steps.Length);
                if (at < done) return;              // a slower step finishing late must drag the bar back
                done = at;
                current.Text = text;
                Fit(current, S(CurrentRoom));
                count.Text = "Step " + at + " of " + steps.Length;
                bar.Value = (int)Math.Round(100.0 * at / steps.Length);
            });
        }

        /// The small grey line under the bar: where files went, which address was saved.
        public void Note(string text)
        {
            OnUi(delegate
            {
                detail.Text = text;
                Fit(detail, S(DetailRoom));
            });
        }

        /// Ends the run: the bar full, a final sentence, and Close enabled.
        public void Finish(bool ok, string summary, string extra, int code)
        {
            OnUi(delegate
            {
                finished = true;
                exitCode = code;
                done = steps.Length;
                bar.Value = 100;
                count.Text = ok ? "Done" : "Stopped";
                current.Text = summary;
                current.ForeColor = ok ? Ink : Fail;
                Fit(current, S(CurrentRoom));
                detail.Text = extra;
                detail.ForeColor = ok ? Muted : Fail;
                Fit(detail, S(DetailRoom));
                Text = heading + (ok ? " — complete" : " — could not finish");
                ControlBox = true;
                close.Enabled = true;
                close.Select();
                if (ok) closing.Start();            // it tidies itself away once the app has opened
            });
        }

        void RunWork(SetupWork work)
        {
            try
            {
                work(this);
                exitCode = 0;
            }
            catch (Exception ex)
            {
                exitCode = 1;
                Finish(false, Describe(ex),
                    "Nothing else on this laptop was changed. Try again, or ask your IT desk; the "
                    + "message above says what Windows objected to.", 1);
            }
        }

        /// An error a person can act on: the file or folder it was about, not a stack of frames.
        static string Describe(Exception ex)
        {
            string message = ex.Message == null ? "" : ex.Message.TrimEnd('.', ' ');
            if (ex is FileNotFoundException && ex.Message.Length > 0) return "A file was not there: " + message;
            if (ex is UnauthorizedAccessException) return "Windows would not allow that: " + message;
            return message.Length == 0 ? "Something went wrong." : message;
        }

        void OnUi(MethodInvoker action)
        {
            try
            {
                if (!IsHandleCreated) { action(); return; }
                if (InvokeRequired) BeginInvoke(action);
                else action();
            }
            catch { }   // the window was closed while the work was still talking to it
        }

        /// How big to draw the layout: 1 on a plain screen, 1.5 on one set to 150%, 2 at 200%.
        /// Fonts are left in points because Windows scales those by itself; only the hand-placed
        /// positions and sizes need this.
        static float ScaleFactor()
        {
            try
            {
                using (var screen = Graphics.FromHwnd(IntPtr.Zero))
                {
                    float dpi = screen.DpiX;
                    if (dpi < 96F || dpi > 384F) return 1F;   // nonsense reading: keep the plain layout
                    return (float)Math.Round(dpi / 96F, 3);
                }
            }
            catch { return 1F; }
        }

        /// A position or size written above, in real pixels for this screen.
        int S(int design)
        {
            return (int)Math.Round(design * scale);
        }

        /// Lets a label grow downwards to hold the whole of its text, up to a limit, so a long Windows
        /// sentence is wrapped and read instead of being cut off mid-word or mid-line.
        static void Fit(Label label, int maxHeight)
        {
            try
            {
                Size needed = TextRenderer.MeasureText(label.Text, label.Font,
                    new Size(label.Width, 0), TextFormatFlags.WordBreak | TextFormatFlags.NoPadding);
                label.Height = Math.Min(Math.Max(label.Height, needed.Height + 2), maxHeight);
            }
            catch { }   // a label that cannot be measured keeps the height it was built with
        }

        /// The Nexora mark, from the .ico this setup carries, for the title bar and the banner.
        static Icon AppArt()
        {
            try
            {
                using (var stream = typeof(InstallWindow).Assembly.GetManifestResourceStream("NexoraApp.ico"))
                {
                    if (stream == null) return null;
                    using (var whole = new Icon(stream))
                        return new Icon(whole, 32, 32);
                }
            }
            catch { return null; }
        }

        /// <summary>
        /// The picture for the banner, at 128 pixels: a copy of the same artwork, made at a size larger
        /// than the banner is ever drawn. The .ico's small frames are meant for a tray corner, and
        /// enlarging one of them to banner size is what made the logo look like a blurred smudge rather
        /// than the Nexora mark - the thin arcs were thrown away at 32 pixels and nothing can put them
        /// back. Art this size is only ever reduced, which is where the detail survives.
        /// </summary>
        static Image BannerArt()
        {
            try
            {
                using (var stream = typeof(InstallWindow).Assembly.GetManifestResourceStream("NexoraSetupArt.png"))
                {
                    if (stream == null) return null;
                    using (var loaded = Image.FromStream(stream))
                        return new Bitmap(loaded);   // a copy: the stream is closed when this method ends
                }
            }
            catch { return null; }
        }

        /// Closing half way through can leave a half-copied program, so it is talked out of rather
        /// than allowed. (The work itself cannot be stopped part way through a file copy.)
        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!finished && !e.CloseReason.Equals(CloseReason.WindowsShutDown))
            {
                e.Cancel = true;
                MessageBox.Show("The setup is still working. Let it finish - stopping now can leave a "
                    + "half-installed copy that has to be removed by hand.",
                    Settings.AppName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            closing.Stop();
            base.OnFormClosing(e);
        }
    }
}
