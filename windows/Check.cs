using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading.Tasks;

namespace VipVideo {
    internal class Check {
        static void Expect(bool ok, [System.Runtime.CompilerServices.CallerLineNumber] int line = 0) {
            if (!ok) throw new Exception("Connection check failed at line "+line);
        }

        // Exercise the HTTP parser on loopback. Never launch any browser or form.
        static bool Probe(string status, string body) {
            var server = new TcpListener(IPAddress.Loopback, 0);
            server.Start();
            try {
                var response = Task.Run(() => {
                    using (var socket = server.AcceptTcpClient())
                    using (var stream = socket.GetStream()) {
                        socket.ReceiveTimeout = 4000;
                        var request = new StreamReader(stream);
                        Expect(request.ReadLine().StartsWith("GET /health HTTP/"));
                        while (!String.IsNullOrEmpty(request.ReadLine())) {}
                        byte[] bytes = Encoding.ASCII.GetBytes("HTTP/1.1 "+status+"\r\nContent-Type: application/json\r\nContent-Length: "+body.Length+"\r\nConnection: close\r\n\r\n"+body);
                        stream.Write(bytes, 0, bytes.Length);
                    }
                });
                var result = Connection.Healthy("http://127.0.0.1:" + ((IPEndPoint)server.LocalEndpoint).Port);
                Expect(response.Wait(5500));
                return result;
            } finally { server.Stop(); }
        }

        static int Main() {
            try { Run(); return 0; }
            catch (Exception e) { Console.Error.WriteLine(e); return 1; }
        }

        static void Run() {
            string lan = "http://192.168.1.20:3000", remote = "https://video.example.com";
            Expect(Connection.Normalize(" "+lan+"/// ",false) == lan);
            var loopback = new Uri(Connection.Normalize("http://[::1]:3000",false));
            Expect(loopback.HostNameType == UriHostNameType.IPv6 && loopback.IsLoopback && loopback.Port == 3000);
            Expect(Connection.Normalize("",true) == "");
            foreach (var invalid in new[] {"", "file:///C:/test","https://example.com:0", "http://x?pass", "http://abc@x", "http://x#home", "http://x/some", "http://x\" --other", "http://x\\evil"}) {
                try { Connection.Normalize(invalid, false); throw new Exception("Invalid endpoint accepted"); } catch (FormatException) {}
            }
            try { Connection.Normalize(lan, true); throw new Exception("Insecure fallback"); } catch (FormatException) {}
            int calls = 0;
            Expect(Connection.Select(lan,remote,address => {calls++;return true;}) == lan && calls == 1);
            Expect(Connection.Select(lan,remote,address => address == remote) == remote);
            Expect(Connection.Select(lan,"",address => false) == null);
            const string healthy = "{\"status\":\"ok\"}";
            Expect(Probe("200 OK",healthy));
            Expect(!Probe("200 OK","{\"status\":\"fail\"}"));
            Expect(!Probe("302 Found",healthy));
            Expect(!Probe("200 OK",healthy+new string(' ',1050)));
            Console.WriteLine("PASS address policy, failover, loopback health, redirects, response bounds");
        }
    }
}
