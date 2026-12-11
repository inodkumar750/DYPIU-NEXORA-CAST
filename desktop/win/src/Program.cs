using System;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace NexoraSmartCast
{
    internal static class Program
    {
        [STAThread]
        static int Main(string[] args)
        {
            Settings.UseModernTls();   // must be first: every https call below depends on it

            bool min = false;
            foreach (string a in args)
            {
                string key = a.ToLowerInvariant();
                if (key == "/selftest" || key == "--selftest") return SelfTest.Run();
                if (key == "/min" || key == "--min" || key == "/tray" || key == "/autostart") min = true;
            }

            Settings.Load();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            var listener = new ReminderListener();
            if (!listener.Start())
            {
                // Another copy already owns the reminder port: that one is the live app. Asked to open
                // by double-clicking the shortcut, this copy must hand the wish over rather than exit
                // without a word (that silence is what read as "the icon does nothing"). Started
                // quietly by Windows at logon (/min) nobody asked for anything, so that stays silent.
                if (!min) AlreadyRunning();
                return 0;
            }

            var tray = new TrayApp(listener);
            if (!min) tray.OpenPortal();
            tray.StartupHint();
            tray.Run();
            listener.Dispose();
            tray.Dispose();
            return 0;
        }

        /// <summary>
        /// This copy found another one already running (only one can hold 127.0.0.1:47811). The live
        /// copy is asked to open the Faculty Portal - the same thing this copy would have done - which
        /// is what somebody means when they double-click the Desktop icon a second time. That request
        /// is posted to the loopback address only and is answered by the tray app within a second.
        ///
        /// When nothing answers, the app is in a state this copy cannot fix (a hung copy, or some other
        /// program sitting on the port), so it says so plainly and says where the icon really is,
        /// instead of leaving the double-click with no result at all.
        /// </summary>
        static void AlreadyRunning()
        {
            bool answered = false;
            try
            {
                var request = (HttpWebRequest)WebRequest.Create(
                    "http://127.0.0.1:" + Settings.NotifyPort + "/open");
                request.Method = "POST";
                request.ContentLength = 0;
                request.Timeout = 1500;
                request.ReadWriteTimeout = 1500;
                using (var reply = (HttpWebResponse)request.GetResponse())
                {
                    answered = reply.StatusCode == HttpStatusCode.OK;
                }
            }
            catch { answered = false; }

            if (answered) return;   // the portal window is opening from the copy that is running
            MessageBox.Show(
                "Nexora Smart Cast is already running on this laptop, but it did not answer, so its "
                + "window could not be opened from here.\n\n"
                + "Its icon is in the taskbar corner at the bottom right of the screen (click the small "
                + "up arrow if the corner is folded away). Right-click that icon for the Faculty Portal, "
                + "the class reminders and the settings.",
                Settings.AppName, MessageBoxButtons.OK, MessageBoxIcon.Information);
        }
    }

    /// <summary>
    /// Proves the reminder path without a browser, a network or a login: start the listener, post a
    /// reminder to it the same way the portal does, take it back out of the queue. Run it after
    /// installing to show a faculty member that the app is really listening.
    /// </summary>
    internal static class SelfTest
    {
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool AttachConsole(int processId);

        public static int Run()
        {
            /* This is a windowless program, so a terminal that runs /selftest would get no output at all
               unless it asks for the console it was started from. Double-clicked there is no console and
               this quietly does nothing. */
            try { AttachConsole(-1); } catch { }
            // A campus name or a reminder can contain Hindi/Gujarati text: the console default is an
            // old DOS codepage, which turns those into "?" without this.
            try { Console.OutputEncoding = Encoding.UTF8; } catch { }
            Settings.Load();
            Say("Nexora Smart Cast self-test");
            Say("  settings  : " + Settings.SettingsPath
                + (File.Exists(Settings.SettingsPath) ? "" : "  (not created yet)"));
            Say("  server    : " + (Settings.HasServer ? Settings.ServerUrl : "(not set)"));
            // Which address the portal window will really open, and why it is not always the one above:
            // screen sharing needs a secure address (see PortalAddress.cs).
            Say("  portal    : " + (Settings.HasServer ? PortalAddress.Resolve() : "(not set)"));
            Say("  autostart : " + (Autostart.IsEnabled() ? "on" : "off"));
            // Whether this app can ask the server for reminders on its own. The session itself is never
            // printed - it is a live login - only whether one is held.
            Say("  reminders : " + Session.Status());

            var listener = new ReminderListener();
            if (!listener.Start())
            {
                Say("  FAIL      : another copy of the app is already running on port "
                    + Settings.NotifyPort + " - close it and run the self-test again.");
                return 1;
            }

            try
            {
                string health = Get("http://127.0.0.1:" + Settings.NotifyPort + "/health");
                Say("  /health   : " + health);
                if (!health.StartsWith("nexora"))
                {
                    Say("  FAIL      : the listener did not answer.");
                    return 1;
                }

                string body = "{\"title\":\"Self-test\",\"body\":\"This reminder came through the local listener.\"}";
                string answer = Post("http://127.0.0.1:" + Settings.NotifyPort + "/alert", body);
                Say("  /alert    : " + answer);

                string title = "", text = "";
                for (int i = 0; i < 20 && !NotificationQueue.TryDequeue(out title, out text); i++)
                {
                    Thread.Sleep(100);
                }
                if (title.Length == 0)
                {
                    Say("  FAIL      : the reminder was accepted but never queued.");
                    return 1;
                }
                Say("  queued    : " + title + " / " + text);

                // The portal answers on /beat to say a window of it is open; the self-test only
                // proves the route is there, so it asks for a probe that records nothing.
                string beat = Post("http://127.0.0.1:" + Settings.NotifyPort + "/beat-probe", "{}");
                Say("  /beat     : " + beat);
                Say("  portal    : " + PortalAge());
                Say("  OK        : reminders reach this laptop.");
                return 0;
            }
            catch (Exception ex)
            {
                Say("  FAIL      : " + ex.Message);
                return 1;
            }
            finally
            {
                listener.Dispose();
            }
        }

        /// How long ago a portal window last answered, in words a faculty member can act on. A window
        /// that is open notifies on its own; when none is, the app asks the server itself.
        ///
        /// /register is deliberately not posted here: it is the route the browser uses to hand over a
        /// session, and a test value would overwrite the teacher's real one. Its state is reported
        /// from what is already stored instead.
        static string PortalAge()
        {
            double seconds = PortalBeat.AgeSeconds;
            if (seconds > 1e12) return "the portal has never been opened on this laptop";
            if (seconds < 90) return "a portal window answered " + (int)seconds + " seconds ago (that window shows the reminders itself)";
            int minutes = (int)(seconds / 60);
            string quiet = minutes < 120 ? minutes + " minutes" : (minutes / 60) + " hours";
            return "the portal has been quiet for about " + quiet
                + (Session.HasToken ? " - the app asks the server for reminders itself" : " - and no session has been handed over yet, so nothing can be asked");
        }

        /// A tray app has no window and (from some terminals) no visible console, so the self-test
        /// writes every line twice: on the console when there is one, and into
        /// %APPDATA%\Nexora Smart Cast\selftest.log, which a faculty member can open and read.
        static void Say(string line)
        {
            Console.WriteLine(line);
            try
            {
                string folder = Path.GetDirectoryName(Settings.SettingsPath);
                Directory.CreateDirectory(folder);
                File.AppendAllText(Path.Combine(folder, "selftest.log"),
                    DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + line + Environment.NewLine,
                    Encoding.UTF8);
            }
            catch { }
        }

        static string Get(string url)
        {
            var request = (HttpWebRequest)WebRequest.Create(url);
            request.Timeout = 3000;
            using (var response = (HttpWebResponse)request.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
            {
                return reader.ReadToEnd().Trim();
            }
        }

        static string Post(string url, string body)
        {
            var request = (HttpWebRequest)WebRequest.Create(url);
            request.Method = "POST";
            request.ContentType = "text/plain; charset=utf-8";
            request.Timeout = 3000;
            byte[] payload = Encoding.UTF8.GetBytes(body);
            request.ContentLength = payload.Length;
            using (var stream = request.GetRequestStream()) stream.Write(payload, 0, payload.Length);
            using (var response = (HttpWebResponse)request.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
            {
                return reader.ReadToEnd().Trim();
            }
        }
    }
}
