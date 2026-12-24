using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using Newtonsoft.Json;
using TsMap;
using TsMap.Common;
using TsMap.Helpers;
using TsMap.TsItem;

namespace MapGenerator
{
    internal sealed class RoadGraphResult
    {
        public int NodeCount => Nodes.Count;
        public int EdgeCount => Edges.Count;
        public int RoadEdgeCount { get; set; }
        public int PrefabEdgeCount { get; set; }
        public int FerryEdgeCount { get; set; }
        public double LargestComponentRatio { get; set; }
        public int NavCurvePrefabs { get; set; }
        public int MapPointPrefabs { get; set; }
        public int UnconnectedPrefabs { get; set; }

        public List<GraphNode> Nodes { get; } = new List<GraphNode>();
        public List<GraphEdge> Edges { get; } = new List<GraphEdge>();

        public void WriteJson(string path, string game, string gameVersion)
        {
            using (var sw = new StreamWriter(path, false, new UTF8Encoding(false)))
            using (var jw = new JsonTextWriter(sw))
            {
                jw.WriteStartObject();
                jw.WritePropertyName("schemaVersion"); jw.WriteValue(1);
                jw.WritePropertyName("game"); jw.WriteValue(game);
                jw.WritePropertyName("gameVersion"); jw.WriteValue(gameVersion ?? "");
                jw.WritePropertyName("nodeCount"); jw.WriteValue(Nodes.Count);
                jw.WritePropertyName("edgeCount"); jw.WriteValue(Edges.Count);
                jw.WritePropertyName("roadEdges"); jw.WriteValue(RoadEdgeCount);
                jw.WritePropertyName("prefabEdges"); jw.WriteValue(PrefabEdgeCount);
                jw.WritePropertyName("ferryEdges"); jw.WriteValue(FerryEdgeCount);
                jw.WritePropertyName("largestComponentRatio"); jw.WriteValue(Math.Round(LargestComponentRatio, 4));

                // nodes: [[x, z, rot], ...]
                jw.WritePropertyName("nodes");
                jw.WriteStartArray();
                foreach (var n in Nodes)
                {
                    jw.WriteStartArray();
                    jw.WriteValue(Math.Round(n.X, 2));
                    jw.WriteValue(Math.Round(n.Z, 2));
                    jw.WriteValue(Math.Round(n.Rot, 3));
                    jw.WriteEndArray();
                }
                jw.WriteEndArray();

                // edges: [[u, v, distM, roadClass(0=local,1=primary,2=highway), flags(1=ferry,2=train,4=prefab), speedKph, timeSec, [x,z,...]], ...]
                jw.WritePropertyName("edges");
                jw.WriteStartArray();
                foreach (var e in Edges)
                {
                    jw.WriteStartArray();
                    jw.WriteValue(e.From);
                    jw.WriteValue(e.To);
                    jw.WriteValue(Math.Round(e.DistanceM, 1));
                    jw.WriteValue(e.RoadClass);
                    jw.WriteValue(e.Flags);
                    jw.WriteValue(e.SpeedKph);
                    jw.WriteValue(Math.Round(e.TimeSec, 1));
                    if (e.Points != null && e.Points.Length >= 4)
                    {
                        jw.WriteStartArray();
                        foreach (float v in e.Points) jw.WriteValue(Math.Round(v, 1));
                        jw.WriteEndArray();
                    }
                    jw.WriteEndArray();
                }
                jw.WriteEndArray();

                jw.WriteEndObject();
            }
        }
    }

    internal struct GraphNode
    {
        public float X;
        public float Z;
        public float Rot;
    }

    internal struct GraphEdge
    {
        public int From;
        public int To;
        public float DistanceM;
        public byte RoadClass; // 0=local, 1=primary, 2=highway
        public byte Flags;     // 1=ferry, 2=train, 4=prefab
        public byte SpeedKph;
        public float TimeSec;
        public float[] Points; // flat [x0, z0, x1, z1, ...] intermediate points (or null)
    }

    internal static class RoadGraphExtractor
    {
        private sealed class PrefabConnectivity
        {
            public string Source; // "navicurve", "mappoint", "none"
            public List<(int fromNode, int toNode, float lengthM)> Links = new List<(int, int, float)>();
        }

