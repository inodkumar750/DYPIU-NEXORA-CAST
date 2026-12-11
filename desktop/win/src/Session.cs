using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;

namespace NexoraSmartCast
{
    /// <summary>
    /// The signed-in portal session, handed over by the faculty's own browser page.
    ///
    /// This is what lets the app remind a teacher on its own. The portal page posts its bearer token
    /// to http://127.0.0.1:47811/register (see src/cast/desktopBridge.ts) exactly once per sign-in,
    /// and from then on this app asks the campus server what is due — every window can be closed,
    /// the laptop can be restarted, and the 10-minutes-before reminder still arrives. Without a
    /// handed session the app simply stays silent, exactly as it did before this existed.
    ///
    /// Where it is kept, and why there:
    ///  - %APPDATA%\Nexora Smart Cast\session.dat, never inside the .exe and never in the settings
    ///    file, so IT can copy settings.json between laptops without carrying anybody's session;
    ///  - encrypted with Windows' own per-user store (DPAPI), so only this Windows account can read
    ///    it back — another account on the same machine, or the same file copied elsewhere, gives
    ///    nothing. The token is a live login: whoever holds it is that teacher as far as the server
    ///    is concerned;
    ///  - never written to a log, never printed by /selftest and never shown in the tray menu, which
    ///    only says whether a session is present.
    ///
    /// It is the teacher's own session for their own classes: /api/v1/casting/me/alerts only ever
    /// returns lectures assigned to that account, so a handed token cannot be used to read anyone
    /// else's timetable.
    /// </summary>
    internal static class Session
    {
        static readonly object Gate = new object();
        static string token = "";
        static string handedFrom = "";
        static DateTime handedAt = DateTime.MinValue;
        static bool loaded;

        static string FilePath { get { return Path.Combine(Settings.SettingsDir, "session.dat"); } }

        public static bool HasToken
        {
            get { Load(); lock (Gate) { return token.Length > 0; } }
        }

        public static string Token
        {
            get { Load(); lock (Gate) { return token; } }
        }

        /// The address the page was open on when it handed the session over, e.g. http://127.0.0.1:5100.
        public static string HandedFrom
        {
            get { Load(); lock (Gate) { return handedFrom; } }
        }

        /// When this app last received a session (MinValue when it never has).
        public static DateTime HandedAt
        {
            get { Load(); lock (Gate) { return handedAt; } }
        }

        /// Stores a session handed over by the page. An empty token is the page saying "I am signed out".
        public static void Handoff(string rawToken, string origin)
        {
            string fresh = (rawToken ?? "").Trim();
            if (fresh.Length == 0) { Clear(); return; }
            Load();
            lock (Gate)
            {
                if (token == fresh) return;   // the page checks every minute; only a new sign-in is news
                token = fresh;
                handedFrom = (origin ?? "").Trim().TrimEnd('/');
                handedAt = DateTime.Now;
            }
            Persist();
        }

        /// Forgets the session — used when the server says it has expired or the account changed.
        public static void Clear()
        {
            Load();
            lock (Gate)
            {
                if (token.Length == 0 && handedAt == DateTime.MinValue) return;
                token = "";
                handedFrom = "";
                handedAt = DateTime.MinValue;
            }
            try { if (File.Exists(FilePath)) File.Delete(FilePath); } catch { }
        }

        /// One line for the tray menu and the self-test: state in words a teacher can act on, no token.
        public static string Status()
        {
            Load();
            DateTime when;
            bool ready;
            lock (Gate)
            {
                ready = token.Length > 0;
                when = handedAt;
            }
            if (!ready) return "waiting for a sign-in on this laptop";
            string age = when == DateTime.MinValue ? "" : " (since " + when.ToString("dd MMM HH:mm") + ")";
            return "ready" + age;
        }

        static void Persist()
        {
            string body;
            lock (Gate)
            {
                body = "from=" + handedFrom + "\ntaken=" + handedAt.ToString("o") + "\ntoken=" + token;
            }
            try
            {
                byte[] plain = Encoding.UTF8.GetBytes(body);
                byte[] sealedBytes = ProtectedData.Protect(plain, null, DataProtectionScope.CurrentUser);
                File.WriteAllBytes(FilePath, sealedBytes);
            }
            catch
            {
                /* Windows would not seal it (a domain policy, a full disk): the session still works for
                   as long as this copy of the app runs, and the page hands it over again within a
                   minute. It is deliberately not written as plain text instead. */
            }
        }

        static void Load()
        {
            lock (Gate)
            {
                if (loaded) return;
                loaded = true;
            }
            try
            {
                byte[] sealedBytes = File.ReadAllBytes(FilePath);
                byte[] plain = ProtectedData.Unprotect(sealedBytes, null, DataProtectionScope.CurrentUser);
                string body = Encoding.UTF8.GetString(plain);
                string readToken = Line(body, "token=");
                DateTime taken;
                if (!DateTime.TryParse(Line(body, "taken="), out taken)) taken = DateTime.MinValue;
                lock (Gate)
                {
                    token = readToken;
                    handedFrom = Line(body, "from=");
                    handedAt = taken;
                }
            }
            catch
            {
                /* no file yet, or it was sealed for another Windows account — both mean "not signed in" */
            }
        }

        static string Line(string body, string key)
        {
            if (string.IsNullOrEmpty(body)) return "";
            foreach (string raw in body.Split('\n'))
            {
                string line = raw.Trim();
                if (line.StartsWith(key, StringComparison.OrdinalIgnoreCase)) return line.Substring(key.Length).Trim();
            }
            return "";
        }
    }
}
