using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text;
using Microsoft.Win32;

namespace NexoraSmartCast
{
    /// <summary>
    /// NexoraSmartCastSetup.exe — installs the tray app for the person who runs it, and only for them.
    /// Everything it touches is inside that user's own profile (LocalAppData, AppData, HKCU), which is
    /// why no "Run as administrator" and no UAC prompt is involved on a faculty laptop.
    ///
    ///   NexoraSmartCastSetup.exe                    install, using the campus address baked inside it
    ///                                             (build.ps1 puts its own LAN address in there, so the
    ///                                             file downloaded from the Faculty Portal is enough on
    ///                                             its own: the app itself is an embedded resource)
    ///   NexoraSmartCastSetup.exe /server=http://10.74.44.246:5000 /name="DYPIU Campus"
    ///                                             install with a campus address named on the command line
    ///   NexoraSmartCastSetup.exe /desktop           also leave a desktop shortcut
    ///   NexoraSmartCastSetup.exe /quiet             no dialogs (for a login script)
    ///   NexoraSmartCastSetup.exe /uninstall         remove everything it added
    /// </summary>
    internal static class Installer
    {
        const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\NexoraSmartCast";
        const string AppExe = "NexoraSmartCast.exe";
        const string SetupExe = "NexoraSmartCastSetup.exe";

        /// The campus address embedded in this setup by build.ps1 (its own resource name).
        const string BundledSettings = "NexoraSettings.json";

        [STAThread]
        static int Main(string[] args)
        {
            var options = new Options(args);
            if (options.Has("/?") || options.Has("/help")) { PrintUsage(); return 0; }
            if (options.Has("/uninstall")) return Uninstall(options.Quiet);

            try
            {
                Install(options);
                if (!options.Quiet) Finish(options);
                return 0;
            }
            catch (Exception ex)
            {
                Console.WriteLine("Could not install: " + ex.Message);
                if (!options.Quiet)
                {
                    System.Windows.Forms.MessageBox.Show("Could not install Nexora Smart Cast.\n\n" + ex.Message,
                        Settings.AppName, System.Windows.Forms.MessageBoxButtons.OK,
                        System.Windows.Forms.MessageBoxIcon.Error);
                }
                return 1;
            }
        }

        static void Install(Options options)
        {
            string here = AppDirectory();
            string target = Settings.InstallDir;
            StopApp();   // an upgrade while the old copy is still running could not replace its own file
            Directory.CreateDirectory(target);

            // The app lives INSIDE this setup file (embedded by build.ps1), so a faculty member who
            // downloads one file from the Faculty Portal can install it with nothing else beside it.
            // Running it out of a folder with the app next to it - the way IT used to hand it over -
            // still works, and the copy of this setup file goes into the install folder as well, so
            // "Settings > Apps > Uninstall" keeps working after the downloaded file is deleted.
            string setupCopy = Path.Combine(target, SetupExe);
            bool carried = ExtractResource(AppExe, Path.Combine(target, AppExe)) || TryCopy(Path.Combine(here, AppExe), Path.Combine(target, AppExe));
            if (!carried) throw new FileNotFoundException(
                "This setup file is incomplete: it carries no copy of " + AppExe + ". Get the setup file again from the Faculty Portal (Class reminders), or put " + AppExe + " next to it.");
            bool copiedSelf = TryCopy(SelfPath(), setupCopy);
            if (!copiedSelf) setupCopy = SelfPath();   // uninstall then uses the file where it was run from

            WriteSettings(options, here);
            Shortcuts(Path.Combine(target, AppExe), options);

            using (var key = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run"))
            {
                if (key != null) key.SetValue("NexoraSmartCast", "\"" + Path.Combine(target, AppExe) + "\" /min");
            }

            using (var key = Registry.CurrentUser.CreateSubKey(UninstallKey))
            {
                if (key == null) return;
                key.SetValue("DisplayName", Settings.AppName);
                key.SetValue("DisplayVersion", "1.0");
                key.SetValue("Publisher", "NEXORA Digital Signage");
                key.SetValue("InstallLocation", target);
                key.SetValue("DisplayIcon", Path.Combine(target, AppExe));
                key.SetValue("UninstallString", "\"" + setupCopy + "\" /uninstall");
                key.SetValue("QuietUninstallString", "\"" + setupCopy + "\" /uninstall /quiet");
                key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
            }
        }

        static void WriteSettings(Options options, string here)
        {
            Settings.Load();
            bool changed = false;
            if (options.Values.ContainsKey("/server"))
            {
                string normalised = Addr.Normalize(options.Values["/server"]);
                if (normalised.Length == 0) throw new FormatException("That campus address could not be read: " + options.Values["/server"]);
                Settings.ServerUrl = normalised;
                changed = true;
            }
            if (options.Values.ContainsKey("/name")) { Settings.CampusName = options.Values["/name"].Trim(); changed = true; }

            // The campus address build.ps1 embedded inside this setup (so a downloaded file already
            // knows the server). A settings.json next to the setup wins, for IT's own handover folder.
            if (!changed && !Settings.HasServer)
            {
                string bundled = Path.Combine(here, "settings.json");
                bool got = TryCopy(bundled, Settings.SettingsPath);
                if (!got) { try { got = ExtractResource(BundledSettings, Settings.SettingsPath); } catch { got = false; } }
                if (got)
                {
                    Settings.Load();
                    string read = Addr.Normalize(Settings.ServerUrl);
                    if (read.Length == 0)
                    {
                        // The bundled file was unreadable or blank: better no address (the tray asks for
                        // one) than a broken one the faculty member cannot reach.
                        Settings.ServerUrl = "";
                        Settings.Save();
                    }
                    else changed = true;
                }
            }
            // A laptop installed earlier keeps whatever address it was given - which is wrong the day the
            // campus server gets a new address (a laptop on DHCP picks up a new one by itself). So: use
            // the address inside this setup only when the saved one reaches nobody and this one does.
            // A deliberately set address is never overwritten.
            if (!changed && Settings.HasServer)
            {
                string wanted = BundledServer(here);
                string saved = Addr.Normalize(Settings.ServerUrl);
                if (wanted.Length > 0 && !string.Equals(wanted, saved, StringComparison.OrdinalIgnoreCase)
                    && !ServerAnswers(Settings.ServerUrl) && ServerAnswers(wanted))
                {
                    Console.WriteLine("Campus address was " + Settings.ServerUrl + ", which does not answer; now " + wanted + ".");
                    Settings.ServerUrl = wanted;
                    changed = true;
                }
            }
            if (changed) Settings.Save();
        }

        /// The campus address this setup carries: a settings.json next to it, otherwise the embedded one.
        static string BundledServer(string here)
        {
            try
            {
                string text = null;
                string bundled = Path.Combine(here, "settings.json");
                if (File.Exists(bundled)) text = File.ReadAllText(bundled, Encoding.UTF8);
                else
                {
                    byte[] data = ReadResource(BundledSettings);
                    if (data != null) text = Encoding.UTF8.GetString(data);
                }
                return text == null ? "" : Addr.Normalize(Settings.JsonValue(text, "serverUrl"));
            }
            catch { return ""; }
        }

        /// One quick health check, so the installer never claims a server is alive that nobody can reach.
        static bool ServerAnswers(string url)
        {
            try
            {
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create(
                    url.TrimEnd('/') + "/api/health");
                request.Timeout = 1200;
                request.ReadWriteTimeout = 1200;
                request.AllowAutoRedirect = false;
                using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
                {
                    return (int)response.StatusCode < 500;
                }
            }
            catch { return false; }
        }

        static void Shortcuts(string exePath, Options options)
        {
            string startMenu = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.StartMenu), "Programs");
            MakeShortcut(Path.Combine(startMenu, Settings.AppName + ".lnk"), exePath, options.Desktop);
        }