        public static RoadGraphResult Extract(TsMapper mapper)
        {
            var result = new RoadGraphResult();
            var uidToIndex = new Dictionary<ulong, int>();

            int EnsureNode(ulong uid)
            {
                if (uidToIndex.TryGetValue(uid, out int idx)) return idx;
                var n = mapper.GetNodeByUid(uid);
                if (n == null) return -1;
                idx = result.Nodes.Count;
                uidToIndex[uid] = idx;
                result.Nodes.Add(new GraphNode { X = n.X, Z = n.Z, Rot = n.Rotation });
                return idx;
            }

            // 1. Road edges (respecting lane directions for one-way roads)
            foreach (var road in mapper.Roads)
            {
                if (!road.Valid || road.Hidden || road.IsSecret || road.RoadLook == null) continue;
                var sNode = road.GetStartNode();
                var eNode = road.GetEndNode();
                if (sNode == null || eNode == null || sNode.Uid == eNode.Uid) continue;

                int rightCount = road.RoadLook.LanesRight?.Count ?? 0;
                int leftCount = road.RoadLook.LanesLeft?.Count ?? 0;
                if (rightCount == 0 && leftCount == 0) continue;

                int u = EnsureNode(sNode.Uid);
                int v = EnsureNode(eNode.Uid);
                if (u < 0 || v < 0) continue;

                // Compute Hermite curve geometry and arc length.
                var pts = ComputeRoadCurvePoints(sNode, eNode);
                float dist = ComputePolylineLength(pts);
                if (dist < 0.5f) continue;

                string lookName = (ScsToken.TokenToString(road.RoadLook.Token) ?? "").ToLowerInvariant();
                var (roadClass, speedKph) = ClassifyRoad(lookName, road.RoadLook.Offset, rightCount, leftCount);
                float timeSec = dist / (speedKph / 3.6f);

                // Simplified intermediate points (skip endpoints to keep JSON compact).
                float[] forwardPts = FlattenIntermediatePoints(pts, false);
                float[] reversePts = FlattenIntermediatePoints(pts, true);

                if (rightCount > 0)
                {
                    result.Edges.Add(new GraphEdge
                    {
                        From = u, To = v, DistanceM = dist,
                        RoadClass = roadClass, Flags = 0, SpeedKph = speedKph, TimeSec = timeSec,
                        Points = forwardPts
                    });
                    result.RoadEdgeCount++;
                }
                if (leftCount > 0)
                {
                    result.Edges.Add(new GraphEdge
                    {
                        From = v, To = u, DistanceM = dist,
                        RoadClass = roadClass, Flags = 0, SpeedKph = speedKph, TimeSec = timeSec,
                        Points = reversePts
                    });
                    result.RoadEdgeCount++;
                }
            }

            // 2. Prefab / junction internal directed connectivity from .ppd
            var prefabCache = new Dictionary<ulong, PrefabConnectivity>();
            foreach (var pi in mapper.Prefabs)
            {
                if (!pi.Valid || pi.Hidden || pi.IsSecret || pi.Prefab == null || pi.Nodes == null || pi.Nodes.Count < 2) continue;
                if (!prefabCache.TryGetValue(pi.Prefab.Token, out var conn))
                {
                    conn = ParsePrefabConnectivity(mapper, pi.Prefab);
                    prefabCache[pi.Prefab.Token] = conn;
                }
                if (conn.Source == "navicurve") result.NavCurvePrefabs++;
                else if (conn.Source == "mappoint") result.MapPointPrefabs++;
                else { result.UnconnectedPrefabs++; continue; }

                int nodeCount = pi.Nodes.Count;
                int origin = ((pi.Origin % nodeCount) + nodeCount) % nodeCount;
                foreach (var link in conn.Links)
                {
                    if (link.fromNode < 0 || link.fromNode >= nodeCount || link.toNode < 0 || link.toNode >= nodeCount) continue;
                    if (link.fromNode == link.toNode) continue;
                    // PrefabItem.Nodes[0] corresponds to Prefab.PrefabNodes[Origin].
                    int mappedFrom = (link.fromNode - origin + nodeCount) % nodeCount;
                    int mappedTo = (link.toNode - origin + nodeCount) % nodeCount;
                    int u = EnsureNode(pi.Nodes[mappedFrom]);
                    int v = EnsureNode(pi.Nodes[mappedTo]);
                    if (u < 0 || v < 0 || u == v) continue;
                    float dist = link.lengthM > 0.5f ? link.lengthM
                        : (float)Math.Sqrt(Math.Pow(result.Nodes[v].X - result.Nodes[u].X, 2) + Math.Pow(result.Nodes[v].Z - result.Nodes[u].Z, 2));
                    if (dist < 0.1f) dist = 0.5f;
                    byte speed = 45;
                    result.Edges.Add(new GraphEdge
                    {
                        From = u, To = v, DistanceM = dist,
                        RoadClass = 1, Flags = 4, SpeedKph = speed, TimeSec = dist / (speed / 3.6f),
                        Points = null
                    });
                    result.PrefabEdgeCount++;
                }
            }

            // 3. Build spatial grid of road/prefab nodes for snapping ferry terminals.
            var snapGrid = new Dictionary<long, List<int>>();
            const float cellSize = 150f;
            long CellKey(int cx, int cz) => ((long)cx << 32) ^ (uint)cz;
            for (int i = 0; i < result.Nodes.Count; i++)
            {
                int cx = (int)Math.Floor(result.Nodes[i].X / cellSize);
                int cz = (int)Math.Floor(result.Nodes[i].Z / cellSize);
                long key = CellKey(cx, cz);
                if (!snapGrid.TryGetValue(key, out var list)) { list = new List<int>(); snapGrid[key] = list; }
                list.Add(i);
            }

            int FindNearestGraphNode(float x, float z, float maxDistM)
            {
                int cx = (int)Math.Floor(x / cellSize);
                int cz = (int)Math.Floor(z / cellSize);
                int r = (int)Math.Ceiling(maxDistM / cellSize);
                int best = -1;
                double bestD2 = maxDistM * maxDistM;
                for (int dx = -r; dx <= r; dx++)
                {
                    for (int dz = -r; dz <= r; dz++)
                    {
                        if (!snapGrid.TryGetValue(CellKey(cx + dx, cz + dz), out var list)) continue;
                        foreach (int idx in list)
                        {
                            double ddx = result.Nodes[idx].X - x;
                            double ddz = result.Nodes[idx].Z - z;
                            double d2 = ddx * ddx + ddz * ddz;
                            if (d2 < bestD2) { bestD2 = d2; best = idx; }
                        }
                    }
                }
                return best;
            }

            // 4. Ferry & Train edges
            var portToNode = new Dictionary<ulong, (int nodeIdx, bool isTrain)>();
            foreach (var fi in mapper.FerryConnections)
            {
                if (!fi.Valid || fi.Hidden) continue;
                var n = (fi.Nodes != null && fi.Nodes.Count > 0) ? mapper.GetNodeByUid(fi.Nodes[0]) : null;
                float x = n != null ? n.X : fi.X;
                float z = n != null ? n.Z : fi.Z;
                int snapped = FindNearestGraphNode(x, z, 250f);
                if (snapped < 0 && n != null) snapped = EnsureNode(n.Uid);
                if (snapped >= 0 && !portToNode.ContainsKey(fi.FerryPortId))
                    portToNode[fi.FerryPortId] = (snapped, fi.IsTrain);
            }

            foreach (var fc in mapper.GetAllFerryConnections())
            {
                if (!portToNode.TryGetValue(fc.StartPortToken, out var startPort)) continue;
                if (!portToNode.TryGetValue(fc.EndPortToken, out var endPort)) continue;
                if (startPort.nodeIdx == endPort.nodeIdx) continue;

                bool isTrain = startPort.isTrain || endPort.isTrain;
                byte flags = (byte)(isTrain ? 2 : 1);
                float dist = fc.Distance > 0 ? fc.Distance * 1000f
                    : (float)Math.Sqrt(Math.Pow(result.Nodes[endPort.nodeIdx].X - result.Nodes[startPort.nodeIdx].X, 2)
                                     + Math.Pow(result.Nodes[endPort.nodeIdx].Z - result.Nodes[startPort.nodeIdx].Z, 2));
                float timeSec = fc.TimeMinutes > 0 ? fc.TimeMinutes * 60f : dist / 12f;

                var pts = new List<float>();
                if (fc.Connections != null)
                {
                    foreach (var p in fc.Connections) { pts.Add(p.X); pts.Add(p.Z); }
                }
                float[] fwd = pts.Count >= 2 ? pts.ToArray() : null;
                float[] rev = null;
                if (fwd != null)
                {
                    rev = new float[fwd.Length];
                    for (int i = 0; i < fwd.Length; i += 2)
                    {
                        rev[fwd.Length - 2 - i] = fwd[i];
                        rev[fwd.Length - 1 - i] = fwd[i + 1];
                    }
                }

                result.Edges.Add(new GraphEdge
                {
                    From = startPort.nodeIdx, To = endPort.nodeIdx, DistanceM = dist,
                    RoadClass = 1, Flags = flags, SpeedKph = 40, TimeSec = timeSec, Points = fwd
                });
                result.Edges.Add(new GraphEdge
                {
                    From = endPort.nodeIdx, To = startPort.nodeIdx, DistanceM = dist,
                    RoadClass = 1, Flags = flags, SpeedKph = 40, TimeSec = timeSec, Points = rev
                });
                result.FerryEdgeCount += 2;
            }

            result.LargestComponentRatio = ComputeLargestComponentRatio(result.Nodes.Count, result.Edges);
            return result;
        }

