using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using SCSSdkClient.Object;

namespace SCSSdkClient.Demo {
    internal sealed class NavDiagnosticLogger : IDisposable {
        public static readonly string DefaultLogsRoot = Path.Combine(DashboardSettings.DirectoryPath, "logs", "navigation");
        private static readonly HashSet<string> AllowedClientTypes = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
            "maneuver", "off_route", "reroute", "guidance", "waypoint", "arrived", "tracking", "error", "cargo_match"
        };
        private static readonly Regex SafeRelativePathRegex = new Regex(@"\A[A-Za-z0-9_./-]+\z", RegexOptions.Compiled);
        private static readonly UTF8Encoding Utf8NoBom = new UTF8Encoding(false);

        private readonly string _logsRoot;
        private readonly int _driveIntervalMs;
        private readonly int _retentionDays;
        private readonly long _maxTotalBytes;
        private readonly object _stateLock = new object();
        private readonly object _writerLock = new object();
        private readonly BlockingCollection<LogCommand> _queue = new BlockingCollection<LogCommand>(2048);
        private readonly Task _consumer;
        private readonly Action<string> _warn;

        private volatile bool _enabled;
        private volatile bool _disposed;
        private string _activeSessionId;
        private string _activeFilePath;
        private StreamWriter _writer;
        private DateTimeOffset _lastDriveLoggedAt = DateTimeOffset.MinValue;
        private string _lastDriveGame;
        private bool? _lastDrivePaused;
        private DateTimeOffset _lastRetentionCheck = DateTimeOffset.MinValue;
        private long _droppedCount;
        private long _writtenCount;
        private DateTimeOffset _lastWarnAt = DateTimeOffset.MinValue;

        private enum CommandKind { Line, CloseWriter, FlushMarker }
        private sealed class LogCommand {
            public CommandKind Kind;
            public string Line;
            public DateTimeOffset Timestamp;
            public ManualResetEventSlim Done;
        }

        public NavDiagnosticLogger(
            bool enabled = true,
            string logsRoot = null,
            int driveIntervalMs = 1000,
            int retentionDays = 14,
            long maxTotalBytes = 100L * 1024 * 1024,
            Action<string> warn = null) {
            _enabled = enabled;
            _logsRoot = Path.GetFullPath(logsRoot ?? DefaultLogsRoot);
            _driveIntervalMs = Math.Max(100, driveIntervalMs);
            _retentionDays = Math.Max(1, retentionDays);
            _maxTotalBytes = Math.Max(1024, maxTotalBytes);
            _warn = warn;

            try {
                Directory.CreateDirectory(_logsRoot);
                EnforceRetention(DateTimeOffset.UtcNow);
            } catch (Exception ex) {
                Warn("진단 로그 폴더 초기화 오류 · " + ex.Message);
            }

            _consumer = Task.Run(WriteLoop);
        }

        public string LogsRoot => _logsRoot;
        public long DroppedCount => Interlocked.Read(ref _droppedCount);
        public int DriveIntervalMs => _driveIntervalMs;
        public int RetentionDays => _retentionDays;
        public long MaxTotalBytes => _maxTotalBytes;

        public bool Enabled {
            get => _enabled;
            set {
                if (_enabled == value) return;
                _enabled = value;
                if (!value) {
                    lock (_stateLock) {
                        _lastDriveLoggedAt = DateTimeOffset.MinValue;
                        _lastDriveGame = null;
                        _lastDrivePaused = null;
                    }
                    EnqueueCommand(new LogCommand { Kind = CommandKind.CloseWriter, Timestamp = DateTimeOffset.UtcNow });
                }
            }
        }

        public void StartSession(string game = null, DateTimeOffset? nowUtc = null) {
            if (!_enabled || _disposed) return;
            var now = nowUtc ?? DateTimeOffset.UtcNow;
            EnqueueRecord(new {
                ts = now.ToString("o", CultureInfo.InvariantCulture),
                ms = now.ToUnixTimeMilliseconds(),
                type = "telemetry",
                game = game ?? "",
                state = "session_started"
            }, now);
        }

