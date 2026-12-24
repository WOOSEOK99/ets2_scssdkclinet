using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using Newtonsoft.Json;
using Newtonsoft.Json.Serialization;
using SCSSdkClient.Object;

namespace SCSSdkClient.Demo {
    internal sealed class TripJournal : IDisposable {
        private const string InProgress = "active";
        private static readonly JsonSerializerSettings JsonSettings =
            new JsonSerializerSettings { ContractResolver = new CamelCasePropertyNamesContractResolver() };
        private readonly object _gate = new object();
        private readonly JournalDatabase _db;
        private readonly BlockingCollection<SCSTelemetry> _samples = new BlockingCollection<SCSTelemetry>(512);
        private readonly Task _consumer;
        private readonly Action<string> _warn;
        private readonly Dictionary<string, Trip> _open = new Dictionary<string, Trip>();
        private readonly Dictionary<string, Pulse> _latched = new Dictionary<string, Pulse>();
        private readonly Dictionary<string, DateTimeOffset> _missing = new Dictionary<string, DateTimeOffset>();
        private readonly Dictionary<string, DateTimeOffset> _lastSample = new Dictionary<string, DateTimeOffset>();
        private DateTimeOffset _lastWarning;

        public TripJournal(string path, Action<string> warn) {
            _warn = warn;
            Directory.CreateDirectory(Path.GetDirectoryName(path));
            _db = new JournalDatabase(path);
            try {
                _db.Execute(@"CREATE TABLE IF NOT EXISTS trips (
                    id TEXT PRIMARY KEY, game TEXT NOT NULL, status TEXT NOT NULL, observed_at TEXT NOT NULL,
                    finished_at TEXT, payload TEXT NOT NULL)");
                _db.Execute(@"CREATE TABLE IF NOT EXISTS events (
                    id TEXT PRIMARY KEY, trip_id TEXT, game TEXT NOT NULL, observed_at TEXT NOT NULL, payload TEXT NOT NULL)");
                _db.Execute("CREATE TABLE IF NOT EXISTS pulses (key TEXT PRIMARY KEY, payload TEXT NOT NULL)");
                _db.Execute("CREATE INDEX IF NOT EXISTS trip_date ON trips (finished_at, observed_at)");
                _db.Execute("CREATE INDEX IF NOT EXISTS event_trip ON events (trip_id, observed_at)");
                _db.Execute("CREATE INDEX IF NOT EXISTS event_date ON events (observed_at)");
                Reload();
            } catch {
                _db.Dispose();
                throw;
            }
            _consumer = Task.Run(Consume);
        }

        public void Queue(SCSTelemetry sample) {
            try { if (!_samples.IsAddingCompleted && !_samples.TryAdd(sample)) Warn("운송 일지 수신 대기열이 가득 찼습니다."); }
            catch (InvalidOperationException) { }
        }

        private void Consume() {
            foreach (var sample in _samples.GetConsumingEnumerable()) {
                try { Observe(sample, DateTimeOffset.UtcNow); }
                catch (Exception ex) { Warn("운송 일지 기록 오류 · " + ex.Message); }
            }
        }

        private void Warn(string message) {
            lock (_gate) {
                if (DateTimeOffset.UtcNow - _lastWarning < TimeSpan.FromSeconds(15)) return;
                _lastWarning = DateTimeOffset.UtcNow;
            }
            _warn?.Invoke(message);
        }

        private void Reload() {
            _open.Clear();
            foreach (var trip in Read<Trip>("SELECT payload FROM trips WHERE status = 'active' ORDER BY observed_at"))
                _open[trip.Game] = trip;
            _latched.Clear();
            foreach (var pulse in Read<Pulse>("SELECT payload FROM pulses")) _latched[pulse.Key] = pulse;
        }