        private static (byte roadClass, byte speedKph) ClassifyRoad(string lookName, float offset, int rightLanes, int leftLanes)
        {
            bool oneWay = rightLanes == 0 || leftLanes == 0;
            int totalLanes = rightLanes + leftLanes;
            if (lookName.Contains("hw") || lookName.Contains("motorway") || lookName.Contains("freeway") ||
                lookName.Contains("highway") || lookName.Contains("autobahn") || lookName.Contains("autostrada") ||
                (offset > 1f && totalLanes >= 4))
            {
                return (2, 82);
            }
            if (totalLanes >= 3 || (oneWay && totalLanes >= 2) || lookName.Contains("road2") || lookName.Contains("city"))
            {
                return (1, 65);
            }
            return (0, 52);
        }

        private static List<PointF> ComputeRoadCurvePoints(TsNode s, TsNode e)
        {
            var pts = new List<PointF>(8);
            double radius = Math.Sqrt(Math.Pow(s.X - e.X, 2) + Math.Pow(s.Z - e.Z, 2));
            double tanSx = Math.Cos(-(Math.PI * 0.5f - s.Rotation)) * radius;
            double tanEx = Math.Cos(-(Math.PI * 0.5f - e.Rotation)) * radius;
            double tanSz = Math.Sin(-(Math.PI * 0.5f - s.Rotation)) * radius;
            double tanEz = Math.Sin(-(Math.PI * 0.5f - e.Rotation)) * radius;
            for (int i = 0; i < 8; i++)
            {
                float t = i / 7f;
                pts.Add(new PointF(
                    (float)TsRoadLook.Hermite(t, s.X, e.X, tanSx, tanEx),
                    (float)TsRoadLook.Hermite(t, s.Z, e.Z, tanSz, tanEz)));
            }
            return pts;
        }

