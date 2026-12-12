using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;

namespace NexoraSmartCast
{
    /// <summary>
    /// Asks the campus server, on its own, what this teacher is due to be reminded about.
    ///
    /// This is the part that makes the app the reminder instead of a helper. Until now a reminder
    /// could only exist because a portal page worked it out and posted it here, so a closed window
    /// meant no reminder — which is why the app used to reopen the window. Now the app asks the same
    /// endpoint the page asks (/api/v1/casting/me/alerts, with the session the page handed over) and
    /// draws the reminder card itself: the lecture decides, the server decides when (config.reminderLeadMinutes,
    /// 10 minutes by default, repeated until the class is actually being cast), and this only turns
    /// what is new into a notification. Nothing about which class is due is decided here.
    ///
    /// Three details that matter:
    ///  - while a portal window is open and answering, this stays quiet: the page posts the same
    ///    reminder to /alert itself, and asking as well would put two balloons on the screen;
    ///  - a reminder is drawn once. "Once" is remembered on disk across restarts, and re-arms when
    ///    the server sends a newer stamp for the same class (its repeat), so a restart in the middle
    ///    of the morning neither repeats today's reminders nor misses the next one;
    ///  - outside teaching hours it asks every ten minutes instead of every half minute, so a laptop
    ///    left switched on at night is not knocking at the server 2,880 times a day.
    /// </summary>
    internal static class AlertPoller
    {
        const int TickMilliseconds = 30000;
        const int FromHour = 6;
        const int ToHour = 21;
        /// A portal page that answered this recently is notifying on its own; do not double up.
        const double PageIsAliveSeconds = 90;

        static Timer timer;
        static int ticks;
        static string working = "";            // the address that answered last, tried first
        static bool signedOutWarned;           // one "please sign in again" per app run
        static bool wrongAccount;              // the last sign-in had no classes of its own
        static DateTime wrongAccountSince = DateTime.MinValue;

        static string hintText = "";

        /// One line for the tray menu when asking is pointless, in words a teacher can act on.
        /// Empty while everything is normal, so the menu shows the plain session state instead.
        public static string Hint { get { return hintText; } }

        /// True while the handed session belongs to an account the campus does not teach with. Asking
        /// every half minute would be pointless, so it is asked once an hour instead; any new handoff
        /// (a faculty signing in on the same laptop) starts asking again at once.
        static bool MutedForThisAccount()
        {
            if (!wrongAccount) return false;
            if (Session.HandedAt > wrongAccountSince) { wrongAccount = false; hintText = ""; return false; }
            return (DateTime.Now - wrongAccountSince).TotalHours < 1;
        }

        static readonly HashSet<string> Seen = new HashSet<string>();
        static bool seenLoaded;

        static string SeenPath { get { return Path.Combine(Settings.SettingsDir, "alerts-seen.txt"); } }

        public static void Start()
        {
            if (timer != null) return;
            timer = new Timer(delegate { Tick(); }, null, 4000, TickMilliseconds);
        }

        public static void Stop()
        {
            var old = timer;
            timer = null;
            if (old != null) { try { old.Dispose(); } catch { } }
        }

        static void Tick()
        {
            try
            {
                ticks++;
                int hour = DateTime.Now.Hour;
                bool offHours = hour < FromHour || hour >= ToHour;
                if (offHours && ticks % 20 != 0) return;

                if (!Session.HasToken) return;              // nobody has signed in on this laptop yet
                if (MutedForThisAccount()) return;          // asked already, this account has no classes
                if (PortalBeat.AgeSeconds < PageIsAliveSeconds) return;   // an open page is already notifying

                Settings.Load();   // a corrected campus address must be seen here too
                string body;
                int status = Ask(out body);
                if (status == 401)
                {
                    // The session is finished. Forget it and say once, quietly, what to do about it.
                    Session.Clear();
                    hintText = "";
                    if (!signedOutWarned)
                    {
                        signedOutWarned = true;
                        NotificationQueue.Enqueue(Settings.AppName,
                            "Your Nexora session has ended, so class reminders have stopped. Open the Faculty Portal and sign in once — this app picks the session straight back up.");
                    }
                    return;
                }
                if (status == 403)
                {
                    // A valid sign-in from an account the campus does not teach with (an administrator,
                    // an IT login): there is nothing to remind about. The session stays valid — signing
                    // out is the server's answer to give, not this app's — and asking again is stopped
                    // until a different account hands itself over.
                    if (!wrongAccount)
                    {
                        wrongAccount = true;
                        wrongAccountSince = DateTime.Now;
                        hintText = "signed in, but this account has no classes of its own";
                    }
                    return;
                }
                if (status != 200) return;   // switched off, asleep or off the campus network: say nothing

                signedOutWarned = false;
                wrongAccount = false;
                hintText = "";
                Fire(body);
            }
            catch
            {
                /* a tray app must never show an error window because the network had a bad minute */
            }
        }

        /// Asks each address this server is known to answer on, until one replies. Returns the HTTP
        /// status of the first one that answered at all (0 = none reachable).
        static int Ask(out string body)
        {
            body = "";
            string token = Session.Token;
            foreach (string origin in Candidates())
            {
                string url = origin + "/api/v1/casting/me/alerts";
                int status = Get(url, token, 9000, out body);
                if (status == 0) continue;
                working = origin;
                return status;
            }
            return 0;
        }

