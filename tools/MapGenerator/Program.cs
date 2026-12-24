using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Newtonsoft.Json;
using TsMap;
using TsMap.Common;
using TsMap.Helpers.Logger;
using TsMap.TsItem;

namespace MapGenerator
{
    internal static class Program
    {
        private static readonly object OutputLock = new object();
        private static volatile bool _cancelled;

        static int Main(string[] args)
        {
            Console.OutputEncoding = Encoding.UTF8;
            Logger.WriteToStdErr = true;
            Logger.SuppressConsole = true;

            string game = null;
            string gameDir = null;
            string outDir = null;
            string gameVersion = "";
            string buildId = "";
            int maxZoom = 6;
            int tileSize = 512;
            bool probeOnly = false;
            bool skipTiles = false;
            string locale = "en_gb";

            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (a == "--probe") { probeOnly = true; continue; }
                if (a == "--skip-tiles") { skipTiles = true; continue; }
                if (a == "--verbose") { Logger.SuppressConsole = false; continue; }
                if (i + 1 >= args.Length) { EmitError($"옵션 값이 누락되었습니다: {a}"); return 2; }
                string v = args[++i];
                switch (a)
                {
                    case "--game": game = v.ToUpperInvariant(); break;
                    case "--game-dir": gameDir = v; break;
                    case "--out": outDir = v; break;
                    case "--game-version": gameVersion = v; break;
                    case "--build-id": buildId = v; break;
                    case "--max-zoom": maxZoom = Math.Max(0, Math.Min(8, int.Parse(v, CultureInfo.InvariantCulture))); break;
                    case "--tile-size": tileSize = Math.Max(256, Math.Min(1024, int.Parse(v, CultureInfo.InvariantCulture))); break;
                    case "--locale": locale = v; break;
                    default: EmitError($"알 수 없는 옵션: {a}"); return 2;
                }
            }

            if (string.IsNullOrWhiteSpace(gameDir) || !Directory.Exists(gameDir))
            {
                EmitError("유효한 게임 설치 폴더(--game-dir)를 지정하세요.");
                return 2;
            }
            if (!probeOnly && string.IsNullOrWhiteSpace(outDir))
            {
                EmitError("출력 폴더(--out)를 지정하세요.");
                return 2;
            }

            Console.CancelKeyPress += (s, e) => { e.Cancel = true; _cancelled = true; };