        public void LogDrive(SCSTelemetry data, DateTimeOffset? nowUtc = null) {
            if (!_enabled || _disposed || data == null || !data.SdkActive) return;
            var now = nowUtc ?? DateTimeOffset.UtcNow;
            string game = data.Game.ToString().ToUpperInvariant();
            bool paused = data.Paused;

            lock (_stateLock) {
                bool stateChanged = !string.Equals(_lastDriveGame, game, StringComparison.OrdinalIgnoreCase) ||
                                    _lastDrivePaused != paused;
                if (!stateChanged && (now - _lastDriveLoggedAt).TotalMilliseconds < _driveIntervalMs) {
                    return;
                }
                _lastDriveLoggedAt = now;
                _lastDriveGame = game;
                _lastDrivePaused = paused;
            }

            var truck = data.TruckValues?.CurrentValues;
            var pos = truck?.PositionValue?.Position;
            var ori = truck?.PositionValue?.Orientation;
            var nav = data.NavigationValues;
            var job = data.JobValues;
            var special = data.SpecialEventsValues;
            var gear = truck?.MotorValues?.GearValues;
            var brake = truck?.MotorValues?.BrakeValues;

            EnqueueRecord(new {
                ts = now.ToString("o", CultureInfo.InvariantCulture),
                ms = now.ToUnixTimeMilliseconds(),
                type = "drive",
                game,
                x = pos != null ? Round(pos.X, 2) : 0,
                y = pos != null ? Round(pos.Y, 2) : 0,
                z = pos != null ? Round(pos.Z, 2) : 0,
                heading = ori != null ? Round(ori.Heading, 5) : 0,
                speedKph = truck?.DashboardValues?.Speed != null ? Round(truck.DashboardValues.Speed.Kph, 1) : 0,
                speedLimitKph = nav?.SpeedLimit != null ? Round(nav.SpeedLimit.Kph, 1) : 0,
                localScale = data.CommonValues != null ? Round(data.CommonValues.Scale, 2) : 0,
                paused,
                gear = gear != null ? gear.Selected : 0,
                parkingBrake = brake?.ParkingBrake ?? false,
                gpsDistanceM = nav != null ? Round(nav.NavigationDistance, 1) : 0,
                gpsTimeSec = nav != null ? Round(nav.NavigationTime, 1) : 0,
                onJob = special?.OnJob ?? false,
                cargoLoaded = job?.CargoLoaded,
                jobSourceCity = job?.CitySource ?? "",
                jobSourceCityId = job?.CitySourceId ?? "",
                jobSourceCompany = job?.CompanySource ?? "",
                jobSourceCompanyId = job?.CompanySourceId ?? "",
                jobDestCity = job?.CityDestination ?? "",
                jobDestCityId = job?.CityDestinationId ?? "",
                jobDestCompany = job?.CompanyDestination ?? "",
                jobDestCompanyId = job?.CompanyDestinationId ?? "",
                clockMinutes = data.CommonValues?.GameTime?.Value ?? 0
            }, now);
        }

        public void LogRoute(object routeSummary, DateTimeOffset? nowUtc = null) {
            if (!_enabled || _disposed || routeSummary == null) return;
            var now = nowUtc ?? DateTimeOffset.UtcNow;
            var obj = JObject.FromObject(routeSummary);
            obj["ts"] = now.ToString("o", CultureInfo.InvariantCulture);
            obj["ms"] = now.ToUnixTimeMilliseconds();
            obj["type"] = "route";
            if (obj["game"] == null) obj["game"] = "";
            EnqueueJObject(obj, now);
        }

        public void LogTelemetryEvent(string state, string game, object details = null, DateTimeOffset? nowUtc = null) {
            if (!_enabled || _disposed || string.IsNullOrWhiteSpace(state)) return;
            var now = nowUtc ?? DateTimeOffset.UtcNow;
            var obj = new JObject {
                ["ts"] = now.ToString("o", CultureInfo.InvariantCulture),
                ["ms"] = now.ToUnixTimeMilliseconds(),
                ["type"] = "telemetry",
                ["game"] = game ?? "",
                ["state"] = state
            };
            if (details != null) {
                try { obj["details"] = JToken.FromObject(details); } catch { }
            }
            EnqueueJObject(obj, now);
        }

        public void LogError(string context, Exception ex, DateTimeOffset? nowUtc = null) {
            if (!_enabled || _disposed) return;
            var now = nowUtc ?? DateTimeOffset.UtcNow;
            string stack = ex?.StackTrace ?? "";
            if (stack.Length > 1500) stack = stack.Substring(0, 1500);
            EnqueueRecord(new {
                ts = now.ToString("o", CultureInfo.InvariantCulture),
                ms = now.ToUnixTimeMilliseconds(),
                type = "error",
                game = "",
                context = context ?? "unknown",
                exceptionType = ex?.GetType().FullName ?? "Exception",
                message = ex?.Message ?? "",
                stackTrace = stack
            }, now);
        }

