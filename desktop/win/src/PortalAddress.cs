using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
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
    /// Step 1 looks on more than the one port in the settings file. A laptop that runs the server
    /// itself keeps the campus address it was installed with (that is the address to use at
    /// college), while the server on it is started on its own development port - and opening the
    /// campus address then gives the browser's own "can't reach this page" page, which reads as a
    /// broken app. So: this laptop answers as a Nexora server on any of the ports it is run on,
    /// open it there. The classroom display is deliberately not touched: a receiver needs no
    /// secure address, so the TVs and the APK keep the plain http port and keep showing signage
    /// after a restart.
    /// </summary>
    internal static class PortalAddress
    {
        /// Host of the address the app actually opened last. The reminder listener accepts this
        /// host as well as the configured one, otherwise a portal opened on 127.0.0.1 could no
        /// longer push reminders to this laptop (Notifier.OriginAllowed).
        public static string OpenedHost = "";

        /// The other ports the server is run on, tried when the port in the settings file does not
        /// answer on this laptop: 5100 is the port the DYPIU server runs on here, 5000 the campus
        /// default, the rest are the ports the CMS is served from while it is being worked on. A
        /// closed port on this laptop refuses at once, so trying five costs nothing.
        static readonly int[] KnownPorts = { 5100, 5000, 4173, 3000, 8080 };

        static string cached = "";
        static DateTime cachedAt = DateTime.MinValue;
        const int FreshSeconds = 300;

        /// Drops the five-minute memory of which address was chosen. The tray app calls this whenever
        /// the campus address is re-read, so a server that has since started - or moved to another port
        /// on this laptop - is picked up at once instead of up to five minutes later.
        public static void Forget()
        {
            cached = "";
            cachedAt = DateTime.MinValue;
        }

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

            // The server answers on this laptop (usually: it runs on it): open it there, on the port
            // it really uses. A loopback address counts as secure, so casting works in this window.
            //
            // Only when this laptop really hosts the configured server. A laptop that runs the server
            // for testing while its settings still point at the college's own site would otherwise get
            // the local copy's window opened - same page, different data. A pairing code typed in one
            // is not in the other, and the portal then says the code on the TV is wrong.
            int local = HostedHere(typed) ? LocalPort(typed.Port) : 0;
            if (local > 0)
            {
                best = "http://127.0.0.1:" + local + "/?portal=1";
                host = "127.0.0.1";
            }
            else if (!IsLoopback(host))
            {
                int secure = SecurePort(Settings.Origin);
                if (secure > 0 && secure != typed.Port)
                {
                    best = "https://" + host + ":" + secure + "/?portal=1";
                }
            }

            OpenedHost = host;
            cached = best;
            cachedAt = DateTime.Now;
            return best;
        }

        /// True when the portal would answer something, so a window opened now is worth opening.
        /// The tray app asks this before it opens or reopens the portal: a window against a server
        /// that is switched off, or against a campus address this laptop cannot reach, shows the
        /// browser's own error page and answers nothing.
        public static bool Reachable()
        {
            Uri typed;
            if (!Addr.Try(Settings.ServerUrl, out typed)) return false;

            string origin = Settings.Origin;
            if (origin.Length > 0 && IsNexora(Get(origin + "/api/health", 1500))) return true;
            if (HostedHere(typed) && LocalPort(typed.Port) > 0) return true;

            /* Nothing was recognised, but something is listening there: an older server that does
               not say CampusCast, or an https address this plain probe cannot read. Open it and let
               the page speak for itself rather than refusing a portal that works. */
            return Listening(typed.Host, typed.Port, 1000);
        }

        static bool IsLoopback(string host)
        {
            return host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]";
        }

        /// True when the address in the settings is served by this very laptop, which is the only
        /// case where opening the same server on 127.0.0.1 shows the same data. Covers the three
        /// ways a campus writes its own address: the loopback name, a LAN IP this machine owns, and
        /// a host name that resolves back to one of this machine's addresses. A public site such as
        /// the hosted college page never resolves here, so its portal is opened on the site itself.
        static bool HostedHere(Uri typed)
        {
            string host = typed.Host;
            if (host.Length == 0) return false;
            if (IsLoopback(host)) return true;

            string[] mine = LocalAddresses();
            foreach (string a in mine)
                if (string.Equals(a, host, StringComparison.OrdinalIgnoreCase)) return true;

            try
            {
                foreach (IPAddress found in Dns.GetHostAddresses(host))
                {
                    string text = found.ToString();
                    foreach (string a in mine)
                        if (string.Equals(a, text, StringComparison.OrdinalIgnoreCase)) return true;
                }
            }
            catch { }
            return false;
        }

        /// Every address on this laptop's own network cards, as text. Only cards that are plugged in
        /// and up are asked, so an old adapter remembered as down cannot claim the campus IP.
        static string[] LocalAddresses()
        {
            var list = new List<string>();
            try
            {
                foreach (NetworkInterface nic in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (nic.OperationalStatus != OperationalStatus.Up) continue;
                    foreach (UnicastIPAddressInformation single in nic.GetIPProperties().UnicastAddresses)
                    {
                        string text = single.Address.ToString();
                        if (text.Length > 0) list.Add(text);
                    }
                }
            }
            catch { }
            return list.ToArray();
        }

        /// True only when the answer really is our server: some other program on this laptop could
        /// be sitting on the same port, and opening its page instead would be a quiet disaster.
        static bool IsNexora(string body)
        {
            return body.Length > 0 && body.IndexOf("CampusCast", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        /// A port on this laptop that is serving the Nexora portal, or 0 when it serves none. The
        /// configured port is asked first, so a working setup is never moved sideways.
        static int LocalPort(int preferred)
        {
            if (preferred > 0 && NexoraHere(preferred)) return preferred;
            foreach (int port in KnownPorts)
            {
                if (port == preferred) continue;
                if (NexoraHere(port)) return port;
            }
            return 0;
        }

        static bool NexoraHere(int port)
        {
            return IsNexora(Get("http://127.0.0.1:" + port + "/api/health", 900));
        }

        static int SecurePort(string origin)
        {
            if (origin.Length == 0) return 0;
            string body = Get(origin + "/api/health", 1800);
            if (!IsNexora(body)) return 0;
            int port = JsonNumber(body, "castSecurePort");
            return (port > 0 && port < 65536) ? port : 0;
        }

        /// Does anything answer at all? Capped in milliseconds on purpose: Windows waits around
        /// twenty seconds for an address that drops packets, which is exactly the long "took too
        /// long to respond" page this method exists to avoid.
        static bool Listening(string host, int port, int milliseconds)
        {
            try
            {
                var client = new TcpClient();
                try
                {
                    IAsyncResult start = client.BeginConnect(host, port, null, null);
                    if (!start.AsyncWaitHandle.WaitOne(milliseconds)) return false;
                    client.EndConnect(start);
                    return true;
                }
                finally { client.Close(); }
            }
            catch
            {
                return false;
            }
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
