using System;
using System.IO;
using System.Net;
using System.Text;

namespace NexoraSmartCast
{
    /// <summary>
    /// Which address to open the Faculty Portal on, so that the window this app opens can really
    /// share the screen with the class.
    ///
    /// A browser only hands out screen capture on a secure address: https, or plain http on the
    /// machine's own name (localhost / 127.0.0.1). The address a campus hands out is the LAN IP -
    /// the address the classroom display uses - and a window opened on that address can show every
    /// part of the portal except the share button. Rather than tell a teacher about it, ask the
    /// server which of the three it can serve and open that one:
    ///
    ///   1. the same server answers on 127.0.0.1  -> open it there. This is the common case: the
    ///      server runs on this very laptop. No certificate, no warning, and every browser counts
    ///      it as secure, so "Start casting" works in this app's own window;
    ///   2. otherwise the server publishes a secure port (GET /api/health -> castSecurePort)
    ///      -> open https://&lt;campus-ip&gt;:&lt;that port&gt;, which is secure with one certificate
    ///      warning to accept;
    ///   3. otherwise open the plain address as typed, exactly as before.
    ///
    /// The classroom display is deliberately not touched: a receiver needs no secure address, so
    /// the TVs and the APK keep the plain http port and keep showing signage after a restart.
    /// </summary>
    internal static class PortalAddress
    {
        /// Host of the address the app actually opened last. The reminder listener accepts this
        /// host as well as the configured one, otherwise a portal opened on 127.0.0.1 could no
        /// longer push reminders to this laptop (Notifier.OriginAllowed).
        public static string OpenedHost = "";

        static string cached = "";
        static DateTime cachedAt = DateTime.MinValue;
        const int FreshSeconds = 300;

        /// The Faculty Portal address to open. Empty when no campus server is configured.
        public static string Resolve()
        {
            string plain = Settings.PortalUrl;
            if (plain.Length == 0) return "";

            Uri typed;
            if (!Addr.Try(Settings.ServerUrl, out typed)) return plain;

            if (cached.Length > 0 && (DateTime.Now - cachedAt).TotalSeconds < FreshSeconds) return cached;

            string best = plain;
            string host = typed.Host;

            // Already a local name: the plain address is secure as it stands, probe nothing.
            if (!IsLoopback(host))
            {
                string local = TryLoopback(typed.Port);
                if (local.Length > 0)
                {
                    best = local;
                    host = "127.0.0.1";
                }
                else
                {
                    int secure = SecurePort(Settings.Origin);
                    if (secure > 0 && secure != typed.Port)
                    {
                        best = "https://" + host + ":" + secure + "/?portal=1";
                    }
                }
            }

            OpenedHost = host;
            cached = best;
            cachedAt = DateTime.Now;
            return best;
        }

        static bool IsLoopback(string host)
        {
            return host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]";
        }

        /// True only when the answer really is our server: some other program on this laptop could
        /// be sitting on the same port, and opening its page instead would be a quiet disaster.
        static bool IsNexora(string body)
        {
            return body.Length > 0 && body.IndexOf("CampusCast", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        static string TryLoopback(int port)
        {
            string body = Get("http://127.0.0.1:" + port + "/api/health", 1200);
            return IsNexora(body) ? "http://127.0.0.1:" + port + "/?portal=1" : "";
        }

        static int SecurePort(string origin)
        {
            if (origin.Length == 0) return 0;
            string body = Get(origin + "/api/health", 1800);
            if (!IsNexora(body)) return 0;
            int port = JsonNumber(body, "castSecurePort");
            return (port > 0 && port < 65536) ? port : 0;
        }

        static string Get(string url, int milliseconds)
        {
            try
            {
                var request = (HttpWebRequest)WebRequest.Create(url);
                request.Timeout = milliseconds;
                request.ReadWriteTimeout = milliseconds;
                using (var response = (HttpWebResponse)request.GetResponse())
                using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
                {
                    return reader.ReadToEnd();
                }
            }
            catch
            {
                return "";
            }
        }

        /// One number out of a flat JSON object ("castSecurePort": 5443, or "0"). Returns 0 when the
        /// key is missing or the server is too old to publish it.
        static int JsonNumber(string json, string key)
        {
            if (string.IsNullOrEmpty(json)) return 0;
            string needle = "\"" + key + "\"";
            int at = json.IndexOf(needle, StringComparison.OrdinalIgnoreCase);
            if (at < 0) return 0;
            int colon = json.IndexOf(':', at + needle.Length);
            if (colon < 0) return 0;
            int i = colon + 1;
            while (i < json.Length && (json[i] == ' ' || json[i] == '\t' || json[i] == '\r' || json[i] == '\n')) i++;
            int start = i;
            while (i < json.Length && json[i] >= '0' && json[i] <= '9') i++;
            if (i == start) return 0;
            int value;
            return int.TryParse(json.Substring(start, i - start), out value) ? value : 0;
        }
    }
}