        public void LogError(string context, string message, DateTimeOffset? nowUtc = null) {
            if (!_enabled || _disposed) return;
            var now = nowUtc ?? DateTimeOffset.UtcNow;
            EnqueueRecord(new {
                ts = now.ToString("o", CultureInfo.InvariantCulture),
                ms = now.ToUnixTimeMilliseconds(),
                type = "error",
                game = "",
                context = context ?? "unknown",
                exceptionType = "Message",
                message = message ?? "",
                stackTrace = ""
            }, now);
        }

        public bool LogClientEvent(JObject payload, DateTimeOffset? nowUtc = null) {
            if (!_enabled || _disposed || payload == null) return false;
            string type = payload["type"]?.ToString();
            if (string.IsNullOrWhiteSpace(type) || !AllowedClientTypes.Contains(type)) return false;

            var now = nowUtc ?? DateTimeOffset.UtcNow;
            var clean = new JObject {
                ["ts"] = now.ToString("o", CultureInfo.InvariantCulture),
                ["ms"] = now.ToUnixTimeMilliseconds(),
                ["type"] = type.ToLowerInvariant(),
                ["game"] = (payload["game"]?.ToString() ?? "").ToUpperInvariant()
            };

            string[] allowedFields = {
                "maneuverType", "label", "angleDeg", "distanceM", "worldDistanceM",
                "lateralErrorM", "offRouteSec", "cause", "reason", "status",
                "mode", "destination", "remainingM", "remainingSec", "message",
                "context", "tracking", "waypointIndex", "junctionType", "branchCount",
                "computeMs", "ok", "matchType", "city", "company", "destinationSource",
                "scaleLabel", "mapScale", "startSnapErrorM", "endSnapErrorM",
                "remainingRealSec", "suppressionReason", "speedKph", "gear",
                "parkingBrake", "jumpDistM"
            };
            foreach (var key in allowedFields) {
                var tok = payload[key];
                if (tok == null || tok.Type == JTokenType.Null) continue;
                if (tok.Type == JTokenType.String) {
                    string s = tok.ToString();
                    clean[key] = s.Length > 300 ? s.Substring(0, 300) : s;
                } else if (tok.Type == JTokenType.Integer || tok.Type == JTokenType.Float || tok.Type == JTokenType.Boolean) {
                    clean[key] = tok;
                }
            }

            if (payload["pos"] is JObject pos) {
                var p = new JObject();
                if (pos["x"] != null && (pos["x"].Type == JTokenType.Float || pos["x"].Type == JTokenType.Integer)) p["x"] = Math.Round(pos["x"].Value<double>(), 2);
                if (pos["z"] != null && (pos["z"].Type == JTokenType.Float || pos["z"].Type == JTokenType.Integer)) p["z"] = Math.Round(pos["z"].Value<double>(), 2);
                if (pos["heading"] != null && (pos["heading"].Type == JTokenType.Float || pos["heading"].Type == JTokenType.Integer)) p["heading"] = Math.Round(pos["heading"].Value<double>(), 5);
                if (p.Count > 0) clean["pos"] = p;
            }

            return EnqueueJObject(clean, now);
        }

        private bool EnqueueRecord(object record, DateTimeOffset now) {
            try {
                var obj = JObject.FromObject(record);
                return EnqueueJObject(obj, now);
            } catch (Exception ex) {
                Warn("진단 로그 직렬화 오류 · " + ex.Message);
                return false;
            }
        }

        private bool EnqueueJObject(JObject obj, DateTimeOffset now) {
            if (!_enabled || _disposed) return false;
            string line = obj.ToString(Formatting.None);
            if (line.Length > 8192) line = line.Substring(0, 8192);
            return EnqueueCommand(new LogCommand { Kind = CommandKind.Line, Line = line, Timestamp = now });
        }

        private bool EnqueueCommand(LogCommand cmd) {
            if (_disposed) return false;
            try {
                if (_queue.IsAddingCompleted) return false;
                if (!_queue.TryAdd(cmd)) {
                    Interlocked.Increment(ref _droppedCount);
                    return false;
                }
                return true;
            } catch (InvalidOperationException) {
                return false;
            }
        }

        internal void FlushForTest(int timeoutMs = 3000) {
            if (_disposed) return;
            using (var done = new ManualResetEventSlim(false)) {
                var cmd = new LogCommand { Kind = CommandKind.FlushMarker, Timestamp = DateTimeOffset.UtcNow, Done = done };
                if (_queue.TryAdd(cmd, timeoutMs)) {
                    done.Wait(timeoutMs);
                }
            }
        }