        /// A .lnk is made through Windows Script Host (late-bound, nothing to install). If that is
        /// blocked on a machine, the program itself goes into the Start Menu instead: same name,
        /// still found by Start search, just without the icon.
        static void MakeShortcut(string linkPath, string exePath, bool alsoDesktop)
        {
            try
            {
                Type wshType = Type.GetTypeFromProgID("WScript.Shell");
                if (wshType == null) throw new InvalidOperationException("no Windows Script Host");
                dynamic shell = Activator.CreateInstance(wshType);
                MakeOne(shell, linkPath, exePath);
                if (alsoDesktop)
                {
                    string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                    MakeOne(shell, Path.Combine(desktop, Settings.AppName + ".lnk"), exePath);
                }
                return;
            }
            catch
            {
                try
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(linkPath));
                    File.Copy(exePath, Path.ChangeExtension(linkPath, ".exe"), true);
                }
                catch { }
            }
        }

        static void MakeOne(dynamic shell, string linkPath, string exePath)
        {
            dynamic link = shell.CreateShortcut(linkPath);
            link.TargetPath = exePath;
            link.Arguments = "";
            link.WorkingDirectory = Path.GetDirectoryName(exePath);
            link.Description = "NEXORA Faculty Portal and lecture reminders";
            link.IconLocation = exePath + ",0";
            link.Save();
        }

        static void Finish(Options options)
        {
            string exe = Path.Combine(Settings.InstallDir, AppExe);
            string where = Settings.HasServer
                ? "Campus server: " + Settings.ServerUrl
                : "No campus address yet: right-click the Nexora icon in the system tray (bottom right) and choose Set server address.";
            Console.WriteLine("Installed for this user.");
            Console.WriteLine("  program    : " + Settings.InstallDir);
            Console.WriteLine("  start menu : " + Settings.AppName);
            Console.WriteLine("  remove via : Windows Settings > Apps");
            Console.WriteLine("  " + where);
            Console.WriteLine("Self-check: \"" + exe + "\" /selftest");
            try { Process.Start(new ProcessStartInfo(exe) { UseShellExecute = true }); } catch { }
        }

        static int Uninstall(bool quiet)
        {
            StopApp();
            try { Autostart.Set(false); } catch { }

            string startMenu = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.StartMenu), "Programs");
            Delete(Path.Combine(startMenu, Settings.AppName + ".lnk"));
            Delete(Path.Combine(startMenu, Settings.AppName + ".exe"));
            string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
            Delete(Path.Combine(desktop, Settings.AppName + ".lnk"));

            try { Registry.CurrentUser.DeleteSubKeyTree(UninstallKey, false); } catch { }

            // Program files go, the campus address stays (a reinstall should not have to be told again).
            try { Directory.Delete(Settings.InstallDir, true); } catch { }
            Console.WriteLine("Removed. Settings kept at " + Settings.SettingsPath);
            if (!quiet && System.Windows.Forms.MessageBox.Show(
                "Nexora Smart Cast has been removed for this user.\n\nThe campus address was kept in case you reinstall.",
                Settings.AppName, System.Windows.Forms.MessageBoxButtons.OK,
                System.Windows.Forms.MessageBoxIcon.Information) != System.Windows.Forms.DialogResult.OK)
            {
                return 0;
            }
            return 0;
        }

        static void StopApp()
        {
            foreach (var process in Process.GetProcessesByName("NexoraSmartCast"))
            {
                try { process.Kill(); process.WaitForExit(3000); } catch { }
            }
        }

        static string AppDirectory()
        {
            try
            {
                string path = Process.GetCurrentProcess().MainModule.FileName;
                return Path.GetDirectoryName(path);
            }
            catch
            {
                return Path.GetDirectoryName(typeof(Installer).Assembly.Location);
            }
        }

        static void Copy(string from, string to)
        {
            if (!File.Exists(from)) throw new FileNotFoundException("Missing " + Path.GetFileName(from) + " next to the setup file.");
            if (string.Equals(Path.GetFullPath(from), Path.GetFullPath(to), StringComparison.OrdinalIgnoreCase)) return;
            File.Copy(from, to, true);
        }

        /// Copies only when the source is really there, so the caller can fall back to something else.
        static bool TryCopy(string from, string to)
        {
            try
            {
                if (!File.Exists(from)) return false;
                if (string.Equals(Path.GetFullPath(from), Path.GetFullPath(to), StringComparison.OrdinalIgnoreCase)) return true;
                File.Copy(from, to, true);
                return true;
            }
            catch { return false; }
        }

        /// Where this setup .exe itself is running from (used to copy itself into the install folder).
        static string SelfPath()
        {
            try
            {
                return Process.GetCurrentProcess().MainModule.FileName;
            }
            catch
            {
                return typeof(Installer).Assembly.Location;
            }
        }

        /// Writes a file that build.ps1 embedded INSIDE this setup (/resource:), so one downloaded file
        /// is enough. Returns false when the resource is not there (an old hand-built setup).
        static bool ExtractResource(string name, string to)
        {
            byte[] data = ReadResource(name);
            if (data == null || data.Length == 0) return false;
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(to));
                using (FileStream file = File.Create(to))
                {
                    // Written a buffer at a time: this compiler's System.IO has no Stream.CopyTo.
                    int at = 0;
                    while (at < data.Length)
                    {
                        int chunk = Math.Min(65536, data.Length - at);
                        file.Write(data, at, chunk);
                        at += chunk;
                    }
                }
                return true;
            }
            catch (Exception ex)
            {
                // The copy IS inside this file, so a failure to write it out is worth reporting rather
                // than the "incomplete setup" message, which would send the faculty member to redownload.
                throw new InvalidOperationException("Could not write " + Path.GetFileName(to) + ": " + ex.Message, ex);
            }
        }

        static byte[] ReadResource(string name)
        {
            try
            {
                using (Stream stream = typeof(Installer).Assembly.GetManifestResourceStream(name))
                {
                    if (stream == null) return null;
                    using (MemoryStream buffer = new MemoryStream())
                    {
                        byte[] chunk = new byte[65536];
                        while (true)
                        {
                            int read = stream.Read(chunk, 0, chunk.Length);
                            if (read <= 0) break;
                            buffer.Write(chunk, 0, read);
                        }
                        return buffer.ToArray();
                    }
                }
            }
            catch { return null; }
        }

        static void Delete(string path)
        {
            try { if (File.Exists(path)) File.Delete(path); } catch { }
        }

        static void PrintUsage()
        {
            Console.WriteLine("NexoraSmartCastSetup [/server=http://host:port] [/name=\"campus\"] [/desktop] [/quiet] [/uninstall]");
        }

        sealed class Options
        {
            public readonly System.Collections.Generic.Dictionary<string, string> Values =
                new System.Collections.Generic.Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            public bool Quiet { get { return Has("/quiet"); } }
            public bool Desktop { get { return Has("/desktop"); } }

            public Options(string[] args)
            {
                foreach (string arg in args)
                {
                    if (string.IsNullOrEmpty(arg)) continue;
                    int equals = arg.IndexOf('=');
                    if (equals > 0) Values[arg.Substring(0, equals).ToLowerInvariant()] = arg.Substring(equals + 1);
                    else Values[arg.ToLowerInvariant()] = "1";
                }
            }

            public bool Has(string key) { return Values.ContainsKey(key); }
        }
    }
}
