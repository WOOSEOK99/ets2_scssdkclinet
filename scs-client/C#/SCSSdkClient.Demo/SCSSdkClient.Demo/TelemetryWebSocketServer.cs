using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using SCSSdkClient.Object;

namespace SCSSdkClient.Demo {

    /// <summary>
    /// WebSocket 서버 - ETS2/ATS 텔레메트리 데이터를 연결된 모든 HTML 클라이언트에 실시간으로 브로드캐스트합니다.
    /// 기본 주소: ws://localhost:25555/
    /// </summary>
    public class TelemetryWebSocketServer {

        private readonly List<HttpListener> _listeners = new List<HttpListener>();
        private readonly List<Connection> _clients = new List<Connection>();
        private readonly object _clientsLock = new object();
        private readonly List<UnicastIPAddressInformation> _lan = new List<UnicastIPAddressInformation>();
        private readonly List<string> _accessWarnings = new List<string>();
        private readonly List<string> _urls = new List<string>();
        private readonly string _overlayRoot;
        private readonly string _instanceId = Guid.NewGuid().ToString("N");
        private string Loopback => $"http://127.0.0.1:{Port}/";
        private string Localhost => $"http://localhost:{Port}/";
        private byte[] _latest;
        private volatile bool _isRunning;

        public event Action<int> ClientConnected;
        public event Action<int> ClientDisconnected;
        public int Port { get; }
        public int ClientCount { get { lock (_clientsLock) return _clients.Count; } }
        public IReadOnlyList<string> Urls => _urls;
        public IReadOnlyList<string> AccessWarnings => _accessWarnings;
        internal TripJournal Journal { get; set; }
        internal MapManager Maps { get; set; }
        internal RoadRouter Router { get; set; }
        internal NavDiagnosticLogger NavLogger { get; set; }
        internal DashboardSettings Settings { get; set; }

        public TelemetryWebSocketServer(int port = 25555, string overlayRoot = null) {
            Port = port;
            _overlayRoot = Path.GetFullPath(overlayRoot ?? Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "overlay"));
        }

        public void Start(bool allowLan = false) {
            if (_isRunning) throw new InvalidOperationException("Server is already running.");
            StartListener(Loopback, Localhost);
            _urls.Add(Loopback);
            if (allowLan) {
                foreach (var info in NetworkInterface.GetAllNetworkInterfaces()
                    .Where(adapter => adapter.OperationalStatus == OperationalStatus.Up)
                    .SelectMany(adapter => adapter.GetIPProperties().UnicastAddresses)
                    .Where(info => IsPrivateIpv4(info.Address) && info.IPv4Mask != null)
                    .GroupBy(info => info.Address).Select(group => group.First())) {
                    var url = $"http://{info.Address}:{Port}/";
                    try {
                        StartListener(url);
                        _lan.Add(info);
                        _urls.Add(url);
                    } catch (HttpListenerException ex) {
                        _accessWarnings.Add(ex.NativeErrorCode == 5
                            ? $"{url} · 권한이 없습니다. 관리자에게 이 사설 IP의 URL 예약을 요청하세요."
                            : $"{url} · 등록 실패 ({ex.NativeErrorCode}). 다른 서버의 사용 여부를 확인하세요.");
                    }
                }
                if (_lan.Count == 0 && _accessWarnings.Count == 0) _accessWarnings.Add("사용 가능한 사설 IPv4 LAN 주소가 없습니다.");
            }
            _isRunning = true;
            foreach (var listener in _listeners) _ = Task.Run(() => AcceptLoop(listener));
        }

        internal void VerifyDashboard() {
            foreach (string url in new[] { Loopback, Localhost }) {
                var request = (HttpWebRequest)WebRequest.Create(url);
                request.Proxy = null;
                request.AllowAutoRedirect = false;
                request.Timeout = request.ReadWriteTimeout = 4000;
                using (var response = (HttpWebResponse)request.GetResponse()) {
                    if (response.StatusCode != HttpStatusCode.OK ||
                        response.Headers["X-ETS2-Instance"] != _instanceId ||
                        !response.ContentType.StartsWith("text/html", StringComparison.OrdinalIgnoreCase) ||
                        response.GetResponseStream().ReadByte() == -1)
                        throw new InvalidOperationException($"{url}에서 대시보드 응답을 확인할 수 없습니다. 다른 서버와 overlay 폴더를 확인하세요.");
                }
            }
        }

        private void StartListener(params string[] prefixes) {
            var listener = new HttpListener();
            try {
                foreach (string prefix in prefixes) listener.Prefixes.Add(prefix);
                listener.Start();
                _listeners.Add(listener);
            } catch {
                listener.Close();
                throw;
            }
        }

        public void Stop() {
            _isRunning = false;
            foreach (var listener in _listeners) listener.Close();
            _listeners.Clear();
            lock (_clientsLock) {
                foreach (var client in _clients) client.Socket.Abort();
                _clients.Clear();
                _latest = null;
            }
        }

        public void Broadcast(SCSTelemetry data) => Publish(BuildPayload(data));

        public void BroadcastStatus(string runningGame) => Publish(new {
            system = new { game = runningGame, gameRunning = runningGame != null, sdkActive = false, gamePaused = false }
        });