            try
            {
                EmitProgress("parsing", 5, "게임 아카이브(.scs) 및 정의 파일 로드 중...");
                var mapper = new TsMapper(gameDir, new List<Mod>());
                mapper.Parse();
                if (_cancelled) return 130;

                if (string.IsNullOrEmpty(game)) game = mapper.IsEts2 ? "ETS2" : "ATS";

                // Pick English or requested locale as primary display name.
                var locales = mapper.Localization.GetLocales();
                if (locales.Contains(locale)) mapper.Localization.ChangeLocalization(locale);
                else if (locales.Contains("en_gb")) mapper.Localization.ChangeLocalization("en_gb");
                else if (locales.Contains("en_us")) mapper.Localization.ChangeLocalization("en_us");

                var dlcs = Directory.EnumerateFiles(gameDir, "dlc_*.scs")
                    .Select(Path.GetFileName)
                    .OrderBy(n => n, StringComparer.OrdinalIgnoreCase)
                    .ToList();

                EmitProgress("extracting", 20, "도시, 회사, 시설 POI 및 도로 그래프 추출 중...");

                var cities = ExtractCities(mapper);
                var (companies, facilities) = ExtractPois(mapper, cities);
                var graphResult = RoadGraphExtractor.Extract(mapper);

                if (probeOnly)
                {
                    var probe = new
                    {
                        type = "probe",
                        game,
                        isEts2 = mapper.IsEts2,
                        minSectorVersion = mapper.MinSectorVersion == int.MaxValue ? 0 : mapper.MinSectorVersion,
                        maxSectorVersion = mapper.MaxSectorVersion,
                        bounds = new { minX = mapper.minX, maxX = mapper.maxX, minZ = mapper.minZ, maxZ = mapper.maxZ },
                        counts = new
                        {
                            nodes = mapper.Nodes.Count,
                            roads = mapper.Roads.Count,
                            prefabs = mapper.Prefabs.Count,
                            cities = cities.Count,
                            companies = companies.Count,
                            facilities = facilities.Count,
                            ferryItems = mapper.FerryConnections.Count,
                            ferryDefinitions = mapper.GetAllFerryConnections().Count,
                            overlays = mapper.GetOverlayInfos().Count,
                            dlcs = dlcs.Count,
                            graphNodes = graphResult.NodeCount,
                            graphEdges = graphResult.EdgeCount,
                            graphRoadEdges = graphResult.RoadEdgeCount,
                            graphPrefabEdges = graphResult.PrefabEdgeCount,
                            graphFerryEdges = graphResult.FerryEdgeCount,
                            largestComponentRatio = Math.Round(graphResult.LargestComponentRatio, 4),
                            navCurvePrefabs = graphResult.NavCurvePrefabs,
                            mapPointPrefabs = graphResult.MapPointPrefabs,
                            unconnectedPrefabs = graphResult.UnconnectedPrefabs
                        },
                        facilityBreakdown = facilities.GroupBy(f => f.kind).ToDictionary(g => g.Key, g => g.Count())
                    };
                    EmitRaw(JsonConvert.SerializeObject(probe, Formatting.Indented));
                    return 0;
                }

                Directory.CreateDirectory(outDir);

                // Compute square world bounds matching TsMap tile projection.
                float spanX = Math.Max(1f, mapper.maxX - mapper.minX);
                float spanZ = Math.Max(1f, mapper.maxZ - mapper.minZ);
                float padding = Math.Max(spanX, spanZ) * 0.03f;
                float worldSpan = Math.Max(spanX, spanZ) + padding * 2f;
                float centerX = (mapper.minX + mapper.maxX) / 2f;
                float centerZ = (mapper.minZ + mapper.maxZ) / 2f;
                float x1 = centerX - worldSpan / 2f;
                float x2 = centerX + worldSpan / 2f;
                float y1 = centerZ - worldSpan / 2f;
                float y2 = centerZ + worldSpan / 2f;

                int pixelSize = tileSize * (1 << maxZoom);

                // Write cities.json
                var citiesDoc = new
                {
                    source = "generated",
                    game,
                    count = cities.Count,
                    cities
                };
                File.WriteAllText(Path.Combine(outDir, "cities.json"), JsonConvert.SerializeObject(citiesDoc), new UTF8Encoding(false));

                // Write pois.json
                var poisDoc = new
                {
                    source = "generated",
                    game,
                    companies,
                    facilities
                };
                File.WriteAllText(Path.Combine(outDir, "pois.json"), JsonConvert.SerializeObject(poisDoc), new UTF8Encoding(false));

                // Write road-graph.json (only if real graph has nodes and edges)
                bool hasRoadGraph = graphResult.NodeCount > 0 && graphResult.EdgeCount > 0;
                if (hasRoadGraph)
                {
                    EmitProgress("extracting", 30, $"도로 그래프 저장 중 ({graphResult.NodeCount:N0} 노드, {graphResult.EdgeCount:N0} 연결)...");
                    graphResult.WriteJson(Path.Combine(outDir, "road-graph.json"), game, gameVersion);
                }

                int totalTiles = 0;
                int generatedTiles = 0;
                if (!skipTiles)
                {
                    for (int z = 0; z <= maxZoom; z++)
                    {
                        int n = 1 << z;
                        totalTiles += n * n;
                    }

                    EmitProgress("tiles", 35, $"지도 타일 렌더링 준비 중 (총 {totalTiles:N0}장, zoom 0~{maxZoom})...", 0, totalTiles);
                    var palette = CreateDarkPalette();
                    var renderFlags = RenderFlags.Prefabs | RenderFlags.Roads | RenderFlags.MapAreas |
                                      RenderFlags.MapOverlays | RenderFlags.FerryConnections | RenderFlags.CityNames;

                    // Pre-warm geometry caches on a single thread because TsMapRenderer lazily populates road points & prefab looks.
                    using (var warmBmp = new Bitmap(256, 256))
                    using (var warmG = Graphics.FromImage(warmBmp))
                    {
                        var warmRenderer = new TsMapRenderer(mapper);
                        float warmScale = 256f / worldSpan;
                        warmRenderer.Render(warmG, new Rectangle(0, 0, 256, 256), warmScale, new PointF(x1, y1), palette, renderFlags);
                    }

                    var tilesRoot = Path.Combine(outDir, "tiles");
                    var renderer = new TsMapRenderer(mapper);
                    int lastReportedPercent = 35;

                    for (int z = 0; z <= maxZoom; z++)
                    {
                        if (_cancelled) return 130;
                        int gridCount = 1 << z;
                        float tileWorldSpan = worldSpan / gridCount;
                        float scale = tileSize / tileWorldSpan;
                        string zoomDir = Path.Combine(tilesRoot, z.ToString(CultureInfo.InvariantCulture));
                        Directory.CreateDirectory(zoomDir);

                        for (int tx = 0; tx < gridCount; tx++)
                        {
                            string xDir = Path.Combine(zoomDir, tx.ToString(CultureInfo.InvariantCulture));
                            Directory.CreateDirectory(xDir);
                            float startX = x1 + tx * tileWorldSpan;
                            for (int ty = 0; ty < gridCount; ty++)
                            {
                                if (_cancelled) return 130;
                                float startZ = y1 + ty * tileWorldSpan;
                                using (var bmp = new Bitmap(tileSize, tileSize, PixelFormat.Format32bppArgb))
                                using (var g = Graphics.FromImage(bmp))
                                {
                                    renderer.Render(g, new Rectangle(0, 0, tileSize, tileSize), scale, new PointF(startX, startZ), palette, renderFlags);
                                    string tilePath = Path.Combine(xDir, ty.ToString(CultureInfo.InvariantCulture) + ".png");
                                    bmp.Save(tilePath, ImageFormat.Png);
                                }
                                generatedTiles++;
                                int pct = 35 + (int)(generatedTiles * 60.0 / Math.Max(1, totalTiles));
                                if (pct != lastReportedPercent || generatedTiles == totalTiles)
                                {
                                    lastReportedPercent = pct;
                                    EmitProgress("tiles", pct, $"지도 타일 생성 중 ({generatedTiles:N0}/{totalTiles:N0})", generatedTiles, totalTiles);
                                }
                            }
                        }
                    }
                }

                if (_cancelled) return 130;

                EmitProgress("finalizing", 97, "지도 메타데이터 저장 중...");
                var metadata = new
                {
                    schemaVersion = 2,
                    source = "generated",
                    game,
                    gameVersion = string.IsNullOrEmpty(gameVersion) ? "unknown" : gameVersion,
                    buildId,
                    generatedAtUtc = DateTime.UtcNow.ToString("o"),
                    generator = "MapGenerator (TsMap MIT)",
                    dlcs,
                    sectorVersion = new
                    {
                        min = mapper.MinSectorVersion == int.MaxValue ? 0 : mapper.MinSectorVersion,
                        max = mapper.MaxSectorVersion
                    },
                    bounds = new
                    {
                        minX = mapper.minX,
                        maxX = mapper.maxX,
                        minZ = mapper.minZ,
                        maxZ = mapper.maxZ,
                        x1,
                        x2,
                        y1,
                        y2
                    },
                    tiles = new
                    {
                        tileSize,
                        minZoom = 0,
                        maxZoom,
                        width = pixelSize,
                        height = pixelSize,
                        format = "{z}/{x}/{y}.png",
                        sample = "0/0/0.png",
                        projection = "linear"
                    },
                    stats = new
                    {
                        cities = cities.Count,
                        companies = companies.Count,
                        pois = facilities.Count,
                        roadNodes = graphResult.NodeCount,
                        roadEdges = graphResult.EdgeCount,
                        ferryEdges = graphResult.FerryEdgeCount,
                        largestComponentRatio = Math.Round(graphResult.LargestComponentRatio, 4),
                        tilesCount = generatedTiles
                    },
                    hasRoadGraph
                };
                File.WriteAllText(Path.Combine(outDir, "metadata.json"), JsonConvert.SerializeObject(metadata, Formatting.Indented), new UTF8Encoding(false));

                EmitProgress("done", 100, "지도 생성 완료", generatedTiles, totalTiles);
                return 0;
            }
            catch (Exception ex)
            {
                EmitError(ex.Message);
                Console.Error.WriteLine(ex);
                return 1;
            }
        }

