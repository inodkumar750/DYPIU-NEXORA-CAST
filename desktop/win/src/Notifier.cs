using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;

namespace NexoraSmartCast
{
    /// <summary>Reminders handed over by the portal, waiting to be drawn on the UI thread.</summary>
    internal static class NotificationQueue
    {
        static readonly ConcurrentQueue<KeyValuePair<string, string>> Items = new ConcurrentQueue<KeyValuePair<string, string>>();

        public static void Enqueue(string title, string body) { Items.Enqueue(new KeyValuePair<string, string>(title, body)); }
        public static bool TryDequeue(out string title, out string body)
        {
            KeyValuePair<string, string> kv;
            if (Items.TryDequeue(out kv)) { title = kv.Key; body = kv.Value; return true; }
            title = ""; body = ""; return false;
        }
    }

    /// <summary>
    /// A request, from a second copy of the app on this laptop, to show the portal. Double-clicking the
    /// Desktop shortcut while the app is already running cannot start a second copy (the reminder port
    /// is taken), and used to end as a silent exit - which looked like the icon being dead. The copy
    /// that is already running is asked to open the portal instead, and takes the request on its next
    /// drain. One flag, not a queue: five double-clicks mean "open it", not "open it five times".
    /// </summary>
    internal static class OpenRequests
    {
        static int pending;

        public static void Mark() { Interlocked.Exchange(ref pending, 1); }

        /// True once per request; whoever takes it acts on it.
        public static bool Take() { return Interlocked.Exchange(ref pending, 0) == 1; }
    }

    /// <summary>
    /// How recently a portal window said "I am still here". The page posts /beat about every twenty
    /// seconds, so a recent stamp means a window is open in front of somebody.
    ///
    /// The app uses it to avoid notifying twice. An open page works out what is due and posts the
    /// reminder here itself, while AlertPoller asks the server on its own; when a page is answering,
    /// the poller stands down. The newest stamp is also kept on disk, so after a restart — or when
    /// Windows started the app quietly at logon — the app still knows this laptop uses the portal and
    /// says so in its menu instead of claiming nobody has signed in.
    /// </summary>
    internal static class PortalBeat
    {
        static readonly object Gate = new object();
        static DateTime last = DateTime.MinValue;   // a beat this app run has seen
        static DateTime saved = DateTime.MinValue;  // newest stamp from disk
        static DateTime written = DateTime.MinValue; // when the file was last rewritten
        static bool loaded;

        static string Path { get { return System.IO.Path.Combine(Settings.SettingsDir, "portal-seen.txt"); } }

        /// Seconds since the newest beat this run or the one on disk. Huge when there never was one.
        public static double AgeSeconds
        {
            get
            {
                Load();
                lock (Gate)
                {
                    DateTime newest = last > saved ? last : saved;
                    if (newest == DateTime.MinValue) return double.MaxValue;
                    return (DateTime.Now - newest).TotalSeconds;
                }
            }
        }

        /// True when this laptop has had the portal open at some point (so keeping it open is wanted).
        public static bool SeenEver
        {
            get
            {
                Load();
                lock (Gate) { return last != DateTime.MinValue || saved != DateTime.MinValue; }
            }
        }

        /// The newest beat this app run, or MinValue. Used to tell whether a reopened window answered.
        public static DateTime ThisRun
        {
            get { lock (Gate) { return last; } }
        }

