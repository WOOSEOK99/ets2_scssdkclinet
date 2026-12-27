using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace SCSSdkClient.Demo {
    internal sealed class RoadRouter {
        private sealed class CityRect {
            public float MinX, MaxX, MinZ, MaxZ;
        }

        private sealed class UrbanScaleIndex {
            public readonly List<CityRect> Rects = new List<CityRect>();
            public readonly Dictionary<long, List<(float x, float z)>> CityGrid = new Dictionary<long, List<(float x, float z)>>();
            public readonly Dictionary<long, List<(float x, float z)>> CompanyGrid = new Dictionary<long, List<(float x, float z)>>();
            public bool HasRects => Rects.Count > 0;
            public bool HasPoiZones;
            public const double PoiCellSize = 1000.0;
            public const double CityRadiusM = 1200.0;
            public const double CompanyRadiusM = 650.0;

            public static UrbanScaleIndex Load(string graphPath) {
                var idx = new UrbanScaleIndex();
                try {
                    string dir = Path.GetDirectoryName(graphPath);
                    if (string.IsNullOrEmpty(dir)) return idx;

                    string citiesPath = Path.Combine(dir, "cities.json");
                    if (File.Exists(citiesPath)) {
                        var doc = JObject.Parse(File.ReadAllText(citiesPath, Encoding.UTF8));
                        if (doc["cities"] is JArray arr) {
                            foreach (var tok in arr) {
                                if (!(tok is JObject c)) continue;
                                if (!TryGetFloat(c, "x", out float cx) || !TryGetFloat(c, "z", out float cz)) continue;
                                if (TryGetFloat(c, "width", out float w) && TryGetFloat(c, "height", out float h) && w > 0f && h > 0f) {
                                    idx.Rects.Add(new CityRect {
                                        MinX = cx - w * 0.5f,
                                        MaxX = cx + w * 0.5f,
                                        MinZ = cz - h * 0.5f,
                                        MaxZ = cz + h * 0.5f
                                    });
                                }
                                AddGridPoint(idx.CityGrid, cx, cz);
                                idx.HasPoiZones = true;
                            }
                        }
                    }

                    string poisPath = Path.Combine(dir, "pois.json");
                    if (File.Exists(poisPath)) {
                        var doc = JObject.Parse(File.ReadAllText(poisPath, Encoding.UTF8));
                        if (doc["companies"] is JArray arr) {
                            foreach (var tok in arr) {
                                if (!(tok is JObject co)) continue;
                                if (!TryGetFloat(co, "x", out float cx) || !TryGetFloat(co, "z", out float cz)) continue;
                                AddGridPoint(idx.CompanyGrid, cx, cz);
                                idx.HasPoiZones = true;
                            }
                        }
                    }
                } catch {
                    // Fallback gracefully to regional defaults if auxiliary files are malformed.
                }
                return idx;
            }

            public bool IsUrban(double x, double z, byte flags, out string source) {
                if ((flags & 8) != 0) {
                    source = "graph_flag";
                    return true;
                }
                if (HasRects) {
                    for (int i = 0; i < Rects.Count; i++) {
                        var r = Rects[i];
                        if (x >= r.MinX && x <= r.MaxX && z >= r.MinZ && z <= r.MaxZ) {
                            source = "city_bounds";
                            return true;
                        }
                    }
                    source = "city_bounds";
                    return false;
                }
                if (HasPoiZones) {
                    if (MinDistInGrid(CityGrid, x, z, CityRadiusM) <= CityRadiusM ||
                        MinDistInGrid(CompanyGrid, x, z, CompanyRadiusM) <= CompanyRadiusM) {
                        source = "city_poi_zones";
                        return true;
                    }
                    source = "city_poi_zones";
                    return false;
                }
                source = "regional_default";
                return false;
            }

            private static bool TryGetFloat(JObject obj, string key, out float val) {
                val = 0f;
                var tok = obj[key];
                if (tok == null || (tok.Type != JTokenType.Float && tok.Type != JTokenType.Integer)) return false;
                val = tok.Value<float>();
                return !float.IsNaN(val) && !float.IsInfinity(val);
            }

            private static void AddGridPoint(Dictionary<long, List<(float x, float z)>> grid, float x, float z) {
                int cx = (int)Math.Floor(x / PoiCellSize);
                int cz = (int)Math.Floor(z / PoiCellSize);
                long key = CellKey(cx, cz);
                if (!grid.TryGetValue(key, out var list)) { list = new List<(float, float)>(); grid[key] = list; }
                list.Add((x, z));
            }

            private static double MinDistInGrid(Dictionary<long, List<(float x, float z)>> grid, double x, double z, double maxRadius) {
                int cx = (int)Math.Floor(x / PoiCellSize);
                int cz = (int)Math.Floor(z / PoiCellSize);
                int r = (int)Math.Ceiling(maxRadius / PoiCellSize);
                double bestSq = double.PositiveInfinity;
                for (int dx = -r; dx <= r; dx++) {
                    for (int dz = -r; dz <= r; dz++) {
                        if (!grid.TryGetValue(CellKey(cx + dx, cz + dz), out var list)) continue;
                        for (int i = 0; i < list.Count; i++) {
                            double ddx = list[i].x - x;
                            double ddz = list[i].z - z;
                            double d2 = ddx * ddx + ddz * ddz;
                            if (d2 < bestSq) bestSq = d2;
                        }
                    }
                }
                return double.IsInfinity(bestSq) ? double.PositiveInfinity : Math.Sqrt(bestSq);
            }
        }

        private sealed class GraphData {
            public string Game;
            public string GameVersion;
            public string SourcePath;
            public DateTime LastWriteUtc;
            public double? MapScaleOverride;
            public double BaseRegionalScale = 19.0;
            public string ScaleSource = "regional_default";
            public double MinWorldDistPerWorldM = 1.0;
            public double MinRealWeightedSecPerWorldM = 0.03;
            public float[] NodeX;
            public float[] NodeZ;
            public float[] NodeRot;
            public List<Edge>[] OutEdges;
            public Dictionary<long, List<int>> SpatialGrid;
            public Dictionary<long, List<(int u, int edgeIdx)>> EdgeSpatialGrid;
            public bool[] InMainComponent;
            public bool HasMainComponent;
            public const float CellSize = 250f;
            public int NodeCount => NodeX.Length;
            public int EdgeCount;
            public int FerryEdgeCount;
        }

        private struct Edge {
            public int To;
            public float DistM;         // raw graph distance (world m for road/prefab; game m for ferry/train)
            public float ScaledDistM;   // in-game scaled distance (m)
            public float TimeSec;       // real driving seconds for road/prefab; game seconds for ferry/train
            public float ScaledTimeSec; // in-game scaled time (s)
            public float RealTimeSec;   // real-world driving time (s); 0 for instant ferry/train transitions
            public float EdgeScale;     // map scale factor applied to this edge (3, 15, 19, 20, or 1 for transfer)
            public byte RoadClass;      // 0=local, 1=primary, 2=highway
            public byte Flags;          // 1=ferry, 2=train, 4=prefab, 8=city
            public byte SpeedKph;
            public float[] Points;      // flat [x, z, x, z, ...]
        }

        private struct SnapCandidate {
            public int EdgeFrom;
            public int EdgeIdx;
            public Edge Edge;
            public int Node;          // start: outgoing node (u if frac<=0, else v); end: incoming node (v if frac>=1, else u)
            public double ProjX;
            public double ProjZ;
            public double DistM;
            public double Frac;       // 0..1 along edge from EdgeFrom -> Edge.To
            public double TangentX;
            public double TangentZ;
            public double Dot;
            public double Score;
            public string SnapType;   // "segment" | "node"
            public bool IsNodeFallback;
        }

        private struct PathStep {
            public int From;
            public Edge Edge;
            public double StartFrac;
            public double EndFrac;
        }

        private readonly MapManager _maps;
        private readonly object _lock = new object();
        private readonly Dictionary<string, GraphData> _cache = new Dictionary<string, GraphData>(StringComparer.OrdinalIgnoreCase);

        public RoadRouter(MapManager maps) {
            _maps = maps;
            if (_maps != null) {
                _maps.MapUpdated += game => Invalidate(game);
            }
        }

        public void Invalidate(string game = null) {
            lock (_lock) {
                if (string.IsNullOrEmpty(game)) _cache.Clear();
                else _cache.Remove(game);
            }
        }

        public object GetGraphInfo(string game) {
            var g = LoadGraph(game);
            if (g == null) return new { available = false, game = game?.ToUpperInvariant() };
            return new {
                available = true,
                game = g.Game,
                gameVersion = g.GameVersion,
                nodeCount = g.NodeCount,
                edgeCount = g.EdgeCount,
                ferryEdgeCount = g.FerryEdgeCount,
                mapScaleOverride = g.MapScaleOverride,
                scaleSource = g.ScaleSource,
                hasMainComponent = g.HasMainComponent
            };
        }

        private static double GetBaseRegionalScale(string game, double midX, double midZ) {
            if (string.Equals(game, "ATS", StringComparison.OrdinalIgnoreCase)) {
                return 20.0;
            }
            if (string.Equals(game, "ETS2", StringComparison.OrdinalIgnoreCase)) {
                // UK uses 1:15 scale in ETS2 (Calais is x=-30340, z=-5006; Dover/Southampton/London are x<-31000, z<-6200).
                if (midX < -31000.0 && midZ < -6200.0) return 15.0;
                return 19.0;
            }
            return 19.0;
        }

        private static string FormatScaleLabel(double minScale, double maxScale) {
            int lo = (int)Math.Round(minScale);
            int hi = (int)Math.Round(maxScale);
            if (lo <= 0) lo = 19;
            if (hi <= 0) hi = lo;
            if (lo == hi) return $"1:{lo}";
            return $"1:{hi}/1:{lo}";
        }

        private GraphData LoadGraph(string game) {
            if (_maps == null) return null;
            string path = _maps.GetRoadGraphPath(game);
            if (path == null) return null;
            DateTime mtime = File.GetLastWriteTimeUtc(path);
            lock (_lock) {
                if (_cache.TryGetValue(game, out var cached) && cached.SourcePath == path && cached.LastWriteUtc == mtime)
                    return cached;
            }
            var loaded = ParseGraphFile(path, game.ToUpperInvariant(), mtime);
            lock (_lock) { _cache[game] = loaded; }
            return loaded;
        }

        private static long CellKey(int cx, int cz) => ((long)cx << 32) ^ (uint)cz;

        private static GraphData ParseGraphFile(string path, string game, DateTime mtime) {
            var root = JObject.Parse(File.ReadAllText(path, Encoding.UTF8));
            var nodesArr = (JArray)root["nodes"];
            var edgesArr = (JArray)root["edges"];
            double? mapScaleOverride = null;
            var msTok = root["mapScale"];
            if (msTok != null && (msTok.Type == JTokenType.Float || msTok.Type == JTokenType.Integer)) {
                double val = msTok.Value<double>();
                if (val > 0.0 && !double.IsNaN(val) && !double.IsInfinity(val)) mapScaleOverride = val;
            }

            string parsedGame = root["game"]?.ToString() ?? game;
            var urban = mapScaleOverride.HasValue ? null : UrbanScaleIndex.Load(path);
            string scaleSource = mapScaleOverride.HasValue
                ? "override"
                : (urban != null && urban.HasRects ? "city_bounds"
                : (urban != null && urban.HasPoiZones ? "city_poi_zones" : "regional_default"));

            int n = nodesArr.Count;
            var data = new GraphData {
                Game = parsedGame,
                GameVersion = root["gameVersion"]?.ToString() ?? "",
                SourcePath = path,
                LastWriteUtc = mtime,
                MapScaleOverride = mapScaleOverride,
                BaseRegionalScale = GetBaseRegionalScale(parsedGame, 0, 0),
                ScaleSource = scaleSource,
                NodeX = new float[n],
                NodeZ = new float[n],
                NodeRot = new float[n],
                OutEdges = new List<Edge>[n],
                SpatialGrid = new Dictionary<long, List<int>>(),
                EdgeSpatialGrid = new Dictionary<long, List<(int u, int edgeIdx)>>()
            };

            for (int i = 0; i < n; i++) {
                var arr = (JArray)nodesArr[i];
                float x = arr[0].Value<float>();
                float z = arr[1].Value<float>();
                data.NodeX[i] = x;
                data.NodeZ[i] = z;
                data.NodeRot[i] = arr.Count > 2 ? arr[2].Value<float>() : 0f;
                data.OutEdges[i] = new List<Edge>(2);
                int cx = (int)Math.Floor(x / GraphData.CellSize);
                int cz = (int)Math.Floor(z / GraphData.CellSize);
                long key = CellKey(cx, cz);
                if (!data.SpatialGrid.TryGetValue(key, out var list)) { list = new List<int>(); data.SpatialGrid[key] = list; }
                list.Add(i);
            }

            double minWorldDistFactor = double.PositiveInfinity;
            double minRealTimeFactor = double.PositiveInfinity;
            bool sawGraphCityFlag = false;

            foreach (var token in edgesArr) {
                var arr = (JArray)token;
                int u = arr[0].Value<int>();
                int v = arr[1].Value<int>();
                if (u < 0 || u >= n || v < 0 || v >= n) continue;
                float dist = arr[2].Value<float>();
                byte roadClass = arr[3].Value<byte>();
                byte flags = arr[4].Value<byte>();
                byte speed = arr[5].Value<byte>();
                float time = arr[6].Value<float>();
                float[] pts = null;
                if (arr.Count > 7 && arr[7] is JArray ptsArr && ptsArr.Count >= 4) {
                    pts = new float[ptsArr.Count];
                    for (int k = 0; k < ptsArr.Count; k++) pts[k] = ptsArr[k].Value<float>();
                }

                bool isTransfer = (flags & 3) != 0;
                double midX = (data.NodeX[u] + data.NodeX[v]) * 0.5;
                double midZ = (data.NodeZ[u] + data.NodeZ[v]) * 0.5;
                double baseScale = GetBaseRegionalScale(data.Game, midX, midZ);
                double edgeScale;
                if (isTransfer) {
                    edgeScale = 1.0;
                } else if (mapScaleOverride.HasValue) {
                    edgeScale = mapScaleOverride.Value;
                } else if (urban != null && urban.IsUrban(midX, midZ, flags, out string src)) {
                    edgeScale = 3.0;
                    if (src == "graph_flag") sawGraphCityFlag = true;
                } else {
                    edgeScale = baseScale;
                }

                float scaledDist = isTransfer ? dist : (float)(dist * edgeScale);
                float scaledTime = isTransfer ? time : (float)(time * edgeScale);
                float realTime = isTransfer ? 0f : time;

                int edgeIdx = data.OutEdges[u].Count;
                data.OutEdges[u].Add(new Edge {
                    To = v,
                    DistM = dist,
                    ScaledDistM = scaledDist,
                    TimeSec = time,
                    ScaledTimeSec = scaledTime,
                    RealTimeSec = realTime,
                    EdgeScale = (float)edgeScale,
                    RoadClass = roadClass,
                    Flags = flags,
                    SpeedKph = speed,
                    Points = pts
                });
                data.EdgeCount++;
                if (isTransfer) {
                    data.FerryEdgeCount++;
                } else {
                    RegisterEdgeInGrid(data, u, edgeIdx, pts, v);
                }

                double dx = data.NodeX[v] - data.NodeX[u];
                double dz = data.NodeZ[v] - data.NodeZ[u];
                double chord = Math.Sqrt(dx * dx + dz * dz);
                if (chord >= 1.0) {
                    double wDist = isTransfer ? dist / baseScale : dist;
                    double df = wDist / chord;
                    if (df < minWorldDistFactor) minWorldDistFactor = df;

                    double wTime;
                    if (isTransfer) {
                        wTime = time / baseScale;
                    } else {
                        double clsMult = roadClass == 2 ? 0.85 : roadClass == 1 ? 1.0 : 1.25;
                        wTime = time * clsMult;
                    }
                    double tf = wTime / chord;
                    if (tf < minRealTimeFactor) minRealTimeFactor = tf;
                }
            }

            if (sawGraphCityFlag && !mapScaleOverride.HasValue) data.ScaleSource = "graph_flag";
            if (double.IsInfinity(minWorldDistFactor) || double.IsNaN(minWorldDistFactor)) minWorldDistFactor = 1.0;
            if (double.IsInfinity(minRealTimeFactor) || double.IsNaN(minRealTimeFactor)) minRealTimeFactor = 0.03;
            data.MinWorldDistPerWorldM = Math.Max(0.1, Math.Min(1.0, minWorldDistFactor));
            data.MinRealWeightedSecPerWorldM = Math.Max(0.005, Math.Min(0.5, minRealTimeFactor));

            ComputeMainComponent(data);
            return data;
        }

        private static void RegisterEdgeInGrid(GraphData g, int u, int edgeIdx, float[] pts, int v) {
            float minX = Math.Min(g.NodeX[u], g.NodeX[v]);
            float maxX = Math.Max(g.NodeX[u], g.NodeX[v]);
            float minZ = Math.Min(g.NodeZ[u], g.NodeZ[v]);
            float maxZ = Math.Max(g.NodeZ[u], g.NodeZ[v]);
            if (pts != null) {
                for (int k = 0; k < pts.Length; k += 2) {
                    float px = pts[k], pz = pts[k + 1];
                    if (px < minX) minX = px;
                    if (px > maxX) maxX = px;
                    if (pz < minZ) minZ = pz;
                    if (pz > maxZ) maxZ = pz;
                }
            }
            int cminX = (int)Math.Floor(minX / GraphData.CellSize);
            int cmaxX = (int)Math.Floor(maxX / GraphData.CellSize);
            int cminZ = (int)Math.Floor(minZ / GraphData.CellSize);
            int cmaxZ = (int)Math.Floor(maxZ / GraphData.CellSize);
            // Cap pathological edges so grid insertion stays bounded.
            if (cmaxX - cminX > 40 || cmaxZ - cminZ > 40) return;
            for (int cx = cminX; cx <= cmaxX; cx++) {
                for (int cz = cminZ; cz <= cmaxZ; cz++) {
                    long key = CellKey(cx, cz);
                    if (!g.EdgeSpatialGrid.TryGetValue(key, out var list)) {
                        list = new List<(int, int)>(4);
                        g.EdgeSpatialGrid[key] = list;
                    }
                    list.Add((u, edgeIdx));
                }
            }
        }

        private static void ComputeMainComponent(GraphData g) {
            int n = g.NodeCount;
            if (n < 100) return;

            var revAdj = new List<int>[n];
            for (int i = 0; i < n; i++) revAdj[i] = new List<int>(2);
            for (int u = 0; u < n; u++) {
                var edges = g.OutEdges[u];
                for (int i = 0; i < edges.Count; i++) {
                    revAdj[edges[i].To].Add(u);
                }
            }

            // Find largest weakly-connected component via iterative BFS.
            var wcomp = new int[n];
            int compId = 0;
            int bestComp = 0;
            int bestCompSize = 0;
            var queue = new Queue<int>();
            for (int i = 0; i < n; i++) {
                if (wcomp[i] != 0) continue;
                compId++;
                int size = 0;
                wcomp[i] = compId;
                queue.Enqueue(i);
                while (queue.Count > 0) {
                    int u = queue.Dequeue();
                    size++;
                    var outs = g.OutEdges[u];
                    for (int k = 0; k < outs.Count; k++) {
                        int v = outs[k].To;
                        if (wcomp[v] == 0) { wcomp[v] = compId; queue.Enqueue(v); }
                    }
                    var ins = revAdj[u];
                    for (int k = 0; k < ins.Count; k++) {
                        int p = ins[k];
                        if (wcomp[p] == 0) { wcomp[p] = compId; queue.Enqueue(p); }
                    }
                }
                if (size > bestCompSize) { bestCompSize = size; bestComp = compId; }
            }

            int seed = -1;
            int bestDeg = -1;
            for (int i = 0; i < n; i++) {
                if (wcomp[i] != bestComp) continue;
                int deg = g.OutEdges[i].Count + revAdj[i].Count;
                if (deg > bestDeg) { bestDeg = deg; seed = i; }
            }
            if (seed < 0) return;

            var fwd = new bool[n];
            fwd[seed] = true;
            queue.Enqueue(seed);
            while (queue.Count > 0) {
                int u = queue.Dequeue();
                var outs = g.OutEdges[u];
                for (int k = 0; k < outs.Count; k++) {
                    int v = outs[k].To;
                    if (!fwd[v]) { fwd[v] = true; queue.Enqueue(v); }
                }
            }

            var rev = new bool[n];
            rev[seed] = true;
            queue.Enqueue(seed);
            while (queue.Count > 0) {
                int u = queue.Dequeue();
                var ins = revAdj[u];
                for (int k = 0; k < ins.Count; k++) {
                    int p = ins[k];
                    if (!rev[p]) { rev[p] = true; queue.Enqueue(p); }
                }
            }

            var inMain = new bool[n];
            int mainCount = 0;
            for (int i = 0; i < n; i++) {
                if (fwd[i] && rev[i]) {
                    inMain[i] = true;
                    mainCount++;
                }
            }
            if (mainCount >= n * 0.30) {
                g.InMainComponent = inMain;
                g.HasMainComponent = true;
            }
        }

        private static int SnapToNode(GraphData g, double x, double z, double? headingTurns, double maxDistM, bool preferOutgoing) {
            int cx = (int)Math.Floor(x / GraphData.CellSize);
            int cz = (int)Math.Floor(z / GraphData.CellSize);
            int r = (int)Math.Ceiling(maxDistM / GraphData.CellSize);
            int bestNode = -1;
            double bestScore = double.MaxValue;

            double? dirX = null, dirZ = null;
            if (headingTurns.HasValue) {
                double rad = headingTurns.Value * Math.PI * 2.0;
                dirX = -Math.Sin(rad);
                dirZ = -Math.Cos(rad);
            }

            for (int dx = -r; dx <= r; dx++) {
                for (int dz = -r; dz <= r; dz++) {
                    if (!g.SpatialGrid.TryGetValue(CellKey(cx + dx, cz + dz), out var list)) continue;
                    foreach (int idx in list) {
                        if (preferOutgoing && g.OutEdges[idx].Count == 0) continue;
                        double ddx = g.NodeX[idx] - x;
                        double ddz = g.NodeZ[idx] - z;
                        double dist = Math.Sqrt(ddx * ddx + ddz * ddz);
                        if (dist > maxDistM) continue;

                        double score = dist;
                        if (g.HasMainComponent && !g.InMainComponent[idx]) score += 300.0;
                        if (dirX.HasValue && g.OutEdges[idx].Count > 0) {
                            double bestDot = -1.0;
                            foreach (var e in g.OutEdges[idx]) {
                                if ((e.Flags & 3) != 0) continue;
                                var vec = GetEdgeExitVector(g, idx, e);
                                if (vec.len < 0.5) continue;
                                double dot = (vec.dx * dirX.Value + vec.dz * dirZ.Value) / vec.len;
                                if (dot > bestDot) bestDot = dot;
                            }
                            if (bestDot < -0.25) score += 180.0;
                        }

                        if (score < bestScore) { bestScore = score; bestNode = idx; }
                    }
                }
            }
            return bestNode;
        }

        private static List<(double x, double z)> BuildEdgeVertices(GraphData g, int fromNode, Edge edge) {
            var verts = new List<(double x, double z)>(6);
            verts.Add((g.NodeX[fromNode], g.NodeZ[fromNode]));
            if (edge.Points != null) {
                for (int k = 0; k < edge.Points.Length; k += 2) {
                    verts.Add((edge.Points[k], edge.Points[k + 1]));
                }
            }
            verts.Add((g.NodeX[edge.To], g.NodeZ[edge.To]));
            return verts;
        }

        private static List<SnapCandidate> SnapToRoad(GraphData g, double x, double z, double? headingTurns, double maxDistM, bool isStart) {
            var radii = maxDistM > 150.0 ? new[] { 150.0, maxDistM, 2000.0 } : new[] { maxDistM, 2000.0 };
            double? dirX = null, dirZ = null;
            if (headingTurns.HasValue) {
                double rad = headingTurns.Value * Math.PI * 2.0;
                dirX = -Math.Sin(rad);
                dirZ = -Math.Cos(rad);
            }

            List<SnapCandidate> collected = new List<SnapCandidate>();
            var seen = new HashSet<long>();
            int cx = (int)Math.Floor(x / GraphData.CellSize);
            int cz = (int)Math.Floor(z / GraphData.CellSize);

            foreach (double rad in radii) {
                int r = (int)Math.Ceiling(rad / GraphData.CellSize);
                for (int dx = -r; dx <= r; dx++) {
                    for (int dz = -r; dz <= r; dz++) {
                        if (!g.EdgeSpatialGrid.TryGetValue(CellKey(cx + dx, cz + dz), out var list)) continue;
                        for (int li = 0; li < list.Count; li++) {
                            var (u, edgeIdx) = list[li];
                            long ek = ((long)u << 32) ^ (uint)edgeIdx;
                            if (!seen.Add(ek)) continue;

                            var e = g.OutEdges[u][edgeIdx];
                            var verts = BuildEdgeVertices(g, u, e);
                            double totalLen = 0.0;
                            for (int k = 0; k < verts.Count - 1; k++) {
                                totalLen += Math.Sqrt(Math.Pow(verts[k + 1].x - verts[k].x, 2) + Math.Pow(verts[k + 1].z - verts[k].z, 2));
                            }
                            if (totalLen < 1e-4) continue;

                            double bestDist = double.PositiveInfinity;
                            double bestQx = 0, bestQz = 0, bestFrac = 0, bestTx = 0, bestTz = 0;
                            double cum = 0.0;
                            for (int k = 0; k < verts.Count - 1; k++) {
                                double ax = verts[k].x, az = verts[k].z;
                                double bx = verts[k + 1].x, bz = verts[k + 1].z;
                                double sdx = bx - ax, sdz = bz - az;
                                double lenSq = sdx * sdx + sdz * sdz;
                                double segLen = Math.Sqrt(lenSq);
                                double t = lenSq > 1e-6 ? Math.Max(0.0, Math.Min(1.0, ((x - ax) * sdx + (z - az) * sdz) / lenSq)) : 0.0;
                                double qx = ax + sdx * t;
                                double qz = az + sdz * t;
                                double d = Math.Sqrt((x - qx) * (x - qx) + (z - qz) * (z - qz));
                                if (d < bestDist) {
                                    bestDist = d;
                                    bestQx = qx;
                                    bestQz = qz;
                                    bestFrac = Math.Max(0.0, Math.Min(1.0, (cum + segLen * t) / totalLen));
                                    if (segLen >= 0.5) {
                                        bestTx = sdx / segLen;
                                        bestTz = sdz / segLen;
                                    } else {
                                        double cdx = g.NodeX[e.To] - g.NodeX[u];
                                        double cdz = g.NodeZ[e.To] - g.NodeZ[u];
                                        double cl = Math.Sqrt(cdx * cdx + cdz * cdz);
                                        bestTx = cl > 1e-4 ? cdx / cl : 0;
                                        bestTz = cl > 1e-4 ? cdz / cl : 0;
                                    }
                                }
                                cum += segLen;
                            }

                            if (bestDist > rad) continue;

                            double dot = 0.0;
                            double score = bestDist;
                            if (isStart && dirX.HasValue) {
                                dot = bestTx * dirX.Value + bestTz * dirZ.Value;
                                if (dot >= 0.35) score += 0.0;
                                else if (dot >= -0.25) score += (0.35 - dot) * 40.0;
                                else score += 80.0 + (-0.25 - dot) * 160.0;
                            }

                            int checkNode = isStart ? e.To : u;
                            if (g.HasMainComponent && !g.InMainComponent[checkNode]) {
                                score += 300.0;
                            }

                            string snapType;
                            int targetNode;
                            if (bestFrac <= 1e-4) {
                                snapType = "node";
                                targetNode = u;
                            } else if (bestFrac >= 1.0 - 1e-4) {
                                snapType = "node";
                                targetNode = e.To;
                            } else {
                                snapType = "segment";
                                targetNode = isStart ? e.To : u;
                            }

                            collected.Add(new SnapCandidate {
                                EdgeFrom = u,
                                EdgeIdx = edgeIdx,
                                Edge = e,
                                Node = targetNode,
                                ProjX = bestQx,
                                ProjZ = bestQz,
                                DistM = bestDist,
                                Frac = bestFrac,
                                TangentX = bestTx,
                                TangentZ = bestTz,
                                Dot = dot,
                                Score = score,
                                SnapType = snapType,
                                IsNodeFallback = false
                            });
                        }
                    }
                }

                // Stop expanding once we have a solid candidate (in main component and aligned if heading provided).
                bool hasGood = collected.Any(c =>
                    (!g.HasMainComponent || g.InMainComponent[isStart ? c.Edge.To : c.EdgeFrom]) &&
                    (!isStart || !dirX.HasValue || c.Dot >= -0.25));
                if (hasGood) break;
            }

            if (collected.Count > 0) {
                collected.Sort((a, b) => a.Score.CompareTo(b.Score));
                if (collected.Count > 4) collected = collected.GetRange(0, 4);
            }

            // Include a node candidate when a ferry/train terminal or endpoint node is significantly closer than any road segment.
            if (collected.Count == 0 || collected[0].DistM > 50.0) {
                int fb = SnapToNode(g, x, z, isStart ? headingTurns : null, maxDistM, isStart);
                if (fb < 0) fb = SnapToNode(g, x, z, null, 2000.0, isStart);
                if (fb >= 0) {
                    double dx = g.NodeX[fb] - x;
                    double dz = g.NodeZ[fb] - z;
                    double fbDist = Math.Sqrt(dx * dx + dz * dz);
                    double fbScore = fbDist + (g.HasMainComponent && !g.InMainComponent[fb] ? 300.0 : 0.0);
                    if (collected.Count == 0 || fbDist + 20.0 < collected[0].DistM) {
                        collected.Add(new SnapCandidate {
                            EdgeFrom = fb,
                            EdgeIdx = -1,
                            Node = fb,
                            ProjX = g.NodeX[fb],
                            ProjZ = g.NodeZ[fb],
                            DistM = fbDist,
                            Frac = 0.0,
                            Score = fbScore,
                            SnapType = "node",
                            IsNodeFallback = true
                        });
                        collected.Sort((a, b) => a.Score.CompareTo(b.Score));
                        if (collected.Count > 4) collected = collected.GetRange(0, 4);
                    }
                }
            }
            return collected;
        }

        private static double GetEdgeWeight(GraphData g, Edge e, bool highwayMode) {
            bool isTransfer = (e.Flags & 3) != 0;
            if (highwayMode) {
                if (isTransfer) return e.TimeSec / g.BaseRegionalScale;
                double clsMult = e.RoadClass == 2 ? 0.85 : e.RoadClass == 1 ? 1.0 : 1.25;
                return e.TimeSec * clsMult;
            }
            return isTransfer ? e.DistM / g.BaseRegionalScale : e.DistM;
        }

        private static double GetUTurnPenalty(Edge e, bool highwayMode) {
            if (highwayMode) return e.RoadClass == 2 ? 600.0 : 25.0;
            return e.RoadClass == 2 ? 3000.0 : 150.0;
        }

        private sealed class ManeuverRecord {
            public string type { get; set; }
            public string label { get; set; }
            [JsonProperty(NullValueHandling = NullValueHandling.Ignore)]
            public double? angleDeg { get; set; }
            public double x { get; set; }
            public double z { get; set; }
            public double atDistanceM { get; set; }
            public double atWorldDistanceM { get; set; }
            public int branchCount { get; set; }
            public string junctionType { get; set; }
            [JsonProperty(NullValueHandling = NullValueHandling.Ignore)]
            public object lanes { get; set; }
        }

        private static bool TryComputeLeg(
            GraphData g,
            List<SnapCandidate> startCandidates,
            List<SnapCandidate> endCandidates,
            bool highwayMode,
            bool hasStartHeading,
            out SnapCandidate usedStart,
            out SnapCandidate usedEnd,
            out List<PathStep> steps) {
            usedStart = default;
            usedEnd = default;
            steps = null;

            for (int si = 0; si < startCandidates.Count; si++) {
                var sc = startCandidates[si];
                double bestCost = double.PositiveInfinity;
                SnapCandidate bestEnd = default;
                List<PathStep> bestSteps = null;

                // 1. Check direct same-edge forward shortcut (startFrac <= endFrac)
                if (!sc.IsNodeFallback) {
                    for (int ei = 0; ei < endCandidates.Count; ei++) {
                        var ec = endCandidates[ei];
                        if (ec.IsNodeFallback) continue;
                        if (ec.EdgeFrom == sc.EdgeFrom && ec.EdgeIdx == sc.EdgeIdx && sc.Frac <= ec.Frac) {
                            double span = Math.Max(0.0, ec.Frac - sc.Frac);
                            double cost = GetEdgeWeight(g, sc.Edge, highwayMode) * span;
                            if (cost < bestCost) {
                                bestCost = cost;
                                bestEnd = ec;
                                bestSteps = span > 1e-6
                                    ? new List<PathStep> { new PathStep { From = sc.EdgeFrom, Edge = sc.Edge, StartFrac = sc.Frac, EndFrac = ec.Frac } }
                                    : new List<PathStep>();
                            }
                        }
                    }
                }

                // 2. Multi-target A* from sc.Node to all valid endCandidates
                int startNode = sc.Node;
                bool isPartialStart = !sc.IsNodeFallback && sc.Frac > 1e-4 && sc.Frac < 1.0 - 1e-4;
                double headFrac = isPartialStart ? (1.0 - sc.Frac) : 0.0;
                double headCost = isPartialStart ? GetEdgeWeight(g, sc.Edge, highwayMode) * headFrac : 0.0;
                int penalizeReverseTo = (isPartialStart && (!hasStartHeading || sc.Dot >= 0.35)) ? sc.EdgeFrom : -1;
                double uTurnPenalty = penalizeReverseTo >= 0 ? GetUTurnPenalty(sc.Edge, highwayMode) : 0.0;

                var astarRes = AStarMultiGoal(g, startNode, endCandidates, highwayMode, penalizeReverseTo, uTurnPenalty);
                if (astarRes.Found) {
                    double totalCost = headCost + astarRes.TotalCost;
                    if (totalCost < bestCost) {
                        bestCost = totalCost;
                        bestEnd = astarRes.MatchedEnd;
                        var combined = new List<PathStep>(astarRes.Steps.Count + 2);
                        if (isPartialStart) {
                            combined.Add(new PathStep { From = sc.EdgeFrom, Edge = sc.Edge, StartFrac = sc.Frac, EndFrac = 1.0 });
                        }
                        combined.AddRange(astarRes.Steps);
                        if (!bestEnd.IsNodeFallback && bestEnd.Frac > 1e-4 && bestEnd.Frac < 1.0 - 1e-4) {
                            combined.Add(new PathStep { From = bestEnd.EdgeFrom, Edge = bestEnd.Edge, StartFrac = 0.0, EndFrac = bestEnd.Frac });
                        }
                        bestSteps = combined;
                    }
                }

                if (bestSteps != null) {
                    usedStart = sc;
                    usedEnd = bestEnd;
                    steps = bestSteps;
                    return true;
                }
            }
            return false;
        }

        private struct AStarResult {
            public bool Found;
            public double TotalCost;
            public SnapCandidate MatchedEnd;
            public List<PathStep> Steps;
        }

        private static AStarResult AStarMultiGoal(
            GraphData g,
            int start,
            List<SnapCandidate> goals,
            bool highwayMode,
            int penalizeReverseFromStartTo,
            double uTurnPenalty) {
            var res = new AStarResult { Found = false, TotalCost = double.PositiveInfinity };
            if (goals == null || goals.Count == 0) return res;

            var goalMap = new Dictionary<int, List<(SnapCandidate cand, double tailCost)>>();
            double refGoalX = 0, refGoalZ = 0;
            for (int i = 0; i < goals.Count; i++) {
                var ec = goals[i];
                bool isPartialEnd = !ec.IsNodeFallback && ec.Frac > 1e-4 && ec.Frac < 1.0 - 1e-4;
                double tailCost = isPartialEnd ? GetEdgeWeight(g, ec.Edge, highwayMode) * ec.Frac : 0.0;
                if (!goalMap.TryGetValue(ec.Node, out var list)) { list = new List<(SnapCandidate, double)>(1); goalMap[ec.Node] = list; }
                list.Add((ec, tailCost));
                refGoalX += g.NodeX[ec.Node];
                refGoalZ += g.NodeZ[ec.Node];
            }
            refGoalX /= goals.Count;
            refGoalZ /= goals.Count;

            int n = g.NodeCount;
            var gScore = new double[n];
            var prevNode = new int[n];
            var prevEdgeIdx = new int[n];
            var closed = new bool[n];
            for (int i = 0; i < n; i++) { gScore[i] = double.PositiveInfinity; prevNode[i] = -1; }

            double hFactor = highwayMode ? g.MinRealWeightedSecPerWorldM : g.MinWorldDistPerWorldM;
            double Heuristic(int u) {
                double bestD = double.PositiveInfinity;
                for (int i = 0; i < goals.Count; i++) {
                    double dx = g.NodeX[goals[i].Node] - g.NodeX[u];
                    double dz = g.NodeZ[goals[i].Node] - g.NodeZ[u];
                    double d = Math.Sqrt(dx * dx + dz * dz);
                    if (d < bestD) bestD = d;
                }
                return bestD * hFactor;
            }

            gScore[start] = 0.0;
            var heap = new MinHeap();
            heap.Push(start, Heuristic(start));

            double bestCompleteCost = double.PositiveInfinity;
            int bestGoalNode = -1;
            SnapCandidate bestGoalCand = default;

            int expansions = 0;
            const int maxExpansions = 400000;

            while (heap.Count > 0 && expansions++ < maxExpansions) {
                var (u, fVal) = heap.PopWithPriority();
                if (fVal >= bestCompleteCost) break;
                if (closed[u]) continue;
                closed[u] = true;

                if (goalMap.TryGetValue(u, out var endList)) {
                    for (int gi = 0; gi < endList.Count; gi++) {
                        double total = gScore[u] + endList[gi].tailCost;
                        if (total < bestCompleteCost) {
                            bestCompleteCost = total;
                            bestGoalNode = u;
                            bestGoalCand = endList[gi].cand;
                        }
                    }
                }

                var edges = g.OutEdges[u];
                for (int i = 0; i < edges.Count; i++) {
                    var e = edges[i];
                    if (closed[e.To]) continue;
                    double w = GetEdgeWeight(g, e, highwayMode);
                    if (u == start && penalizeReverseFromStartTo >= 0 && e.To == penalizeReverseFromStartTo) {
                        w += uTurnPenalty;
                    }
                    double tentative = gScore[u] + w;
                    if (tentative < gScore[e.To] && tentative < bestCompleteCost) {
                        gScore[e.To] = tentative;
                        prevNode[e.To] = u;
                        prevEdgeIdx[e.To] = i;
                        heap.Push(e.To, tentative + Heuristic(e.To));
                    }
                }
            }

            if (bestGoalNode < 0) return res;

            var steps = new List<PathStep>();
            int cur = bestGoalNode;
            while (cur != start) {
                int p = prevNode[cur];
                steps.Add(new PathStep { From = p, Edge = g.OutEdges[p][prevEdgeIdx[cur]], StartFrac = 0.0, EndFrac = 1.0 });
                cur = p;
            }
            steps.Reverse();

            res.Found = true;
            res.TotalCost = bestCompleteCost;
            res.MatchedEnd = bestGoalCand;
            res.Steps = steps;
            return res;
        }

        public string Route(string game, IList<(double x, double z)> waypoints, string mode, double? headingTurns = null) {
            var sw = Stopwatch.StartNew();
            if (waypoints == null || waypoints.Count < 2) {
                sw.Stop();
                return JsonConvert.SerializeObject(new {
                    ok = false,
                    reason = "invalid_points",
                    message = "출발지와 목적지가 필요합니다.",
                    computeMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1)
                });
            }

            var g = LoadGraph(game);
            if (g == null) {
                sw.Stop();
                return JsonConvert.SerializeObject(new {
                    ok = false,
                    reason = "no_graph",
                    message = "도로 그래프 데이터가 없습니다. 최신 지도를 생성하세요.",
                    computeMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1)
                });
            }

            bool highwayMode = !string.Equals(mode, "shortest", StringComparison.OrdinalIgnoreCase);
            string normalizedMode = highwayMode ? "highway" : "shortest";

            var allSnaps = new List<SnapCandidate>[waypoints.Count];
            for (int i = 0; i < waypoints.Count; i++) {
                bool isStart = i == 0;
                double radius = isStart ? 600.0 : 800.0;
                var cands = SnapToRoad(g, waypoints[i].x, waypoints[i].z, isStart ? headingTurns : null, radius, isStart);
                if (cands.Count == 0) {
                    sw.Stop();
                    return JsonConvert.SerializeObject(new {
                        ok = false,
                        reason = "no_snap",
                        message = i == 0 ? "출발지 인근에 연결된 도로가 없습니다." : $"경유지/목적지({i}) 인근에 연결된 도로가 없습니다.",
                        computeMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1)
                    });
                }
                allSnaps[i] = cands;
            }

            var fullPolyline = new List<double[]>();
            var allManeuvers = new List<ManeuverRecord>();
            var legs = new List<object>();

            double totalScaledDist = 0;
            double totalWorldDist = 0;
            double totalScaledTime = 0;
            double totalRealTime = 0;
            double totalPolyWorldDist = 0;
            double roadWorldWeight = 0;
            double roadScaledSum = 0;
            double cityWorldM = 0;
            double highwayWorldM = 0;
            double minRoadScale = double.PositiveInfinity;
            double maxRoadScale = 0;
            int ferryCount = 0;
            int trainCount = 0;

            double startSnapErrorM = 0;
            double endSnapErrorM = 0;
            string startSnapType = "node";
            string endSnapType = "node";

            void AppendStepPolyline(PathStep step, double flagCode, double startScaledDist, double startScaledTime, double startRealTime) {
                var verts = BuildEdgeVertices(g, step.From, step.Edge);
                var cumLen = new double[verts.Count];
                cumLen[0] = 0.0;
                for (int i = 1; i < verts.Count; i++) {
                    cumLen[i] = cumLen[i - 1] + Math.Sqrt(
                        Math.Pow(verts[i].x - verts[i - 1].x, 2) +
                        Math.Pow(verts[i].z - verts[i - 1].z, 2));
                }
                double totalEdgeLen = cumLen[verts.Count - 1];
                double dStart = totalEdgeLen * step.StartFrac;
                double dEnd = totalEdgeLen * step.EndFrac;

                (double x, double z) InterpAt(double targetD) {
                    if (targetD <= 0.0) return verts[0];
                    if (targetD >= totalEdgeLen) return verts[verts.Count - 1];
                    for (int i = 0; i < verts.Count - 1; i++) {
                        if (targetD <= cumLen[i + 1]) {
                            double seg = cumLen[i + 1] - cumLen[i];
                            double t = seg > 1e-6 ? (targetD - cumLen[i]) / seg : 0.0;
                            return (verts[i].x + (verts[i + 1].x - verts[i].x) * t, verts[i].z + (verts[i + 1].z - verts[i].z) * t);
                        }
                    }
                    return verts[verts.Count - 1];
                }

                var subPts = new List<(double x, double z, double ratio)>(verts.Count + 2);
                var sp = InterpAt(dStart);
                subPts.Add((sp.x, sp.z, 0.0));
                for (int i = 1; i < verts.Count - 1; i++) {
                    if (cumLen[i] > dStart + 1e-4 && cumLen[i] < dEnd - 1e-4) {
                        double r = totalEdgeLen > 1e-6 ? (cumLen[i] - dStart) / totalEdgeLen : 0.0;
                        subPts.Add((verts[i].x, verts[i].z, r));
                    }
                }
                var ep = InterpAt(dEnd);
                double endRatio = totalEdgeLen > 1e-6 ? Math.Max(0.0, (dEnd - dStart) / totalEdgeLen) : (step.EndFrac - step.StartFrac);
                subPts.Add((ep.x, ep.z, endRatio));

                if (fullPolyline.Count == 0) {
                    fullPolyline.Add(new[] {
                        Math.Round(subPts[0].x, 1),
                        Math.Round(subPts[0].z, 1),
                        flagCode,
                        Math.Round(startScaledDist, 0),
                        Math.Round(startScaledTime, 1),
                        Math.Round(startRealTime, 1),
                        step.Edge.RoadClass
                    });
                }

                for (int i = 1; i < subPts.Count; i++) {
                    double seg = Math.Sqrt(
                        Math.Pow(subPts[i].x - subPts[i - 1].x, 2) +
                        Math.Pow(subPts[i].z - subPts[i - 1].z, 2));
                    totalPolyWorldDist += seg;
                    double r = subPts[i].ratio;
                    fullPolyline.Add(new[] {
                        Math.Round(subPts[i].x, 1),
                        Math.Round(subPts[i].z, 1),
                        flagCode,
                        Math.Round(startScaledDist + step.Edge.ScaledDistM * r, 0),
                        Math.Round(startScaledTime + step.Edge.ScaledTimeSec * r, 1),
                        Math.Round(startRealTime + step.Edge.RealTimeSec * r, 1),
                        step.Edge.RoadClass
                    });
                }
            }

            void AddManeuverDedup(ManeuverRecord rec) {
                if (rec.type != "arrive" && rec.type != "waypoint" && rec.type != "ferry" && rec.type != "train" && allManeuvers.Count > 0) {
                    var prev = allManeuvers[allManeuvers.Count - 1];
                    if (prev.type != "arrive" && prev.type != "waypoint" && prev.type != "ferry" && prev.type != "train") {
                        if (Math.Abs(rec.atWorldDistanceM - prev.atWorldDistanceM) < 50.0) {
                            double prevAbs = Math.Abs(prev.angleDeg ?? 0.0);
                            double curAbs = Math.Abs(rec.angleDeg ?? 0.0);
                            if (curAbs > prevAbs) allManeuvers[allManeuvers.Count - 1] = rec;
                            return;
                        }
                    }
                }
                allManeuvers.Add(rec);
            }

            List<SnapCandidate> currentStartCands = allSnaps[0];
            for (int legIdx = 0; legIdx < waypoints.Count - 1; legIdx++) {
                bool ok = TryComputeLeg(
                    g,
                    currentStartCands,
                    allSnaps[legIdx + 1],
                    highwayMode,
                    legIdx == 0 && headingTurns.HasValue,
                    out var usedStart,
                    out var usedEnd,
                    out var leg);

                if (!ok) {
                    sw.Stop();
                    return JsonConvert.SerializeObject(new {
                        ok = false,
                        reason = "unreachable",
                        message = "선택한 구간에 연결된 도로 경로를 찾을 수 없습니다.",
                        computeMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1)
                    });
                }

                if (legIdx == 0) {
                    startSnapErrorM = usedStart.DistM;
                    startSnapType = usedStart.SnapType;
                }
                if (legIdx == waypoints.Count - 2) {
                    endSnapErrorM = usedEnd.DistM;
                    endSnapType = usedEnd.SnapType;
                }

                // Chain next leg from exact end position/edge so multi-waypoint routes stay continuous.
                if (legIdx < waypoints.Count - 2) {
                    var nextStart = usedEnd;
                    if (!nextStart.IsNodeFallback && nextStart.Frac <= 1e-4) nextStart.Node = nextStart.EdgeFrom;
                    else nextStart.Node = nextStart.Edge.To;
                    currentStartCands = new List<SnapCandidate> { nextStart };
                }

                var stepScaledDist = new double[leg.Count];
                var stepScaledTime = new double[leg.Count];
                var stepRealTime = new double[leg.Count];
                var stepPolyWorldDist = new double[leg.Count];
                double legScaledDist = 0;
                double legWorldDist = 0;
                double legScaledTime = 0;
                double legRealTime = 0;
                double legStartScaledDist = totalScaledDist;

                double runPolyWorld = totalPolyWorldDist;
                for (int eIdx = 0; eIdx < leg.Count; eIdx++) {
                    var step = leg[eIdx];
                    var edge = step.Edge;
                    double span = Math.Max(0.0, step.EndFrac - step.StartFrac);
                    bool isFerry = (edge.Flags & 1) != 0;
                    bool isTrain = (edge.Flags & 2) != 0;
                    if (isFerry) ferryCount++;
                    if (isTrain) trainCount++;

                    double sWorld = edge.DistM * span;
                    double sScaled = edge.ScaledDistM * span;
                    double sScaledTime = edge.ScaledTimeSec * span;
                    double sRealTime = edge.RealTimeSec * span;

                    if ((edge.Flags & 3) == 0) {
                        roadWorldWeight += sWorld;
                        roadScaledSum += sScaled;
                        if (Math.Abs(edge.EdgeScale - 3.0f) < 0.01f) cityWorldM += sWorld;
                        if (edge.RoadClass == 2) highwayWorldM += sWorld;
                        if (edge.EdgeScale < minRoadScale) minRoadScale = edge.EdgeScale;
                        if (edge.EdgeScale > maxRoadScale) maxRoadScale = edge.EdgeScale;
                    }

                    stepScaledDist[eIdx] = totalScaledDist + legScaledDist;
                    stepScaledTime[eIdx] = totalScaledTime + legScaledTime;
                    stepRealTime[eIdx] = totalRealTime + legRealTime;
                    stepPolyWorldDist[eIdx] = runPolyWorld;

                    double flagCode = isTrain ? 2.0 : isFerry ? 1.0 : 0.0;
                    AppendStepPolyline(step, flagCode, stepScaledDist[eIdx], stepScaledTime[eIdx], stepRealTime[eIdx]);
                    runPolyWorld = totalPolyWorldDist;

                    if (isFerry || isTrain) {
                        AddManeuverDedup(new ManeuverRecord {
                            type = isTrain ? "train" : "ferry",
                            label = isTrain ? "열차 터미널 탑승" : "페리 터미널 탑승",
                            x = Math.Round(g.NodeX[step.From], 1),
                            z = Math.Round(g.NodeZ[step.From], 1),
                            atDistanceM = Math.Round(stepScaledDist[eIdx], 0),
                            atWorldDistanceM = Math.Round(stepPolyWorldDist[eIdx], 1),
                            branchCount = g.OutEdges[step.From].Count,
                            junctionType = isTrain ? "train" : "ferry"
                        });
                    }

                    legScaledDist += sScaled;
                    legWorldDist += sWorld;
                    legScaledTime += sScaledTime;
                    legRealTime += sRealTime;
                }

                // Analyze intersections & turns by collapsing consecutive prefab edges (flag 4) into a single transition.
                for (int eIdx = 0; eIdx < leg.Count; eIdx++) {
                    var step = leg[eIdx];
                    if ((step.Edge.Flags & 3) != 0) continue;
                    if ((step.Edge.Flags & 4) != 0) continue;

                    int nextIdx = eIdx + 1;
                    if (nextIdx >= leg.Count) continue;

                    int prefabStart = nextIdx;
                    int maxBranch = 0;
                    while (nextIdx < leg.Count && (leg[nextIdx].Edge.Flags & 4) != 0) {
                        int bc = g.OutEdges[leg[nextIdx].From].Count;
                        if (bc > maxBranch) maxBranch = bc;
                        nextIdx++;
                    }
                    bool traversedPrefab = nextIdx > prefabStart;
                    if (nextIdx >= leg.Count) continue;

                    var outStep = leg[nextIdx];
                    if ((outStep.Edge.Flags & 3) != 0) continue;

                    int branchNode = traversedPrefab ? leg[prefabStart].From : outStep.From;
                    if (!traversedPrefab) {
                        maxBranch = g.OutEdges[branchNode].Count;
                    } else {
                        int exitBc = g.OutEdges[outStep.From].Count;
                        if (exitBc > maxBranch) maxBranch = exitBc;
                    }

                    var inVec = GetEdgeEntryVector(g, step.From, step.Edge);
                    var outVec = GetEdgeExitVector(g, outStep.From, outStep.Edge);
                    if (inVec.len < 1.5 || outVec.len < 1.5) continue;

                    double angle = SignedAngleDeg(inVec.dx, inVec.dz, outVec.dx, outVec.dz);
                    double absAngle = Math.Abs(angle);

                    string mType = null;
                    string mLabel = null;
                    string junctionType = traversedPrefab ? "prefab" : "fork";

                    if (step.Edge.RoadClass == 2 && outStep.Edge.RoadClass < 2 && absAngle >= 15.0) {
                        junctionType = "highway_exit";
                        if (angle >= 0) {
                            mType = absAngle >= 55.0 ? "right" : "slight-right";
                            mLabel = "고속도로 우측 진출";
                        } else {
                            mType = absAngle >= 55.0 ? "left" : "slight-left";
                            mLabel = "고속도로 좌측 진출";
                        }
                    } else if (step.Edge.RoadClass < 2 && outStep.Edge.RoadClass == 2 && maxBranch >= 2 && absAngle >= 15.0) {
                        junctionType = "highway_entry";
                        mType = absAngle >= 55.0
                            ? (angle >= 0 ? "right" : "left")
                            : (angle >= 0 ? "slight-right" : "slight-left");
                        mLabel = "고속도로 진입";
                    } else if ((maxBranch >= 2 && absAngle >= (traversedPrefab ? 22.0 : 25.0)) || absAngle >= 50.0) {
                        (mType, mLabel) = ClassifyTurn(angle);
                    }

                    if (mType != null) {
                        int mStepIdx = traversedPrefab ? prefabStart : nextIdx;
                        AddManeuverDedup(new ManeuverRecord {
                            type = mType,
                            label = mLabel,
                            angleDeg = Math.Round(angle, 0),
                            x = Math.Round(g.NodeX[branchNode], 1),
                            z = Math.Round(g.NodeZ[branchNode], 1),
                            atDistanceM = Math.Round(stepScaledDist[mStepIdx], 0),
                            atWorldDistanceM = Math.Round(stepPolyWorldDist[mStepIdx], 1),
                            branchCount = maxBranch,
                            junctionType = junctionType
                        });
                    }

                    if (traversedPrefab) {
                        eIdx = nextIdx - 1;
                    }
                }

                totalScaledDist += legScaledDist;
                totalWorldDist += legWorldDist;
                totalScaledTime += legScaledTime;
                totalRealTime += legRealTime;

                legs.Add(new {
                    index = legIdx,
                    distanceM = Math.Round(legScaledDist, 0),
                    worldDistanceM = Math.Round(legWorldDist, 0),
                    timeSec = Math.Round(legScaledTime, 0),
                    realTimeSec = Math.Round(legRealTime, 0),
                    startDistanceM = Math.Round(legStartScaledDist, 0),
                    endDistanceM = Math.Round(totalScaledDist, 0)
                });

                bool isLast = legIdx == waypoints.Count - 2;
                AddManeuverDedup(new ManeuverRecord {
                    type = isLast ? "arrive" : "waypoint",
                    label = isLast ? "목적지 도착" : $"경유지 {legIdx + 1} 통과",
                    x = Math.Round(usedEnd.ProjX, 1),
                    z = Math.Round(usedEnd.ProjZ, 1),
                    atDistanceM = Math.Round(totalScaledDist, 0),
                    atWorldDistanceM = Math.Round(totalPolyWorldDist, 1),
                    branchCount = 0,
                    junctionType = isLast ? "arrive" : "waypoint"
                });
            }

            if (fullPolyline.Count == 0) {
                fullPolyline.Add(new[] { Math.Round(waypoints[0].x, 1), Math.Round(waypoints[0].z, 1), 0.0, 0.0, 0.0, 0.0 });
                fullPolyline.Add(new[] { Math.Round(waypoints[waypoints.Count - 1].x, 1), Math.Round(waypoints[waypoints.Count - 1].z, 1), 0.0, 0.0, 0.0, 0.0 });
            }

            double avgScale = roadWorldWeight > 0.0
                ? Math.Round(roadScaledSum / roadWorldWeight, 2)
                : (g.MapScaleOverride ?? GetBaseRegionalScale(g.Game, 0, 0));
            string scaleLabel = double.IsInfinity(minRoadScale)
                ? FormatScaleLabel(avgScale, avgScale)
                : FormatScaleLabel(minRoadScale, maxRoadScale);

            sw.Stop();
            return JsonConvert.SerializeObject(new {
                ok = true,
                source = "self",
                distanceBasis = "scaled_game_m",
                timeBasis = "scaled_game_sec",
                mapScale = avgScale,
                scaleLabel,
                scaleSource = g.ScaleSource,
                cityWorldM = Math.Round(cityWorldM, 0),
                highwayWorldM = Math.Round(highwayWorldM, 0),
                startSnapErrorM = Math.Round(startSnapErrorM, 1),
                endSnapErrorM = Math.Round(endSnapErrorM, 1),
                startSnapType,
                endSnapType,
                mode = normalizedMode,
                game = g.Game,
                mapVersion = g.GameVersion,
                totalDistanceM = Math.Round(totalScaledDist, 0),
                worldDistanceM = Math.Round(totalWorldDist, 0),
                totalTimeSec = Math.Round(totalScaledTime, 0),
                realTimeSec = Math.Round(totalRealTime, 0),
                computeMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1),
                ferryCount,
                trainCount,
                legs,
                polyline = fullPolyline,
                maneuvers = allManeuvers
            });
        }

        private static (double dx, double dz, double len) GetEdgeExitVector(GraphData g, int from, Edge e) {
            double sx = g.NodeX[from], sz = g.NodeZ[from];
            double lastX = sx, lastZ = sz;
            double accum = 0;
            const double targetLen = 12.0;

            if (e.Points != null) {
                for (int k = 0; k < e.Points.Length; k += 2) {
                    double px = e.Points[k], pz = e.Points[k + 1];
                    accum += Math.Sqrt(Math.Pow(px - lastX, 2) + Math.Pow(pz - lastZ, 2));
                    lastX = px; lastZ = pz;
                    if (accum >= targetLen) {
                        double dx = px - sx, dz = pz - sz;
                        return (dx, dz, Math.Sqrt(dx * dx + dz * dz));
                    }
                }
            }
            double ex = g.NodeX[e.To] - sx;
            double ez = g.NodeZ[e.To] - sz;
            return (ex, ez, Math.Sqrt(ex * ex + ez * ez));
        }

        private static (double dx, double dz, double len) GetEdgeEntryVector(GraphData g, int from, Edge e) {
            double ex = g.NodeX[e.To], ez = g.NodeZ[e.To];
            double lastX = ex, lastZ = ez;
            double accum = 0;
            const double targetLen = 12.0;

            if (e.Points != null) {
                for (int k = e.Points.Length - 2; k >= 0; k -= 2) {
                    double px = e.Points[k], pz = e.Points[k + 1];
                    accum += Math.Sqrt(Math.Pow(lastX - px, 2) + Math.Pow(lastZ - pz, 2));
                    lastX = px; lastZ = pz;
                    if (accum >= targetLen) {
                        double dx = ex - px, dz = ez - pz;
                        return (dx, dz, Math.Sqrt(dx * dx + dz * dz));
                    }
                }
            }
            double dxAll = ex - g.NodeX[from];
            double dzAll = ez - g.NodeZ[from];
            return (dxAll, dzAll, Math.Sqrt(dxAll * dxAll + dzAll * dzAll));
        }

        private static double SignedAngleDeg(double ax, double az, double bx, double bz) {
            double cross = ax * bz - az * bx;
            double dot = ax * bx + az * bz;
            return Math.Atan2(cross, dot) * (180.0 / Math.PI);
        }

        private static (string type, string label) ClassifyTurn(double deg) {
            double abs = Math.Abs(deg);
            if (abs >= 145) return ("u-turn", "유턴");
            if (deg > 0) {
                if (abs >= 115) return ("sharp-right", "급우회전");
                if (abs >= 55) return ("right", "우회전");
                return ("slight-right", "우측 방향");
            }
            if (abs >= 115) return ("sharp-left", "급좌회전");
            if (abs >= 55) return ("left", "좌회전");
            return ("slight-left", "좌측 방향");
        }

        private sealed class MinHeap {
            private readonly List<(int node, double f)> _items = new List<(int, double)>();
            public int Count => _items.Count;

            public void Push(int node, double f) {
                _items.Add((node, f));
                int i = _items.Count - 1;
                while (i > 0) {
                    int p = (i - 1) >> 1;
                    if (_items[p].f <= _items[i].f) break;
                    var tmp = _items[p]; _items[p] = _items[i]; _items[i] = tmp;
                    i = p;
                }
            }

            public (int node, double f) PopWithPriority() {
                var root = _items[0];
                int last = _items.Count - 1;
                _items[0] = _items[last];
                _items.RemoveAt(last);
                int i = 0;
                while (true) {
                    int l = (i << 1) + 1;
                    int r = l + 1;
                    int smallest = i;
                    if (l < _items.Count && _items[l].f < _items[smallest].f) smallest = l;
                    if (r < _items.Count && _items[r].f < _items[smallest].f) smallest = r;
                    if (smallest == i) break;
                    var tmp = _items[smallest]; _items[smallest] = _items[i]; _items[i] = tmp;
                    i = smallest;
                }
                return root;
            }
        }
    }
}