        private static MapPalette CreateDarkPalette()
        {
            return new MapPalette
            {
                Background = new SolidBrush(Color.FromArgb(21, 24, 30)),
                Road = new SolidBrush(Color.FromArgb(148, 163, 184)),
                FerryLines = new SolidBrush(Color.FromArgb(45, 212, 191)),
                PrefabRoad = new SolidBrush(Color.FromArgb(168, 179, 196)),
                PrefabLight = new SolidBrush(Color.FromArgb(46, 54, 68)),
                PrefabDark = new SolidBrush(Color.FromArgb(33, 39, 49)),
                PrefabGreen = new SolidBrush(Color.FromArgb(38, 66, 56)),
                CityName = new SolidBrush(Color.FromArgb(241, 245, 249)),
                Error = new SolidBrush(Color.FromArgb(248, 113, 113))
            };
        }

        private static List<CityRecord> ExtractCities(TsMapper mapper)
        {
            var result = new List<CityRecord>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var cityItem in mapper.Cities)
            {
                if (cityItem.Hidden || cityItem.City == null) continue;
                var id = cityItem.City.Name ?? "";
                if (string.IsNullOrEmpty(id) || !seen.Add(id)) continue;
                var node = mapper.GetNodeByUid(cityItem.NodeUid);
                float x = node != null ? node.X : cityItem.X;
                float z = node != null ? node.Z : cityItem.Z;
                var country = mapper.GetCountryByTokenName(cityItem.City.Country);
                string countryName = country != null
                    ? (mapper.Localization.GetLocaleValue(country.LocalizationToken) ?? country.Name)
                    : (cityItem.City.Country ?? "");
                string localized = mapper.Localization.GetLocaleValue(cityItem.City.LocalizationToken) ?? cityItem.City.Name;
                result.Add(new CityRecord
                {
                    id = id,
                    name = localized,
                    realName = localized,
                    countryId = cityItem.City.Country ?? "",
                    country = countryName,
                    x = (float)Math.Round(x, 2),
                    z = (float)Math.Round(z, 2)
                });
            }
            return result.OrderBy(c => c.name, StringComparer.OrdinalIgnoreCase).ToList();
        }

        private static Dictionary<string, string> LoadCompanyDisplayNames(TsMapper mapper)
        {
            var names = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            try
            {
                var files = mapper.ListGameFiles("def/company", ".sui", ".sii");
                foreach (var path in files)
                {
                    var bytes = mapper.ReadGameFile(path);
                    if (bytes == null) continue;
                    string text = Encoding.UTF8.GetString(bytes);
                    var idMatch = Regex.Match(text, @"company_permanent\s*:\s*company\.permanent\.([a-zA-Z0-9_]+)");
                    var nameMatch = Regex.Match(text, @"name\s*:\s*""([^""]+)""");
                    if (idMatch.Success && nameMatch.Success)
                    {
                        names[idMatch.Groups[1].Value] = nameMatch.Groups[1].Value;
                    }
                }
            }
            catch { }
            return names;
        }

        private static (List<CompanyRecord>, List<FacilityRecord>) ExtractPois(TsMapper mapper, List<CityRecord> cities)
        {
            var companyNames = LoadCompanyDisplayNames(mapper);
            var prefabByUid = new Dictionary<ulong, TsPrefabItem>();
            foreach (var p in mapper.Prefabs)
            {
                if (!prefabByUid.ContainsKey(p.Uid)) prefabByUid[p.Uid] = p;
            }

            var companies = new List<CompanyRecord>();
            var facilities = new List<FacilityRecord>();
            var seenFacilities = new HashSet<string>(StringComparer.Ordinal);

            CityRecord NearestCity(float x, float z)
            {
                CityRecord best = null;
                double bestD2 = double.MaxValue;
                foreach (var c in cities)
                {
                    double dx = c.x - x;
                    double dz = c.z - z;
                    double d2 = dx * dx + dz * dz;
                    if (d2 < bestD2) { bestD2 = d2; best = c; }
                }
                return best;
            }

            void AddFacility(string kind, string name, float x, float z, string extra = "")
            {
                // Deduplicate identical facility kinds within ~25m.
                int bx = (int)Math.Round(x / 25f);
                int bz = (int)Math.Round(z / 25f);
                string key = $"{kind}:{bx}:{bz}";
                if (!seenFacilities.Add(key)) return;
                var city = NearestCity(x, z);
                facilities.Add(new FacilityRecord
                {
                    kind = kind,
                    name = name,
                    cityId = city?.id ?? "",
                    city = city?.name ?? "",
                    country = city?.country ?? "",
                    extra = extra,
                    x = (float)Math.Round(x, 2),
                    z = (float)Math.Round(z, 2)
                });
            }

            foreach (var item in mapper.GetMapItems())
            {
                if (item is TsCompanyItem comp && !comp.Hidden)
                {
                    string token = ScsToken.TokenToString(comp.CompanyNameToken);
                    if (string.IsNullOrEmpty(token)) continue;
                    string display = companyNames.TryGetValue(token, out var nm) ? nm : token;
                    float x = comp.X, z = comp.Z;
                    if (prefabByUid.TryGetValue(comp.PrefabUid, out var prefab) && prefab.Prefab?.PrefabNodes != null && prefab.Nodes.Count > 0)
                    {
                        var originNode = mapper.GetNodeByUid(prefab.Nodes[0]);
                        var cp = prefab.Prefab.SpawnPoints?.FirstOrDefault(sp => sp.Type == TsSpawnPointType.CompanyPos);
                        if (originNode != null && cp != null && prefab.Origin < prefab.Prefab.PrefabNodes.Count)
                        {
                            var mp = prefab.Prefab.PrefabNodes[prefab.Origin];
                            double rot = originNode.Rotation - Math.PI - Math.Atan2(mp.RotZ, mp.RotX) + Math.PI / 2;
                            double sx = originNode.X - mp.X + cp.X;
                            double sz = originNode.Z - mp.Z + cp.Z;
                            double dx = sx - originNode.X;
                            double dz = sz - originNode.Z;
                            x = (float)(Math.Cos(rot) * dx - Math.Sin(rot) * dz + originNode.X);
                            z = (float)(Math.Sin(rot) * dx + Math.Cos(rot) * dz + originNode.Z);
                        }
                    }
                    else if (comp.Nodes != null && comp.Nodes.Count > 0)
                    {
                        var node = mapper.GetNodeByUid(comp.Nodes[0]);
                        if (node != null) { x = node.X; z = node.Z; }
                    }
                    var city = NearestCity(x, z);
                    companies.Add(new CompanyRecord
                    {
                        id = token,
                        name = display,
                        cityId = city?.id ?? "",
                        city = city?.name ?? "",
                        country = city?.country ?? "",
                        x = (float)Math.Round(x, 2),
                        z = (float)Math.Round(z, 2)
                    });
                }
                else if (item is TsFerryItem ferry && !ferry.Hidden)
                {
                    var node = ferry.Nodes != null && ferry.Nodes.Count > 0 ? mapper.GetNodeByUid(ferry.Nodes[0]) : null;
                    float x = node != null ? node.X : ferry.X;
                    float z = node != null ? node.Z : ferry.Z;
                    string portId = ScsToken.TokenToString(ferry.FerryPortId);
                    AddFacility(ferry.IsTrain ? "train" : "ferry",
                        (ferry.IsTrain ? "열차 터미널" : "페리 터미널") + (string.IsNullOrEmpty(portId) ? "" : $" ({portId})"),
                        x, z, portId);
                }
            }

            foreach (var ov in mapper.GetOverlayInfos())
            {
                switch (ov.Name)
                {
                    case "gas_ico": AddFacility("fuel", "주유소", ov.X, ov.Z); break;
                    case "service_ico": AddFacility("service", "정비소", ov.X, ov.Z); break;
                    case "garage_large_ico": AddFacility("garage", "차고", ov.X, ov.Z); break;
                    case "parking_ico": AddFacility("rest", "휴게소 / 주차", ov.X, ov.Z); break;
                    case "dealer_ico": AddFacility("dealer", "트럭 딜러", ov.X, ov.Z); break;
                    case "recruitment_ico": AddFacility("recruitment", "인력사무소", ov.X, ov.Z); break;
                }
            }

            return (companies, facilities);
        }

        private static void EmitProgress(string stage, int percent, string message, int currentTile = 0, int totalTiles = 0)
        {
            EmitRaw(JsonConvert.SerializeObject(new
            {
                type = "progress",
                stage,
                percent = Math.Max(0, Math.Min(100, percent)),
                message,
                currentTile,
                totalTiles
            }));
        }

        private static void EmitError(string message)
        {
            EmitRaw(JsonConvert.SerializeObject(new { type = "error", message }));
        }

        private static void EmitRaw(string line)
        {
            lock (OutputLock)
            {
                Console.Out.WriteLine(line);
                Console.Out.Flush();
            }
        }

        private sealed class CityRecord
        {
            public string id { get; set; }
            public string name { get; set; }
            public string realName { get; set; }
            public string countryId { get; set; }
            public string country { get; set; }
            public float x { get; set; }
            public float z { get; set; }
        }

        private sealed class CompanyRecord
        {
            public string id { get; set; }
            public string name { get; set; }
            public string cityId { get; set; }
            public string city { get; set; }
            public string country { get; set; }
            public float x { get; set; }
            public float z { get; set; }
        }

        private sealed class FacilityRecord
        {
            public string kind { get; set; }
            public string name { get; set; }
            public string cityId { get; set; }
            public string city { get; set; }
            public string country { get; set; }
            public string extra { get; set; }
            public float x { get; set; }
            public float z { get; set; }
        }
    }
}