        private static float ComputePolylineLength(List<PointF> pts)
        {
            double len = 0;
            for (int i = 1; i < pts.Count; i++)
                len += Math.Sqrt(Math.Pow(pts[i].X - pts[i - 1].X, 2) + Math.Pow(pts[i].Y - pts[i - 1].Y, 2));
            return (float)len;
        }

        private static float[] FlattenIntermediatePoints(List<PointF> pts, bool reverse)
        {
            // Keep 2..3 intermediate points on curved roads to keep JSON light yet smooth.
            if (pts.Count <= 2) return null;
            int[] indices = { 2, 4, 5 };
            var arr = new float[indices.Length * 2];
            for (int i = 0; i < indices.Length; i++)
            {
                int idx = reverse ? indices[indices.Length - 1 - i] : indices[i];
                arr[i * 2] = pts[idx].X;
                arr[i * 2 + 1] = pts[idx].Y;
            }
            return arr;
        }

        private static PrefabConnectivity ParsePrefabConnectivity(TsMapper mapper, TsPrefab prefab)
        {
            var res = new PrefabConnectivity { Source = "none" };
            var bytes = mapper.ReadGameFile(prefab.FilePath);
            if (bytes != null && bytes.Length >= 0x60)
            {
                try
                {
                    int version = BitConverter.ToInt32(bytes, 0x00);
                    int nodeCount = BitConverter.ToInt32(bytes, 0x04);
                    int navCurveCount = BitConverter.ToInt32(bytes, 0x08);
                    if (version >= 0x15 && nodeCount >= 2 && navCurveCount > 0)
                    {
                        int hdrOff = 0x2C;
                        int naviNodeCount = 0;
                        if (version > 0x15)
                        {
                            naviNodeCount = BitConverter.ToInt32(bytes, 0x2C);
                            hdrOff = 0x30;
                        }
                        int nodeOffset = BitConverter.ToInt32(bytes, hdrOff);
                        int navCurveOffset = BitConverter.ToInt32(bytes, hdrOff + 0x04);

                        // Prefer v0x16+ exact navi_node graph if present and bounds-valid.
                        if (version > 0x15 && naviNodeCount > 0)
                        {
                            int naviNodeOffset = BitConverter.ToInt32(bytes, hdrOff + 0x2C);
                            int remaining = bytes.Length - naviNodeOffset;
                            int naviNodeSize = 0;
                            int maxConns = 0;
                            if (naviNodeOffset > 0 && remaining == naviNodeCount * 188) { naviNodeSize = 188; maxConns = 8; }
                            else if (naviNodeOffset > 0 && remaining == naviNodeCount * 96) { naviNodeSize = 96; maxConns = 4; }
                            else if (naviNodeOffset > 0 && naviNodeOffset + naviNodeCount * 188 <= bytes.Length && remaining >= naviNodeCount * 188) { naviNodeSize = 188; maxConns = 8; }
                            else if (naviNodeOffset > 0 && naviNodeOffset + naviNodeCount * 96 <= bytes.Length) { naviNodeSize = 96; maxConns = 4; }

                            if (naviNodeSize > 0)
                            {
                                var links = ParseNaviNodes(bytes, nodeCount, nodeOffset, navCurveCount, navCurveOffset, naviNodeCount, naviNodeOffset, naviNodeSize, maxConns);
                                if (links.Count > 0)
                                {
                                    res.Source = "navicurve";
                                    res.Links = links;
                                    return res;
                                }
                            }
                        }

                        // Fallback to direct nav_curve adjacency (input/output lines -> next_lines).
                        var curveLinks = ParseCurveAdjacency(bytes, nodeCount, nodeOffset, navCurveCount, navCurveOffset);
                        if (curveLinks.Count > 0)
                        {
                            res.Source = "navicurve";
                            res.Links = curveLinks;
                            return res;
                        }
                    }
                }
                catch { }
            }

            // Fallback ONLY when prefab has no NavCurves connecting nodes: use MapPoints adjacency.
            if (prefab.MapPoints != null && prefab.MapPoints.Count > 0)
            {
                var mpLinks = ExtractMapPointLinks(prefab);
                if (mpLinks.Count > 0)
                {
                    res.Source = "mappoint";
                    res.Links = mpLinks;
                    return res;
                }
            }

            return res;
        }

