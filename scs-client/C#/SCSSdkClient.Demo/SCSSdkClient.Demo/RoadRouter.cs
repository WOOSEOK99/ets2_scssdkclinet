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
        private sealed class GraphData {
            public string Game;
            public string GameVersion;
            public string SourcePath;
            public DateTime LastWriteUtc;
            public double? MapScaleOverride;
            public double MinDistPerWorldM = 1.0;
            public double MinWeightedSecPerWorldM = 0.03;
            public float[] NodeX;
            public float[] NodeZ;
            public float[] NodeRot;
            public List<Edge>[] OutEdges;
            public Dictionary<long, List<int>> SpatialGrid;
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
            public float EdgeScale;     // map scale factor applied to this edge (19, 15, 20, or 1 for transfer)
            public byte RoadClass;      // 0=local, 1=primary, 2=highway
            public byte Flags;          // 1=ferry, 2=train, 4=prefab
            public byte SpeedKph;
            public float[] Points;      // flat [x, z, x, z, ...]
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
                mapScaleOverride = g.MapScaleOverride
            };
        }

        private static double GetEdgeMapScale(string game, double midX, double midZ, double? overrideScale) {
            if (overrideScale.HasValue && overrideScale.Value > 0.0 && !double.IsNaN(overrideScale.Value) && !double.IsInfinity(overrideScale.Value)) {
                return overrideScale.Value;
            }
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

            int n = nodesArr.Count;
            var data = new GraphData {
                Game = root["game"]?.ToString() ?? game,
                GameVersion = root["gameVersion"]?.ToString() ?? "",
                SourcePath = path,
                LastWriteUtc = mtime,
                MapScaleOverride = mapScaleOverride,
                NodeX = new float[n],
                NodeZ = new float[n],
                NodeRot = new float[n],
                OutEdges = new List<Edge>[n],
                SpatialGrid = new Dictionary<long, List<int>>()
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

            double minDistFactor = double.PositiveInfinity;
            double minTimeFactor = double.PositiveInfinity;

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
                double edgeScale = isTransfer ? 1.0 : GetEdgeMapScale(data.Game, midX, midZ, data.MapScaleOverride);
                float scaledDist = isTransfer ? dist : (float)(dist * edgeScale);
                float scaledTime = isTransfer ? time : (float)(time * edgeScale);
                float realTime = isTransfer ? 0f : time;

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
                if (isTransfer) data.FerryEdgeCount++;

                double dx = data.NodeX[v] - data.NodeX[u];
                double dz = data.NodeZ[v] - data.NodeZ[u];
                double chord = Math.Sqrt(dx * dx + dz * dz);
                if (chord >= 1.0) {
                    double df = scaledDist / chord;
                    if (df < minDistFactor) minDistFactor = df;

                    double clsMult = isTransfer ? 1.0 : (roadClass == 2 ? 0.85 : roadClass == 1 ? 1.0 : 1.25);
                    double tf = (scaledTime * clsMult) / chord;
                    if (tf < minTimeFactor) minTimeFactor = tf;
                }
            }

            if (double.IsInfinity(minDistFactor) || double.IsNaN(minDistFactor)) minDistFactor = 1.0;
            if (double.IsInfinity(minTimeFactor) || double.IsNaN(minTimeFactor)) minTimeFactor = 0.03;
            data.MinDistPerWorldM = Math.Max(0.5, Math.Min(20.0, minDistFactor));
            data.MinWeightedSecPerWorldM = Math.Max(0.01, Math.Min(2.0, minTimeFactor));
            return data;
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
                        if (dirX.HasValue && g.OutEdges[idx].Count > 0) {
                            double bestDot = -1.0;
                            foreach (var e in g.OutEdges[idx]) {
                                if ((e.Flags & 3) != 0) continue;
                                var vec = GetEdgeExitVector(g, idx, e);
                                if (vec.len < 0.5) continue;
                                double dot = (vec.dx * dirX.Value + vec.dz * dirZ.Value) / vec.len;
                                if (dot > bestDot) bestDot = dot;
                            }
                            // Strongly penalize opposite carriageway nodes.
                            if (bestDot < -0.25) score += 180.0;
                        }

                        if (score < bestScore) { bestScore = score; bestNode = idx; }
                    }
                }
            }
            return bestNode;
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

            var snappedNodes = new int[waypoints.Count];
            for (int i = 0; i < waypoints.Count; i++) {
                bool isStart = i == 0;
                double radius = isStart ? 600.0 : 800.0;
                int node = SnapToNode(g, waypoints[i].x, waypoints[i].z, isStart ? headingTurns : null, radius, isStart);
                if (node < 0) node = SnapToNode(g, waypoints[i].x, waypoints[i].z, null, 2000.0, isStart);
                if (node < 0) {
                    sw.Stop();
                    return JsonConvert.SerializeObject(new {
                        ok = false,
                        reason = "no_snap",
                        message = i == 0 ? "출발지 인근에 연결된 도로가 없습니다." : $"경유지/목적지({i}) 인근에 연결된 도로가 없습니다.",
                        computeMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1)
                    });
                }
                snappedNodes[i] = node;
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
            double minRoadScale = double.PositiveInfinity;
            double maxRoadScale = 0;
            int ferryCount = 0;
            int trainCount = 0;

            void AppendEdgePolyline(int fromNode, Edge edge, double flagCode, double startScaledDist, double startScaledTime, double startRealTime) {
                var verts = new List<(double x, double z)>(6);
                verts.Add((g.NodeX[fromNode], g.NodeZ[fromNode]));
                if (edge.Points != null) {
                    for (int k = 0; k < edge.Points.Length; k += 2) {
                        verts.Add((edge.Points[k], edge.Points[k + 1]));
                    }
                }
                verts.Add((g.NodeX[edge.To], g.NodeZ[edge.To]));

                if (fullPolyline.Count == 0) {
                    fullPolyline.Add(new[] {
                        Math.Round(verts[0].x, 1),
                        Math.Round(verts[0].z, 1),
                        0.0,
                        Math.Round(startScaledDist, 0),
                        Math.Round(startScaledTime, 1),
                        Math.Round(startRealTime, 1)
                    });
                }

                var segLens = new double[verts.Count - 1];
                double totalSegLen = 0;
                for (int i = 0; i < segLens.Length; i++) {
                    double seg = Math.Sqrt(
                        Math.Pow(verts[i + 1].x - verts[i].x, 2) +
                        Math.Pow(verts[i + 1].z - verts[i].z, 2));
                    segLens[i] = seg;
                    totalSegLen += seg;
                }

                double cumRatio = 0;
                for (int i = 0; i < segLens.Length; i++) {
                    cumRatio = totalSegLen > 1e-6 ? Math.Min(1.0, cumRatio + segLens[i] / totalSegLen) : 1.0;
                    totalPolyWorldDist += segLens[i];
                    fullPolyline.Add(new[] {
                        Math.Round(verts[i + 1].x, 1),
                        Math.Round(verts[i + 1].z, 1),
                        flagCode,
                        Math.Round(startScaledDist + edge.ScaledDistM * cumRatio, 0),
                        Math.Round(startScaledTime + edge.ScaledTimeSec * cumRatio, 1),
                        Math.Round(startRealTime + edge.RealTimeSec * cumRatio, 1)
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

            for (int legIdx = 0; legIdx < snappedNodes.Length - 1; legIdx++) {
                var leg = AStar(g, snappedNodes[legIdx], snappedNodes[legIdx + 1], highwayMode);
                if (leg == null) {
                    sw.Stop();
                    return JsonConvert.SerializeObject(new {
                        ok = false,
                        reason = "unreachable",
                        message = "선택한 구간에 연결된 도로 경로를 찾을 수 없습니다.",
                        computeMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1)
                    });
                }

                // Precompute cumulative distances at the start of each step in this leg.
                var stepScaledDist = new double[leg.Count];
                var stepScaledTime = new double[leg.Count];
                var stepRealTime = new double[leg.Count];
                var stepPolyWorldDist = new double[leg.Count];
                double legScaledDist = 0;
                double legWorldDist = 0;
                double legScaledTime = 0;
                double legRealTime = 0;
                double legStartScaledDist = totalScaledDist;
                double legStartPolyWorldDist = totalPolyWorldDist;

                double runPolyWorld = totalPolyWorldDist;
                for (int eIdx = 0; eIdx < leg.Count; eIdx++) {
                    var step = leg[eIdx];
                    var edge = step.edge;
                    bool isFerry = (edge.Flags & 1) != 0;
                    bool isTrain = (edge.Flags & 2) != 0;
                    if (isFerry) ferryCount++;
                    if (isTrain) trainCount++;
                    if ((edge.Flags & 3) == 0) {
                        roadWorldWeight += edge.DistM;
                        roadScaledSum += edge.ScaledDistM;
                        if (edge.EdgeScale < minRoadScale) minRoadScale = edge.EdgeScale;
                        if (edge.EdgeScale > maxRoadScale) maxRoadScale = edge.EdgeScale;
                    }

                    stepScaledDist[eIdx] = totalScaledDist + legScaledDist;
                    stepScaledTime[eIdx] = totalScaledTime + legScaledTime;
                    stepRealTime[eIdx] = totalRealTime + legRealTime;
                    stepPolyWorldDist[eIdx] = runPolyWorld;

                    double flagCode = isTrain ? 2.0 : isFerry ? 1.0 : 0.0;
                    AppendEdgePolyline(step.from, edge, flagCode, stepScaledDist[eIdx], stepScaledTime[eIdx], stepRealTime[eIdx]);
                    runPolyWorld = totalPolyWorldDist;

                    if (isFerry || isTrain) {
                        AddManeuverDedup(new ManeuverRecord {
                            type = isTrain ? "train" : "ferry",
                            label = isTrain ? "열차 터미널 탑승" : "페리 터미널 탑승",
                            x = Math.Round(g.NodeX[step.from], 1),
                            z = Math.Round(g.NodeZ[step.from], 1),
                            atDistanceM = Math.Round(stepScaledDist[eIdx], 0),
                            atWorldDistanceM = Math.Round(stepPolyWorldDist[eIdx], 1),
                            branchCount = g.OutEdges[step.from].Count,
                            junctionType = isTrain ? "train" : "ferry"
                        });
                    }

                    legScaledDist += edge.ScaledDistM;
                    legWorldDist += edge.DistM;
                    legScaledTime += edge.ScaledTimeSec;
                    legRealTime += edge.RealTimeSec;
                }

                // Analyze intersections & turns by collapsing consecutive prefab edges (flag 4) into a single transition.
                for (int eIdx = 0; eIdx < leg.Count; eIdx++) {
                    var step = leg[eIdx];
                    if ((step.edge.Flags & 3) != 0) continue; // skip ferry/train
                    if ((step.edge.Flags & 4) != 0) continue; // handled when exiting prefab sequence

                    int nextIdx = eIdx + 1;
                    if (nextIdx >= leg.Count) continue;

                    // Skip over consecutive prefab edges between two real road edges.
                    int prefabStart = nextIdx;
                    int maxBranch = 0;
                    while (nextIdx < leg.Count && (leg[nextIdx].edge.Flags & 4) != 0) {
                        int bc = g.OutEdges[leg[nextIdx].from].Count;
                        if (bc > maxBranch) maxBranch = bc;
                        nextIdx++;
                    }
                    bool traversedPrefab = nextIdx > prefabStart;
                    if (nextIdx >= leg.Count) continue;

                    var outStep = leg[nextIdx];
                    if ((outStep.edge.Flags & 3) != 0) continue; // entering ferry/train terminal

                    int branchNode = traversedPrefab ? leg[prefabStart].from : outStep.from;
                    if (!traversedPrefab) {
                        maxBranch = g.OutEdges[branchNode].Count;
                    } else {
                        int exitBc = g.OutEdges[outStep.from].Count;
                        if (exitBc > maxBranch) maxBranch = exitBc;
                    }

                    var inVec = GetEdgeEntryVector(g, step.from, step.edge);
                    var outVec = GetEdgeExitVector(g, outStep.from, outStep.edge);
                    if (inVec.len < 1.5 || outVec.len < 1.5) continue;

                    double angle = SignedAngleDeg(inVec.dx, inVec.dz, outVec.dx, outVec.dz);
                    double absAngle = Math.Abs(angle);

                    string mType = null;
                    string mLabel = null;
                    string junctionType = traversedPrefab ? "prefab" : "fork";

                    if (step.edge.RoadClass == 2 && outStep.edge.RoadClass < 2 && absAngle >= 15.0) {
                        junctionType = "highway_exit";
                        if (angle >= 0) {
                            mType = absAngle >= 55.0 ? "right" : "slight-right";
                            mLabel = "고속도로 우측 진출";
                        } else {
                            mType = absAngle >= 55.0 ? "left" : "slight-left";
                            mLabel = "고속도로 좌측 진출";
                        }
                    } else if (step.edge.RoadClass < 2 && outStep.edge.RoadClass == 2 && maxBranch >= 2 && absAngle >= 15.0) {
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
                        eIdx = nextIdx - 1; // loop increments to nextIdx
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

                bool isLast = legIdx == snappedNodes.Length - 2;
                int endNode = snappedNodes[legIdx + 1];
                AddManeuverDedup(new ManeuverRecord {
                    type = isLast ? "arrive" : "waypoint",
                    label = isLast ? "목적지 도착" : $"경유지 {legIdx + 1} 통과",
                    x = Math.Round(g.NodeX[endNode], 1),
                    z = Math.Round(g.NodeZ[endNode], 1),
                    atDistanceM = Math.Round(totalScaledDist, 0),
                    atWorldDistanceM = Math.Round(totalPolyWorldDist, 1),
                    branchCount = 0,
                    junctionType = isLast ? "arrive" : "waypoint"
                });
            }

            double avgScale = roadWorldWeight > 0.0
                ? Math.Round(roadScaledSum / roadWorldWeight, 2)
                : GetEdgeMapScale(g.Game, 0, 0, g.MapScaleOverride);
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

        private static List<(int from, Edge edge)> AStar(GraphData g, int start, int goal, bool highwayMode) {
            if (start == goal) return new List<(int, Edge)>();
            int n = g.NodeCount;
            var gScore = new double[n];
            var prevNode = new int[n];
            var prevEdgeIdx = new int[n];
            var closed = new bool[n];
            for (int i = 0; i < n; i++) { gScore[i] = double.PositiveInfinity; prevNode[i] = -1; }

            double hFactor = highwayMode ? g.MinWeightedSecPerWorldM : g.MinDistPerWorldM;
            double Heuristic(int u) {
                double dx = g.NodeX[goal] - g.NodeX[u];
                double dz = g.NodeZ[goal] - g.NodeZ[u];
                return Math.Sqrt(dx * dx + dz * dz) * hFactor;
            }

            gScore[start] = 0.0;
            var heap = new MinHeap();
            heap.Push(start, Heuristic(start));

            int expansions = 0;
            const int maxExpansions = 400000;

            while (heap.Count > 0 && expansions++ < maxExpansions) {
                int u = heap.Pop();
                if (closed[u]) continue;
                closed[u] = true;
                if (u == goal) break;

                var edges = g.OutEdges[u];
                for (int i = 0; i < edges.Count; i++) {
                    var e = edges[i];
                    if (closed[e.To]) continue;
                    double w;
                    if (highwayMode) {
                        double clsMult = (e.Flags & 3) != 0 ? 1.0 : e.RoadClass == 2 ? 0.85 : e.RoadClass == 1 ? 1.0 : 1.25;
                        w = e.ScaledTimeSec * clsMult;
                    } else {
                        w = e.ScaledDistM;
                    }
                    double tentative = gScore[u] + w;
                    if (tentative < gScore[e.To]) {
                        gScore[e.To] = tentative;
                        prevNode[e.To] = u;
                        prevEdgeIdx[e.To] = i;
                        heap.Push(e.To, tentative + Heuristic(e.To));
                    }
                }
            }

            if (prevNode[goal] == -1) return null;
            var path = new List<(int, Edge)>();
            int cur = goal;
            while (cur != start) {
                int p = prevNode[cur];
                path.Add((p, g.OutEdges[p][prevEdgeIdx[cur]]));
                cur = p;
            }
            path.Reverse();
            return path;
        }

        private static (double dx, double dz, double len) GetEdgeExitVector(GraphData g, int from, Edge e) {
            // Walk forward along [from, ...e.Points, e.To] up to ~12 world meters to get a true local exit tangent.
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
            // Walk backward from e.To along [e.To, ...reverse(e.Points), from] up to ~12 world meters to get a true local entry tangent.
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
            // In game world coords X is East, Z is South (right-handed XZ top-down: cross = ax*bz - az*bx > 0 => right turn)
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

            public int Pop() {
                int root = _items[0].node;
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