        internal void Observe(SCSTelemetry data, DateTimeOffset now) {
            if (!data.SdkActive) return;
            string game = data.Game.ToString().ToUpperInvariant();
            if (game != "ETS2" && game != "ATS") return;
            lock (_gate) {
                try { ApplySample(data, game, now); }
                catch { Reload(); throw; }
            }
        }

        private void ApplySample(SCSTelemetry data, string game, DateTimeOffset now) {
            var save = new List<Action>();
            if (_lastSample.TryGetValue(game, out var last) && now - last > TimeSpan.FromSeconds(3)) _missing.Remove(game);
            _lastSample[game] = now;
            var flags = data.SpecialEventsValues;
            var gameplay = data.GamePlay;
            uint gameMinutes = data.CommonValues.GameTime.Value;
            _open.TryGetValue(game, out Trip trip);
            string priorTripId = trip?.Id;

            // The native config may be cleared before the terminal flag resets. Use the
            // booking already in the journal and the native terminal event's start time.
            if (trip != null && (flags.JobDelivered || flags.JobCancelled)) {
                uint start = flags.JobDelivered ? gameplay.JobDelivered.Started.Value : gameplay.JobCancelled.Started.Value;
                if (!trip.GameStartMinutes.HasValue || start == 0 || start == trip.GameStartMinutes) {
                    if (flags.JobDelivered) {
                        var done = gameplay.JobDelivered;
                        trip.DistanceKm = Metric(done.DistanceKm);
                        trip.Revenue = done.Revenue;
                        trip.CargoDamage = Metric(done.CargoDamage);
                        trip.Experience = done.EarnedXp;
                        EndTrip(trip, "delivered", done.Finished.Value, now, save);
                    } else {
                        trip.CancellationCost = Math.Abs((decimal)gameplay.JobCancelled.Penalty);
                        EndTrip(trip, "cancelled", gameplay.JobCancelled.Finished.Value, now, save);
                    }
                    trip = null;
                }
            }

            bool clearlyActive = flags.OnJob && !flags.JobDelivered && !flags.JobCancelled &&
                (!string.IsNullOrWhiteSpace(data.JobValues.CargoValues.Id) || !string.IsNullOrWhiteSpace(data.JobValues.CityDestinationId));
            var dashboard = data.TruckValues.CurrentValues.DashboardValues;
            if (clearlyActive) {
                _missing.Remove(game);
                var job = data.JobValues;
                uint nativeStart = gameplay.JobDelivered.Started.Value;
                string identity = Json(new[] { job.CitySourceId, job.CompanySourceId, job.CityDestinationId, job.CompanyDestinationId,
                    job.CargoValues.Id, job.DeliveryTime.Value.ToString(CultureInfo.InvariantCulture), job.Market.ToString() });
                if (trip != null && (trip.Identity != identity || nativeStart > 0 && trip.GameStartMinutes.HasValue && trip.GameStartMinutes != nativeStart)) {
                    EndTrip(trip, "interrupted", 0, now, save);
                    trip = null;
                }
                if (trip == null) {
                    trip = new Trip {
                        Id = Guid.NewGuid().ToString("N"), Game = game, Identity = identity, ObservedAt = now, Status = InProgress,
                        GameStartMinutes = Minutes(nativeStart), SourceCity = job.CitySource, SourceCompany = job.CompanySource,
                        DestinationCity = job.CityDestination, DestinationCompany = job.CompanyDestination, Market = job.Market.ToString(),
                        Cargo = job.CargoValues.Name, CargoMassKg = Metric(job.CargoValues.Mass),
                        PlannedKm = job.PlannedDistanceKm > 0 ? (uint?)job.PlannedDistanceKm : null, ExpectedIncome = job.Income,
                        CargoDamage = Metric(job.CargoValues.CargoDamage)
                    };
                    _open[game] = trip;
                }
                if (now - trip.UpdatedAt >= TimeSpan.FromSeconds(3)) {
                    trip.UpdatedAt = now;
                    trip.GameStartMinutes = trip.GameStartMinutes ?? Minutes(nativeStart);
                    trip.CargoDamage = Metric(job.CargoValues.CargoDamage);
                    float consumption = dashboard.FuelValue.AverageConsumption;
                    trip.AverageConsumption = consumption > 0 ? Metric(consumption * 100) : null;
                    var odometer = Metric(dashboard.Odometer);
                    string plate = data.TruckValues.ConstantsValues.LicensePlate;
                    if (odometer > 0 && !string.IsNullOrWhiteSpace(plate)) {
                        if (trip.Plate == plate && trip.LastOdometer.HasValue && odometer >= trip.LastOdometer)
                            trip.ObservedOdometerKm = (trip.ObservedOdometerKm ?? 0) + odometer.Value - trip.LastOdometer.Value;
                        trip.LastOdometer = odometer;
                        trip.Plate = plate;
                    }
                    SaveTrip(trip, save);
                }
            } else if (trip != null && !flags.OnJob && !data.Paused && !string.IsNullOrWhiteSpace(data.TruckValues.ConstantsValues.Name)) {
                if (!_missing.TryGetValue(game, out var absent)) _missing[game] = now;
                else if (now - absent >= TimeSpan.FromSeconds(15)) {
                    EndTrip(trip, "interrupted", 0, now, save);
                    trip = null;
                }
            } else {
                _missing.Remove(game);
            }

            string terminalId = trip?.Id ?? priorTripId;
            TrackPulse(game, "fine", flags.Fined, terminalId, now, gameMinutes, Math.Abs((decimal)gameplay.FinedEvent.Amount),
                gameplay.FinedEvent.Offence.ToString(), null, save);
            TrackPulse(game, "toll", flags.Tollgate, terminalId, now, gameMinutes, Math.Abs((decimal)gameplay.TollgateEvent.PayAmount), null, null, save);
            TrackPulse(game, "ferry", flags.Ferry, terminalId, now, gameMinutes, Math.Abs((decimal)gameplay.FerryEvent.PayAmount),
                Route(gameplay.FerryEvent), null, save);
            TrackPulse(game, "train", flags.Train, terminalId, now, gameMinutes, Math.Abs((decimal)gameplay.TrainEvent.PayAmount),
                Route(gameplay.TrainEvent), null, save);
            TrackPulse(game, "refuel", flags.RefuelPayed && gameplay.RefuelEvent.Amount > 0, terminalId, now, gameMinutes, null, null,
                Metric(gameplay.RefuelEvent.Amount), save);
            if (save.Count > 0) _db.Transaction(() => { foreach (var change in save) change(); });
        }