        private static List<(int, int, float)> ParseNaviNodes(
            byte[] bytes, int nodeCount, int nodeOffset, int navCurveCount, int navCurveOffset,
            int naviNodeCount, int naviNodeOffset, int naviNodeSize, int maxConns)
        {
            const int connSize = 23;
            var nodeTypes = new byte[naviNodeCount];
            var nodeIndices = new ushort[naviNodeCount];
            var adj = new List<(int target, float len)>[naviNodeCount];

            for (int i = 0; i < naviNodeCount; i++)
            {
                int off = naviNodeOffset + i * naviNodeSize;
                nodeTypes[i] = bytes[off];
                nodeIndices[i] = BitConverter.ToUInt16(bytes, off + 1);
                int connCount = Math.Min(maxConns, (int)bytes[off + 3]);
                var list = new List<(int, float)>(connCount);
                for (int c = 0; c < connCount; c++)
                {
                    int coff = off + 4 + c * connSize;
                    ushort target = BitConverter.ToUInt16(bytes, coff);
                    float len = BitConverter.ToSingle(bytes, coff + 2);
                    if (target < naviNodeCount) list.Add((target, len));
                }
                adj[i] = list;
            }

            var best = new Dictionary<(int, int), float>();
            for (int s = 0; s < naviNodeCount; s++)
            {
                if (nodeTypes[s] != 0 || nodeIndices[s] >= nodeCount) continue;
                int startPhys = nodeIndices[s];

                // Dijkstra / BFS over internal navi nodes (small, typically < 64) to reach physical exit nodes.
                var dist = new Dictionary<int, float> { [s] = 0f };
                var pq = new SortedSet<(float d, int id)> { (0f, s) };
                while (pq.Count > 0)
                {
                    var cur = pq.Min; pq.Remove(cur);
                    if (cur.id != s && nodeTypes[cur.id] == 0 && nodeIndices[cur.id] < nodeCount)
                    {
                        int endPhys = nodeIndices[cur.id];
                        if (endPhys != startPhys)
                        {
                            var key = (startPhys, endPhys);
                            if (!best.TryGetValue(key, out float existing) || cur.d < existing)
                                best[key] = cur.d;
                        }
                        continue; // Stop at physical exit node.
                    }
                    foreach (var edge in adj[cur.id])
                    {
                        float nd = cur.d + Math.Max(0f, edge.len);
                        if (!dist.TryGetValue(edge.target, out float prev) || nd < prev)
                        {
                            if (dist.ContainsKey(edge.target)) pq.Remove((prev, edge.target));
                            dist[edge.target] = nd;
                            pq.Add((nd, edge.target));
                        }
                    }
                }
            }

            return best.Select(kv => (kv.Key.Item1, kv.Key.Item2, kv.Value)).ToList();
        }