        private void WriteLoop() {
            DateTimeOffset lastFlush = DateTimeOffset.UtcNow;
            try {
                while (!_queue.IsCompleted) {
                    LogCommand cmd;
                    try {
                        if (!_queue.TryTake(out cmd, 250)) {
                            FlushWriterIfNeeded(ref lastFlush);
                            continue;
                        }
                    } catch (InvalidOperationException) {
                        break;
                    }

                    ProcessCommand(cmd);
                    int drained = 0;
                    while (drained < 64 && _queue.TryTake(out var next)) {
                        ProcessCommand(next);
                        drained++;
                    }
                    FlushWriterImmediate(ref lastFlush);
                }
            } catch (Exception ex) {
                Warn("진단 로그 쓰기 루프 오류 · " + ex.Message);
            } finally {
                CloseWriter(writeSessionEnd: true);
            }
        }

        private void ProcessCommand(LogCommand cmd) {
            if (cmd.Kind == CommandKind.FlushMarker) {
                DateTimeOffset ignored = DateTimeOffset.UtcNow;
                FlushWriterImmediate(ref ignored);
                cmd.Done?.Set();
                return;
            }
            if (cmd.Kind == CommandKind.CloseWriter) {
                CloseWriter(writeSessionEnd: true);
                return;
            }
            if (cmd.Kind != CommandKind.Line || string.IsNullOrEmpty(cmd.Line)) return;

            lock (_writerLock) {
                try {
                    EnsureWriterLocked(cmd.Timestamp);
                    if (_writer == null) return;

                    // Inject active sessionId into JSON line cleanly.
                    string line = cmd.Line;
                    if (!string.IsNullOrEmpty(_activeSessionId) && line.StartsWith("{", StringComparison.Ordinal)) {
                        line = "{\"sessionId\":\"" + _activeSessionId + "\"," + line.Substring(1);
                    }
                    _writer.WriteLine(line);
                    Interlocked.Increment(ref _writtenCount);

                    if ((cmd.Timestamp - _lastRetentionCheck).TotalMinutes >= 5) {
                        EnforceRetentionLocked(cmd.Timestamp);
                    }
                } catch (Exception ex) {
                    Warn("진단 로그 파일 기록 오류 · " + ex.Message);
                }
            }
        }

        private void EnsureWriterLocked(DateTimeOffset now) {
            if (_writer != null) return;
            string dateFolder = now.ToLocalTime().ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
            string dir = Path.Combine(_logsRoot, dateFolder);
            Directory.CreateDirectory(dir);
            string stamp = now.ToLocalTime().ToString("yyyyMMdd_HHmmss", CultureInfo.InvariantCulture);
            string shortId = Guid.NewGuid().ToString("N").Substring(0, 6);
            _activeSessionId = $"{stamp}_{shortId}";
            _activeFilePath = Path.Combine(dir, $"session_{_activeSessionId}.jsonl");

            var fs = new FileStream(_activeFilePath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite, 16384);
            _writer = new StreamWriter(fs, Utf8NoBom, 16384) { AutoFlush = false };

            EnforceRetentionLocked(now);
        }

        private void FlushWriterIfNeeded(ref DateTimeOffset lastFlush) {
            if ((DateTimeOffset.UtcNow - lastFlush).TotalMilliseconds < 900) return;
            FlushWriterImmediate(ref lastFlush);
        }

        private void FlushWriterImmediate(ref DateTimeOffset lastFlush) {
            lock (_writerLock) {
                try { _writer?.Flush(); } catch { }
            }
            lastFlush = DateTimeOffset.UtcNow;
        }

        private void CloseWriter(bool writeSessionEnd) {
            lock (_writerLock) {
                if (_writer == null) return;
                try {
                    if (writeSessionEnd && !string.IsNullOrEmpty(_activeSessionId)) {
                        var now = DateTimeOffset.UtcNow;
                        string endLine = JsonConvert.SerializeObject(new {
                            sessionId = _activeSessionId,
                            ts = now.ToString("o", CultureInfo.InvariantCulture),
                            ms = now.ToUnixTimeMilliseconds(),
                            type = "telemetry",
                            game = "",
                            state = "session_ended"
                        });
                        _writer.WriteLine(endLine);
                    }
                    _writer.Flush();
                } catch { }
                try { _writer.Dispose(); } catch { }
                _writer = null;
                _activeFilePath = null;
                _activeSessionId = null;
            }
        }

