using System;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Windows.Forms;
using Newtonsoft.Json.Linq;

namespace SCSSdkClient.Demo {
    internal sealed class ServerSettingsForm : Form {
        private readonly DashboardSettings _settings;
        private readonly MapManager _maps;
        private readonly NavDiagnosticLogger _navLogger;
        private readonly FlowLayoutPanel _content;
        private ProgressBar _mapProgress;
        private Label _mapJobLabel;
        private Button _cancelMapBtn;

        public ServerSettingsForm(DashboardSettings settings, bool serverRunning, MapManager maps = null, NavDiagnosticLogger navLogger = null) {
            _settings = settings;
            _maps = maps;
            _navLogger = navLogger;
            Text = "서버 설정";
            ClientSize = new Size(650, 640);
            MinimumSize = new Size(670, 560);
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

            if (_maps != null) {
                AddLabel("──────────────── 지도 데이터 관리 ────────────────");
                AddLabel("캐시 경로 · " + _maps.MapsRoot);
                _mapJobLabel = AddLabel("지도 작업 대기 중");
                _mapProgress = new ProgressBar { Width = 590, Height = 18, Minimum = 0, Maximum = 100 };
                _content.Controls.Add(_mapProgress);
                _cancelMapBtn = new Button { Text = "생성 취소", AutoSize = true, Enabled = false };
                _cancelMapBtn.Click += (s, a) => Run(() => _maps.CancelGeneration());
                _content.Controls.Add(_cancelMapBtn);
                Action handler = () => {
                    if (IsDisposed || !IsHandleCreated) return;
                    try { BeginInvoke(new Action(RefreshMapJob)); } catch { }
                };
                _maps.StatusChanged += handler;
                FormClosed += (s, a) => _maps.StatusChanged -= handler;
                RefreshMapJob();
            }

            if (_navLogger != null) {
                AddLabel("──────────────── 내비게이션 진단 로그 ────────────────");
                var logCheck = new CheckBox {
                    Text = "내비게이션 자동 진단 로깅 사용 (기본 켜짐)",
                    AutoSize = true,
                    Checked = _settings.NavDiagnosticLoggingEnabled
                };
                var logStatus = AddLabel("");
                var logRow = new FlowLayoutPanel { AutoSize = true };
                var openFolderBtn = new Button { Text = "로그 폴더 열기", AutoSize = true };
                var exportZipBtn = new Button { Text = "진단 로그 ZIP 내보내기", AutoSize = true };
                logRow.Controls.AddRange(new Control[] { openFolderBtn, exportZipBtn });
                _content.Controls.Add(logCheck);
                _content.Controls.Add(logRow);

                void RefreshLogStatus() {
                    var st = JObject.FromObject(_navLogger.GetStatus());
                    int count = st["fileCount"]?.Value<int>() ?? 0;
                    double mb = (st["totalBytes"]?.Value<long>() ?? 0) / (1024.0 * 1024.0);
                    int days = st["retentionDays"]?.Value<int>() ?? 14;
                    double maxMb = (st["maxTotalBytes"]?.Value<long>() ?? (100L * 1024 * 1024)) / (1024.0 * 1024.0);
                    logStatus.Text = $"경로 · {_navLogger.LogsRoot}\n저장 파일 {count}개 · {mb:F2} MB (최근 {days}일 / 최대 {maxMb:F0} MB 제한)";
                }

                logCheck.CheckedChanged += (s, a) => Run(() => {
                    _settings.NavDiagnosticLoggingEnabled = logCheck.Checked;
                    _settings.Save();
                    _navLogger.Enabled = logCheck.Checked;
                    RefreshLogStatus();
                });
                openFolderBtn.Click += (s, a) => Run(() => _navLogger.OpenLogsFolder());
                exportZipBtn.Click += (s, a) => Run(() => {
                    using (var sfd = new SaveFileDialog {
                        Filter = "ZIP 압축 파일 (*.zip)|*.zip",
                        FileName = $"nav-diagnostics-{DateTime.Now:yyyyMMdd-HHmmss}.zip"
                    }) {
                        if (sfd.ShowDialog(this) != DialogResult.OK) return;
                        _navLogger.ExportZipToFile(sfd.FileName, new { maps = _maps?.GetStatus() });
                        MessageBox.Show(this, "진단 로그 ZIP을 저장했습니다.\n" + sfd.FileName, "내비게이션 진단 로그", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }
                });
                RefreshLogStatus();
            }
        }

        private void RefreshMapJob() {
            if (_maps == null || _mapJobLabel == null) return;
            var obj = JObject.FromObject(_maps.GetStatus());
            var job = obj["job"];
            string state = job?["state"]?.ToString() ?? "idle";
            int pct = job?["percent"]?.Value<int>() ?? 0;
            string msg = job?["message"]?.ToString() ?? "";
            string err = job?["error"]?.ToString() ?? "";
            _mapProgress.Value = Math.Max(0, Math.Min(100, pct));
            _cancelMapBtn.Enabled = state == "running";
            _mapJobLabel.Text = state == "idle"
                ? "지도 작업 대기 중"
                : $"{state.ToUpperInvariant()} · {pct}% · {msg}" + (string.IsNullOrEmpty(err) ? "" : $" ({err})");
        }

        private Label AddLabel(string text) {
            var label = new Label { Text = text, AutoSize = true, MaximumSize = new Size(605, 0), Margin = new Padding(3, 6, 3, 4) };
            _content.Controls.Add(label);
            return label;
        }

        private void AddGame(GameInstallation game) {
            var path = new TextBox { Width = 590, ReadOnly = true };
            var row = new FlowLayoutPanel { AutoSize = true };
            var status = AddLabel(game.Id);
            var mapStatus = _maps != null ? AddLabel("") : null;
            _content.Controls.Add(path);
            _content.Controls.Add(row);
            var auto = new Button { Text = "Steam 검색", AutoSize = true };
            var browse = new Button { Text = "폴더 선택", AutoSize = true };
            var install = new Button { Text = "설치", AutoSize = true };
            var restore = new Button { Text = "이전 DLL 복구", AutoSize = true };
            row.Controls.AddRange(new Control[] { auto, browse, install, restore });

            Button genMap = null, restoreMap = null;
            if (_maps != null) {
                genMap = new Button { Text = "지도 생성/업데이트", AutoSize = true };
                restoreMap = new Button { Text = "이전 지도 복구", AutoSize = true };
                row.Controls.Add(genMap);
                row.Controls.Add(restoreMap);
                genMap.Click += (sender, args) => Run(() => _maps.StartGeneration(game.Id, path.Text, 5));
                restoreMap.Click += (sender, args) => Run(() => {
                    if (MessageBox.Show(this, "백업한 이전 지도를 복구할까요?", game.Id, MessageBoxButtons.YesNo) != DialogResult.Yes) return;
                    _maps.RestoreBackup(game.Id);
                });
            }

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

                if (_maps != null && mapStatus != null) {
                    var meta = _maps.ReadGeneratedMetadata(game.Id);
                    bool hasBackup = _maps.ReadGeneratedMetadata(game.Id, _maps.BackupDir(game.Id)) != null;
                    string ver = valid ? (game.GetGameVersion(path.Text) ?? "?") : "-";
                    int dlcCount = valid ? game.GetDlcFiles(path.Text).Length : 0;
                    if (meta != null) {
                        string genVer = meta["gameVersion"]?.ToString() ?? "?";
                        string genDate = meta["generatedAtUtc"]?.ToString() ?? "";
                        if (genDate.Length >= 10) genDate = genDate.Substring(0, 10);
                        mapStatus.Text = $"지도 · 생성됨 {genVer} ({genDate}) · 설치 {ver} / DLC {dlcCount}개";
                    } else if (_maps.HasBuiltinMap(game.Id)) {
                        mapStatus.Text = $"지도 · 내장 폴백 사용 중 · 설치 {ver} / DLC {dlcCount}개";
                    } else {
                        mapStatus.Text = $"지도 · 없음 (내장 지도 미포함) · '지도 생성/업데이트'로 생성하세요 · 설치 {ver} / DLC {dlcCount}개";
                    }
                    genMap.Enabled = valid;
                    restoreMap.Enabled = hasBackup;
                }
            }

            if (_maps != null) {
                Action mapHandler = () => {
                    if (IsDisposed || !IsHandleCreated) return;
                    try { BeginInvoke(new Action(RefreshStatus)); } catch { }
                };
                _maps.MapUpdated += g => { if (g == game.Id) mapHandler(); };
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