        /// The addresses worth trying, most likely first: whichever answered last, the one this app
        /// itself opens its window on (PortalAddress already knows the port and whether the loopback
        /// answer is available), the plain campus address in the settings, and the address the page
        /// happened to be open on. Duplicates are skipped, so a normal campus costs one request.
        ///
        /// An https address in this list (the secure port, with the server's own certificate) will
        /// fail the certificate check and be passed over for the plain one — which is the right
        /// order: only screen sharing needs https, and this is a normal API call.
        static IEnumerable<string> Candidates()
        {
            var list = new List<string>();
            Action<string> add = delegate(string raw)
            {
                string origin = Addr.Normalize(raw);
                if (origin.Length == 0) return;
                if (!list.Contains(origin)) list.Add(origin);
            };
            add(working);
            add(OriginOf(PortalAddress.Resolve()));
            add(Settings.ServerUrl);
            add(Session.HandedFrom);
            return list;
        }

        /// http://host:port of a full page address, or "" ("http://127.0.0.1:5100/?portal=1" -> "http://127.0.0.1:5100").
        static string OriginOf(string url)
        {
            Uri uri;
            if (!Addr.Try(url, out uri)) return "";
            return uri.GetLeftPart(UriPartial.Authority);
        }

        /// Turns the server's answer into balloons, once each.
        static void Fire(string json)
        {
            LoadSeen();
            string today = DateTime.Now.ToString("yyyy-MM-dd");
            foreach (string alert in Objects(json, "alerts"))
            {
                string lecture = Settings.JsonValue(alert, "lectureId");
                if (lecture.Length == 0) lecture = Settings.JsonValue(alert, "id");
                string kind = Settings.JsonValue(alert, "kind");
                string nudge = Settings.JsonValue(alert, "nudge");
                string key = today + "|" + lecture + "|" + kind + "|" + nudge;
                if (Seen.Contains(key)) continue;
                Seen.Add(key);

                string text = Settings.JsonValue(alert, "text");
                if (text.Length == 0)
                {
                    string subject = Settings.JsonValue(alert, "subject");
                    string start = Settings.JsonValue(alert, "startTime");
                    text = subject + (start.Length > 0 ? " at " + start : "");
                }
                string title = kind == "lecture-start" ? "Your lecture has started" : "Lecture starting soon";
                NotificationQueue.Enqueue(title, Cut(text, 400));
                Remember(key);
            }
        }

        /// The seen list is one line per reminder, pruned to today, so it cannot grow without limit and
        /// a restart in the middle of the day does not repeat the morning.
        static void LoadSeen()
        {
            lock (Seen)
            {
                if (seenLoaded) return;
                seenLoaded = true;
            }
            string today = DateTime.Now.ToString("yyyy-MM-dd");
            try
            {
                foreach (string raw in File.ReadAllLines(SeenPath, Encoding.UTF8))
                {
                    string line = raw.Trim();
                    if (line.StartsWith(today + "|", StringComparison.Ordinal)) lock (Seen) { Seen.Add(line); }
                }
            }
            catch { }
        }

        static void Remember(string key)
        {
            try { File.AppendAllText(SeenPath, key + Environment.NewLine, Encoding.UTF8); } catch { }
        }

        /// One GET. Returns the HTTP status, 0 when the address did not answer at all, and writes the
        /// body either way (an error page body is simply unused).
        static int Get(string url, string token, int milliseconds, out string body)
        {
            body = "";
            try
            {
                var request = (HttpWebRequest)WebRequest.Create(url);
                request.Method = "GET";
                request.Timeout = milliseconds;
                request.ReadWriteTimeout = milliseconds;
                request.Accept = "application/json";
                request.UserAgent = "NexoraSmartCast/1.0";
                request.Headers["Authorization"] = "Bearer " + token;
                using (var response = (HttpWebResponse)request.GetResponse())
                using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
                {
                    body = reader.ReadToEnd();
                    return (int)response.StatusCode;
                }
            }
            catch (WebException ex)
            {
                var response = ex.Response as HttpWebResponse;
                if (response == null) return 0;   // refused, timed out, no route: keep quiet
                try
                {
                    using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
                    {
                        body = reader.ReadToEnd();
                    }
                }
                catch { }
                return (int)response.StatusCode;
            }
            catch
            {
                return 0;
            }
        }

        /// The objects inside "alerts": [ {…}, {…} ]. Split by counting braces, because a reminder
        /// body can contain anything a timetable cell contained, including a comma or a bracket.
        static List<string> Objects(string json, string key)
        {
            var list = new List<string>();
            if (string.IsNullOrEmpty(json)) return list;
            int at = json.IndexOf("\"" + key + "\"", StringComparison.OrdinalIgnoreCase);
            if (at < 0) return list;
            int bracket = json.IndexOf('[', at);
            if (bracket < 0) return list;

            int depth = 0, start = -1;
            bool inText = false, escaped = false;
            for (int i = bracket; i < json.Length; i++)
            {
                char c = json[i];
                if (inText)
                {
                    if (escaped) escaped = false;
                    else if (c == '\\') escaped = true;
                    else if (c == '"') inText = false;
                    continue;
                }
                if (c == '"') { inText = true; continue; }
                if (c == '{')
                {
                    if (depth == 0) start = i;
                    depth++;
                }
                else if (c == '}')
                {
                    depth--;
                    if (depth == 0 && start >= 0)
                    {
                        list.Add(json.Substring(start, i - start + 1));
                        start = -1;
                    }
                    else if (depth < 0) break;
                }
                else if (c == ']' && depth == 0) break;
            }
            return list;
        }

        static string Cut(string s, int max)
        {
            if (string.IsNullOrEmpty(s)) return "";
            return s.Length <= max ? s : s.Substring(0, max - 1) + "…";
        }
    }
}