        public static void Mark()
        {
            DateTime now = DateTime.Now;
            lock (Gate)
            {
                last = now;
                saved = now;
                // One line per minute is enough for a stamp that only has to survive a restart.
                if (written != DateTime.MinValue && (now - written).TotalSeconds < 60) return;
                written = now;
            }
            try { System.IO.File.WriteAllText(Path, now.ToString("o"), Encoding.UTF8); } catch { }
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
                DateTime read;
                if (DateTime.TryParse(System.IO.File.ReadAllText(Path, Encoding.UTF8).Trim(), out read))
                {
                    lock (Gate) { saved = read; }
                }
            }
            catch { }
        }
    }

    /// <summary>
    /// The one thing a browser tab on a plain http:// LAN address cannot do: be somewhere to be
    /// notified when nobody has a window open. This listens on the loopback address only
    /// (127.0.0.1:47811), so nothing on the campus network can reach it — just this laptop's own
    /// browser. A raw socket is used rather than HttpListener because HttpListener goes through
    /// http.sys, which asks an administrator to reserve the port; this needs no admin rights and
    /// no netsh command, so it installs the same way on every faculty laptop.
    /// </summary>
    internal sealed class ReminderListener : IDisposable
    {
        /// A reminder is a couple of hundred bytes; a login token is a long signed string, so the body
        /// is allowed that much room. Beyond it a request is truncated rather than buffered for long —
        /// this listener only ever talks to this laptop's own browser.
        const int MaxBody = 16384;
        readonly TcpListener listener;
        volatile bool running;

        public ReminderListener()
        {
            listener = new TcpListener(IPAddress.Loopback, Settings.NotifyPort);
        }

        /// False when another copy of the app already owns the port (second instance → exit quietly).
        public bool Start()
        {
            try
            {
                listener.Start();
                running = true;
                var thread = new Thread(AcceptLoop) { IsBackground = true, Name = "nexora-reminders" };
                thread.Start();
                return true;
            }
            catch { return false; }
        }

        void AcceptLoop()
        {
            while (running)
            {
                TcpClient client;
                try { client = listener.AcceptTcpClient(); }
                catch { break; }
                TcpClient captured = client;
                ThreadPool.QueueUserWorkItem(delegate { Handle(captured); });
            }
        }

        void Handle(TcpClient client)
        {
            try
            {
                client.ReceiveTimeout = 5000;
                client.SendTimeout = 5000;
                var stream = client.GetStream();
                string requestLine = ReadLine(stream);
                if (string.IsNullOrEmpty(requestLine)) { client.Close(); return; }

                string[] parts = requestLine.Split(' ');
                string method = parts.Length > 0 ? parts[0].ToUpperInvariant() : "";
                string path = parts.Length > 1 ? parts[1] : "";

                var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                string line;
                while (!string.IsNullOrEmpty(line = ReadLine(stream)))
                {
                    int colon = line.IndexOf(':');
                    if (colon > 0) headers[line.Substring(0, colon).Trim()] = line.Substring(colon + 1).Trim();
                }

                int length = 0;
                if (headers.ContainsKey("Content-Length")) int.TryParse(headers["Content-Length"], out length);
                string body = "";
                if (length > 0)
                {
                    byte[] buffer = new byte[Math.Min(length, MaxBody)];
                    int got = 0;
                    while (got < buffer.Length)
                    {
                        int read = stream.Read(buffer, got, buffer.Length - got);
                        if (read <= 0) break;
                        got += read;
                    }
                    body = Encoding.UTF8.GetString(buffer, 0, got);
                }

                // Chrome asks permission before a page may reach a local program; answer it the same
                // way for every path so a preflight never turns into a silent failure.
                if (method == "OPTIONS") { Write(client, 204, "", ""); return; }

                if (path.StartsWith("/health"))
                {
                    Write(client, 200, "nexora-smart-cast " + Settings.AppVersion, "text/plain; charset=utf-8");
                    return;
                }

                /* "Show the portal." Posted by a second copy of this app that found the port already
                   taken, so double-clicking the shortcut does something instead of nothing. The origin
                   rule is the same as /alert's, so a page on the internet cannot make this laptop open
                   windows; the app itself sends no Origin, which is allowed. */
                if (path.StartsWith("/open") && method == "POST")
                {
                    string origin;
                    headers.TryGetValue("Origin", out origin);
                    if (!OriginAllowed(origin)) { Write(client, 403, "origin not allowed", "text/plain; charset=utf-8"); return; }
                    OpenRequests.Mark();
                    Write(client, 200, "opening", "text/plain; charset=utf-8");
                    return;
                }

                if (path.StartsWith("/alert") && method == "POST")
                {
                    string origin;
                    headers.TryGetValue("Origin", out origin);
                    if (!OriginAllowed(origin)) { Write(client, 403, "origin not allowed", "text/plain; charset=utf-8"); return; }

                    string title = Cut(Field(body, "title"), 120);
                    string text = Cut(Field(body, "body"), 600);
                    if (text.Length == 0) text = Cut(title, 600);
                    if (title.Length == 0) title = Settings.AppName;
                    NotificationQueue.Enqueue(title, text);
                    Write(client, 200, "queued", "text/plain; charset=utf-8");
                    return;
                }

                /* The portal handing this app its own session, so reminders no longer need the window
                   open (see Session.cs for where it is kept and why). Posted to the loopback address
                   only, by a page this laptop has already agreed to talk to, and the same origin check
                   as /alert applies — a random page on the internet cannot feed this app a session.
                   An empty token means "I signed out", which clears it again. */
                if (path.StartsWith("/register") && method == "POST")
                {
                    string origin;
                    headers.TryGetValue("Origin", out origin);
                    if (!OriginAllowed(origin)) { Write(client, 403, "origin not allowed", "text/plain; charset=utf-8"); return; }

                    Session.Handoff(Field(body, "token"), Field(body, "serverUrl"));
                    Write(client, 200, Session.HasToken ? "registered" : "cleared", "text/plain; charset=utf-8");
                    return;
                }

                if (path.StartsWith("/beat") && method == "POST")
                {
                    string origin;
                    headers.TryGetValue("Origin", out origin);
                    if (!OriginAllowed(origin)) { Write(client, 403, "origin not allowed", "text/plain; charset=utf-8"); return; }
                    // /beat-probe answers without recording, so the self-test can prove the route
                    // works on a laptop that has never had the portal open (recording there would
                    // start reopenings nobody asked for).
                    bool probe = path.IndexOf("probe", StringComparison.OrdinalIgnoreCase) >= 0;
                    if (!probe) PortalBeat.Mark();
                    Write(client, 200, probe ? "probed" : "ok", "text/plain; charset=utf-8");
                    return;
                }

                Write(client, 404, "not found", "text/plain; charset=utf-8");
            }
            catch { }
            finally { try { client.Close(); } catch { } }
        }

        /// Only the configured campus page may push reminders to this laptop (selftest has no Origin).
        static bool OriginAllowed(string origin)
        {
            if (string.IsNullOrWhiteSpace(origin)) return true;
            string configured = Settings.Origin;
            if (configured.Length == 0) return true;
            Uri a, b;
            if (!Addr.Try(origin, out a)) return false;
            // The portal is opened on whichever address can cast (127.0.0.1 or the secure port), which
            // is not always the host typed in the settings, so the host this app itself opened counts.
            if (PortalAddress.OpenedHost.Length > 0
                && string.Equals(a.Host, PortalAddress.OpenedHost, StringComparison.OrdinalIgnoreCase)) return true;
            if (!Addr.Try(configured, out b)) return false;
            return string.Equals(a.Host, b.Host, StringComparison.OrdinalIgnoreCase);
        }

        static string Field(string json, string key)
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
                if (c == '\\' && i + 1 < json.Length) { sb.Append(json[++i]); continue; }
                if (c == '"') break;
                sb.Append(c);
            }
            return sb.ToString().Trim();
        }

        static string Cut(string s, int max)
        {
            if (string.IsNullOrEmpty(s)) return "";
            return s.Length <= max ? s : s.Substring(0, max - 1) + "…";
        }

        static string ReadLine(NetworkStream stream)
        {
            var sb = new StringBuilder();
            byte[] one = new byte[1];
            while (sb.Length < 8192)
            {
                int read;
                try { read = stream.Read(one, 0, 1); } catch { break; }
                if (read <= 0) break;
                if (one[0] == '\n') break;
                if (one[0] != '\r') sb.Append((char)one[0]);
            }
            return sb.ToString().Trim();
        }

        static void Write(TcpClient client, int status, string body, string contentType)
        {
            string reason = status == 204 ? "No Content" : status == 403 ? "Forbidden" : status == 404 ? "Not Found" : "OK";
            byte[] payload = Encoding.UTF8.GetBytes(body ?? "");
            var head = new StringBuilder();
            head.Append("HTTP/1.1 ").Append(status).Append(' ').Append(reason).Append("\r\n");
            if (contentType.Length > 0) head.Append("Content-Type: ").Append(contentType).Append("\r\n");
            head.Append("Content-Length: ").Append(payload.Length).Append("\r\n");
            // The portal reads /health from the campus origin, so it has to be readable cross-origin.
            head.Append("Access-Control-Allow-Origin: *\r\n");
            head.Append("Access-Control-Allow-Private-Network: true\r\n");
            head.Append("Access-Control-Allow-Headers: Content-Type\r\n");
            head.Append("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n");
            head.Append("Cache-Control: no-store\r\n");
            head.Append("Connection: close\r\n\r\n");
            byte[] header = Encoding.ASCII.GetBytes(head.ToString());
            var stream = client.GetStream();
            stream.Write(header, 0, header.Length);
            if (payload.Length > 0) stream.Write(payload, 0, payload.Length);
            stream.Flush();
        }

        public void Dispose()
        {
            running = false;
            try { listener.Stop(); } catch { }
        }
    }
}
