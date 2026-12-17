using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("映家 · VipVideo")]
[assembly: System.Reflection.AssemblyProduct("VipVideo")]
[assembly: System.Reflection.AssemblyCompany("VipVideo")]
[assembly: System.Reflection.AssemblyVersion("1.1.0.0")]
[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.8")]

namespace VipVideo {
    internal static class Connection {
        internal static string Normalize(string input, bool external) {
            input = input.Trim();
            if (external && input.Length == 0) return "";
            Uri uri;
            if (input.Length > 1024 || !Regex.IsMatch(input, @"^https?://[^/\\\s""@?#%]+/*$", RegexOptions.IgnoreCase)
                || !Uri.TryCreate(input, UriKind.Absolute, out uri) || uri.Port < 1
                || uri.HostNameType == UriHostNameType.Basic || uri.UserInfo.Length != 0
                || (external && uri.Scheme != Uri.UriSchemeHttps))
                throw new FormatException(external ? "请填写 HTTPS 外网根地址，或留空。" : "请填写 HTTP 或 HTTPS 根地址，不含路径、账号和密码。");
            return uri.GetLeftPart(UriPartial.Authority);
        }

        // Probe only the user-supplied server. Never forward cookies or follow redirects.
        internal static bool Healthy(string address) {
            try {
                var request = WebRequest.CreateHttp(address + "/health");
                request.AllowAutoRedirect = false;
                request.Timeout = 3500;
                request.ReadWriteTimeout = 3500;
                request.KeepAlive = false;
                // ReadWriteTimeout restarts with each received chunk. Bound the
                // whole probe so a slow stream cannot keep the fallback waiting.
                using (var deadline = new System.Threading.Timer(_ => request.Abort(), null, 3500, -1))
                using (var response = (HttpWebResponse)request.GetResponse()) {
                    if (response.StatusCode != HttpStatusCode.OK || response.ContentLength > 1024 ||
                        !response.ContentType.StartsWith("application/json", StringComparison.OrdinalIgnoreCase)) return false;
                    using (var reader = new StreamReader(response.GetResponseStream())) {
                        char[] buffer = new char[1025];
                        int n = reader.ReadBlock(buffer, 0, buffer.Length);
                        return n <= 1024 && Regex.IsMatch(new string(buffer, 0, n), @"^\s*\{\s*""status""\s*:\s*""ok""\s*\}\s*$");
                    }
                }
            } catch (WebException e) {
                if (e.Response != null) e.Response.Close();
                return false;
            } catch (IOException) { return false; }
              catch (ObjectDisposedException) { return false; }
        }

        internal static string Select(string home, string remote, Func<string,bool> check) {
            if (check(home)) return home;
            if (remote != "" && remote != home && check(remote)) return remote;
            return null;
        }

        internal static ProcessStartInfo Window(string address) {
            // Search only installed applications. Never send editable text to a shell.
            var folders = new[] { Environment.SpecialFolder.ProgramFilesX86, Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.LocalApplicationData };
            foreach (var browser in new[] { @"Microsoft\Edge\Application\msedge.exe", @"Google\Chrome\Application\chrome.exe" }) {
                foreach (var folder in folders) {
                    var path = Environment.GetFolderPath(folder);
                    if (path.Length == 0) continue;
                    var exe = Path.Combine(path, browser);
                    if (File.Exists(exe))
                        return new ProcessStartInfo(exe, "--app=" + Normalize(address, false) + "/") { UseShellExecute = false };
                }
            }
            throw new InvalidOperationException("未找到 Edge 或 Chrome，请先安装其中一个浏览器。");
        }
    }

    internal sealed class Client : Form {
        readonly TextBox home = new TextBox(), remote = new TextBox();
        readonly Button open = new Button();
        readonly Label message = new Label();
        readonly string file = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "VipVideo", "addresses.txt");
        static readonly Color Ink = Color.FromArgb(240,243,250), Muted = Color.FromArgb(163,180,201), Mint = Color.FromArgb(98,220,200);

        void Caption(string text, int y, int height, float size, Color color, bool bold = false) {
            var label = new Label { Text = text, ForeColor = color, Font = new Font(Font.FontFamily, size, bold ? FontStyle.Bold : FontStyle.Regular) };
            label.SetBounds(30, y, 412, height);
            Controls.Add(label);
        }

        void Field(TextBox box, string label, int top, string hint) {
            Caption(label, top, 24, 10, Ink, true);
            box.AccessibleName = label;
            box.BackColor = Color.FromArgb(32,41,57);
            box.ForeColor = Ink;
            box.BorderStyle = BorderStyle.FixedSingle;
            box.MaxLength = 1024;
            box.SetBounds(32, top+26, 408, 32);
            Controls.Add(box);
            Caption(hint, top+59, 24, 9, Muted);
        }

        internal Client(bool settings) {
            SuspendLayout();
            Text = "映家  ·  VipVideo";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            Font = new Font("Microsoft YaHei UI", 11);
            AutoScaleDimensions = new SizeF(96,96);
            AutoScaleMode = AutoScaleMode.Dpi;
            BackColor = Color.FromArgb(16,21,31);
            ForeColor = Ink;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            StartPosition = FormStartPosition.CenterScreen;
            MaximizeBox = false;
            ClientSize = new Size(472,410);
            Caption("VIPVIDEO     /     " + typeof(Client).Assembly.GetName().Version.ToString(3), 25, 22, 9, Mint, true);
            Caption("连接家庭影院", 47, 44, 19, Ink, true);
            Field(home, "家庭局域网地址", 106, "例如 http://192.168.1.20:3000");
            Field(remote, "外网地址（可选）", 198, "例如 https://video.example.com");
            message.SetBounds(30, 291, 414, 46);
            message.ForeColor = Muted;
            message.Text = "更换地址时，请从开始菜单打开“映家连接设置”。";
            Controls.Add(message);
            open.Text = "连接并保存";
            open.FlatStyle = FlatStyle.Flat;
            open.FlatAppearance.BorderSize = 0;
            open.BackColor = Mint;
            open.ForeColor = BackColor;
            open.SetBounds(32, 342, 408, 42);
            open.Click += delegate { Connect(); };
            Controls.Add(open);
            AcceptButton = open;
            if (File.Exists(file)) {
                try {
                    var lines = File.ReadAllLines(file);
                    if (lines.Length == 2) {
                        home.Text = Connection.Normalize(lines[0], false);
                        remote.Text = Connection.Normalize(lines[1], true);
                        if (!settings) Shown += delegate { Connect(); };
                    }
                } catch (IOException) { Error("地址文件读取失败，请重新填写。"); }
                  catch (UnauthorizedAccessException) { Error("缺少地址文件的读取权限。"); }
                  catch (FormatException e) { Error(e.Message); }
            }
            ResumeLayout(true);
        }

        void Error(string text) { message.Text = text; message.ForeColor = Color.FromArgb(255,157,157); }

        async void Connect() {
            if (!open.Enabled) return;
            try {
                string lan = Connection.Normalize(home.Text, false), external = Connection.Normalize(remote.Text, true);
                home.Enabled = remote.Enabled = open.Enabled = false;
                message.ForeColor = Mint;
                message.Text = "正在检查服务器…";
                string target = await Task.Run(() => Connection.Select(lan, external, Connection.Healthy));
                if (IsDisposed) return;
                if (target == null) { Error("连接失败，请检查服务器地址、端口和 NAS 运行状态。"); return; }
                var start = Connection.Window(target);
                Directory.CreateDirectory(Path.GetDirectoryName(file));
                File.WriteAllLines(file, new[] { lan, external }, Encoding.UTF8);
                using (Process.Start(start)) {}
                Close();
            } catch (FormatException e) { Error(e.Message); }
              catch (InvalidOperationException e) { Error(e.Message); }
              catch (UnauthorizedAccessException) { Error("无法保存地址，请检查本机用户目录的写入权限。"); }
              catch (IOException) { Error("无法保存服务器地址，请稍后重试。"); }
              catch (System.ComponentModel.Win32Exception) { Error("无法启动浏览器，请检查 Edge 或 Chrome。"); }
            finally {
                if (!IsDisposed) { home.Enabled = remote.Enabled = open.Enabled = true; }
            }
        }

        [STAThread]
        static void Main(string[] args) {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new Client(Array.IndexOf(args, "--settings") >= 0));
        }
    }
}