        public void EnforceRetention(DateTimeOffset? nowUtc = null) {
            lock (_writerLock) {
                EnforceRetentionLocked(nowUtc ?? DateTimeOffset.UtcNow);
            }
        }

        private void EnforceRetentionLocked(DateTimeOffset now) {
            _lastRetentionCheck = now;
            if (!Directory.Exists(_logsRoot)) return;
            string activeFull = null;
            if (!string.IsNullOrEmpty(_activeFilePath)) {
                try { activeFull = Path.GetFullPath(_activeFilePath); } catch { }
            }

            List<FileInfo> files;
            try {
                files = Directory.EnumerateFiles(_logsRoot, "*.jsonl", SearchOption.AllDirectories)
                    .Select(p => new FileInfo(p))
                    .Where(f => f.Exists)
                    .OrderBy(f => f.LastWriteTimeUtc)
                    .ToList();
            } catch {
                return;
            }

            var cutoff = now.UtcDateTime - TimeSpan.FromDays(_retentionDays);
            long totalBytes = files.Sum(f => f.Length);

            // Step A: Delete closed files older than retentionDays.
            var remaining = new List<FileInfo>(files.Count);
            foreach (var f in files) {
                bool isActive = activeFull != null && string.Equals(f.FullName, activeFull, StringComparison.OrdinalIgnoreCase);
                if (!isActive && f.LastWriteTimeUtc < cutoff) {
                    try {
                        totalBytes -= f.Length;
                        f.Delete();
                        continue;
                    } catch { }
                }
                remaining.Add(f);
            }

            // Step B: Enforce total byte limit (delete oldest closed files first).
            if (totalBytes > _maxTotalBytes) {
                foreach (var f in remaining) {
                    if (totalBytes <= _maxTotalBytes) break;
                    bool isActive = activeFull != null && string.Equals(f.FullName, activeFull, StringComparison.OrdinalIgnoreCase);
                    if (isActive) continue;
                    try {
                        long len = f.Length;
                        f.Delete();
                        totalBytes -= len;
                    } catch { }
                }
            }

            // Step C: Remove empty date subdirectories.
            try {
                foreach (var dir in Directory.EnumerateDirectories(_logsRoot)) {
                    try {
                        if (!Directory.EnumerateFileSystemEntries(dir).Any()) Directory.Delete(dir);
                    } catch { }
                }
            } catch { }
        }

        public object GetStatus() {
            string activeSessionId;
            string activeFile;
            lock (_writerLock) {
                activeSessionId = _activeSessionId ?? "";
                activeFile = !string.IsNullOrEmpty(_activeFilePath) ? RelativePath(_logsRoot, _activeFilePath) : "";
            }

            var allFiles = new List<FileInfo>();
            if (Directory.Exists(_logsRoot)) {
                try {
                    allFiles = Directory.EnumerateFiles(_logsRoot, "*.jsonl", SearchOption.AllDirectories)
                        .Select(p => new FileInfo(p))
                        .Where(f => f.Exists)
                        .OrderByDescending(f => f.LastWriteTimeUtc)
                        .ToList();
                } catch { }
            }

            long totalBytes = allFiles.Sum(f => f.Length);
            var sessions = allFiles.Take(50).Select(f => {
                string rel = RelativePath(_logsRoot, f.FullName);
                string[] segs = rel.Split('/');
                return new {
                    date = segs.Length > 1 ? segs[0] : "",
                    fileName = f.Name,
                    relativePath = rel,
                    sizeBytes = f.Length,
                    updatedAtUtc = f.LastWriteTimeUtc.ToString("o", CultureInfo.InvariantCulture)
                };
            }).ToList();

            return new {
                enabled = _enabled,
                logsRoot = _logsRoot,
                activeSessionId,
                activeFile,
                fileCount = allFiles.Count,
                totalBytes,
                droppedCount = DroppedCount,
                writtenCount = Interlocked.Read(ref _writtenCount),
                driveIntervalMs = _driveIntervalMs,
                retentionDays = _retentionDays,
                maxTotalBytes = _maxTotalBytes,
                sessions
            };
        }