        private static List<(int, int, float)> ParseCurveAdjacency(
            byte[] bytes, int nodeCount, int nodeOffset, int navCurveCount, int navCurveOffset)
        {
            const int nodeBlockSize = 0x68;
            const int curveBlockSize = 132; // ppd_curve_t
            if (navCurveOffset <= 0 || navCurveOffset + navCurveCount * curveBlockSize > bytes.Length)
                return new List<(int, int, float)>();
            if (nodeOffset <= 0 || nodeOffset + nodeCount * nodeBlockSize > bytes.Length)
                return new List<(int, int, float)>();

            var curveLen = new float[navCurveCount];
            var nextLines = new List<int>[navCurveCount];
            for (int c = 0; c < navCurveCount; c++)
            {
                int off = navCurveOffset + c * curveBlockSize;
                curveLen[c] = BitConverter.ToSingle(bytes, off + 0x48);
                uint countNext = Math.Min(4u, BitConverter.ToUInt32(bytes, off + 0x6C));
                var nexts = new List<int>((int)countNext);
                for (int k = 0; k < countNext; k++)
                {
                    int nl = BitConverter.ToInt32(bytes, off + 0x4C + k * 4);
                    if (nl >= 0 && nl < navCurveCount) nexts.Add(nl);
                }
                nextLines[c] = nexts;
            }

            var curveToExitNode = new Dictionary<int, List<int>>();
            var nodeInputs = new List<int>[nodeCount];
            for (int n = 0; n < nodeCount; n++)
            {
                int noff = nodeOffset + n * nodeBlockSize;
                var ins = new List<int>();
                for (int i = 0; i < 8; i++)
                {
                    int ci = BitConverter.ToInt32(bytes, noff + 0x28 + i * 4);
                    if (ci >= 0 && ci < navCurveCount) ins.Add(ci);
                }
                nodeInputs[n] = ins;
                for (int i = 0; i < 8; i++)
                {
                    int co = BitConverter.ToInt32(bytes, noff + 0x48 + i * 4);
                    if (co >= 0 && co < navCurveCount)
                    {
                        if (!curveToExitNode.TryGetValue(co, out var list)) { list = new List<int>(); curveToExitNode[co] = list; }
                        list.Add(n);
                    }
                }
            }

            var best = new Dictionary<(int, int), float>();
            for (int s = 0; s < nodeCount; s++)
            {
                var visited = new Dictionary<int, float>();
                var pq = new SortedSet<(float d, int c)>();
                foreach (int ci in nodeInputs[s])
                {
                    float d = Math.Max(0.1f, curveLen[ci]);
                    if (!visited.ContainsKey(ci) || d < visited[ci])
                    {
                        visited[ci] = d;
                        pq.Add((d, ci));
                    }
                }
                while (pq.Count > 0)
                {
                    var cur = pq.Min; pq.Remove(cur);
                    if (curveToExitNode.TryGetValue(cur.c, out var exits))
                    {
                        foreach (int ex in exits)
                        {
                            if (ex == s) continue;
                            var key = (s, ex);
                            if (!best.TryGetValue(key, out float prev) || cur.d < prev)
                                best[key] = cur.d;
                        }
                    }
                    foreach (int nxt in nextLines[cur.c])
                    {
                        float nd = cur.d + Math.Max(0.1f, curveLen[nxt]);
                        if (nd > 1000f) continue;
                        if (!visited.TryGetValue(nxt, out float prev) || nd < prev)
                        {
                            if (visited.ContainsKey(nxt)) pq.Remove((prev, nxt));
                            visited[nxt] = nd;
                            pq.Add((nd, nxt));
                        }
                    }
                }
            }

            return best.Select(kv => (kv.Key.Item1, kv.Key.Item2, kv.Value)).ToList();
        }