        private void EndTrip(Trip trip, string status, uint finished, DateTimeOffset now, List<Action> changes) {
            trip.Status = status;
            trip.FinishedAt = now;
            trip.GameFinishMinutes = Minutes(finished);
            _missing.Remove(trip.Game);
            _open.Remove(trip.Game);
            SaveTrip(trip, changes);
        }

        private void SaveTrip(Trip trip, List<Action> changes) {
            changes.Add(() => _db.Execute(
                "INSERT OR REPLACE INTO trips (id, game, status, observed_at, finished_at, payload) VALUES (?, ?, ?, ?, ?, ?)",
                trip.Id, trip.Game, trip.Status, Date(trip.ObservedAt), trip.FinishedAt.HasValue ? Date(trip.FinishedAt.Value) : null, Json(trip)));
        }

        private void TrackPulse(string game, string kind, bool active, string tripId, DateTimeOffset now, uint minutes,
                decimal? cost, string details, double? liters, List<Action> changes) {
            string key = game + "/" + kind;
            _latched.TryGetValue(key, out var previous);
            if (!active) {
                if (_latched.Remove(key)) changes.Add(() => _db.Execute("DELETE FROM pulses WHERE key = ?", key));
                return;
            }
            string signature = Json(new object[] { cost, details, liters });
            if (previous != null && previous.Signature == signature) return;
            var pulse = new Pulse { Key = key, Signature = signature };
            _latched[key] = pulse;
            var entry = new TripEvent { Id = Guid.NewGuid().ToString("N"), TripId = tripId, Game = game, Kind = kind,
                ObservedAt = now, GameMinutes = Minutes(minutes), Cost = cost, Details = details, Liters = liters };
            changes.Add(() => {
                _db.Execute("INSERT INTO events (id, trip_id, game, observed_at, payload) VALUES (?, ?, ?, ?, ?)",
                    entry.Id, tripId, game, Date(now), Json(entry));
                _db.Execute("INSERT OR REPLACE INTO pulses (key, payload) VALUES (?, ?)", key, Json(pulse));
            });
        }

