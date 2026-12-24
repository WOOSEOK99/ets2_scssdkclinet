using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

namespace SCSSdkClient.Demo {
    internal sealed class ServerSettingsForm : Form {
        private readonly DashboardSettings _settings;
        private readonly FlowLayoutPanel _content;

        public ServerSettingsForm(DashboardSettings settings, bool serverRunning) {
            _settings = settings;
            Text = "서버 설정";
            ClientSize = new Size(630, 385);
            MinimumSize = new Size(650, 420);
            StartPosition = FormStartPosition.CenterParent;
            BackColor = Color.FromArgb(22, 27, 34);
            ForeColor = Color.WhiteSmoke;
            Font = new Font("Segoe UI", 10);
            _content = new FlowLayoutPanel {
                FlowDirection = FlowDirection.TopDown, WrapContents = false, Dock = DockStyle.Fill,
                Padding = new Padding(14), AutoScroll = true
            };
            Controls.Add(_content);
            AddLabel("배포 플러그인 · " + GameInstallation.Describe(GameInstallation.Package));
            foreach (var game in GameInstallation.Games) AddGame(game);
            var lan = new CheckBox { Text = "같은 로컬 네트워크의 휴대폰·태블릿 접속 허용", AutoSize = true, Checked = settings.AllowLan, Enabled = !serverRunning };
            lan.CheckedChanged += (sender, args) => Run(() => {
                _settings.AllowLan = lan.Checked;
                _settings.Save();
            });
            _content.Controls.Add(lan);
            AddLabel(serverRunning ? "연결을 해제하면 LAN 설정을 바꿀 수 있습니다." : "LAN을 켜면 연결 시작 후 접속 주소를 확인할 수 있습니다.");
        }

        private Label AddLabel(string text) {
            var label = new Label { Text = text, AutoSize = true, MaximumSize = new Size(595, 0), Margin = new Padding(3, 6, 3, 4) };
            _content.Controls.Add(label);
            return label;
        }

        private void AddGame(GameInstallation game) {
            var path = new TextBox { Width = 590, ReadOnly = true };
            var row = new FlowLayoutPanel { AutoSize = true };
            var status = AddLabel(game.Id);
            _content.Controls.Add(path);
            _content.Controls.Add(row);
            var auto = new Button { Text = "Steam 검색", AutoSize = true };
            var browse = new Button { Text = "폴더 선택", AutoSize = true };
            var install = new Button { Text = "설치", AutoSize = true };
            var restore = new Button { Text = "이전 DLL 복구", AutoSize = true };
            row.Controls.AddRange(new Control[] { auto, browse, install, restore });

            void LoadPath(bool search) {
                _settings.GamePaths.TryGetValue(game.Id, out var folder);
                if (search || string.IsNullOrEmpty(folder)) folder = game.Discover();
                path.Text = folder ?? "";
                RefreshStatus();
            }

            void RefreshStatus() {
                bool valid = game.IsGameFolder(path.Text);
                string target = valid ? GameInstallation.PluginPath(path.Text) : "";
                bool installed = valid && File.Exists(target);
                bool current = installed && GameInstallation.MatchesPackage(target);
                status.Text = !valid ? game.Id + " · 게임 폴더 없음" : game.Id + " · " + (installed
                    ? (current ? "최신 배포본 · " : "설치됨 · ") + GameInstallation.Describe(target)
                    : "플러그인 미설치");
                install.Text = installed ? "DLL 업데이트" : "설치";
                install.Enabled = valid && !current && File.Exists(GameInstallation.Package);
                restore.Enabled = valid && game.LatestBackup(path.Text) != null;
            }

            auto.Click += (sender, args) => Run(() => {
                LoadPath(true);
                _settings.GamePaths.Remove(game.Id);
                _settings.Save();
            });
            browse.Click += (sender, args) => Run(() => {
                using (var picker = new FolderBrowserDialog { Description = game.Id + " 설치 폴더", SelectedPath = path.Text }) {
                    if (picker.ShowDialog(this) != DialogResult.OK) return;
                    if (!game.IsGameFolder(picker.SelectedPath)) throw new InvalidOperationException("bin\\win_x64 아래의 게임 실행 파일을 찾을 수 없습니다.");
                    _settings.GamePaths[game.Id] = picker.SelectedPath;
                    _settings.Save();
                    LoadPath(false);
                }
            });
            install.Click += (sender, args) => Run(() => {
                if (File.Exists(GameInstallation.PluginPath(path.Text)) &&
                    MessageBox.Show(this, "현재 DLL을 백업하고 배포 DLL로 교체할까요?", game.Id, MessageBoxButtons.YesNo) != DialogResult.Yes) return;
                game.Install(path.Text);
                RefreshStatus();
            });
            restore.Click += (sender, args) => Run(() => {
                if (MessageBox.Show(this, "백업한 DLL을 복구할까요?", game.Id, MessageBoxButtons.YesNo) != DialogResult.Yes) return;
                game.Restore(path.Text);
                RefreshStatus();
            });
            Run(() => LoadPath(false));
        }

        private void Run(Action action) {
            try { action(); }
            catch (Exception ex) { MessageBox.Show(this, ex.Message, "서버 설정", MessageBoxButtons.OK, MessageBoxIcon.Warning); }
        }
    }
}
