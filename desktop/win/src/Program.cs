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
                // Another copy already owns the reminder port: that one is the live app.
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