        private static string Route(SCSTelemetry.GamePlayEvents.Transport transport) =>
            string.IsNullOrWhiteSpace(transport.SourceName) && string.IsNullOrWhiteSpace(transport.TargetName)
                ? null : $"{transport.SourceName} → {transport.TargetName}";

        public string Summary() {
            lock (_gate) {
                var today = DateTime.Today;
                var monday = today.AddDays(-((int)today.DayOfWeek + 6) % 7);
                var month = new DateTime(today.Year, today.Month, 1);
                var trips = Read<Trip>("SELECT payload FROM trips");
                var events = Read<TripEvent>("SELECT payload FROM events");
                var periods = new Dictionary<string, object>();
                foreach (var period in new[] { ("day", today), ("week", monday), ("month", month), ("all", new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)) }) {
                    var since = new DateTimeOffset(period.Item2);
                    periods[period.Item1] = new[] { "ETS2", "ATS" }.Select(game => {
                        var selected = trips.Where(t => t.Game == game && (t.FinishedAt ?? t.ObservedAt) >= since).ToList();
                        var completed = selected.Where(t => t.Status == "delivered").ToList();
                        var selectedEvents = events.Where(e => e.Game == game && e.ObservedAt >= since).ToList();
                        return new {
                            game, completed = completed.Count, cancelled = selected.Count(t => t.Status == "cancelled"),
                            interrupted = selected.Count(t => t.Status == "interrupted"),
                            distanceKm = Sum(completed.Select(t => t.DistanceKm)),
                            revenue = Sum(completed.Select(t => t.Revenue.HasValue ? (decimal?)t.Revenue.Value : null)),
                            costs = Sum(selectedEvents.Select(e => e.Cost).Concat(selected.Select(t => t.CancellationCost))),
                            fines = Sum(selectedEvents.Where(e => e.Kind == "fine").Select(e => e.Cost)),
                            averageConsumption = completed.Select(t => t.AverageConsumption).Average(),
                            refueledLiters = Sum(selectedEvents.Select(e => e.Liters))
                        };
                    }).ToArray();
                }
                return Json(new {
                    periods,
                    trips = Read<Trip>("SELECT payload FROM trips ORDER BY COALESCE(finished_at, observed_at) DESC LIMIT 100"),
                    events = Read<TripEvent>("SELECT payload FROM events ORDER BY observed_at DESC LIMIT 40")
                });
            }
        }

        public string Detail(string id) {
            lock (_gate) {
                var trip = Read<Trip>("SELECT payload FROM trips WHERE id = ?", id).FirstOrDefault();
                return trip == null ? null : Json(new {
                    trip, events = Read<TripEvent>("SELECT payload FROM events WHERE trip_id = ? ORDER BY observed_at", id)
                });
            }
        }

