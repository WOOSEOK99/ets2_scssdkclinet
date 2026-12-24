using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using Microsoft.Win32;
using Newtonsoft.Json;

namespace SCSSdkClient.Demo {
    internal sealed class DashboardSettings {
        public static readonly string DirectoryPath = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ETSTelemetryDashboard");
        private static readonly string SettingsPath = Path.Combine(DirectoryPath, "settings.json");

        public bool AllowLan { get; set; }
        public bool NavDiagnosticLoggingEnabled { get; set; } = true;
        public Dictionary<string, string> GamePaths { get; set; } = new Dictionary<string, string>();

        public static DashboardSettings Load() {
            var settings = File.Exists(SettingsPath)
                ? JsonConvert.DeserializeObject<DashboardSettings>(File.ReadAllText(SettingsPath)) ?? new DashboardSettings()
                : new DashboardSettings();
            if (settings.GamePaths == null) settings.GamePaths = new Dictionary<string, string>();
            return settings;
        }

        public void Save() {
            Directory.CreateDirectory(DirectoryPath);
            string temporary = Path.Combine(DirectoryPath, Guid.NewGuid().ToString("N") + ".tmp");
            try {
                File.WriteAllText(temporary, JsonConvert.SerializeObject(this, Formatting.Indented));
                if (File.Exists(SettingsPath)) File.Replace(temporary, SettingsPath, null);
                else File.Move(temporary, SettingsPath);
            } finally { File.Delete(temporary); }
        }
    }

    internal sealed class GameInstallation {
        public static readonly GameInstallation[] Games = {
            new GameInstallation("ETS2", "227300", "Euro Truck Simulator 2", "eurotrucks2"),
            new GameInstallation("ATS", "270880", "American Truck Simulator", "amtrucks")
        };

        public static readonly string Package = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "plugins", "scs-telemetry.dll");
        public string Id { get; }
        private readonly string _appId;
        private readonly string _defaultFolder;
        private readonly string _process;

        private GameInstallation(string id, string appId, string folder, string process) {
            Id = id;
            _appId = appId;
            _defaultFolder = folder;
            _process = process;
        }

        public bool IsRunning() {
            var processes = Process.GetProcessesByName(_process);
            try { return processes.Length != 0; }
            finally { foreach (var process in processes) process.Dispose(); }
        }

        public bool IsGameFolder(string folder) => !string.IsNullOrWhiteSpace(folder) &&
            File.Exists(Path.Combine(folder, "bin", "win_x64", _process + ".exe"));

