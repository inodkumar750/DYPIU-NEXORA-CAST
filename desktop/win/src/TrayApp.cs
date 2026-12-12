using System;
using System.Drawing;
using System.Windows.Forms;

namespace NexoraSmartCast
{
    /// <summary>
    /// The tray icon, its menu, and the reminders. Nothing else: it starts no cast (the browser makes
    /// a person choose the window), it never types a password, and it shows no lecture list — it draws
    /// the reminder card for lectures the campus server has already decided are due.
    ///
    /// It used to chase the portal window: because only a live page could work out what was due, a
    /// closed window meant silent reminders, so the app reopened it during teaching hours. The app
    /// asks the server itself now (AlertPoller, with the session the page hands over once), so there
    /// is nothing to chase and no window to explain. "Open Faculty Portal" is left for when the
    /// teacher wants the page — to start the cast.
    /// </summary>
    internal sealed class TrayApp : IDisposable
    {
        readonly NotifyIcon tray;
        readonly Timer drain;
        readonly ReminderListener listener;
        ToolStripMenuItem autoItem;
        ToolStripMenuItem remindItem;
        ToolStripMenuItem serverItem;
        int drainTicks;

        public TrayApp(ReminderListener reminderListener)
        {
            listener = reminderListener;

            var menu = new ContextMenuStrip();
            menu.Items.Add("Open Faculty Portal", null, delegate { OpenPortal(); });
            menu.Items.Add(new ToolStripSeparator());
            serverItem = new ToolStripMenuItem("Campus server: not set");
            serverItem.Enabled = false;
            menu.Items.Add(serverItem);
            menu.Items.Add("Set server address…", null, delegate { SetAddress(); });
            autoItem = new ToolStripMenuItem("Start with Windows", null, delegate { ToggleAuto(); });
            autoItem.Checked = Autostart.IsEnabled();
            menu.Items.Add(autoItem);
            remindItem = new ToolStripMenuItem("Class reminders:");
            remindItem.Enabled = false;   // a line to read, not a switch: reminders are simply on
            remindItem.ToolTipText = "About ten minutes before a class of yours starts, and again when it starts,"
                + Environment.NewLine
                + "this app asks the campus server and shows a notification — with every Nexora window closed."
                + Environment.NewLine
                + "It needs the Faculty Portal opened and signed in on this laptop once, to pick up your session."
                + Environment.NewLine
                + "Click a reminder card to open the Faculty Portal. Cards drawn today are listed in"
                + Environment.NewLine
                + "reminders-shown.txt, in the Nexora Smart Cast folder in your AppData folder.";
            menu.Items.Add(remindItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Send me a test reminder", null, delegate { SelfReminder(); });
            menu.Items.Add("Quit", null, delegate { Quit(); });

            tray = new NotifyIcon();
            tray.Icon = AppIcon.Make();
            tray.Text = Settings.AppName;
            tray.ContextMenuStrip = menu;
            tray.Visible = true;
            tray.BalloonTipClicked += delegate { OpenPortal(); };

            // The listener runs on its own thread; a notification has to be drawn from this thread.
            drain = new Timer();
            drain.Interval = 700;
            drain.Tick += delegate { Drain(); };
            drain.Start();

            // The server is asked on its own thread: a slow campus network must not freeze the tray.
            AlertPoller.Start();

            RefreshMenu();
        }

        void RefreshMenu()
        {
            if (Settings.HasServer)
            {
                string label = "Campus server: " + (string.IsNullOrEmpty(Settings.CampusName)
                    ? Settings.Origin
                    : Settings.CampusName + " (" + Settings.Origin + ")");
                serverItem.Text = label.Length > 70 ? label.Substring(0, 70) + "…" : label;
            }
            else
            {
                serverItem.Text = "Campus server: not set — choose Set server address";
            }
            autoItem.Checked = Autostart.IsEnabled();
            string state = Session.Status();
            string hint = AlertPoller.Hint;
            // Naming the last card that actually appeared is the difference between "reminders: on" and
            // proof: a teacher who watched for one and missed it can see here that it did come.
            string last = ReminderPopup.LastShownLabel();
            string line = "Class reminders: " + (hint.Length > 0 ? hint : state);
            remindItem.Text = last.Length > 0 ? line + " — " + last : line;
        }

        void Drain()
        {
            int shown = 0;
            string title, body;
            while (NotificationQueue.TryDequeue(out title, out body) && shown < 3)
            {
                shown++;
                Show(title, body);
            }
            // Somebody double-clicked the shortcut while this copy was already running: it asked this
            // one to show the portal, which is what they meant by opening the app.
            if (OpenRequests.Take()) OpenPortal();
            // The reminders line is the one thing here worth keeping fresh: it tells a teacher, without
            // opening anything, whether the app has a session to ask the server with. Every few seconds
            // is enough, and it reads a couple of small files, so it is not done on every drain.
            drainTicks++;
            if (drainTicks % 20 == 0) RefreshMenu();
        }

        /// A reminder: drawn by the app, and clicking it opens the Faculty Portal.
        ///
        /// Windows' own balloon channel is kept only as a fallback for the case where drawing fails.
        /// It is not the first choice any more because it cannot be trusted to appear at all - on the
        /// laptops this has been checked on, Windows accepted the balloon and the toast and drew
        /// neither, while telling the caller nothing had gone wrong. The old `Visible = false;
        /// Visible = true;` pair that used to sit here was an attempt to work around that; it did not
        /// work, and toggling the icon also drops a balloon that is already on its way.
        void Show(string title, string body)
        {
            try
            {
                if (ReminderPopup.Show(title, body, OpenPortal)) return;
            }
            catch { }
            try { tray.ShowBalloonTip(12000, title, body, ToolTipIcon.Info); } catch { }
        }

        /// Something to read rather than a reminder: it opens nothing when clicked, because the
        /// message is usually the bad news that opening something would not fix.
        void Say(string title, string body)
        {
            try
            {
                if (ReminderPopup.Show(title, body, null, 10000)) return;
            }
            catch { }
            try { tray.ShowBalloonTip(10000, title, body, ToolTipIcon.Info); } catch { }
        }

        void SelfReminder()
        {
            Show(Settings.AppName, "Notifications from this app are working." + (Session.HasToken
                ? " A real reminder arrives about ten minutes before your class, with the portal closed."
                : " Open the Faculty Portal and sign in once, and this app will remind you before every class after that."));
        }

        /// One nudge the first time, so nobody has to guess what the icon is for. Only on a laptop that
        /// has never had the portal at all: a session that merely expired is reported by the poller.
        public void StartupHint()
        {
            if (!Settings.HasServer)
            {
                Show(Settings.AppName, "Right-click this icon and set the campus server address, then open the Faculty Portal.");
                return;
            }
            if (!Session.HasToken && !PortalBeat.SeenEver)
            {
                Show(Settings.AppName, "Open the Faculty Portal and sign in once. After that this app reminds you about ten minutes before each of your classes, even with every Nexora window closed.");
            }
        }

        public void OpenPortal()
        {
            /* Read the settings file again on every open. The app keeps the address in memory from the
               moment it starts, so an address corrected afterwards (by the installer, or by this menu
               on another copy of the app) is not seen by a tray app already running - and it then
               opens a window on an address that has been dead for days, which looks like a broken app.
               One small file read, once per click, is cheap. */
            Settings.Load();
            PortalAddress.Forget();
            if (!Settings.HasServer)
            {
                if (!SetAddress()) return;
            }
            /* Asked before the window is opened, not after: a browser page against an address that
               answers nothing shows its own "Hmmm... can't reach this page" error, and a teacher
               takes that for a broken app. The card says what to do instead. */
            if (!PortalAddress.Reachable())
            {
                Say(Settings.AppName, "No Nexora server is answering at " + Settings.ServerUrl
                    + ". Start the server on this computer, or right-click this icon and set the address your IT desk gives you.");
                return;
            }
            /* Not Settings.PortalUrl: the plain campus address is an insecure origin, and a window
               opened on it cannot share the screen. PortalAddress picks the address this server can
               actually cast from (see PortalAddress.cs). */
            Browser.OpenPortal(PortalAddress.Resolve());
        }

        /// Asks for the campus address once. Returns true when something usable was saved.
        bool SetAddress()
        {
            string current = Settings.HasServer ? Settings.ServerUrl : "http://";
            string entered;
            if (!InputDialog.Ask("Nexora Smart Cast",
                    "Campus server address (ask your IT desk). Example: http://10.74.44.246:5000",
                    current, out entered))
            {
                return false;
            }
            string normalised = Addr.Normalize(entered);
            if (normalised.Length == 0)
            {
                MessageBox.Show("That address could not be read. Use something like http://10.74.44.246:5000",
                    Settings.AppName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return false;
            }
            Settings.ServerUrl = normalised;
            try { Settings.Save(); } catch { }
            RefreshMenu();
            Say(Settings.AppName, "Server set to " + Settings.ServerUrl);
            return true;
        }

        void ToggleAuto()
        {
            bool want = !autoItem.Checked;
            if (Autostart.Set(want)) autoItem.Checked = want;
        }

        public void Run()
        {
            Application.Run();
        }

        void Quit()
        {
            drain.Stop();
            AlertPoller.Stop();
            tray.Visible = false;
            Application.Exit();
        }

        public void Dispose()
        {
            try { drain.Dispose(); } catch { }
            AlertPoller.Stop();
            try { tray.Dispose(); } catch { }
        }
    }

    /// <summary>A one-line question box. Small on purpose — the app has exactly one setting to type.</summary>
    internal static class InputDialog
    {
        public static bool Ask(string title, string prompt, string value, out string result)
        {
            var box = new Form();
            box.Text = title;
            box.FormBorderStyle = FormBorderStyle.FixedDialog;
            box.StartPosition = FormStartPosition.CenterScreen;
            box.MinimizeBox = false;
            box.MaximizeBox = false;
            box.ShowInTaskbar = true;
            box.ClientSize = new Size(470, 122);

            var label = new Label();
            label.Text = prompt;
            label.AutoSize = false;
            label.SetBounds(12, 10, 446, 34);

            var field = new TextBox();
            field.Text = value ?? "";
            field.SetBounds(12, 48, 446, 24);
            field.SelectAll();

            var ok = new Button();
            ok.Text = "Save";
            ok.SetBounds(272, 86, 90, 26);
            ok.DialogResult = DialogResult.OK;

            var cancel = new Button();
            cancel.Text = "Cancel";
            cancel.SetBounds(368, 86, 90, 26);
            cancel.DialogResult = DialogResult.Cancel;

            box.AcceptButton = ok;
            box.CancelButton = cancel;
            box.Controls.Add(label);
            box.Controls.Add(field);
            box.Controls.Add(ok);
            box.Controls.Add(cancel);

            DialogResult how = box.ShowDialog();
            result = field.Text;
            box.Dispose();
            return how == DialogResult.OK;
        }
    }
}