        public string ReadSession(string relativePath) {
            string full = ResolveSafeSessionPath(relativePath);
            if (full == null) return null;
            using (var fs = new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            using (var sr = new StreamReader(fs, Utf8NoBom)) {
                return sr.ReadToEnd();
            }
        }

        private string ResolveSafeSessionPath(string relativePath) {
            if (string.IsNullOrWhiteSpace(relativePath)) return null;
            string norm = relativePath.Replace('\\', '/');
            if (norm.StartsWith("/", StringComparison.Ordinal) || norm.Contains("..") || !norm.EndsWith(".jsonl", StringComparison.OrdinalIgnoreCase))
                return null;
            if (!SafeRelativePathRegex.IsMatch(norm)) return null;
            string[] segs = norm.Split('/');
            if (segs.Any(s => string.IsNullOrEmpty(s) || s == "." || s == ".." || s.EndsWith("."))) return null;
            if (!Directory.Exists(_logsRoot) || (File.GetAttributes(_logsRoot) & FileAttributes.ReparsePoint) != 0) return null;

            string current = _logsRoot;
            foreach (var seg in segs) {
                current = Path.Combine(current, seg);
                if ((!File.Exists(current) && !Directory.Exists(current)) || (File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
                    return null;
            }
            string full = Path.GetFullPath(current);
            string rootPrefix = _logsRoot.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
            if (!full.StartsWith(rootPrefix, StringComparison.OrdinalIgnoreCase)) return null;
            return File.Exists(full) ? full : null;
        }

        public byte[] ExportZipBytes(object extraMeta = null) {
            using (var ms = new MemoryStream()) {
                using (var archive = new ZipArchive(ms, ZipArchiveMode.Create, leaveOpen: true)) {
                    var summary = new {
                        exportedAtUtc = DateTimeOffset.UtcNow.ToString("o", CultureInfo.InvariantCulture),
                        logger = GetStatus(),
                        extra = extraMeta
                    };
                    var summaryEntry = archive.CreateEntry("diagnostics-summary.json", CompressionLevel.Optimal);
                    using (var sw = new StreamWriter(summaryEntry.Open(), Utf8NoBom)) {
                        sw.Write(JsonConvert.SerializeObject(summary, Formatting.Indented));
                    }

                    if (Directory.Exists(_logsRoot)) {
                        var files = Directory.EnumerateFiles(_logsRoot, "*.jsonl", SearchOption.AllDirectories)
                            .OrderBy(p => p, StringComparer.OrdinalIgnoreCase)
                            .ToList();
                        foreach (var file in files) {
                            string rel = RelativePath(_logsRoot, file);
                            var entry = archive.CreateEntry(rel, CompressionLevel.Optimal);
                            try {
                                using (var src = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                                using (var dst = entry.Open()) {
                                    src.CopyTo(dst);
                                }
                            } catch { }
                        }
                    }
                }
                return ms.ToArray();
            }
        }

        public void ExportZipToFile(string targetPath, object extraMeta = null) {
            byte[] bytes = ExportZipBytes(extraMeta);
            string dir = Path.GetDirectoryName(Path.GetFullPath(targetPath));
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            string tmp = targetPath + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try {
                File.WriteAllBytes(tmp, bytes);
                if (File.Exists(targetPath)) File.Replace(tmp, targetPath, null);
                else File.Move(tmp, targetPath);
            } finally {
                try { if (File.Exists(tmp)) File.Delete(tmp); } catch { }
            }
        }

        public void OpenLogsFolder() {
            Directory.CreateDirectory(_logsRoot);
            Process.Start(new ProcessStartInfo {
                FileName = "explorer.exe",
                Arguments = "\"" + _logsRoot + "\"",
                UseShellExecute = true
            });
        }

        private static string RelativePath(string baseDir, string fullPath) {
            string root = Path.GetFullPath(baseDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
            string full = Path.GetFullPath(fullPath);
            if (full.StartsWith(root, StringComparison.OrdinalIgnoreCase)) {
                return full.Substring(root.Length).Replace('\\', '/');
            }
            return Path.GetFileName(full);
        }

        private static double Round(double v, int digits) {
            if (double.IsNaN(v) || double.IsInfinity(v)) return 0;
            return Math.Round(v, digits);
        }

        private void Warn(string message) {
            var now = DateTimeOffset.UtcNow;
            if ((now - _lastWarnAt).TotalSeconds < 15) return;
            _lastWarnAt = now;
            _warn?.Invoke(message);
        }

        public void Dispose() {
            if (_disposed) return;
            _disposed = true;
            try { _queue.CompleteAdding(); } catch { }
            try { _consumer.Wait(2000); } catch { }
            CloseWriter(writeSessionEnd: true);
            try { _queue.Dispose(); } catch { }
        }
    }
}
