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
    /// The one thing a browser tab on a plain http:// LAN address cannot do: be somewhere to be
    /// notified when nobody has a window open. This listens on the loopback address only
    /// (127.0.0.1:47811), so nothing on the campus network can reach it — just this laptop's own
    /// browser. A raw socket is used rather than HttpListener because HttpListener goes through
    /// http.sys, which asks an administrator to reserve the port; this needs no admin rights and
    /// no netsh command, so it installs the same way on every faculty laptop.
    /// </summary>
    internal sealed class ReminderListener : IDisposable
    {
        const int MaxBody = 4096;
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
                    Write(client, 200, "nexora-smart-cast 1.0", "text/plain; charset=utf-8");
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