        private static List<(int, int, float)> ExtractMapPointLinks(TsPrefab prefab)
        {
            var pts = prefab.MapPoints;
            var best = new Dictionary<(int, int), float>();
            for (int i = 0; i < pts.Count; i++)
            {
                int startNode = pts[i].ControlNodeIndex;
                if (startNode < 0) continue;
                var seen = new HashSet<int> { i };
                var q = new Queue<(int mp, float d)>();
                q.Enqueue((i, 0f));
                while (q.Count > 0)
                {
                    var (cur, d) = q.Dequeue();
                    if (pts[cur].Neighbours == null) continue;
                    foreach (int nb in pts[cur].Neighbours)
                    {
                        if (nb < 0 || nb >= pts.Count) continue;
                        float seg = (float)Math.Sqrt(Math.Pow(pts[nb].X - pts[cur].X, 2) + Math.Pow(pts[nb].Z - pts[cur].Z, 2));
                        float nd = d + seg;
                        int endNode = pts[nb].ControlNodeIndex;
                        if (endNode >= 0 && endNode != startNode)
                        {
                            var key = (startNode, endNode);
                            if (!best.TryGetValue(key, out float prev) || nd < prev) best[key] = nd;
                            continue;
                        }
                        if (seen.Add(nb)) q.Enqueue((nb, nd));
                    }
                }
            }
            return best.Select(kv => (kv.Key.Item1, kv.Key.Item2, kv.Value)).ToList();
        }

        private static double ComputeLargestComponentRatio(int nodeCount, List<GraphEdge> edges)
        {
            if (nodeCount == 0) return 0;
            var parent = new int[nodeCount];
            var size = new int[nodeCount];
            for (int i = 0; i < nodeCount; i++) { parent[i] = i; size[i] = 1; }
            int Find(int x)
            {
                while (parent[x] != x) { parent[x] = parent[parent[x]]; x = parent[x]; }
                return x;
            }
            foreach (var e in edges)
            {
                int a = Find(e.From), b = Find(e.To);
                if (a == b) continue;
                if (size[a] < size[b]) { int t = a; a = b; b = t; }
                parent[b] = a;
                size[a] += size[b];
            }
            int max = 0;
            for (int i = 0; i < nodeCount; i++) if (size[i] > max) max = size[i];
            return (double)max / nodeCount;
        }
    }
}