        public string Discover() {
            var libraries = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var root in SteamRoots()) {
                if (string.IsNullOrWhiteSpace(root) || !Directory.Exists(root)) continue;
                libraries.Add(root);
                string config = Path.Combine(root, "steamapps", "libraryfolders.vdf");
                if (!File.Exists(config)) continue;
                foreach (Match entry in Regex.Matches(File.ReadAllText(config), "(?m)^\\s*\"(?:path|[0-9]+)\"\\s*\"([^\"\\r\\n]+)\"")) {
                    string path = UnescapeVdf(entry.Groups[1].Value);
                    if (Path.IsPathRooted(path)) libraries.Add(path);
                }
            }
            foreach (var library in libraries) {
                string steamapps = Path.Combine(library, "steamapps");
                string manifest = Path.Combine(steamapps, "appmanifest_" + _appId + ".acf");
                string folder = _defaultFolder;
                if (File.Exists(manifest)) {
                    var entry = Regex.Match(File.ReadAllText(manifest), "\"installdir\"\\s*\"([^\"\\r\\n]+)\"");
                    if (entry.Success && Path.GetFileName(entry.Groups[1].Value) == entry.Groups[1].Value) folder = entry.Groups[1].Value;
                }
                string path = Path.Combine(steamapps, "common", folder);
                if (IsGameFolder(path)) return path;
            }
            return null;
        }

        public string GetGameVersion(string folder) {
            if (!IsGameFolder(folder)) return null;
            var exe = Path.Combine(folder, "bin", "win_x64", _process + ".exe");
            var info = FileVersionInfo.GetVersionInfo(exe);
            return !string.IsNullOrWhiteSpace(info.ProductVersion) ? info.ProductVersion.Trim() : info.FileVersion?.Trim();
        }

        public string GetBuildId(string folder) {
            if (string.IsNullOrWhiteSpace(folder)) return null;
            try {
                var parent = Directory.GetParent(folder.TrimEnd('\\', '/')); // common
                var steamapps = parent?.Parent;
                if (steamapps == null) return null;
                string manifest = Path.Combine(steamapps.FullName, "appmanifest_" + _appId + ".acf");
                if (!File.Exists(manifest)) return null;
                var m = Regex.Match(File.ReadAllText(manifest), "\"buildid\"\\s*\"(\\d+)\"");
                return m.Success ? m.Groups[1].Value : null;
            } catch { return null; }
        }

        public string[] GetDlcFiles(string folder) {
            if (!IsGameFolder(folder)) return new string[0];
            try {
                return Directory.EnumerateFiles(folder, "dlc_*.scs")
                    .Select(Path.GetFileName)
                    .OrderBy(n => n, StringComparer.OrdinalIgnoreCase)
                    .ToArray();
            } catch { return new string[0]; }
        }

        private static IEnumerable<string> SteamRoots() {
            yield return Registry.GetValue(@"HKEY_CURRENT_USER\Software\Valve\Steam", "SteamPath", null) as string;
            foreach (var view in new[] { RegistryView.Registry32, RegistryView.Registry64 }) {
                using (var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, view))
                using (var steam = machine.OpenSubKey(@"SOFTWARE\Valve\Steam")) {
                    yield return steam?.GetValue("InstallPath") as string;
                }
            }
            yield return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Steam");
        }

        private static string UnescapeVdf(string path) => path.Replace("\\\\", "\\");

        public static string PluginPath(string folder) => Path.Combine(folder, "bin", "win_x64", "plugins", "scs-telemetry.dll");

        public static string Describe(string path) {
            if (!File.Exists(path)) return "없음";
            string version = FileVersionInfo.GetVersionInfo(path).FileVersion;
            string fingerprint;
            using (var file = File.OpenRead(path))
            using (var sha = SHA256.Create()) fingerprint = BitConverter.ToString(sha.ComputeHash(file)).Replace("-", "");
            return (string.IsNullOrWhiteSpace(version) ? "버전 정보 없음" : version) + " · SHA-256 " + fingerprint.Substring(0, 12);
        }

        public static bool MatchesPackage(string path) {
            if (!File.Exists(path) || !File.Exists(Package)) return false;
            using (var first = File.OpenRead(path))
            using (var second = File.OpenRead(Package))
            using (var sha = SHA256.Create()) return sha.ComputeHash(first).SequenceEqual(sha.ComputeHash(second));
        }

        public void Install(string folder) => ReplacePlugin(folder, Package);

        public string LatestBackup(string folder) {
            var directory = Path.GetDirectoryName(PluginPath(folder));
            return Directory.Exists(directory)
                ? Directory.EnumerateFiles(directory, "scs-telemetry.dll.backup-*").OrderByDescending(path => path, StringComparer.Ordinal).FirstOrDefault()
                : null;
        }

        public void Restore(string folder) {
            string backup = LatestBackup(folder) ?? throw new InvalidOperationException("복구 파일이 없습니다.");
            ReplacePlugin(folder, backup);
        }

        private void ReplacePlugin(string folder, string source) {
            if (!IsGameFolder(folder)) throw new InvalidOperationException("올바른 게임 설치 폴더를 선택하세요.");
            if (!File.Exists(source)) throw new FileNotFoundException("설치 또는 복구 DLL을 찾을 수 없습니다.", source);
            if (IsRunning()) throw new InvalidOperationException("게임을 종료한 뒤 다시 시도하세요.");
            string target = PluginPath(folder);
            Directory.CreateDirectory(Path.GetDirectoryName(target));
            string temporary = target + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try {
                File.Copy(source, temporary);
                if (IsRunning()) throw new InvalidOperationException("게임을 종료한 뒤 다시 시도하세요.");
                if (File.Exists(target)) {
                    string backup = target + ".backup-" + DateTime.UtcNow.ToString("yyyyMMddHHmmssfffffff");
                    File.Replace(temporary, target, backup);
                } else {
                    File.Move(temporary, target);
                }
            } finally { File.Delete(temporary); }
        }
    }
}
