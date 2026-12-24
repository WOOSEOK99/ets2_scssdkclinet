using System;
using System.Collections.Generic;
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
            public float DistM;
            public float TimeSec;
            public byte RoadClass; // 0=local, 1=primary, 2=highway
            public byte Flags;     // 1=ferry, 2=train, 4=prefab
            public byte SpeedKph;
            public float[] Points; // flat [x, z, x, z, ...]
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
                ferryEdgeCount = g.FerryEdgeCount
            };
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
            int n = nodesArr.Count;
            var data = new GraphData {
                Game = root["game"]?.ToString() ?? game,
                GameVersion = root["gameVersion"]?.ToString() ?? "",
                SourcePath = path,
                LastWriteUtc = mtime,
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
                data.OutEdges[u].Add(new Edge {
                    To = v, DistM = dist, RoadClass = roadClass, Flags = flags,
                    SpeedKph = speed, TimeSec = time, Points = pts
                });
                data.EdgeCount++;
                if ((flags & 3) != 0) data.FerryEdgeCount++;
            }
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
                                double ex = g.NodeX[e.To] - g.NodeX[idx];
                                double ez = g.NodeZ[e.To] - g.NodeZ[idx];
                                double elen = Math.Sqrt(ex * ex + ez * ez);
                                if (elen < 0.5) continue;
                                double dot = (ex * dirX.Value + ez * dirZ.Value) / elen;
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
        }

        public string Route(string game, IList<(double x, double z)> waypoints, string mode, double? headingTurns = null) {
            if (waypoints == null || waypoints.Count < 2)
                return JsonConvert.SerializeObject(new { ok = false, reason = "invalid_points", message = "출발지와 목적지가 필요합니다." });

            var g = LoadGraph(game);
            if (g == null)
                return JsonConvert.SerializeObject(new { ok = false, reason = "no_graph", message = "도로 그래프 데이터가 없습니다. 최신 지도를 생성하세요." });

            bool highwayMode = !string.Equals(mode, "shortest", StringComparison.OrdinalIgnoreCase);
            string normalizedMode = highwayMode ? "highway" : "shortest";

            var snappedNodes = new int[waypoints.Count];
            for (int i = 0; i < waypoints.Count; i++) {
                bool isStart = i == 0;
                double radius = isStart ? 600.0 : 800.0;
                int node = SnapToNode(g, waypoints[i].x, waypoints[i].z, isStart ? headingTurns : null, radius, isStart);
                if (node < 0) node = SnapToNode(g, waypoints[i].x, waypoints[i].z, null, 2000.0, isStart);
                if (node < 0) {
                    return JsonConvert.SerializeObject(new {
                        ok = false, reason = "no_snap",
                        message = i == 0 ? "출발지 인근에 연결된 도로가 없습니다." : $"경유지/목적지({i}) 인근에 연결된 도로가 없습니다."
                    });
                }
                snappedNodes[i] = node;
            }

            var fullPolyline = new List<double[]>();
            var allManeuvers = new List<ManeuverRecord>();
            var legs = new List<object>();
            double totalDist = 0;
            double totalTime = 0;
            int ferryCount = 0;
            int trainCount = 0;

            for (int legIdx = 0; legIdx < snappedNodes.Length - 1; legIdx++) {
                var leg = AStar(g, snappedNodes[legIdx], snappedNodes[legIdx + 1], highwayMode);
                if (leg == null) {
                    return JsonConvert.SerializeObject(new {
                        ok = false, reason = "unreachable",
                        message = "선택한 구간에 연결된 도로 경로를 찾을 수 없습니다."
                    });
                }

                double legDist = 0;
                double legTime = 0;
                var legStartDist = totalDist;

                for (int eIdx = 0; eIdx < leg.Count; eIdx++) {
                    var step = leg[eIdx];
                    var edge = step.edge;
                    bool isFerry = (edge.Flags & 1) != 0;
                    bool isTrain = (edge.Flags & 2) != 0;
                    if (isFerry) ferryCount++;
                    if (isTrain) trainCount++;

                    if (fullPolyline.Count == 0) {
                        fullPolyline.Add(new[] { Math.Round((double)g.NodeX[step.from], 1), Math.Round((double)g.NodeZ[step.from], 1), 0.0 });
                    }
                    double flagCode = isTrain ? 2.0 : isFerry ? 1.0 : 0.0;
                    if (edge.Points != null) {
                        for (int k = 0; k < edge.Points.Length; k += 2) {
                            fullPolyline.Add(new[] { Math.Round((double)edge.Points[k], 1), Math.Round((double)edge.Points[k + 1], 1), flagCode });
                        }
                    }
                    fullPolyline.Add(new[] { Math.Round((double)g.NodeX[edge.To], 1), Math.Round((double)g.NodeZ[edge.To], 1), flagCode });

                    // Maneuvers at ferry/train boarding or real intersections.
                    if (isFerry || isTrain) {
                        allManeuvers.Add(new ManeuverRecord {
                            type = isTrain ? "train" : "ferry",
                            label = isTrain ? "열차 터미널 탑승" : "페리 터미널 탑승",
                            x = Math.Round(g.NodeX[step.from], 1),
                            z = Math.Round(g.NodeZ[step.from], 1),
                            atDistanceM = Math.Round(totalDist + legDist, 0)
                        });
                    } else if (eIdx > 0 && g.OutEdges[step.from].Count >= 2) {
                        var prevEdge = leg[eIdx - 1];
                        if ((prevEdge.edge.Flags & 3) == 0 && (edge.Flags & 4) == 0) {
                            double inX = g.NodeX[step.from] - g.NodeX[prevEdge.from];
                            double inZ = g.NodeZ[step.from] - g.NodeZ[prevEdge.from];
                            double outX = g.NodeX[edge.To] - g.NodeX[step.from];
                            double outZ = g.NodeZ[edge.To] - g.NodeZ[step.from];
                            double inLen = Math.Sqrt(inX * inX + inZ * inZ);
                            double outLen = Math.Sqrt(outX * outX + outZ * outZ);
                            if (inLen >= 2.0 && outLen >= 2.0) {
                                double angle = SignedAngleDeg(inX, inZ, outX, outZ);
                                if (Math.Abs(angle) >= 28.0) {
                                    var (mType, mLabel) = ClassifyTurn(angle);
                                    double atDist = totalDist + legDist;
                                    // Avoid noisy duplicate maneuvers within 60m.
                                    bool dup = allManeuvers.Count > 0 &&
                                               Math.Abs(atDist - allManeuvers[allManeuvers.Count - 1].atDistanceM) < 60.0;
                                    if (!dup) {
                                        allManeuvers.Add(new ManeuverRecord {
                                            type = mType,
                                            label = mLabel,
                                            angleDeg = Math.Round(angle, 0),
                                            x = Math.Round(g.NodeX[step.from], 1),
                                            z = Math.Round(g.NodeZ[step.from], 1),
                                            atDistanceM = Math.Round(atDist, 0)
                                        });
                                    }
                                }
                            }
                        }
                    }

                    legDist += edge.DistM;
                    legTime += edge.TimeSec;
                }

                totalDist += legDist;
                totalTime += legTime;
                legs.Add(new {
                    index = legIdx,
                    distanceM = Math.Round(legDist, 0),
                    timeSec = Math.Round(legTime, 0),
                    startDistanceM = Math.Round(legStartDist, 0),
                    endDistanceM = Math.Round(totalDist, 0)
                });

                bool isLast = legIdx == snappedNodes.Length - 2;
                int endNode = snappedNodes[legIdx + 1];
                allManeuvers.Add(new ManeuverRecord {
                    type = isLast ? "arrive" : "waypoint",
                    label = isLast ? "목적지 도착" : $"경유지 {legIdx + 1} 통과",
                    x = Math.Round(g.NodeX[endNode], 1),
                    z = Math.Round(g.NodeZ[endNode], 1),
                    atDistanceM = Math.Round(totalDist, 0)
                });
            }

            return JsonConvert.SerializeObject(new {
                ok = true,
                source = "self",
                mode = normalizedMode,
                game = g.Game,
                mapVersion = g.GameVersion,
                totalDistanceM = Math.Round(totalDist, 0),
                totalTimeSec = Math.Round(totalTime, 0),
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

            double Heuristic(int u) {
                double dx = g.NodeX[goal] - g.NodeX[u];
                double dz = g.NodeZ[goal] - g.NodeZ[u];
                double d = Math.Sqrt(dx * dx + dz * dz);
                // Admissible lower bound for highwayMode (max ~90 km/h * 0.85 multiplier)
                return highwayMode ? (d / (90.0 / 3.6)) * 0.85 : d;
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
                        w = e.TimeSec * clsMult;
                    } else {
                        w = e.DistM;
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
