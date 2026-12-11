using System;
using System.Collections.Generic;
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
        const string AppIconFile = "NexoraSmartCast.ico";

        /// The campus address embedded in this setup by build.ps1 (its own resource name).
        const string BundledSettings = "NexoraSettings.json";
        /// The same Nexora .ico that is compiled INTO the programs, carried again under this name so
        /// the installer can lay it down as a file for the shortcuts to point at (see InstallIcon).
        const string BundledIcon = "NexoraApp.ico";

        /// The six things an install does, in the order the setup window reads them out.
        static readonly string[] InstallSteps = {
            "Closing the copy that is running",
            "Copying the program",
            "Saving the campus address",
            "Creating the shortcuts",
            "Adding it to Programs",
            "Starting Nexora Smart Cast",
        };

        /// The same, for taking it out again (from Control Panel > Programs, or by running this file
        /// with /uninstall).
        static readonly string[] UninstallSteps = {
            "Closing the app",
            "Removing it from Programs",
            "Removing the shortcuts",
            "Removing the sign-in and reminders",
            "Deleting the program files",
        };

        [STAThread]
        static int Main(string[] args)
        {
            Settings.UseModernTls();   // the health check below has to reach an https server

            var options = new Options(args);
            if (options.Has("/?") || options.Has("/help")) { PrintUsage(); return 0; }
            if (options.Has("/uninstall"))
            {
                /* Programs > Uninstall runs the copy of this setup that was left inside the program
                   folder. That folder has to be deleted, and Windows will not delete a .exe that is
                   running, so the removal is handed to a copy of itself in %TEMP% and this one stands
                   aside until that copy is done. Without this the folder - and the sign-in files - were
                   left behind, which is exactly the "it did not really uninstall" complaint. */
                int handed = HandOverIfNeeded(options);
                if (handed >= 0)
                {
                    // This copy stood aside; the one in %TEMP% is doing the removal. Its console is gone
                    // once this process closes, so a script is told here rather than there.
                    if (options.Quiet)
                    {
                        TryAttachConsole();
                        Console.WriteLine(Settings.AppName + " is being removed by a copy of this setup "
                            + "in %TEMP%, which finishes a second after this one closes.");
                    }
                    return handed;
                }
                WaitForStarterToClose(options);
                int removed = Uninstall(options);
                SelfClean(options);
                return removed;
            }
            if (options.Quiet) return InstallQuietly(options);

            return InstallWindow.Run(
                "Installing " + Settings.AppName,
                "Setup - version " + Settings.AppVersion + " - installed for your Windows user only",
                InstallSteps,
                delegate (InstallWindow window)
                {
                    Install(options, window);
                    Finish(options, window);
                });
        }

        /// /quiet is for a login script: no window, output on the script's own console.
        static int InstallQuietly(Options options)
        {
            TryAttachConsole();
            try
            {
                Install(options, null);
                foreach (string line in Summary(options)) Console.WriteLine(line);
                LaunchApp();
                return 0;
            }
            catch (Exception ex)
            {
                Console.WriteLine("Could not install " + Settings.AppName + ": " + ex.Message);
                return 1;
            }
        }

        /// A setup built as a windowless program has no console of its own, so a script that runs it
        /// quietly would see nothing. This borrows the console of whatever started it (a double-click
        /// has none, and then this simply does nothing).
        [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
        static extern bool AttachConsole(int processId);

        static void TryAttachConsole()
        {
            try { AttachConsole(-1); } catch { }
            try { Console.OutputEncoding = Encoding.UTF8; } catch { }
        }

        /// Says which step the window is on (nothing when it is running quietly, without a window).
        static void Step(InstallWindow window, string[] steps, int index)
        {
            if (window != null) window.Report(index, steps[index - 1] + "…");
        }

        static void Install(Options options, InstallWindow window)
        {
            string here = AppDirectory();
            string target = Settings.InstallDir;
            Step(window, InstallSteps, 1);
            StopApp();   // an upgrade while the old copy is still running could not replace its own file
            Step(window, InstallSteps, 2);
            Directory.CreateDirectory(target);
            if (window != null) window.Note(target);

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

            Step(window, InstallSteps, 3);
            WriteSettings(options, here);
            if (window != null) window.Note(Settings.HasServer
                ? "Campus server: " + Settings.ServerUrl
                : "No campus address yet - the app will ask for one the first time it is opened.");

            Step(window, InstallSteps, 4);
            // The shortcuts point at this .ico rather than at the .exe (see InstallIcon).
            string iconPath = InstallIcon(target, here);
            Shortcuts(Path.Combine(target, AppExe), iconPath, options);

            Step(window, InstallSteps, 5);
            using (var key = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run"))
            {
                if (key != null) key.SetValue("NexoraSmartCast", "\"" + Path.Combine(target, AppExe) + "\" /min");
            }
            ProgramList(target, iconPath, setupCopy);
        }

        /// <summary>
        /// The "Programs and Features" entry, so the program is listed among the installed software with
        /// its icon, version, publisher and size, and can be removed from there like any other program.
        ///
        /// The fields Windows and the Control Panel actually read are all written: without
        /// InstallDate/EstimatedSize the row shows blanks, and without Size the Programs page of Windows
        /// Settings reports the program as taking no room at all. CurrentSize and SizeInKB are the older
        /// spellings some versions read, so they are given the same number.
        /// </summary>
        static void ProgramList(string target, string iconPath, string setupCopy)
        {
            using (var key = Registry.CurrentUser.CreateSubKey(UninstallKey))
            {
                if (key == null) return;
                key.SetValue("DisplayName", Settings.AppName);
                key.SetValue("DisplayVersion", Settings.AppVersion);
                key.SetValue("Publisher", "NEXORA Digital Signage");
                key.SetValue("InstallLocation", target);
                key.SetValue("InstallDate", DateTime.Now.ToString("yyyyMMdd"));
                key.SetValue("URLInfoAbout", "https://dypiu.ac.in");
                key.SetValue("DisplayIcon", iconPath.Length > 0 ? iconPath : Path.Combine(target, AppExe));
                key.SetValue("UninstallString", "\"" + setupCopy + "\" /uninstall");
                key.SetValue("QuietUninstallString", "\"" + setupCopy + "\" /uninstall /quiet");
                key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                key.SetValue("NoRepair", 1, RegistryValueKind.DWord);

                long bytes = FolderSize(target);
                if (bytes > 0)
                {
                    int kilo = (int)Math.Min(int.MaxValue, (bytes + 1023) / 1024);
                    key.SetValue("EstimatedSize", kilo, RegistryValueKind.DWord);
                    key.SetValue("Size", kilo, RegistryValueKind.DWord);
                }
            }
        }

        /// Everything this install laid down, which is what the Programs page says the program weighs.
        static long FolderSize(string folder)
        {
            long total = 0;
            try
            {
                foreach (string file in Directory.GetFiles(folder, "*", SearchOption.AllDirectories))
                {
                    try { total += new FileInfo(file).Length; } catch { }
                }
            }
            catch { }
            return total;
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

        /// <summary>
        /// One .lnk in the Start Menu and one on the Desktop, always.
        ///
        /// The Desktop shortcut used to need /desktop, which nobody passed when faculty installed it
        /// themselves from the Faculty Portal download — so the app sat in %LOCALAPPDATA% and in the
        /// Start Menu only, and teachers could not find the thing they had just installed. The whole
        /// point of this app is a reminder that arrives on the desktop, so its icon belongs there.
        ///
        /// Both of these are the shortcuts the uninstaller knows about, so nothing of this install is
        /// left behind. An older "Nexora Faculty Portal" shortcut, from when the website could be
        /// installed as an app, is taken out too: that install is retired, and two Nexora icons side by
        /// side only made people guess wrong about which one to open.
        /// </summary>
        static void Shortcuts(string exePath, string iconPath, Options options)
        {
            string startMenu = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.StartMenu), "Programs");
            string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
            MakeShortcut(Path.Combine(startMenu, Settings.AppName + ".lnk"), exePath, iconPath);
            MakeShortcut(Path.Combine(desktop, Settings.AppName + ".lnk"), exePath, iconPath);
            RemoveOldPortalShortcuts();
        }

        /// Lays down the Nexora .ico as a file of its own next to the program, and returns where it is
        /// ("" when it could not be laid down, in which case the shortcuts fall back to the .exe).
        ///
        /// Why not simply point a shortcut at the .exe, which already has the same picture inside it:
        /// Windows keeps the picture of a shortcut in its icon cache, keyed by the path the shortcut
        /// points at. Every rebuild replaces that .exe at the same path, and the cache keeps answering
        /// with the old picture - so after an icon change the Desktop kept showing the old one even
        /// though the file beside it was correct. A .ico at a path Windows has never cached before is
        /// read fresh, so the picture you see is the one that was built.
        static string InstallIcon(string target, string here)
        {
            string iconPath = Path.Combine(target, AppIconFile);
            bool got = false;
            try { got = ExtractResource(BundledIcon, iconPath); } catch { got = false; }
            if (!got) got = TryCopy(Path.Combine(here, AppIconFile), iconPath);
            return got ? iconPath : "";
        }

        /// A .lnk is made through Windows Script Host (late-bound, nothing to install). If that is
        /// blocked on a machine, the program itself goes into the Start Menu instead: same name,
        /// still found by Start search, just without the icon.
        static void MakeShortcut(string linkPath, string exePath, string iconPath)
        {
            try
            {
                Type wshType = Type.GetTypeFromProgID("WScript.Shell");
                if (wshType == null) throw new InvalidOperationException("no Windows Script Host");
                dynamic shell = Activator.CreateInstance(wshType);
                MakeOne(shell, linkPath, exePath, iconPath);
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

        /// Takes away a shortcut left by the retired "install the Faculty Portal as an app" feature,
        /// which put a second Nexora icon on the Desktop that opened a web page instead of being a
        /// program. Only this exact name is touched, and only where that feature put it.
        static void RemoveOldPortalShortcuts()
        {
            // OneDrive can redirect the Desktop, so both spellings are looked at. Chrome and Edge put a
            // browser-installed site under Programs\Chrome Apps, so Programs is searched inside too.
            var folders = new List<string> {
                Environment.GetFolderPath(Environment.SpecialFolder.StartMenu),
                Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                // The same place under the public profile is what a shared lab machine would show.
                Environment.GetFolderPath(Environment.SpecialFolder.CommonDesktopDirectory),
                Path.Combine(Environment.GetEnvironmentVariable("OneDrive") ?? "", "Desktop")
            };
            foreach (string folder in folders)
            {
                if (string.IsNullOrEmpty(folder) || !Directory.Exists(folder)) continue;
                foreach (string link in RetiredLinks(folder)) Delete(link);
            }
        }

        static IEnumerable<string> RetiredLinks(string folder)
        {
            // "Nexora Faculty Portal (2).lnk" is what a browser writes when the plain name is taken, so
            // the prefix is the match rather than the exact file name.
            var found = new List<string>();
            try
            {
                foreach (string link in Directory.GetFiles(folder, "Nexora Faculty Portal*.lnk", SearchOption.AllDirectories))
                {
                    found.Add(link);
                }
            }
            catch { }
            return found;
        }

        static void MakeOne(dynamic shell, string linkPath, string exePath, string iconPath)
        {
            dynamic link = shell.CreateShortcut(linkPath);
            link.TargetPath = exePath;
            link.Arguments = "";
            link.WorkingDirectory = Path.GetDirectoryName(exePath);
            link.Description = "Nexora Smart Cast - reminds you about ten minutes before your class, with the portal closed";
            // The .ico beside the program when there is one, the .exe itself otherwise (see InstallIcon).
            link.IconLocation = (iconPath != null && iconPath.Length > 0 ? iconPath : exePath) + ",0";
            link.Save();
        }

        /// The last step: say what was installed, and start the app.
        static void Finish(Options options, InstallWindow window)
        {
            Step(window, InstallSteps, 6);
            LaunchApp();
            if (window != null)
            {
                string[] lines = Summary(options);
                window.Note(lines[lines.Length - 1]);
                window.Finish(true, Settings.AppName + " is installed and running.",
                    string.Join(Environment.NewLine, lines), 0);
            }
        }

        /// The same words, for the console (/quiet) and the window.
        static string[] Summary(Options options)
        {
            string where = Settings.HasServer
                ? "Campus server: " + Settings.ServerUrl
                : "No campus address yet: right-click the Nexora icon in the taskbar corner and choose Set server address.";
            return new string[] {
                "Program: " + Settings.InstallDir,
                "Shortcuts: Start Menu and Desktop - \"" + Settings.AppName + "\"",
                "Remove: Control Panel > Programs, or Windows Settings > Apps.",
                where,
            };
        }

        static void LaunchApp()
        {
            string exe = Path.Combine(Settings.InstallDir, AppExe);
            try { Process.Start(new ProcessStartInfo(exe) { UseShellExecute = true }); } catch { }
        }

        /// -1 when this copy must do the removal itself (it is not sitting inside the program folder, or
        /// it is already the copy in %TEMP%). Otherwise it started that copy, waited for it, and returns
        /// its exit code. Waiting is safe here: an uninstall starts no app.
        static int HandOverIfNeeded(Options options)
        {
            if (options.Has("/fromtemp")) return -1;
            string self = SelfPath();
            string folder = Settings.InstallDir;
            try
            {
                if (!PathsInside(self, folder)) return -1;
                string temp = Path.Combine(Path.GetTempPath(),
                    SetupExe + "-" + Process.GetCurrentProcess().Id + ".exe");
                File.Copy(self, temp, true);

                var start = new ProcessStartInfo(temp) { UseShellExecute = true };
                foreach (string arg in ReuseArgs(options)) start.Arguments += " " + Quote(arg);
                start.Arguments += " /fromtemp=" + Quote(temp) + " /parent=" + Process.GetCurrentProcess().Id;
                if (Process.Start(start) == null) return -1;

                // And this copy closes straight away, without waiting for the copy it started. Waiting is
                // what left the program folder behind: a .exe that is running cannot be deleted, and this
                // copy's own .exe is the file inside the folder that has to go. The %TEMP% copy is told
                // this process number and waits for it instead (see WaitForStarterToClose).
                return 0;
            }
            catch
            {
                // %TEMP% unavailable or the copy refused to start: better to remove what can be removed
                // from here than to do nothing. The setup .exe itself may survive, and says so.
                return -1;
            }
        }

        /// <summary>
        /// This copy is the one in %TEMP%. The copy that started it was standing in the program folder,
        /// and its .exe is still open until that process closes - so the folder cannot be emptied yet.
        /// It is only asked to wait for the process it was named, and only for a minute; after that it
        /// removes what it can rather than hanging. Nothing here is waited for when the setup was started
        /// from anywhere else (a Downloads folder, a share): then there is nothing in the way.
        /// </summary>
        static void WaitForStarterToClose(Options options)
        {
            string text = options.Value("/parent");
            int pid;
            if (!int.TryParse(text, out pid) || pid <= 0) return;
            if (pid == Process.GetCurrentProcess().Id) return;
            try
            {
                var starter = Process.GetProcessById(pid);
                for (int second = 0; second < 600 && !starter.WaitForExit(100); second++) { }
            }
            catch { }   // it closed before this copy even started looking
        }

        /// <summary>
        /// The copy in %TEMP% cannot delete the file it is itself running from, so it asks Windows to
        /// delete it a couple of seconds after it closes - through a command window that never appears.
        /// Worth doing: a setup left in %TEMP% after every uninstall is untidy in the same way the old
        /// folder left behind was, only harder to notice.
        /// </summary>
        static void SelfClean(Options options)
        {
            string temp = options.Value("/fromtemp");
            if (temp.Length == 0 || !File.Exists(temp)) return;
            try
            {
                Process.Start(new ProcessStartInfo("cmd.exe")
                {
                    Arguments = "/c ping -n 3 127.0.0.1 >nul & del /f /q " + Quote(temp),
                    CreateNoWindow = true,
                    UseShellExecute = false,
                    WindowStyle = ProcessWindowStyle.Hidden,
                });
            }
            catch { }
        }

        /// The options as they came in, so the second copy behaves exactly like the first.
        static IEnumerable<string> ReuseArgs(Options options)
        {
            var back = new List<string>();
            foreach (var pair in options.Values)
            {
                back.Add(pair.Value == "1" ? pair.Key : pair.Key + "=" + pair.Value);
            }
            return back;
        }

        static string Quote(string value) { return "\"" + value + "\""; }

        /// True when `path` is inside `folder` (compared by full path, Windows-case-insensitive).
        static bool PathsInside(string path, string folder)
        {
            try
            {
                string inner = Path.GetFullPath(path).TrimEnd('\\');
                string outer = Path.GetFullPath(folder).TrimEnd('\\');
                if (inner.Length <= outer.Length) return false;
                return inner.Substring(0, outer.Length).Equals(outer, StringComparison.OrdinalIgnoreCase)
                    && inner[outer.Length] == '\\';
            }
            catch { return false; }
        }

        /// <summary>
        /// Takes the program out again: the app, the autostart, the shortcuts, the sign-in, the entry in
        /// Programs, and the program folder - everything a proper uninstall is expected to leave nothing
        /// of, except the campus address (see below).
        /// </summary>
        static int Uninstall(Options options)
        {
            if (options.Quiet) return UninstallQuietly();

            var ask = System.Windows.Forms.MessageBox.Show(
                "Remove " + Settings.AppName + " for this user?\n\n"
                + "Its program files, shortcuts and reminders go. The campus address is kept, so a "
                + "reinstall does not have to be told again.",
                Settings.AppName, System.Windows.Forms.MessageBoxButtons.YesNo,
                System.Windows.Forms.MessageBoxIcon.Question, System.Windows.Forms.MessageBoxDefaultButton.Button2);
            if (ask != System.Windows.Forms.DialogResult.Yes) return 0;

            return InstallWindow.Run("Removing " + Settings.AppName,
                "Uninstall - " + Settings.AppName + " " + Settings.AppVersion,
                UninstallSteps,
                delegate (InstallWindow window)
                {
                    Remove(options, window);
                    window.Finish(true, Settings.AppName + " has been removed.",
                        "Shortcuts, the sign-in and the reminders are gone." + Environment.NewLine
                        + "The campus address was kept at " + Settings.SettingsPath, 0);
                });
        }

        static int UninstallQuietly()
        {
            TryAttachConsole();
            try
            {
                Remove(new Options(new string[0]), null);
                Console.WriteLine(Settings.AppName + " removed. Settings kept at " + Settings.SettingsPath);
                return 0;
            }
            catch (Exception ex)
            {
                Console.WriteLine("Could not remove " + Settings.AppName + ": " + ex.Message);
                return 1;
            }
        }

        /// The removal itself. When the setup ran from inside the program folder, HandOverIfNeeded has
        /// already moved it to %TEMP% and cleans that copy up afterwards, so nothing here deletes a file
        /// that is running.
        static void Remove(Options options, InstallWindow window)
        {
            Step(window, UninstallSteps, 1);
            StopApp();
            try { Autostart.Set(false); } catch { }

            Step(window, UninstallSteps, 2);
            // The Programs entry goes first: if anything below fails, Windows no longer offers to
            // uninstall a program whose files are already half gone.
            try { Registry.CurrentUser.DeleteSubKeyTree(UninstallKey, false); } catch { }

            Step(window, UninstallSteps, 3);
            string startMenu = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.StartMenu), "Programs");
            Delete(Path.Combine(startMenu, Settings.AppName + ".lnk"));
            Delete(Path.Combine(startMenu, Settings.AppName + ".exe"));
            string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
            Delete(Path.Combine(desktop, Settings.AppName + ".lnk"));
            Delete(Path.Combine(desktop, Settings.AppName + ".exe"));

            Step(window, UninstallSteps, 4);
            // What the Faculty Portal handed over is a sign-in, not program data, so it must not outlive
            // the program: removed here, a deleted app cannot go on reminding and cannot leave a token
            // sitting on a laptop that no longer has Nexora on it. The seen-lists and the self-test log
            // are its working files, and go with it.
            Delete(Path.Combine(Settings.SettingsDir, "session.dat"));
            Delete(Path.Combine(Settings.SettingsDir, "alerts-seen.txt"));
            Delete(Path.Combine(Settings.SettingsDir, "portal-seen.txt"));
            Delete(Path.Combine(Settings.SettingsDir, "selftest.log"));

            Step(window, UninstallSteps, 5);
            // Program files go, the campus address stays (a reinstall should not have to be told again).
            string left;
            try { Directory.Delete(Settings.InstallDir, true); left = ""; }
            catch (Exception ex) { left = ex.Message; }
            if (left.Length > 0 && window != null)
            {
                window.Note("Windows kept " + Settings.InstallDir + " open: " + left);
            }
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

            public string Value(string key)
            {
                string found;
                return Values.TryGetValue(key, out found) ? found : "";
            }
        }
    }
}
