using System;
using System.IO;
using System.Net;
using System.Text;

namespace NexoraSmartCast
{
    /// <summary>
    /// Where the app keeps its two settings (the campus server address and the campus name).
    ///
    /// They live in %APPDATA%\Nexora Smart Cast\settings.json, as plain readable JSON, because:
    ///  - a per-user file needs no administrator rights, and
    ///  - campus IT can type the address in Notepad instead of rebuilding anything; the address is
    ///    never baked into the .exe, so the same file works at every campus.
    /// The installer writes it once; the tray menu can change it later.
    /// </summary>
    internal static class Settings
    {
        public const string AppName = "Nexora Smart Cast";
        public const int NotifyPort = 47811;

        /// <summary>
        /// Allows TLS 1.2 (and 1.1) on every HTTPS call this app makes. Call it once, before any request.
        ///
        /// This is compiled by the .NET Framework 4.x command-line compiler and the .exe carries no
        /// "target framework" marker, so the framework treats it as an old program and its default is
        /// SSL 3.0 + TLS 1.0 only. Hostinger (and any modern host) refuses a TLS 1.0 handshake outright,
        /// which showed up as "The request was aborted: Could not create SSL/TLS secure channel" against
        /// https://...hostingersite.com while the same URL opened fine in a browser. On a LAN server over
        /// plain http this changes nothing at all.
        /// </summary>
        public static void UseModernTls()
        {
            try
            {
                // 4080 = Tls | Tls11 | Tls12. Written as a number because the 4.x compiler used here
                // only knows the Tls/Tls11/Tls12 names on some service-pack levels.
                ServicePointManager.SecurityProtocol |= (SecurityProtocolType)4080;
            }
            catch { }   // an old/locked-down machine: keep going, http still works
        }

        /// <summary>
        /// The one place the version is written. build.ps1 reads it off this line and stamps it into
        /// both .exe files as real file information (right-click -> Properties -> Details), and the
        /// local health endpoint answers with it, so "which build is on this laptop?" has one answer
        /// instead of three. Bump it here when you publish a new installer.
        /// </summary>
        public const string AppVersion = "1.0.1";

        /// Installed program files (where the .exe lives). Per-user, so no UAC.
        public static string InstallDir
        {
            get
            {
                return Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "Programs",
                    AppName);
            }
        }

        /// Settings are kept apart from the program so a reinstall never loses the campus address.
        public static string SettingsDir
        {
            get
            {
                string dir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                    AppName);
                try { Directory.CreateDirectory(dir); } catch { }
                return dir;
            }
        }

        public static string SettingsPath { get { return Path.Combine(SettingsDir, "settings.json"); } }

        public static string ServerUrl = "";
        public static string CampusName = "";

        // Retired: "keepPortalOpen" used to mean "keep reopening the portal window, because only a
        // live page could work out what was due". The app asks the server itself now (AlertPoller), so
        // there is nothing to keep alive and no switch to honour. An older settings file may still
        // carry the key; it is simply not read any more.

        /// http://host:port of the campus server, or "" when no address is configured yet.
        public static string Origin
        {
            get
            {
                Uri uri;
                if (!Addr.Try(ServerUrl, out uri)) return "";
                return uri.GetLeftPart(UriPartial.Authority);
            }
        }

        /// The Faculty Portal, opened as its own app window.
        public static string PortalUrl
        {
            get
            {
                string trimmed = (ServerUrl ?? "").Trim().TrimEnd('/');
                return trimmed.Length == 0 ? "" : trimmed + "/?portal=1";
            }
        }

        public static bool HasServer { get { return PortalUrl.Length > 0; } }

        public static void Load()
        {
            ServerUrl = "";
            CampusName = "";
            try
            {
                if (File.Exists(SettingsPath))
                {
                    string text = File.ReadAllText(SettingsPath, Encoding.UTF8);
                    ServerUrl = JsonValue(text, "serverUrl");
                    CampusName = JsonValue(text, "campusName");
                }
            }
            catch { }
        }

        public static void Save()
        {
            var sb = new StringBuilder();
            sb.Append("{\n");
            sb.Append("  \"serverUrl\": \"").Append(JsonEscape(ServerUrl)).Append("\",\n");
            sb.Append("  \"campusName\": \"").Append(JsonEscape(CampusName)).Append("\"\n");
            sb.Append("}\n");
            File.WriteAllText(SettingsPath, sb.ToString(), new UTF8Encoding(false));
        }

        /// Reads true / false, or the given answer when the file does not say.
        static bool JsonBool(string json, string key, bool whenMissing)
        {
            if (string.IsNullOrEmpty(json)) return whenMissing;
            string needle = "\"" + key + "\"";
            int at = json.IndexOf(needle, StringComparison.OrdinalIgnoreCase);
            if (at < 0) return whenMissing;
            int colon = json.IndexOf(':', at + needle.Length);
            if (colon < 0) return whenMissing;
            string rest = json.Substring(colon + 1).TrimStart();
            if (rest.StartsWith("false", StringComparison.OrdinalIgnoreCase)) return false;
            if (rest.StartsWith("true", StringComparison.OrdinalIgnoreCase)) return true;
            return whenMissing;
        }

        static string JsonEscape(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"");
        }

        /// Reads one string value out of a flat JSON object. No library needed for two keys, and
        /// it stays tolerant if someone edits the file by hand (missing comma, extra spaces).
        internal static string JsonValue(string json, string key)
        {
            if (string.IsNullOrEmpty(json)) return "";
            string needle = "\"" + key + "\"";
            int at = json.IndexOf(needle, StringComparison.OrdinalIgnoreCase);
            if (at < 0) return "";
            int colon = json.IndexOf(':', at + needle.Length);
            if (colon < 0) return "";
            int quote = json.IndexOf('"', colon + 1);
            if (quote < 0) return "";
            var sb = new StringBuilder();
            for (int i = quote + 1; i < json.Length; i++)
            {
                char c = json[i];
                if (c == '\\' && i + 1 < json.Length)
                {
                    char n = json[++i];
                    if (n == 'n') sb.Append('\n');
                    else if (n == 'r') sb.Append('\r');
                    else if (n == 't') sb.Append('\t');
                    else sb.Append(n);
                    continue;
                }
                if (c == '"') break;
                sb.Append(c);
            }
            return sb.ToString().Trim();
        }
    }

    /// <summary>
    /// Reads an address typed by a person (a faculty member or the IT desk) without throwing.
    /// A bare "10.74.44.246:5000" is accepted and treated as http://.
    /// </summary>
    internal static class Addr
    {
        public static bool Try(string raw, out Uri uri)
        {
            uri = null;
            if (string.IsNullOrWhiteSpace(raw)) return false;
            string text = raw.Trim();
            if (!text.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
                && !text.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            {
                text = "http://" + text;
            }
            try
            {
                Uri parsed = new Uri(text);
                if (!parsed.IsAbsoluteUri || string.IsNullOrEmpty(parsed.Host)) return false;
                uri = parsed;
                return true;
            }
            catch
            {
                return false;
            }
        }

        /// The address in the form the browser and the settings file use: no trailing slash.
        public static string Normalize(string raw)
        {
            Uri uri;
            if (!Try(raw, out uri)) return "";
            return uri.GetLeftPart(UriPartial.Authority);
        }
    }
}