        public string Export(bool events) {
            lock (_gate) {
                var csv = new StringBuilder();
                if (events) {
                    csv.AppendLine("id,trip_id,game,observed_utc,game_minutes,kind,details,cost,liters");
                    foreach (var e in Read<TripEvent>("SELECT payload FROM events ORDER BY observed_at")) {
                        Csv(csv, e.Id, e.TripId, e.Game, Date(e.ObservedAt), e.GameMinutes, e.Kind, e.Details, e.Cost, e.Liters);
                    }
                } else {
                    csv.AppendLine("id,game,status,observed_start_utc,observed_finish_utc,game_start_minutes,game_finish_minutes,source_city,source_company,destination_city,destination_company,market,cargo,cargo_mass_kg,planned_km,actual_km,observed_odometer_km,expected_income,revenue,cargo_damage_ratio,xp,cancellation_cost,sdk_average_l_per_100km");
                    foreach (var t in Read<Trip>("SELECT payload FROM trips ORDER BY observed_at")) {
                        Csv(csv, t.Id, t.Game, t.Status, Date(t.ObservedAt), t.FinishedAt.HasValue ? Date(t.FinishedAt.Value) : null,
                            t.GameStartMinutes, t.GameFinishMinutes, t.SourceCity, t.SourceCompany, t.DestinationCity, t.DestinationCompany,
                            t.Market, t.Cargo, t.CargoMassKg, t.PlannedKm, t.DistanceKm, t.ObservedOdometerKm, t.ExpectedIncome, t.Revenue,
                            t.CargoDamage, t.Experience, t.CancellationCost, t.AverageConsumption);
                    }
                }
                return csv.ToString();
            }
        }

        private static void Csv(StringBuilder csv, params object[] values) {
            csv.AppendLine(string.Join(",", values.Select(v => {
                string field = Convert.ToString(v, CultureInfo.InvariantCulture) ?? "";
                if (v is string && field.Length > 0) {
                    string trimmed = field.TrimStart();
                    if ((trimmed.Length > 0 && "=+-@".Contains(trimmed[0])) || "\t\r\n".Contains(field[0])) field = "'" + field;
                }
                return "\"" + field.Replace("\"", "\"\"") + "\"";
            })));
        }

        private static double? Sum(IEnumerable<double?> values) {
            var known = values.Where(v => v.HasValue).ToList();
            return known.Count > 0 ? known.Sum() : null;
        }

        private static decimal? Sum(IEnumerable<decimal?> values) {
            var known = values.Where(v => v.HasValue).ToList();
            return known.Count > 0 ? known.Sum() : null;
        }

        private List<T> Read<T>(string sql, params string[] args) =>
            _db.Read(sql, args).Select(row => JsonConvert.DeserializeObject<T>(row)).ToList();

        private static string Json(object value) => JsonConvert.SerializeObject(value, JsonSettings);
        private static string Date(DateTimeOffset value) => value.UtcDateTime.ToString("o", CultureInfo.InvariantCulture);
        private static uint? Minutes(uint value) => value > 0 ? (uint?)value : null;
        private static double? Metric(float value) => float.IsNaN(value) || float.IsInfinity(value) || value < 0 ? (double?)null : value;

        public void Dispose() {
            _samples.CompleteAdding();
            _consumer.GetAwaiter().GetResult();
            lock (_gate) _db.Dispose();
        }

        private sealed class Trip {
            public string Id, Game, Status, Identity, SourceCity, SourceCompany, DestinationCity, DestinationCompany, Market, Cargo, Plate;
            public DateTimeOffset ObservedAt, UpdatedAt;
            public DateTimeOffset? FinishedAt;
            public uint? GameStartMinutes, GameFinishMinutes, PlannedKm;
            public double? CargoMassKg, CargoDamage, DistanceKm, AverageConsumption, LastOdometer, ObservedOdometerKm;
            public ulong? ExpectedIncome;
            public long? Revenue;
            public int? Experience;
            public decimal? CancellationCost;
        }

        private sealed class TripEvent {
            public string Id, TripId, Game, Kind, Details;
            public DateTimeOffset ObservedAt;
            public uint? GameMinutes;
            public decimal? Cost;
            public double? Liters;
        }

        private sealed class Pulse {
            public string Key, Signature;
        }
    }
}
