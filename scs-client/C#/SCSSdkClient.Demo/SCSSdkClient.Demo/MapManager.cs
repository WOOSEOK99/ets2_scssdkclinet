using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace SCSSdkClient.Demo {
    internal sealed class MapManager {
        public static readonly string DefaultMapsRoot = Path.Combine(DashboardSettings.DirectoryPath, "maps");

        private readonly string _mapsRoot;
        private readonly string _overlayRoot;
        private readonly string _generatorPath;
        private readonly DashboardSettings _settings;
        private readonly object _sync = new object();

        private Process _activeProcess;
        private string _activeGame;
        private string _activeStaging;
        private bool _cancelling;
        private string _jobState = "idle"; // idle | running | completed | cancelled | failed
        private string _jobStage = "";
        private int _jobPercent;
        private string _jobMessage = "";
        private string _jobError = "";
        private int _currentTile;
        private int _totalTiles;

        public event Action StatusChanged;
        public event Action<string> MapUpdated;

        public MapManager(DashboardSettings settings = null, string mapsRoot = null, string overlayRoot = null, string generatorPath = null) {
            _settings = settings ?? new DashboardSettings();
            _mapsRoot = Path.GetFullPath(mapsRoot ?? DefaultMapsRoot);
            _overlayRoot = Path.GetFullPath(overlayRoot ?? Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "overlay"));
            _generatorPath = generatorPath ?? FindGeneratorExecutable();
        }

        public string MapsRoot => _mapsRoot;

        private static string FindGeneratorExecutable() {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            string released = Path.Combine(baseDir, "tools", "MapGenerator.exe");
            if (File.Exists(released)) return released;
            string dev = Path.GetFullPath(Path.Combine(baseDir, "..", "..", "..", "..", "..", "tools", "MapGenerator", "bin", "x64", "Release", "MapGenerator.exe"));
            if (File.Exists(dev)) return dev;
            return released;
        }

        private string GameDir(string game) => Path.Combine(_mapsRoot, game.ToLowerInvariant());
        public string CurrentDir(string game) => Path.Combine(GameDir(game), "current");
        public string BackupDir(string game) => Path.Combine(GameDir(game), "backup");

        private static string NormalizeGame(string game) {
            if (string.Equals(game, "ETS2", StringComparison.OrdinalIgnoreCase)) return "ETS2";
            if (string.Equals(game, "ATS", StringComparison.OrdinalIgnoreCase)) return "ATS";
            return null;
        }

        public string ResolveGameFolder(string game) {
            var inst = GameInstallation.Games.FirstOrDefault(g => string.Equals(g.Id, game, StringComparison.OrdinalIgnoreCase));
            if (inst == null) return null;
            if (_settings.GamePaths != null && _settings.GamePaths.TryGetValue(inst.Id, out var saved) && inst.IsGameFolder(saved))
                return saved;
            return inst.Discover();
        }

        public object GetStatus() {
            var games = new List<object>();
            foreach (var inst in GameInstallation.Games) {
                string folder = ResolveGameFolder(inst.Id);
                bool installed = !string.IsNullOrEmpty(folder) && inst.IsGameFolder(folder);
                string installedVersion = installed ? inst.GetGameVersion(folder) : null;
                string buildId = installed ? inst.GetBuildId(folder) : null;
                string[] dlcs = installed ? inst.GetDlcFiles(folder) : new string[0];

                var currentMeta = ReadGeneratedMetadata(inst.Id, CurrentDir(inst.Id));
                var backupMeta = ReadGeneratedMetadata(inst.Id, BackupDir(inst.Id));
                var builtinMeta = ReadBuiltinMetadata(inst.Id);

                string generatedVersion = currentMeta?["gameVersion"]?.ToString();
                string generatedBuildId = currentMeta?["buildId"]?.ToString();
                bool needsUpdate = installed && currentMeta != null && (
                    (!string.IsNullOrEmpty(installedVersion) && !string.Equals(installedVersion, generatedVersion, StringComparison.OrdinalIgnoreCase)) ||
                    (!string.IsNullOrEmpty(buildId) && !string.IsNullOrEmpty(generatedBuildId) && !string.Equals(buildId, generatedBuildId, StringComparison.OrdinalIgnoreCase))
                );

                games.Add(new {
                    game = inst.Id,
                    installed,
                    gameFolder = folder ?? "",
                    gameVersion = installedVersion ?? "",
                    buildId = buildId ?? "",
                    dlcCount = dlcs.Length,
                    dlcs,
                    hasGenerated = currentMeta != null,
                    hasBackup = backupMeta != null,
                    needsUpdate,
                    generated = currentMeta == null ? null : new {
                        gameVersion = generatedVersion,
                        buildId = generatedBuildId,
                        generatedAtUtc = currentMeta["generatedAtUtc"]?.ToString(),
                        dlcCount = currentMeta["dlcs"]?.Count() ?? 0,
                        hasRoadGraph = currentMeta["hasRoadGraph"]?.Value<bool>() ?? false,
                        stats = currentMeta["stats"]
                    },
                    backup = backupMeta == null ? null : new {
                        gameVersion = backupMeta["gameVersion"]?.ToString(),
                        generatedAtUtc = backupMeta["generatedAtUtc"]?.ToString()
                    },
                    builtin = builtinMeta
                });
            }

            lock (_sync) {
                return new {
                    mapsRoot = _mapsRoot,
                    generatorAvailable = File.Exists(_generatorPath),
                    job = new {
                        state = _jobState,
                        game = _activeGame ?? "",
                        stage = _jobStage,
                        percent = _jobPercent,
                        message = _jobMessage,
                        error = _jobError,
                        currentTile = _currentTile,
                        totalTiles = _totalTiles
                    },
                    games
                };
            }
        }

        public JObject ReadGeneratedMetadata(string game, string dir = null) {
            string g = NormalizeGame(game);
            if (g == null) return null;
            string metaPath = Path.Combine(dir ?? CurrentDir(g), "metadata.json");
            if (!File.Exists(metaPath)) return null;
            try { return JObject.Parse(File.ReadAllText(metaPath, Encoding.UTF8)); }
            catch { return null; }
        }

        public object GetEffectiveMetadata(string game) {
            string g = NormalizeGame(game);
            if (g == null) return null;
            var generated = ReadGeneratedMetadata(g);
            if (generated != null && File.Exists(Path.Combine(CurrentDir(g), "tiles", "0", "0", "0.png"))) {
                generated["source"] = "generated";
                return generated;
            }
            return ReadBuiltinMetadata(g);
        }

        public bool HasBuiltinMap(string game) {
            string g = NormalizeGame(game);
            if (g == null) return false;
            string key = g.ToLowerInvariant();
            string sample = key == "ets2" ? Path.Combine("0", "0", "0.png") : Path.Combine("0", "0_0.png");
            return File.Exists(Path.Combine(_overlayRoot, "map", "maps", key, "tiles", sample));
        }

        private object ReadBuiltinMetadata(string game) {
            string key = game.ToLowerInvariant();
            string baseDir = Path.Combine(_overlayRoot, "map", "maps", key);
            string configPath = Path.Combine(baseDir, "config.json");
            string version = "타일 버전 미기록";
            if (File.Exists(configPath)) {
                try {
                    var cfg = JObject.Parse(File.ReadAllText(configPath, Encoding.UTF8));
                    if (cfg["version"]?.Type == JTokenType.String) version = cfg["version"].ToString();
                } catch { }
            }
            bool isEts2 = key == "ets2";
            string sample = isEts2 ? "0/0/0.png" : "0/0_0.png";
            bool available = HasBuiltinMap(game);
            return new {
                schemaVersion = 1,
                source = "builtin",
                game = game.ToUpperInvariant(),
                gameVersion = version,
                available,
                hasRoadGraph = false,
                tiles = new {
                    tileSize = 512,
                    minZoom = 0,
                    maxZoom = isEts2 ? 8 : 7,
                    width = isEts2 ? 131072 : 135168,
                    height = isEts2 ? 131072 : 128512,
                    format = isEts2 ? "{z}/{x}/{y}.png" : "{z}/{x}_{y}.png",
                    sample,
                    projection = isEts2 ? "builtin-ets2" : "builtin-ats"
                }
            };
        }

        public string GetCitiesJson(string game) {
            string g = NormalizeGame(game);
            if (g == null) return null;
            string genPath = Path.Combine(CurrentDir(g), "cities.json");
            if (File.Exists(genPath)) return File.ReadAllText(genPath, Encoding.UTF8);

            // Fallback: parse bundled overlay cities.js
            string jsPath = Path.Combine(_overlayRoot, "map", "maps", g.ToLowerInvariant(), "js", "cities.js");
            if (!File.Exists(jsPath)) return JsonConvert.SerializeObject(new { source = "builtin", game = g, count = 0, cities = new object[0] });
            try {
                string raw = File.ReadAllText(jsPath, Encoding.UTF8);
                int start = raw.IndexOf('[');
                int end = raw.LastIndexOf(']');
                if (start < 0 || end <= start) return JsonConvert.SerializeObject(new { source = "builtin", game = g, count = 0, cities = new object[0] });
                var arr = JArray.Parse(raw.Substring(start, end - start + 1));
                var cities = new List<object>();
                foreach (var item in arr) {
                    string id = item["gameName"]?.ToString() ?? "";
                    string realName = item["realName"]?.ToString() ?? id;
                    string country = item["country"]?.ToString() ?? "";
                    float.TryParse(item["x"]?.ToString(), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out float x);
                    float.TryParse(item["z"]?.ToString(), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out float z);
                    cities.Add(new { id, name = realName, realName, countryId = country, country, x, z });
                }
                return JsonConvert.SerializeObject(new { source = "builtin", game = g, count = cities.Count, cities });
            } catch {
                return JsonConvert.SerializeObject(new { source = "builtin", game = g, count = 0, cities = new object[0] });
            }
        }

        public string GetPoisJson(string game) {
            string g = NormalizeGame(game);
            if (g == null) return null;
            string genPath = Path.Combine(CurrentDir(g), "pois.json");
            if (File.Exists(genPath)) return File.ReadAllText(genPath, Encoding.UTF8);
            // Builtin map has no real facility/company POI data — never fabricate it.
            return JsonConvert.SerializeObject(new { source = "builtin", game = g, companies = new object[0], facilities = new object[0] });
        }

        public string GetRoadGraphPath(string game) {
            string g = NormalizeGame(game);
            if (g == null) return null;
            string path = Path.Combine(CurrentDir(g), "road-graph.json");
            return File.Exists(path) ? path : null;
        }

        public string ResolveTileFile(string game, string[] tileSegments) {
            string g = NormalizeGame(game);
            if (g == null || tileSegments == null || tileSegments.Length == 0) return null;
            if (tileSegments.Any(s => s == "." || s == ".." || s.EndsWith(".") || !Regex.IsMatch(s, @"\A[A-Za-z0-9_.-]+\z")))
                return null;

            // 1. Prefer generated map cache tile
            string genBase = Path.Combine(CurrentDir(g), "tiles");
            string genFile = SafeCombine(genBase, tileSegments);
            if (genFile != null && File.Exists(genFile)) return genFile;

            // 2. Fallback to bundled overlay tile
            string builtinBase = Path.Combine(_overlayRoot, "map", "maps", g.ToLowerInvariant(), "tiles");
            return SafeCombine(builtinBase, tileSegments);
        }

        private static string SafeCombine(string root, string[] segments) {
            if (!Directory.Exists(root) || (File.GetAttributes(root) & FileAttributes.ReparsePoint) != 0) return null;
            string current = root;
            foreach (string seg in segments) {
                current = Path.Combine(current, seg);
                if ((!File.Exists(current) && !Directory.Exists(current)) || (File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
                    return null;
            }
            return File.Exists(current) ? current : null;
        }

        public void StartGeneration(string game, string explicitFolder = null, int maxZoom = 5) {
            string g = NormalizeGame(game) ?? throw new ArgumentException("지원하지 않는 게임입니다.");
            string folder = !string.IsNullOrWhiteSpace(explicitFolder) ? explicitFolder : ResolveGameFolder(g);
            var inst = GameInstallation.Games.First(x => x.Id == g);
            if (string.IsNullOrEmpty(folder) || !inst.IsGameFolder(folder))
                throw new InvalidOperationException($"{g} 게임 설치 폴더를 찾을 수 없습니다.");
            if (!File.Exists(_generatorPath))
                throw new FileNotFoundException("지도 생성 도구(MapGenerator.exe)를 찾을 수 없습니다.", _generatorPath);

            maxZoom = Math.Max(2, Math.Min(7, maxZoom));
            string gameVersion = inst.GetGameVersion(folder) ?? "";
            string buildId = inst.GetBuildId(folder) ?? "";

            lock (_sync) {
                if (_activeProcess != null && !_activeProcess.HasExited)
                    throw new InvalidOperationException("이미 지도 생성 작업이 진행 중입니다.");

                string gameRoot = GameDir(g);
                Directory.CreateDirectory(gameRoot);
                string staging = Path.Combine(gameRoot, "staging-" + Guid.NewGuid().ToString("N"));
                Directory.CreateDirectory(staging);

                _activeGame = g;
                _activeStaging = staging;
                _cancelling = false;
                _jobState = "running";
                _jobStage = "starting";
                _jobPercent = 1;
                _jobMessage = $"{g} 지도 생성 준비 중...";
                _jobError = "";
                _currentTile = 0;
                _totalTiles = 0;

                string args = $"--game {g} --game-dir \"{folder}\" --out \"{staging}\" --game-version \"{gameVersion}\" --build-id \"{buildId}\" --max-zoom {maxZoom}";
                var psi = new ProcessStartInfo {
                    FileName = _generatorPath,
                    Arguments = args,
                    WorkingDirectory = Path.GetDirectoryName(_generatorPath),
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8
                };

                var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
                _activeProcess = proc;

                proc.OutputDataReceived += (s, e) => {
                    if (string.IsNullOrWhiteSpace(e.Data)) return;
                    HandleGeneratorLine(e.Data);
                };
                proc.ErrorDataReceived += (s, e) => {
                    if (string.IsNullOrWhiteSpace(e.Data)) return;
                    lock (_sync) {
                        if (string.IsNullOrEmpty(_jobError)) _jobError = e.Data;
                    }
                };
                proc.Exited += (s, e) => HandleGeneratorExited(proc, g, staging);

                proc.Start();
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
            }
            StatusChanged?.Invoke();
        }

        private void HandleGeneratorLine(string line) {
            try {
                var obj = JObject.Parse(line);
                string type = obj["type"]?.ToString();
                lock (_sync) {
                    if (type == "progress") {
                        _jobStage = obj["stage"]?.ToString() ?? _jobStage;
                        _jobPercent = obj["percent"]?.Value<int>() ?? _jobPercent;
                        _jobMessage = obj["message"]?.ToString() ?? _jobMessage;
                        _currentTile = obj["currentTile"]?.Value<int>() ?? _currentTile;
                        _totalTiles = obj["totalTiles"]?.Value<int>() ?? _totalTiles;
                    } else if (type == "error") {
                        _jobError = obj["message"]?.ToString() ?? "알 수 없는 오류";
                    }
                }
                StatusChanged?.Invoke();
            } catch { }
        }

        private void HandleGeneratorExited(Process proc, string game, string staging) {
            int exitCode = -1;
            bool cancelled;
            bool promoted = false;
            string promoteError = null;
            try { exitCode = proc.ExitCode; } catch { }
            lock (_sync) { cancelled = _cancelling; }

            if (!cancelled && exitCode == 0) {
                try {
                    PromoteStaging(game, staging);
                    promoted = true;
                } catch (Exception ex) {
                    promoteError = ex.Message;
                }
            }

            SafeDeleteDirectory(staging);

            lock (_sync) {
                if (cancelled) {
                    _jobState = "cancelled";
                    _jobStage = "cancelled";
                    _jobMessage = "지도 생성이 취소되었습니다. 기존 지도는 유지됩니다.";
                } else if (promoted) {
                    _jobState = "completed";
                    _jobStage = "done";
                    _jobPercent = 100;
                    _jobMessage = $"{game} 최신 지도 생성이 완료되었습니다.";
                    _jobError = "";
                } else {
                    _jobState = "failed";
                    _jobStage = "failed";
                    if (!string.IsNullOrEmpty(promoteError)) _jobError = promoteError;
                    else if (string.IsNullOrEmpty(_jobError)) _jobError = $"지도 생성 실패 (종료 코드 {exitCode})";
                    _jobMessage = "지도 생성 실패: 기존 정상 지도를 유지합니다.";
                }
                _activeProcess = null;
                _activeStaging = null;
            }
            try { proc.Dispose(); } catch { }
            if (promoted) MapUpdated?.Invoke(game);
            StatusChanged?.Invoke();
        }

        public void PromoteStaging(string game, string staging) {
            string g = NormalizeGame(game) ?? throw new ArgumentException("지원하지 않는 게임입니다.");
            // Verify mandatory output artifacts before touching current map.
            foreach (string required in new[] { "metadata.json", "cities.json", Path.Combine("tiles", "0", "0", "0.png") }) {
                if (!File.Exists(Path.Combine(staging, required)))
                    throw new InvalidDataException($"필수 지도 산출물이 누락되었습니다: {required}");
            }
            string current = CurrentDir(g);
            string backup = BackupDir(g);
            Directory.CreateDirectory(GameDir(g));
            string oldBackup = Path.Combine(GameDir(g), "backup-old-" + Guid.NewGuid().ToString("N"));
            bool hadCurrent = Directory.Exists(current);
            bool hadBackup = Directory.Exists(backup);

            if (hadCurrent) {
                if (hadBackup) Directory.Move(backup, oldBackup);
                Directory.Move(current, backup);
            }
            try {
                Directory.Move(staging, current);
                if (Directory.Exists(oldBackup)) SafeDeleteDirectory(oldBackup);
            } catch {
                if (hadCurrent && Directory.Exists(backup) && !Directory.Exists(current))
                    Directory.Move(backup, current);
                if (Directory.Exists(oldBackup) && !Directory.Exists(backup))
                    Directory.Move(oldBackup, backup);
                throw;
            }
        }

        public void CancelGeneration() {
            Process proc;
            string staging;
            lock (_sync) {
                proc = _activeProcess;
                staging = _activeStaging;
                _cancelling = true;
            }
            if (proc != null) {
                try { if (!proc.HasExited) proc.Kill(); } catch { }
            }
            if (!string.IsNullOrEmpty(staging)) SafeDeleteDirectory(staging);
        }

        public void RestoreBackup(string game) {
            string g = NormalizeGame(game) ?? throw new ArgumentException("지원하지 않는 게임입니다.");
            lock (_sync) {
                if (_activeProcess != null && !_activeProcess.HasExited)
                    throw new InvalidOperationException("지도 생성 중에는 복구할 수 없습니다.");
            }
            string current = CurrentDir(g);
            string backup = BackupDir(g);
            Directory.CreateDirectory(GameDir(g));
            if (!Directory.Exists(backup) || !File.Exists(Path.Combine(backup, "metadata.json")))
                throw new InvalidOperationException("복구할 이전 지도가 없습니다.");

            string swap = Path.Combine(GameDir(g), "swap-" + Guid.NewGuid().ToString("N"));
            bool hadCurrent = Directory.Exists(current);
            if (hadCurrent) Directory.Move(current, swap);
            try {
                Directory.Move(backup, current);
                if (hadCurrent) Directory.Move(swap, backup);
            } catch {
                if (hadCurrent && Directory.Exists(swap) && !Directory.Exists(current))
                    Directory.Move(swap, current);
                throw;
            }
            MapUpdated?.Invoke(g);
            StatusChanged?.Invoke();
        }

        private static void SafeDeleteDirectory(string path) {
            try { if (Directory.Exists(path)) Directory.Delete(path, true); } catch { }
        }
    }
}
