using System;
using System.Drawing;
using System.Windows.Forms;

namespace NexoraSmartCast
{
    /// <summary>
    /// The tray icon, its menu, and the reminders. Nothing else: it holds no login, no token and no
    /// lecture data, and it cannot start a cast (the browser makes a person choose the window).
    /// </summary>
    internal sealed class TrayApp : IDisposable
    {
        readonly NotifyIcon tray;
        readonly Timer drain;
        readonly ReminderListener listener;
        ToolStripMenuItem autoItem;
        ToolStripMenuItem serverItem;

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
        }

        void Show(string title, string body)
        {
            try
            {
                tray.ShowBalloonTip(12000, title, body, ToolTipIcon.Info);
                tray.Visible = false;
                tray.Visible = true;
            }
            catch { }
        }

        void SelfReminder()
        {
            Show(Settings.AppName, "Reminders are working. Open the Faculty Portal when your class starts.");
        }

        /// One nudge the first time, so nobody has to guess what the icon is for.
        public void StartupHint()
        {
            if (!Settings.HasServer) Show(Settings.AppName, "Right-click this icon and set the campus server address, then open the Faculty Portal.");
        }

        public void OpenPortal()
        {
            if (!Settings.HasServer)
            {
                if (!SetAddress()) return;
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
            Show(Settings.AppName, "Server set to " + Settings.ServerUrl);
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
            tray.Visible = false;
            Application.Exit();
        }

        public void Dispose()
        {
            try { drain.Dispose(); } catch { }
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