        private void Publish(object payload) {
            byte[] bytes = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(payload));
            lock (_clientsLock) {
                if (!_isRunning) return;
                _latest = bytes;
                foreach (var client in _clients) client.Enqueue(bytes);
            }
        }

        private static object BuildPayload(SCSTelemetry d) {
            var truck = d.TruckValues;
            var job   = d.JobValues;
            var nav   = d.NavigationValues;
            var ctrl  = d.ControlValues;

            return new {

                // ── 1. 시스템 상태 ──────────────────────────────────────────
                // 게임과 SDK의 연결 상태입니다. HTML 로딩 후 가장 먼저 확인하세요.
                system = new {
                    gameRunning = true,
                    sdkActive  = d.SdkActive,          // bool  - SDK 플러그인이 게임에 로드되어 정상 동작 중인지
                    gamePaused = d.Paused,              // bool  - 게임이 일시정지 상태인지
                    game       = d.Game.ToString().ToUpperInvariant(),
                    dllVersion = d.DllVersion,          // uint  - 플러그인 DLL 버전
                    timestamp  = d.Timestamp,           // ulong - 텔레메트리 타임스탬프(ms). 이 값이 바뀔 때만 나머지 데이터가 갱신됩니다.
                },

                clock = new {
                    minutes = d.CommonValues.GameTime.Value,
                    restMinutes = d.CommonValues.NextRestStop.Value,
                    localScale = d.CommonValues.Scale,
                },

                // ── 2. 트럭 기본 상태 ──────────────────────────────────────
                // 운전 중 가장 자주 사용하는 핵심 값들입니다.
                truck = new {

                    // 2-1. 전원 상태
                    electricEnabled = truck.CurrentValues.ElectricEnabled,  // bool - 전기(배터리) 켜짐 여부
                    engineEnabled   = truck.CurrentValues.EngineEnabled,    // bool - 엔진 켜짐 여부

                    // 2-2. 속도 & 기어
                    // speed.kph  를 주로 사용하면 됩니다.
                    speed = new {
                        ms  = truck.CurrentValues.DashboardValues.Speed.Value,  // float - 속도 (m/s)
                        kph = truck.CurrentValues.DashboardValues.Speed.Kph,    // float - 속도 (km/h) ★ 주로 사용
                        mph = truck.CurrentValues.DashboardValues.Speed.Mph,    // float - 속도 (mph)
                    },
                    // gear: 양수=전진, 0=중립(N), 음수=후진(R)
                    // 예) 1=1단, -1=후진1단, 0=N
                    gear = new {
                        selected  = truck.CurrentValues.MotorValues.GearValues.Selected,        // int  - 실제 엔진 기어
                        displayed = truck.CurrentValues.DashboardValues.GearDashboards,         // int  - 계기판에 표시되는 기어
                    },
                    rpm = truck.CurrentValues.DashboardValues.RPM,  // float - 엔진 RPM

                    // 2-3. 연료
                    fuel = new {
                        amount          = truck.CurrentValues.DashboardValues.FuelValue.Amount,              // float - 현재 연료량 (리터)
                        capacity        = truck.ConstantsValues.CapacityValues.Fuel,                         // float - 최대 연료 용량 (리터)
                        avgConsumption  = truck.CurrentValues.DashboardValues.FuelValue.AverageConsumption,  // float - 평균 연비 (L/km)
                        range           = truck.CurrentValues.DashboardValues.FuelValue.Range,               // float - 현재 연료로 갈 수 있는 예상 거리 (km)
                        warning         = truck.CurrentValues.DashboardValues.WarningValues.FuelW,           // bool  - 연료 부족 경고
                    },

                    // 2-4. AdBlue (요소수)
                    adblue = new {
                        amount  = truck.CurrentValues.DashboardValues.AdBlue,                    // float - 현재 요소수량 (리터)
                        capacity = truck.ConstantsValues.CapacityValues.AdBlue,                  // float - 최대 요소수 용량 (리터)
                        warning = truck.CurrentValues.DashboardValues.WarningValues.AdBlue,      // bool  - 요소수 부족 경고
                    },

                    // 2-5. 브레이크
                    brake = new {
                        parkingBrake  = truck.CurrentValues.MotorValues.BrakeValues.ParkingBrake,   // bool  - 주차 브레이크 작동 여부
                        motorBrake    = truck.CurrentValues.MotorValues.BrakeValues.MotorBrake,     // bool  - 엔진 브레이크 작동 여부
                        retarderLevel = truck.CurrentValues.MotorValues.BrakeValues.RetarderLevel,  // uint  - 리타더 레벨 (0=꺼짐, 최대값은 트럭 설정에 따라 다름)
                        airPressure   = truck.CurrentValues.MotorValues.BrakeValues.AirPressure,    // float - 브레이크 에어 탱크 압력 (psi)
                        airPressureWarning          = truck.CurrentValues.DashboardValues.WarningValues.AirPressure,          // bool - 에어 압력 경고
                        airPressureEmergencyWarning = truck.CurrentValues.DashboardValues.WarningValues.AirPressureEmergency, // bool - 에어 압력 긴급 경고 (비상 제동 발생)
                        brakeTemperature = truck.CurrentValues.MotorValues.BrakeValues.Temperature, // float - 브레이크 온도 (°C)
                    },

                    // 2-6. 크루즈 컨트롤
                    cruiseControl = new {
                        active = truck.CurrentValues.DashboardValues.CruiseControl,                    // bool  - 크루즈 컨트롤 활성 여부
                        speedKph = truck.CurrentValues.DashboardValues.CruiseControlSpeed.Kph,         // float - 설정된 크루즈 속도 (km/h). 비활성시 0
                    },

                    // 2-7. 라이트
                    lights = new {
                        parking        = truck.CurrentValues.LightsValues.Parking,           // bool - 주차등 (미등)
                        beamLow        = truck.CurrentValues.LightsValues.BeamLow,           // bool - 하향등 (기본 전조등)
                        beamHigh       = truck.CurrentValues.LightsValues.BeamHigh,          // bool - 상향등
                        beacon         = truck.CurrentValues.LightsValues.Beacon,            // bool - 경광등 (비콘)
                        brakeLights    = truck.CurrentValues.LightsValues.Brake,             // bool - 브레이크등
                        reverseLights  = truck.CurrentValues.LightsValues.Reverse,           // bool - 후진등
                        // blinker: Active=방향지시등 스위치 ON 상태, On=현재 전구가 켜진 상태(깜빡임 주기)
                        blinkerLeft    = new { active = truck.CurrentValues.LightsValues.BlinkerLeftActive,  on = truck.CurrentValues.LightsValues.BlinkerLeftOn  }, // 좌 방향지시등
                        blinkerRight   = new { active = truck.CurrentValues.LightsValues.BlinkerRightActive, on = truck.CurrentValues.LightsValues.BlinkerRightOn }, // 우 방향지시등
                        hazard         = truck.CurrentValues.LightsValues.HazardWarningLights, // bool - 비상등 (양쪽 깜빡이)
                        auxFront       = truck.CurrentValues.LightsValues.AuxFront.ToString(), // string - 보조 전방 라이트 레벨 ("None"/"Low"/"High")
                        auxRoof        = truck.CurrentValues.LightsValues.AuxRoof.ToString(),  // string - 루프 라이트 레벨
                    },

                    // 2-8. 계기판 경고등
                    warnings = new {
                        oilPressure      = truck.CurrentValues.DashboardValues.WarningValues.OilPressure,      // bool - 오일 압력 경고
                        waterTemperature = truck.CurrentValues.DashboardValues.WarningValues.WaterTemperature, // bool - 수온 경고
                        batteryVoltage   = truck.CurrentValues.DashboardValues.WarningValues.BatteryVoltage,   // bool - 배터리 전압 경고
                    },

                    // 2-9. 엔진 및 차량 상태
                    engine = new {
                        oilPressure      = truck.CurrentValues.DashboardValues.OilPressure,      // float - 오일 압력 (psi)
                        oilTemperature   = truck.CurrentValues.DashboardValues.OilTemperature,   // float - 오일 온도 (°C)
                        waterTemperature = truck.CurrentValues.DashboardValues.WaterTemperature, // float - 냉각수 온도 (°C)
                        batteryVoltage   = truck.CurrentValues.DashboardValues.BatteryVoltage,   // float - 배터리 전압 (V)
                    },

                    // 2-10. 기타 상태
                    wipers        = truck.CurrentValues.DashboardValues.Wipers,       // bool  - 와이퍼 작동 여부
                    odometer      = truck.CurrentValues.DashboardValues.Odometer,     // float - 주행 거리계 (km)
                    differentialLock       = truck.CurrentValues.DifferentialLock,    // bool  - 차동 잠금 여부
                    liftAxle               = truck.CurrentValues.LiftAxle,            // bool  - 리프트 액슬(들림 차축) 작동 여부
                    liftAxleIndicator      = truck.CurrentValues.LiftAxleIndicator,   // bool  - 리프트 액슬 표시등
                    trailerLiftAxle        = truck.CurrentValues.TrailerLiftAxle,     // bool  - 트레일러 리프트 액슬
                    trailerLiftAxleIndicator = truck.CurrentValues.TrailerLiftAxleIndicator, // bool

                    // 2-11. 마모도 (손상도) 0.0 ~ 1.0 (0%=정상, 1.0=100% 손상)
                    damage = new {
                        engine       = truck.CurrentValues.DamageValues.Engine,       // float
                        transmission = truck.CurrentValues.DamageValues.Transmission, // float
                        cabin        = truck.CurrentValues.DamageValues.Cabin,        // float
                        chassis      = truck.CurrentValues.DamageValues.Chassis,      // float
                        wheelsAvg    = truck.CurrentValues.DamageValues.WheelsAvg,    // float - 전체 바퀴 평균 마모도
                    },

                    // 2-12. 트럭 세계 좌표 위치 & 방향
                    position = new {
                        x         = truck.CurrentValues.PositionValue.Position.X,         // double - 월드 X 좌표
                        y         = truck.CurrentValues.PositionValue.Position.Y,         // double - 월드 Y 좌표 (높이)
                        z         = truck.CurrentValues.PositionValue.Position.Z,         // double - 월드 Z 좌표
                        heading   = truck.CurrentValues.PositionValue.Orientation.Heading, // double - 방위각 (0.0~1.0, 0/1=북쪽, 0.25=서쪽, 0.5=남쪽, 0.75=동쪽)
                        pitch     = truck.CurrentValues.PositionValue.Orientation.Pitch,   // double - 피치 (앞/뒤 기울기)
                        roll      = truck.CurrentValues.PositionValue.Orientation.Roll,    // double - 롤 (좌/우 기울기)
                    },

                    // 2-13. 트럭 스펙 (거의 변하지 않는 설정값)
                    config = new {
                        truckBrand     = truck.ConstantsValues.Brand,           // string - 트럭 브랜드 이름 (예: "Scania")
                        truckModel     = truck.ConstantsValues.Name,            // string - 트럭 모델 이름
                        licensePlate   = truck.ConstantsValues.LicensePlate,    // string - 번호판
                        maxRpm         = truck.ConstantsValues.MotorValues.EngineRpmMax,        // float - 최대 RPM
                        forwardGears   = truck.ConstantsValues.MotorValues.ForwardGearCount,    // uint  - 전진 기어 수
                        reverseGears   = truck.ConstantsValues.MotorValues.ReverseGearCount,    // uint  - 후진 기어 수
                        retarderSteps  = truck.ConstantsValues.MotorValues.RetarderStepCount,   // uint  - 리타더 최대 단계
                        wheelCount     = truck.ConstantsValues.WheelsValues.Count,              // uint  - 바퀴 수
                    },
                },

                // ── 3. 트레일러 (최대 10개, [0]이 첫 번째 트레일러) ────────
                // 일반적으로 trailers[0] 만 사용합니다.
                trailers = BuildTrailersPayload(d.TrailerValues),

                // ── 4. 현재 운송 작업 정보 ─────────────────────────────────
                // onJob 이 false 이면 나머지 값들은 의미 없습니다.
                job = new {
                    onJob              = d.SpecialEventsValues.OnJob,              // bool   - 현재 운송 중인지 여부
                    specialJob         = job.SpecialJob,                           // bool   - 특수 화물 작업 여부
                    cargoLoaded        = job.CargoLoaded,                          // bool   - 화물이 적재되어 있는지
                    market             = job.Market.ToString(),                    // string - 화물 시장 종류 ("CargoMarket", "ManualParcel" 등)
                    income             = job.Income,                               // ulong  - 예상 수익 (게임 내 화폐)
                    plannedDistanceKm  = job.PlannedDistanceKm,                   // uint   - 계획된 운송 거리 (km)
                    cargo = new {
                        name        = job.CargoValues.Name,        // string - 화물 이름 (예: "Steel Coils")
                        id          = job.CargoValues.Id,          // string - 화물 내부 ID
                        massKg      = job.CargoValues.Mass,        // float  - 화물 무게 (kg)
                        unitCount   = job.CargoValues.UnitCount,   // uint   - 화물 단위 수
                        damage      = job.CargoValues.CargoDamage, // float  - 화물 손상도 (0.0~1.0)
                    },
                    source = new {
                        city        = job.CitySource,              // string - 출발 도시 이름
                        cityId      = job.CitySourceId,            // string - 출발 도시 ID
                        company     = job.CompanySource,           // string - 출발 회사 이름
                        companyId   = job.CompanySourceId,         // string - 출발 회사 ID
                    },
                    destination = new {
                        city        = job.CityDestination,         // string - 목적지 도시 이름
                        cityId      = job.CityDestinationId,       // string - 목적지 도시 ID
                        company     = job.CompanyDestination,      // string - 목적지 회사 이름
                        companyId   = job.CompanyDestinationId,    // string - 목적지 회사 ID
                    },
                    deliveryTime = new {
                        value           = job.DeliveryTime.Value,              // uint   - 납품 마감 시간 (게임 내 분 단위)
                        remainingMin    = job.RemainingDeliveryTime.Value,     // int    - 남은 시간 (분). 음수면 납품 기한 초과
                    },
                },

                // ── 5. 내비게이션 ──────────────────────────────────────────
                navigation = new {
                    speedLimitKph    = nav.SpeedLimit.Kph,          // float - 현재 구간 제한 속도 (km/h). 0이면 제한 없음
                    distanceM        = nav.NavigationDistance,       // float - 목적지까지 남은 거리 (m)
                    timeRemainingSec = nav.NavigationTime,           // float - 목적지까지 예상 소요 시간 (초)
                },

                // ── 6. 운전자 입력 & 게임 제어 ─────────────────────────────
                // 값 범위: -1.0 ~ 1.0 (또는 0.0 ~ 1.0)
                controls = new {
                    // 운전자가 실제로 입력한 값
                    input = new {
                        steering = ctrl.InputValues.Steering,  // float - 핸들 (-1.0=최대좌, 0=중앙, 1.0=최대우)
                        throttle = ctrl.InputValues.Throttle,  // float - 가속 (0.0~1.0)
                        brake    = ctrl.InputValues.Brake,     // float - 브레이크 (0.0~1.0)
                        clutch   = ctrl.InputValues.Clutch,    // float - 클러치 (0.0~1.0)
                    },
                    // 게임이 실제로 차량에 적용한 값 (크루즈컨트롤/AEB 등 보조장치 포함)
                    game = new {
                        steering = ctrl.GameValues.Steering,   // float
                        throttle = ctrl.GameValues.Throttle,   // float
                        brake    = ctrl.GameValues.Brake,      // float
                        clutch   = ctrl.GameValues.Clutch,     // float
                    },
                },

                // ── 7. 특수 이벤트 (해당 순간에만 true로 반짝임) ────────────
                events = new {
                    jobDelivered  = d.SpecialEventsValues.JobDelivered,  // bool - 화물 배달 완료
                    jobCancelled  = d.SpecialEventsValues.JobCancelled,  // bool - 작업 취소
                    jobFinished   = d.SpecialEventsValues.JobFinished,   // bool - 작업 종료
                    fined         = d.SpecialEventsValues.Fined,         // bool - 벌금 부과
                    tollgate      = d.SpecialEventsValues.Tollgate,      // bool - 톨게이트 통과
                    ferry         = d.SpecialEventsValues.Ferry,         // bool - 페리 이용
                    train         = d.SpecialEventsValues.Train,         // bool - 열차 이용
                    refuel        = d.SpecialEventsValues.Refuel,        // bool - 주유 중
                    refuelPayed   = d.SpecialEventsValues.RefuelPayed,   // bool - 주유 결제 완료
                },
            };
        }

        private static object[] BuildTrailersPayload(SCSTelemetry.Trailer[] trailers) {
            if (trailers == null) return new object[0];
            var result = new object[trailers.Length];
            for (int i = 0; i < trailers.Length; i++) {
                var t = trailers[i];
                result[i] = new {
                    attached     = t.Attached,           // bool   - 트레일러 연결 여부
                    id           = t.Id,                 // string - 트레일러 내부 ID
                    name         = t.Name,               // string - 트레일러 이름
                    licensePlate = t.LicensePlate,       // string - 트레일러 번호판
                    damage = new {
                        chassis   = t.DamageValues.Chassis,   // float - 섀시 손상도 (0.0~1.0)
                        wheels    = t.DamageValues.Wheels,    // float - 바퀴 손상도
                        body      = t.DamageValues.Body,      // float - 차체 손상도
                    },
                    position = new {
                        x       = t.Hook.X,   // float - 연결 훅의 X 좌표
                        y       = t.Hook.Y,   // float - 연결 훅의 Y 좌표
                        z       = t.Hook.Z,   // float - 연결 훅의 Z 좌표
                    },
                };
            }
            return result;
        }

        private static bool IsPrivateIpv4(IPAddress address) {
            if (address.AddressFamily != AddressFamily.InterNetwork) return false;
            byte[] bytes = address.GetAddressBytes();
            return bytes[0] == 10 || (bytes[0] == 172 && bytes[1] >= 16 && bytes[1] <= 31) ||
                (bytes[0] == 192 && bytes[1] == 168);
        }

        private bool AllowedRequest(HttpListenerRequest request) {
            var remote = request.RemoteEndPoint.Address;
            var local = request.LocalEndPoint.Address;
            if (IPAddress.IsLoopback(remote)) {
                return request.Url.Port == Port && (request.Url.Host == "localhost" || request.Url.Host == "127.0.0.1");
            }
            if (!IsPrivateIpv4(remote) || request.Url.Port != Port || request.Url.Host != local.ToString()) return false;
            var adapter = _lan.FirstOrDefault(info => info.Address.Equals(local));
            if (adapter == null) return false;
            var mask = adapter.IPv4Mask.GetAddressBytes();
            var target = local.GetAddressBytes();
            var client = remote.GetAddressBytes();
            return Enumerable.Range(0, mask.Length).All(i => (target[i] & mask[i]) == (client[i] & mask[i]));
        }

        private async Task AcceptLoop(HttpListener listener) {
            while (_isRunning) {
                HttpListenerContext context;
                try { context = await listener.GetContextAsync().ConfigureAwait(false); }
                catch (HttpListenerException) { break; }
                catch (ObjectDisposedException) { break; }
                _ = ServeRequest(context);
            }
        }

        private async Task ServeRequest(HttpListenerContext context) {
            try {
                var request = context.Request;
                if (!AllowedRequest(request)) { context.Response.StatusCode = 403; return; }
                if (request.IsWebSocketRequest) {
                    string origin = request.Headers["Origin"];
                    if (request.Url.AbsolutePath != "/" ||
                        (origin != null && !string.Equals(origin, request.Url.GetLeftPart(UriPartial.Authority), StringComparison.OrdinalIgnoreCase))) {
                        context.Response.StatusCode = 403;
                        return;
                    }
                    if (ClientCount >= 32) { context.Response.StatusCode = 503; return; }
                    var webSocket = await context.AcceptWebSocketAsync(null).ConfigureAwait(false);
                    await HandleClient(webSocket.WebSocket).ConfigureAwait(false);
                    return;
                }
                string path = request.Url.AbsolutePath;
                if (request.HttpMethod == "POST" && path.StartsWith("/api/maps/", StringComparison.Ordinal)) {
                    if (!IPAddress.IsLoopback(request.RemoteEndPoint.Address)) {
                        context.Response.StatusCode = 403;
                        return;
                    }
                    string origin = request.Headers["Origin"];
                    if (origin != null && !string.Equals(origin, request.Url.GetLeftPart(UriPartial.Authority), StringComparison.OrdinalIgnoreCase)) {
                        context.Response.StatusCode = 403;
                        return;
                    }
                    await ServeMapsPost(context).ConfigureAwait(false);
                    return;
                }
                if (request.HttpMethod == "POST" && path.StartsWith("/api/nav/logs/", StringComparison.Ordinal)) {
                    string origin = request.Headers["Origin"];
                    if (origin != null && !string.Equals(origin, request.Url.GetLeftPart(UriPartial.Authority), StringComparison.OrdinalIgnoreCase)) {
                        context.Response.StatusCode = 403;
                        return;
                    }
                    bool allowNonLoopback = path == "/api/nav/logs/event";
                    if (!allowNonLoopback && !IPAddress.IsLoopback(request.RemoteEndPoint.Address)) {
                        context.Response.StatusCode = 403;
                        return;
                    }
                    await ServeNavLogsPost(context).ConfigureAwait(false);
                    return;
                }
                if (request.HttpMethod != "GET" && request.HttpMethod != "HEAD") {
                    context.Response.StatusCode = 405;
                    context.Response.AddHeader("Allow", "GET, HEAD, POST");
                    return;
                }
                context.Response.AddHeader("X-Content-Type-Options", "nosniff");
                if (path == "/" && IPAddress.IsLoopback(request.RemoteEndPoint.Address))
                    context.Response.AddHeader("X-ETS2-Instance", _instanceId);
                if (path == "/api/access") {
                    byte[] bytes = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(new { urls = Urls, warnings = AccessWarnings }));
                    await WriteResponse(context, "application/json; charset=utf-8", bytes).ConfigureAwait(false);
                    return;
                }
                if (path.StartsWith("/api/journal", StringComparison.Ordinal)) {
                    await ServeJournal(context).ConfigureAwait(false);
                    return;
                }
                if (path.StartsWith("/api/maps", StringComparison.Ordinal)) {
                    await ServeMapsGet(context).ConfigureAwait(false);
                    return;
                }
                if (path.StartsWith("/api/nav/logs/", StringComparison.Ordinal)) {
                    await ServeNavLogsGet(context).ConfigureAwait(false);
                    return;
                }
                if (path == "/api/nav/route") {
                    await ServeRoute(context).ConfigureAwait(false);
                    return;
                }
                await ServeFile(context).ConfigureAwait(false);
            } catch (Exception ex) {
                Console.WriteLine($"[Dashboard] {ex.Message}");
                NavLogger?.LogError("http_server", ex);
                try { context.Response.StatusCode = 500; } catch (InvalidOperationException) { }
            } finally {
                try { context.Response.Close(); } catch (ObjectDisposedException) { }
            }
        }

        private async Task HandleClient(WebSocket socket) {
            var client = new Connection(socket);
            int count;
            lock (_clientsLock) {
                if (!_isRunning || _clients.Count >= 32) { socket.Abort(); socket.Dispose(); return; }
                _clients.Add(client);
                if (_latest != null) client.Enqueue(_latest);
                count = _clients.Count;
            }
            try {
                ClientConnected?.Invoke(count);
                await client.Run().ConfigureAwait(false);
            } finally {
                lock (_clientsLock) { _clients.Remove(client); count = _clients.Count; }
                socket.Dispose();
                ClientDisconnected?.Invoke(count);
            }
        }

        private static readonly Dictionary<string, string> ContentTypes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) {
            { ".html", "text/html; charset=utf-8" }, { ".js", "application/javascript; charset=utf-8" },
            { ".css", "text/css; charset=utf-8" }, { ".json", "application/json; charset=utf-8" },
            { ".png", "image/png" }, { ".txt", "text/plain; charset=utf-8" }
        };

        private async Task ServeMapsGet(HttpListenerContext context) {
            var maps = Maps;
            if (maps == null) { context.Response.StatusCode = 503; return; }
            string path = context.Request.Url.AbsolutePath;
            if (path == "/api/maps/status") {
                byte[] bytes = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(maps.GetStatus()));
                await WriteResponse(context, "application/json; charset=utf-8", bytes).ConfigureAwait(false);
                return;
            }
            // /api/maps/{game}/{resource...}
            string[] parts = path.TrimStart('/').Split('/');
            if (parts.Length < 4) { context.Response.StatusCode = 404; return; }
            string game = parts[2];
            if (!string.Equals(game, "ets2", StringComparison.OrdinalIgnoreCase) && !string.Equals(game, "ats", StringComparison.OrdinalIgnoreCase)) {
                context.Response.StatusCode = 404;
                return;
            }
            string resource = parts[3];
            if (parts.Length == 4 && resource == "metadata") {
                var meta = maps.GetEffectiveMetadata(game);
                await WriteResponse(context, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(meta))).ConfigureAwait(false);
                return;
            }
            if (parts.Length == 4 && resource == "cities") {
                string json = maps.GetCitiesJson(game);
                await WriteResponse(context, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(json)).ConfigureAwait(false);
                return;
            }
            if (parts.Length == 4 && resource == "pois") {
                string json = maps.GetPoisJson(game);
                await WriteResponse(context, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(json)).ConfigureAwait(false);
                return;
            }
            if (parts.Length == 4 && resource == "graph-info") {
                var info = Router != null ? Router.GetGraphInfo(game) : new { available = false, game = game.ToUpperInvariant() };
                await WriteResponse(context, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(info))).ConfigureAwait(false);
                return;
            }
            if (resource == "tiles" && parts.Length >= 5) {
                string[] tileSegs = parts.Skip(4).ToArray();
                if (!tileSegs.Last().EndsWith(".png", StringComparison.OrdinalIgnoreCase)) {
                    context.Response.StatusCode = 404;
                    return;
                }
                string file = maps.ResolveTileFile(game, tileSegs);
                if (file == null) { context.Response.StatusCode = 404; return; }
                using (var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read, 16384, true)) {
                    context.Response.ContentType = "image/png";
                    context.Response.ContentLength64 = stream.Length;
                    context.Response.AddHeader("Cache-Control", "no-cache");
                    if (context.Request.HttpMethod == "GET") await stream.CopyToAsync(context.Response.OutputStream).ConfigureAwait(false);
                }
                return;
            }
            context.Response.StatusCode = 404;
        }

        private async Task ServeMapsPost(HttpListenerContext context) {
            var maps = Maps;
            if (maps == null) { context.Response.StatusCode = 503; return; }
            string path = context.Request.Url.AbsolutePath;
            var query = System.Web.HttpUtility.ParseQueryString(context.Request.Url.Query);
            try {
                if (path == "/api/maps/generate") {
                    string game = query["game"];
                    int maxZoom = 5;
                    if (int.TryParse(query["maxZoom"], out int mz)) maxZoom = mz;
                    maps.StartGeneration(game, null, maxZoom);
                    await WriteResponse(context, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(new { ok = true }))).ConfigureAwait(false);
                    return;
                }
                if (path == "/api/maps/cancel") {
                    maps.CancelGeneration();
                    await WriteResponse(context, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(new { ok = true }))).ConfigureAwait(false);
                    return;
                }
                if (path == "/api/maps/restore") {
                    string game = query["game"];
                    maps.RestoreBackup(game);
                    await WriteResponse(context, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(new { ok = true }))).ConfigureAwait(false);
                    return;
                }
                context.Response.StatusCode = 404;
            } catch (Exception ex) {
                context.Response.StatusCode = 400;
                byte[] err = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(new { ok = false, message = ex.Message }));
                await WriteResponse(context, "application/json; charset=utf-8", err).ConfigureAwait(false);
            }
        }

        private async Task ServeNavLogsGet(HttpListenerContext context) {
            var logger = NavLogger;
            if (logger == null) { context.Response.StatusCode = 503; return; }
            string path = context.Request.Url.AbsolutePath;
            if (path == "/api/nav/logs/status") {
                byte[] bytes = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(logger.GetStatus()));
                await WriteResponse(context, "application/json; charset=utf-8", bytes).ConfigureAwait(false);
                return;
            }
            if (path == "/api/nav/logs/session") {
                var q = System.Web.HttpUtility.ParseQueryString(context.Request.Url.Query);
                string file = q["file"];
                string content = logger.ReadSession(file);
                if (content == null) { context.Response.StatusCode = 404; return; }
                byte[] bytes = Encoding.UTF8.GetBytes(content);
                await WriteResponse(context, "application/x-ndjson; charset=utf-8", bytes).ConfigureAwait(false);
                return;
            }
            if (path == "/api/nav/logs/export.zip") {
                string fileName = $"nav-diagnostics-{DateTime.Now:yyyyMMdd-HHmmss}.zip";
                byte[] zip = await Task.Run(() => logger.ExportZipBytes(new {
                    maps = Maps?.GetStatus(),
                    urls = Urls
                })).ConfigureAwait(false);
                context.Response.AddHeader("Content-Disposition", $"attachment; filename={fileName}");
                await WriteResponse(context, "application/zip", zip).ConfigureAwait(false);
                return;
            }
            context.Response.StatusCode = 404;
        }

        private async Task ServeNavLogsPost(HttpListenerContext context) {
            var logger = NavLogger;
            if (logger == null) { context.Response.StatusCode = 503; return; }
            string path = context.Request.Url.AbsolutePath;
            try {
                if (path == "/api/nav/logs/event") {
                    string body = await ReadBodyLimited(context.Request, 16384).ConfigureAwait(false);
                    if (body == null) { context.Response.StatusCode = 413; return; }
                    var obj = Newtonsoft.Json.Linq.JObject.Parse(body);
                    bool ok = logger.LogClientEvent(obj);
                    byte[] resp = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(new { ok }));
                    await WriteResponse(context, "application/json; charset=utf-8", resp).ConfigureAwait(false);
                    return;
                }
                if (path == "/api/nav/logs/config") {
                    string body = await ReadBodyLimited(context.Request, 4096).ConfigureAwait(false);
                    if (body == null) { context.Response.StatusCode = 413; return; }
                    var obj = Newtonsoft.Json.Linq.JObject.Parse(body);
                    if (obj["enabled"] != null && obj["enabled"].Type == Newtonsoft.Json.Linq.JTokenType.Boolean) {
                        bool enabled = obj["enabled"].Value<bool>();
                        logger.Enabled = enabled;
                        if (Settings != null) {
                            Settings.NavDiagnosticLoggingEnabled = enabled;
                            Settings.Save();
                        }
                    }
                    byte[] resp = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(logger.GetStatus()));
                    await WriteResponse(context, "application/json; charset=utf-8", resp).ConfigureAwait(false);
                    return;
                }
                if (path == "/api/nav/logs/open-folder") {
                    logger.OpenLogsFolder();
                    byte[] resp = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(new { ok = true, path = logger.LogsRoot }));
                    await WriteResponse(context, "application/json; charset=utf-8", resp).ConfigureAwait(false);
                    return;
                }
                context.Response.StatusCode = 404;
            } catch (Exception ex) {
                logger.LogError("nav_logs_post", ex);
                context.Response.StatusCode = 400;
                byte[] err = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(new { ok = false, message = ex.Message }));
                await WriteResponse(context, "application/json; charset=utf-8", err).ConfigureAwait(false);
            }
        }

        private static async Task<string> ReadBodyLimited(HttpListenerRequest request, int maxBytes) {
            if (request.ContentLength64 > maxBytes) return null;
            using (var ms = new MemoryStream()) {
                var buf = new byte[4096];
                int total = 0;
                while (true) {
                    int read = await request.InputStream.ReadAsync(buf, 0, buf.Length).ConfigureAwait(false);
                    if (read == 0) break;
                    total += read;
                    if (total > maxBytes) return null;
                    ms.Write(buf, 0, read);
                }
                return Encoding.UTF8.GetString(ms.ToArray());
            }
        }

        private async Task ServeRoute(HttpListenerContext context) {
            var router = Router;
            if (router == null) {
                byte[] body = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(new { ok = false, reason = "no_graph", message = "경로 탐색 엔진이 초기화되지 않았습니다." }));
                await WriteResponse(context, "application/json; charset=utf-8", body).ConfigureAwait(false);
                return;
            }
            var q = System.Web.HttpUtility.ParseQueryString(context.Request.Url.Query);
            string game = q["game"] ?? "ETS2";
            string mode = q["mode"] ?? "highway";
            bool isReroute = q["reroute"] == "1" || string.Equals(q["reroute"], "true", StringComparison.OrdinalIgnoreCase);
            string rerouteCause = q["cause"] ?? "";
            var pts = new List<(double x, double z)>();
            bool hasFrom = TryParsePoint(q["from"], out var fromPt);
            if (hasFrom) pts.Add(fromPt);
            string wpRaw = q["wp"];
            int waypointCount = 0;
            if (!string.IsNullOrWhiteSpace(wpRaw)) {
                foreach (var seg in wpRaw.Split(';')) {
                    if (TryParsePoint(seg, out var wp)) { pts.Add(wp); waypointCount++; }
                }
            }
            bool hasTo = TryParsePoint(q["to"], out var toPt);
            if (hasTo) pts.Add(toPt);
            double? heading = null;
            if (double.TryParse(q["heading"], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out double hVal))
                heading = hVal;

            string json = await Task.Run(() => router.Route(game, pts, mode, heading)).ConfigureAwait(false);
            if (NavLogger != null && NavLogger.Enabled) {
                try {
                    var parsed = Newtonsoft.Json.Linq.JObject.Parse(json);
                    NavLogger.LogRoute(new {
                        game = parsed["game"]?.ToString() ?? game.ToUpperInvariant(),
                        ok = parsed["ok"]?.Value<bool>() ?? false,
                        reason = parsed["reason"]?.ToString() ?? "",
                        mode = parsed["mode"]?.ToString() ?? mode,
                        mapVersion = parsed["mapVersion"]?.ToString() ?? "",
                        from = hasFrom ? new { x = Math.Round(fromPt.x, 1), z = Math.Round(fromPt.z, 1) } : null,
                        to = hasTo ? new { x = Math.Round(toPt.x, 1), z = Math.Round(toPt.z, 1) } : null,
                        waypointsCount = waypointCount,
                        computeMs = parsed["computeMs"]?.Value<double>() ?? 0,
                        totalDistanceM = parsed["totalDistanceM"]?.Value<double>() ?? 0,
                        worldDistanceM = parsed["worldDistanceM"]?.Value<double>() ?? 0,
                        totalTimeSec = parsed["totalTimeSec"]?.Value<double>() ?? 0,
                        realTimeSec = parsed["realTimeSec"]?.Value<double>() ?? 0,
                        mapScale = parsed["mapScale"]?.Value<double>() ?? 0,
                        scaleLabel = parsed["scaleLabel"]?.ToString() ?? "",
                        scaleSource = parsed["scaleSource"]?.ToString() ?? "",
                        cityWorldM = parsed["cityWorldM"]?.Value<double>() ?? 0,
                        highwayWorldM = parsed["highwayWorldM"]?.Value<double>() ?? 0,
                        startSnapErrorM = parsed["startSnapErrorM"]?.Value<double>() ?? 0,
                        endSnapErrorM = parsed["endSnapErrorM"]?.Value<double>() ?? 0,
                        startSnapType = parsed["startSnapType"]?.ToString() ?? "",
                        endSnapType = parsed["endSnapType"]?.ToString() ?? "",
                        ferryCount = parsed["ferryCount"]?.Value<int>() ?? 0,
                        trainCount = parsed["trainCount"]?.Value<int>() ?? 0,
                        maneuverCount = (parsed["maneuvers"] as Newtonsoft.Json.Linq.JArray)?.Count ?? 0,
                        isReroute,
                        rerouteCause
                    });
                } catch { }
            }
            await WriteResponse(context, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(json)).ConfigureAwait(false);
        }

        private static bool TryParsePoint(string raw, out (double x, double z) pt) {
            pt = default;
            if (string.IsNullOrWhiteSpace(raw)) return false;
            var parts = raw.Split(',');
            if (parts.Length != 2) return false;
            if (!double.TryParse(parts[0], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out double x)) return false;
            if (!double.TryParse(parts[1], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out double z)) return false;
            if (double.IsNaN(x) || double.IsInfinity(x) || double.IsNaN(z) || double.IsInfinity(z)) return false;
            pt = (x, z);
            return true;
        }

        private async Task ServeJournal(HttpListenerContext context) {
            var journal = Journal;
            if (journal == null) { context.Response.StatusCode = 503; return; }
            string path = context.Request.Url.AbsolutePath;
            const string root = "/api/journal";
            if (path == root + "/trips.csv" || path == root + "/events.csv") {
                string filename = path.Substring(root.Length + 1);
                context.Response.AddHeader("Content-Disposition", $"attachment; filename={filename}");
                byte[] csv = Encoding.UTF8.GetBytes("\uFEFF" + journal.Export(filename == "events.csv"));
                await WriteResponse(context, "text/csv; charset=utf-8", csv).ConfigureAwait(false);
                return;
            }
            string data;
            if (path == root) data = journal.Summary();
            else if (path.StartsWith(root + "/trip/", StringComparison.Ordinal) &&
                Guid.TryParseExact(path.Substring(root.Length + 6), "N", out var id)) data = journal.Detail(id.ToString("N"));
            else data = null;
            if (data == null) { context.Response.StatusCode = 404; return; }
            await WriteResponse(context, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(data)).ConfigureAwait(false);
        }

        private async Task ServeFile(HttpListenerContext context) {
            string path = Uri.UnescapeDataString(context.Request.Url.AbsolutePath);
            if (path == "/") path = "/dashboard.html";
            string[] segments = path.TrimStart('/').Split('/');
            if (segments.Any(segment => segment == "." || segment == ".." || segment.EndsWith(".") ||
                !Regex.IsMatch(segment, @"\A[A-Za-z0-9_.-]+\z")) ||
                !ContentTypes.TryGetValue(Path.GetExtension(segments.Last()), out string type)) {
                context.Response.StatusCode = 404;
                return;
            }
            string file = _overlayRoot;
            if (!Directory.Exists(file) || (File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0) {
                context.Response.StatusCode = 404;
                return;
            }
            foreach (var segment in segments) {
                file = Path.Combine(file, segment);
                if ((!File.Exists(file) && !Directory.Exists(file)) || (File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0) {
                    context.Response.StatusCode = 404;
                    return;
                }
            }
            if (!File.Exists(file)) { context.Response.StatusCode = 404; return; }
            using (var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read, 16384, true)) {
                context.Response.ContentType = type;
                context.Response.ContentLength64 = stream.Length;
                context.Response.AddHeader("Cache-Control", type == "image/png" ? "public, max-age=86400" : "no-cache");
                if (context.Request.HttpMethod == "GET") await stream.CopyToAsync(context.Response.OutputStream).ConfigureAwait(false);
            }
        }

        private static async Task WriteResponse(HttpListenerContext context, string contentType, byte[] body) {
            context.Response.ContentType = contentType;
            context.Response.ContentLength64 = body.Length;
            context.Response.AddHeader("Cache-Control", "no-store");
            if (context.Request.HttpMethod != "HEAD") await context.Response.OutputStream.WriteAsync(body, 0, body.Length).ConfigureAwait(false);
        }

        private sealed class Connection {
            public WebSocket Socket { get; }
            private readonly Queue<byte[]> _frames = new Queue<byte[]>();
            private readonly SemaphoreSlim _available = new SemaphoreSlim(0);

            public Connection(WebSocket socket) { Socket = socket; }

            public void Enqueue(byte[] bytes) {
                lock (_frames) {
                    if (_frames.Count == 8) { _frames.Dequeue(); _frames.Enqueue(bytes); return; }
                    _frames.Enqueue(bytes);
                    _available.Release();
                }
            }

            public async Task Run() {
                using (var cancellation = new CancellationTokenSource()) {
                    var send = Send(cancellation.Token);
                    var receive = Receive(cancellation.Token);
                    var finished = await Task.WhenAny(send, receive).ConfigureAwait(false);
                    if (finished == receive && receive.Status == TaskStatus.RanToCompletion && Socket.State == WebSocketState.CloseReceived) {
                        cancellation.Cancel();
                        try { await send.ConfigureAwait(false); } catch (OperationCanceledException) { } catch (WebSocketException) { }
                        if (Socket.State == WebSocketState.CloseReceived) {
                            using (var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(1))) {
                                try { await Socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "", deadline.Token).ConfigureAwait(false); }
                                catch (OperationCanceledException) { } catch (WebSocketException) { }
                            }
                        }
                        return;
                    }
                    cancellation.Cancel();
                    Socket.Abort();
                    try { await Task.WhenAll(send, receive).ConfigureAwait(false); }
                    catch (OperationCanceledException) { } catch (WebSocketException) { } catch (ObjectDisposedException) { }
                }
            }

            private async Task Send(CancellationToken token) {
                while (Socket.State == WebSocketState.Open) {
                    await _available.WaitAsync(token).ConfigureAwait(false);
                    byte[] bytes;
                    lock (_frames) bytes = _frames.Dequeue();
                    await Socket.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, token).ConfigureAwait(false);
                }
            }

            private async Task Receive(CancellationToken token) {
                var buffer = new ArraySegment<byte>(new byte[256]);
                while (Socket.State == WebSocketState.Open) {
                    var result = await Socket.ReceiveAsync(buffer, token).ConfigureAwait(false);
                    if (result.MessageType == WebSocketMessageType.Close) return;
                }
            }
        }
    }
}
