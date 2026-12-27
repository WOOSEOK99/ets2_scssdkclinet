# ETS2/ATS 빌드 최적화 및 내비게이션 고도화 개발 문서

기준 브랜치: `main`  
기준 시작 HEAD: `8bc4d8c83d210010907728c80f0fd11c10cf52d8`  
실현장 환경: Windows 11, Visual Studio 2026 (`v145`), .NET Framework 4.8, Node.js, Chrome/Edge, Steam **ETS2 `1.62.4.2` (`buildId 27379130`, 기본 맵, `dlc_*.scs` 96개)** 설치됨. ATS는 이 PC에 미설치.

---

## 1. 전체 진행률 및 단계별 완료 상태

| 단계 | 범위 | 상태 | 커밋 |
| --- | --- | --- | --- |
| 빌드 최적화 | `build_release.bat` / `build_fast.bat` / `update_overlay.bat` 분리, 변경 감지, 관리 리소스 삭제·이름변경 동기화, 실행 중 잠금 차단, 단일 슬롯 `build/previous-release/` | **PASS** | `e45875a6` |
| NAV 2 | MIT `TsMap` + `libdeflate` 기반 `MapGenerator.exe`, ETS2 `1.62.4.2` 실데이터 파싱·타일(1,365장) 생성, 로컬 캐시 관리, 백업·복구, 메타데이터 기반 좌표 변환, 설정 모달·서버 설정 UI | **PASS** (ATS 실게임 설치본 생성은 미검증) | `5624ebce`, `d517f6c0` |
| NAV 3 | `overlay/nav-poi.js`, 도시·국가·회사·시설 POI 통합 검색, 최근접 시설, 카테고리 필터(`localStorage`), 지도 클릭 목적지/경유지 선택, 화물 목적지 자동 매칭, 내장 지도 POI 부재 정직 안내 | **PASS** | `d517f6c0` |
| NAV 4 | `RoadGraphExtractor.cs` (`.ppd` `navi_node` 188B/96B + `Origin` 노드 회전 + 일방통행 차로 + 페리/열차 연결), `RoadRouter.cs` (A* 최단거리/고속도로 우선, 다중 경유지, 방향 안내), ETS2 `1.62.4.2` 9개 도시 쌍 실측 통과, 게임 GPS vs 자체 경로 구분 표시 | **PASS** | `5624ebce`, `d517f6c0` |
| NAV 5 | `overlay/nav-guidance.js` (실시간 경로 매칭, 남은 경로 절단, 75m/3초 이탈 감지 + 5초 쿨다운 자동 재탐색, 실제 분기 안내, 경유지/도착 감지), 독립 위젯 3종(`nav-turn`, `nav-eta`, `nav-route`) | **PASS** (자동화 단위·Chromium 검증 완료; 실주행 미검증) | `d517f6c0` |
| NAV 6~7 | 차선 안내, 음성 방향 안내, 게임 내부 GPS 경로 동기화, 지도 MOD/DLC 호환성 확대 기술 조사 | **조사 완료 (미구현)** | 문서 커밋 |
| 축척·안정화·진단 로그·재현 | ETS2 `1:19`/영국 `1:15`/ATS `1:20` 축척 반영 거리·ETA, 프리팹 통합·접선 기반 교차로/진출입 안내, 신뢰 데이터 전용 차선 안내, 역방향/일시정지 대응 이탈·재탐색, 줌/추적 안정화, WebSocket 지수 백오프·재연결 경로 보존, `NavDiagnosticLogger`(비동기 1초/즉시, 14일/100MB, ZIP, 기본 ON), `nav-replay.js` 오프라인 재현 | **PASS** (자동화 단위·실데이터·스모크·Chromium 검증 완료; 실주행 미검증) | 최신 커밋 |
| 통합 검증·문서 | `nav-unit.cjs`, `dashboard-smoke.ps1`, `dashboard-browser.cjs`, `build_fast.bat` 증분 빌드 및 문서 반영 | **PASS** | 최신 커밋 |

---

## 2. 빌드 방식 개선

| 배치파일 | 역할 | 컴파일 | 타일 복사 |
| --- | --- | --- | --- |
| `build_release.bat` | 전체 Rebuild 및 최종 `release\` 게시 | C++, C#, MapGenerator+libdeflate | 전체 복사 |
| `build_fast.bat` | 변경된 구성요소만 증분 빌드 후 `release\` 갱신 | 변경분만 | 생략 |
| `update_overlay.bat` | 관리 대상 웹 리소스만 증분 복사·삭제 동기화 | 없음 | 생략 |

- 모든 배치파일은 원클릭 실행 및 `--no-pause` 인수를 지원합니다.
- 최종 실행 파일 경로는 기존과 동일한 `release\ETS2_Telemetry_Server.exe`입니다.
- `build/state/build-manifest.json` 및 `build/state/managed-overlay-manifest.json`으로 변경·삭제·이름 변경을 추적합니다.
- 기존 `build/release-*` 백업 폴더는 절대 임의 삭제하지 않습니다. 새 전체 빌드는 단일 슬롯 `build/previous-release/`만 교체하여 백업 누적을 방지합니다.
- `Fast` / `Overlay`는 변경·삭제 파일만 `build/fast-rollback/`에 경량 백업한 뒤 오류 발생 시 자동 원복합니다.
- 실행 중인 `release\ETS2_Telemetry_Server.exe`가 파일을 점유하면 즉시 안내 후 중단하여 정상 배포본을 보호합니다.

---

## 3. 외부 도구 및 라이선스

상세 내역은 [THIRD_PARTY_LICENSES.md](../THIRD_PARTY_LICENSES.md)에 정리되어 있습니다.

| 구성요소 | 출처 | 라이선스 | 용도 |
| --- | --- | --- | --- |
| `ts-map` (`ae8b4c0e`) | https://github.com/dariowouters/ts-map | **MIT** | `tools/TsMap/` — SCS HashFS v1/v2, `.base`, `.ppd`, 정의 파일 파싱 및 타일 렌더링 |
| `NVIDIA/libdeflate` (`8ba9502f`) | https://github.com/NVIDIA/libdeflate | **MIT** | `tools/libdeflate/` — HashFS v2 Zlib/GDeflate 해제용 x64 `libdeflate.dll` (`build/obj/libdeflate/`에서 out-of-tree 빌드) |
| `QRCode.js` (`1.0.0`) | https://github.com/davidshimjs/qrcodejs | **MIT** | `overlay/vendor/` — LAN 접속 QR 생성 |
| `Newtonsoft.Json` (`11.0.2`) | NuGet | **MIT** | 서버/도구 JSON 직렬화 |

**GPL/AGPL 미편입 명시** (저장소 MIT 라이선스 유지):
- `truckermudgeon/maps` (**GPL-3.0**): 아키텍처 참고만 수행, 코드·데이터 무단 편입 없음.
- `Nethercap/truck-companion` (**AGPL-3.0**): 아키텍처 참고만 수행, 코드·데이터 무단 편입 없음.

---

## 4. 지도 데이터 저장 및 관리 방식

생성된 지도 데이터는 저장소·`release/`와 완전히 분리된 사용자 로컬 캐시 폴더에 저장되며 **GitHub에 커밋하지 않습니다**.

```text
%LOCALAPPDATA%\ETSTelemetryDashboard\maps\
├── ets2\
│   ├── current\
│   │   ├── metadata.json      # 게임 버전, buildId, DLC 목록, bounds, tiles 메타, 통계, hasRoadGraph
│   │   ├── cities.json        # 실제 추출 도시·국가 목록
│   │   ├── pois.json          # 실제 추출 회사(483)·시설(2,494) 목록
│   │   ├── road-graph.json    # 방향성 도로·프리팹·페리/열차 그래프
│   │   └── tiles\{z}\{x}\{y}.png
│   └── backup\                # 직전 정상 생성 지도 백업
└── ats\
    ├── current\
    └── backup\
```

- 서버 재컴파일 없이 새 지도를 즉시 반영합니다.
- 생성 실패 또는 취소 시 `staging-<guid>`만 정리하고 기존 `current\`를 유지합니다.
- `POST /api/maps/generate`, `/api/maps/cancel`, `/api/maps/restore` 제어 API는 **루프백(`127.0.0.1`/`localhost`) 전용 + Origin 검증**으로 보호됩니다.
- 생성 지도가 없으면 내장 지도(`overlay/map/maps/{game}/`)로 자동 폴백하며, 내장 지도에 없는 회사·시설 POI 및 도로 그래프는 임의로 생성하지 않습니다.
- **축척 반영**: `RoadRouter.cs`는 ETS2 유럽 대륙 `1:19`, 영국 영역(`x < -31000 && z < -6200`) `1:15`, ATS `1:20`(또는 `road-graph.json`의 선택적 `mapScale` 재정의)을 반영해 도로·프리팹 거리를 게임 스케일로 환산합니다. 페리·열차 연결은 `def/ferry/connection/`의 게임 스케일 거리·시간을 중복 환산 없이 그대로 사용합니다. 폴리라인 각 정점은 `[x, z, flag, cumScaledDistM, cumScaledTimeSec, cumRealTimeSec]`를 포함하며, UI에서 **`게임 GPS`**와 **`자체 경로`**(게임 시간 및 실주행 예상 시간 병기)를 명확히 구분해 표시합니다.

---

## 5. NAV 2~5 주요 변경 파일

- **빌드**: `build_release.bat`, `build_fast.bat`, `update_overlay.bat`, `build_release.ps1`
- **지도 생성 도구**: `tools/TsMap/` (MIT + 최소 읽기 접근자), `tools/libdeflate/` (MIT), `tools/MapGenerator/{MapGenerator.csproj,Program.cs,RoadGraphExtractor.cs}`
- **서버**: `scs-client/C#/SCSSdkClient.Demo/SCSSdkClient.Demo/{MapManager.cs,RoadRouter.cs,PluginInstallation.cs,ServerSettingsForm.cs,SCSSdkClientDemo.cs,TelemetryWebSocketServer.cs,SCSSdkClient.Demo.csproj}`
- **프론트엔드**: `overlay/{nav-poi.js,nav-guidance.js,navigation.js,dashboard.html,layout.css,layout.js,metrics.js}`
- **테스트**: `tests/{nav-unit.cjs,dashboard-smoke.ps1,dashboard-browser.cjs}`
- **라이선스·문서**: `THIRD_PARTY_LICENSES.md`, `README.md`, `guides/navigation-development.md`

---

## 6. NAV 6~7 후속 개발 기술 조사 (미구현)

### 6.1 차선 안내 (Lane Guidance)
- **확보 가능 데이터**:
  - `road_look.sii`의 `lanes_left[]`/`lanes_right[]`로 도로별 편도 차로 수 및 차로 유형 확인 가능.
  - `.ppd` `ppd_node_t`의 `m_input_lines[8]`/`m_output_lines[8]` 및 `ppd_navi_conn_info_t.curve_indices[8]`로 프리팹 진입·진출 차로 연결 인덱스 확보 가능.
- **부족한 데이터 / 제약**:
  - 차로별 허용 회전 화살표, 출구 유도선, 표지판 안내 문구 메타데이터는 `.ppd`에 명시적으로 정리되어 있지 않으며 차로 간 곡선 기하 및 `.pmd`/표지판 모델 역해석이 필요.
  - 트럭의 정확한 차로 점유 판정에는 SDK가 차로 번호를 제공하지 않아 위치/방향 추정 오차가 큼(고속도로 분기점·다중 램프에서 오안내 위험).
- **권장 접근**: 분기 프리팹의 `input_lines` → 목표 `output_lines` 매핑 기반 **참고용 차로 하이라이트**만 실험적으로 검토하고, 절대적 주행 지시로 단정하지 않음.

### 6.2 음성 방향 안내 (Voice Guidance) — 정책 확정
- **현재 정책**: **ETS2/ATS 자체 음성 안내 및 음성 MOD 사용을 우선**하며, 별도 TTS 엔진(Web Speech API 등)은 신규 구현하지 않습니다. (기존 저장소에 자체 TTS 코드는 존재하지 않습니다.)

### 6.3 차선 안내 (Lane Guidance) — 신뢰 데이터 전용 원칙
- `validateLaneGuidance(maneuver)`가 `maneuver.lanes.reliable === true`, 정수 차로 수 `2..8`, 유효하고 전체 차로가 아닌 권장 차로 인덱스 배열을 검증한 경우에만 `#nav-lane-strip`을 표시합니다.
- 현재 `RoadGraphExtractor`의 기본 `.ppd` 데이터는 차로별 허용 회전 화살표 메타데이터를 확정 제공하지 않으므로 기본적으로 차선 안내 스트립을 숨깁니다(`hidden`). 임의 추측 기반 차선 표시는 수행하지 않습니다.

### 6.3 게임 내부 GPS 경로 동기화
- **기술 가능성**: **비침습 공식 SDK 기준 불가**.
  - SCS Telemetry SDK(`scs_sdk/include/common/scssdk_telemetry_truck_common_channels.h`)가 제공하는 내비게이션 채널은 `navigation.distance`, `navigation.time`, `navigation.speed.limit` 3개뿐이며, 게임 내부 GPS 경로 좌표 배열·경유지·회전 안내 목록은 노출하지 않음.
- **권장 접근**: 비침습 원칙(게임 메모리 후킹/변조 금지)을 유지하고, 현재 방식처럼 **게임 SDK GPS 수치**와 **자체 A* 경로**를 명확히 구분 병기한다. SDK와 자체 경로 ETA/거리 차이는 독립 위젯 `nav-eta`에서 표시됨.

### 6.4 지도 MOD 및 DLC 호환성 확대
- **DLC**: `MapGenerator`는 게임 폴더 내 모든 `dlc_*.scs`를 마운트합니다. 현재 이 PC에는 기본 맵만 설치되어 있어 확장 맵 DLC(Going East, Scandinavia, Iberia, Nordic Horizons 등)와 ATS DLC 실측 검증이 필요합니다. `TsMap`은 `ae8b4c0e` 기준 ETS2 Nordic Horizons / ATS Louisiana까지 DLC 가드를 포함합니다.
- **지도 MOD**:
  - `Documents\Euro Truck Simulator 2\mod\` 또는 `American Truck Simulator\mod\`의 `.scs`/`.zip` 아카이브를 `TsMapper(gameDir, mods)`의 두 번째 인자로 전달하는 구조가 이미 준비되어 있습니다.
  - 다만 프로필 `profile.sii`의 **실제 모드 로드 순서** 파싱, 비호환 `.dds`/커스텀 프리팹 예외 처리, 게임 패치 시 섹터 버전 상승(`> 907`) 대응이 추가 과제로 남아 있습니다.

---

## 7. 실측 검증 결과

### 7.1 ETS2 `1.62.4.2` 실데이터 생성 및 라우팅 실측
- 대상: `C:\steam\steamapps\common\Euro Truck Simulator 2` (`buildId 27379130`, 섹터 버전 `907`)
- 생성 시간: 약 **25초** (zoom 0~5, 타일 **1,365장** / 9.27 MB, `road-graph.json` 7.66 MB)
- 추출 수치: 도시 **78**, 회사 **483**, 시설 POI **2,494** (휴게소 1,363, 주유소 822, 정비소 97, 차고 83, 인력사무소 56, 딜러 55, 페리 14, 열차 4), DLC 파일 **96**
- 도로 그래프: 노드 **64,030**, 엣지 **105,159** (`navCurvePrefabs=15,173`, `mapPointPrefabs=833`, `unconnectedPrefabs=0`; `.ppd` `navi_node` 188B `connection[8]` 및 `Origin` 노드 회전 버그 수정 후 정상 연결)
- **실제 도시 간 A* 경로 탐색 결과 (월드 좌표 기준 km, 축척 적용 전)**:

| 구간 | 옵션 | 결과 | 거리 | 시간 | 환승 | 분기 안내 |
| --- | --- | --- | ---: | ---: | --- | ---: |
| Berlin → Hamburg | highway | ok | 17.1 km | 16분 | - | 11 |
| Berlin → Hamburg | shortest | ok | 17.1 km | 16분 | - | 11 |
| München → Wien | highway | ok | 21.7 km | 20분 | - | 6 |
| München → Wien | shortest | ok | 21.6 km | 20분 | - | 6 |
| Calais → Dover | highway | ok | 68.2 km | 43분 | 열차 1 | 18 |
| Calais → Dover | shortest | ok | 67.8 km | 43분 | 열차 1 | 22 |
| London → Amsterdam | highway | ok | 106.6 km | 79분 | 열차 1 | 27 |
| Berlin → Paris | highway | ok | 61.6 km | 56분 | - | 46 |
| Amsterdam → Milano | highway | ok | 63.2 km | 60분 | - | 38 |

### 7.2 빌드 및 자동화 테스트 결과
- `build_release.bat --no-pause`: **PASS** (종료 코드 `0`, **299.6초**, 단일 백업 슬롯 `build\previous-release` 게시).
  - `release\ETS2_Telemetry_Server.exe` (`209,920` B)
  - `release\plugins\scs-telemetry.dll` (`40,960` B, PE32+ x64)
  - `release\tools\MapGenerator.exe` (`61,952` B)
  - `release\tools\libdeflate.dll` (`82,944` B, x64)
- `build_fast.bat --no-pause`: **PASS** (종료 코드 `0`, **32.9초**, C++·C#·MapGen 모두 스킵, 웹 복사 0 / 삭제 0 / 유지 28).
- `update_overlay.bat --no-pause`: **PASS** (종료 코드 `0`, **1.1초**, 복사 0 / 삭제 0 / 변경 없음 28, 타일 복사 생략). 추가/이름변경/삭제 동기화 및 실행 중 `ETS2_Telemetry_Server.exe` 잠금 차단도 별도 검증 **PASS**.
- `node tests/nav-unit.cjs`: **PASS** (좌표 변환/역변환, 내장 POI 누락 정직 처리, 검색/최근접/화물 목적지 매칭, 경로 매칭·이탈 75m/3초·재탐색 쿨다운 5초·분기 안내·도착 감지).
- `powershell -NoProfile -ExecutionPolicy Bypass -File tests/dashboard-smoke.ps1` (배포본 `release\` 직접 대상): **PASS**
  - 임시 게임 디렉터리 플러그인 설치·교체·복구 **PASS**
  - `MapManager` 백업·복구, 내장 폴백 API(`1.48`), 합성 그래프(`no_graph`, `highway` vs `shortest`, 일방통행, 페리, 다중 경유지, `unreachable`) **PASS**
  - SQLite 재시작·중복 방지·상태 변경·비용·CSV·HTTP·WebSocket 2개 동시 연결 **PASS**
  - Chromium 기존 위젯·경고·ETS2/ATS 지도·격자·프로필·세로 터치·일지·QR + NAV 3~5 UI·독립 위젯 **PASS**

---

## 8. 내비게이션 자동 진단 로깅 및 오프라인 재현

- **저장 경로**: `%LOCALAPPDATA%\ETSTelemetryDashboard\logs\navigation\<YYYY-MM-DD>\session_<yyyyMMdd_HHmmss>_<6hex>.jsonl`
- **비동기 기록**: `NavDiagnosticLogger`가 `BlockingCollection<LogCommand>`(2048 슬롯) + 백그라운드 단일 스레드 작성자로 파일 기록을 수행해 텔레메트리·UI 스레드를 차단하지 않습니다 (`FileShare.ReadWrite`, UTF-8 무 BOM).
- **기록 항목**:
  - `drive` (기본 **1초 간격**, 게임/일시정지 상태 변경 시 즉시): `x`, `y`, `z`, `heading`, `speedKph`, `speedLimitKph`, `localScale`, `paused`, `gpsDistanceM`, `gpsTimeSec`, `onJob`, `jobDestCity`, `jobDestCompany`, `clockMinutes`.
  - `route` (즉시): 탐색 성패/사유, 모드, 지도 버전, 출발/도착/경유지 수, `computeMs`, 환산 거리(`totalDistanceM`)·월드 거리(`worldDistanceM`), 게임 ETA/실주행 ETA, 축척(`mapScale`, `scaleLabel`), 페리/열차·회전 안내 수, 재탐색 여부 및 원인(`rerouteCause`).
  - `maneuver` / `off_route` / `reroute` / `guidance` / `waypoint` / `arrived` / `tracking` (즉시, 상태 전이 시 기록): 회전 방향·각도·교차로 유형, 이탈 원인(`lateral_deviation` / `wrong_direction`) 및 이탈 거리/시간, 재탐색 결과.
  - `telemetry` / `error` (즉시): `sdk_connected`, `sdk_disconnected`, `game_paused`, `game_resumed`, `ws_connected`, `ws_disconnected`, `server_started`, `server_stopped`, 예외 타입·메시지·스택 요약.
- **보관 정책**: 시작 시·세션 생성 시·5분 주기로 닫힌 파일 중 **14일 초과 파일**과 **전체 100 MB 초과 시 가장 오래된 파일**을 자동 삭제하고 빈 날짜 폴더를 정리합니다.
- **설정 및 API**:
  - `settings.json`의 `NavDiagnosticLoggingEnabled` (기본 `true`).
  - `GET /api/nav/logs/status`, `GET /api/nav/logs/session?file=...` (경로 탐색 방지), `GET /api/nav/logs/export.zip` (`diagnostics-summary.json` 포함).
  - `POST /api/nav/logs/event` (Origin 검증, 16 KB 제한), 루프백 전용 `POST /api/nav/logs/config`, `POST /api/nav/logs/open-folder`.
  - 웹 설정 모달 **내비게이션 진단 로그 · 오프라인 재현** 및 데스크톱 **서버 설정**에서 자동 로깅 ON/OFF, 로그 폴더 열기, ZIP 내보내기 지원.
- **오프라인 주행 재현 (`overlay/nav-replay.js`)**:
  - 저장된 세션 목록 또는 로컬 `.jsonl` 파일을 열어 `drive` 프레임과 주요 이벤트를 재현합니다.
  - 손상된 JSONL 라인을 건너뛰어 복원력을 유지하며, 재생/일시정지/배속(`1x`/`2x`/`5x`/`10x`)/시크 바/이벤트 클릭 점프/종료를 지원합니다.
  - 재현 중에는 라이브 WebSocket 프레임 덮어쓰기 및 진단 로그 중복 기록을 차단하고, 종료 시 최신 라이브 상태로 복원합니다.

---

## 9. 실제 게임 주행 검증 항목 (사용자 확인 체크리스트)

1. `release\ETS2_Telemetry_Server.exe` 실행 후 **서버 설정 → 내비게이션 진단 로그**에서 기본 ON, 저장 경로, 파일 수·용량 표시, 폴더 열기 및 ZIP 내보내기가 정상 동작하는지 확인.
2. ETS2 실제 주행 중 **생성된 지도 타일 위 트럭 위치·방향·도로 정렬**이 게임 내 미니맵과 일치하는지 확인.
3. **유럽 대륙(1:19)**과 **영국(1:15)** 구간에서 자체 경로 거리·게임 ETA가 게임 내 내비게이션과 근사하게 일치하고 `게임 GPS`와 `자체 경로`가 혼동 없이 구분 표시되는지 확인.
4. 화물 수주 시 **현재 화물 목적지 자동 매칭**이 실제 목적지 회사 마당 좌표와 일치하는지 확인.
5. 주행 중 **고속도로 진출입·프리팹 교차로 회전 방향**, **75 m 측면 이탈 및 역방향 주행 후 3초 지속 자동 재탐색**, **일시정지 중 오재탐색 방지**, **목적지 도착 알림**을 실제 도로에서 확인.
6. **지도 확대/축소·드래그·속도 연동 자동 줌** 시 시점 튀김 없이 `추적 중` / `추적 일시정지` / `추적 해제`가 자연스럽게 동작하는지 확인.
7. 주행 중 **대시보드 새로고침 / 서버 일시 해제 및 재연결 / 게임 일시정지** 시 경로 및 안내 상태가 유지되는지 확인.
8. **Calais ↔ Dover / 항구 페리** 이용 시 페리·열차 점선 경로와 환산 거리·시간 및 실제 이동이 일치하는지 확인.
9. **음성 안내**: ETS2 자체 음성 안내 또는 음성 MOD가 정상 출력되며 대시보드에서 중복 TTS가 발생하지 않는지 확인.
10. 주행 종료 후 `%LOCALAPPDATA%\ETSTelemetryDashboard\logs\navigation\`에 세션 `.jsonl`이 저장되었는지 확인하고, 웹 설정의 **오프라인 재현**으로 재생·배속·이벤트 점프·종료 후 라이브 복원이 동작하는지 확인.
11. 확장 맵 DLC가 설치된 ETS2 및 **ATS(`1:20`)** 설치 환경에서 지도 생성, POI 검색, 도로 그래프 연결률 및 축척 환산 수치를 확인.
12. 직전 커밋에서 추가된 **위젯별 글자 크기 조정 및 디자인 기본값 복원** UI가 기존과 동일하게 동작하는지 확인.

---

## 10. 추가 검증 결과 (축척·진단 로그·오프라인 재현)

- `build_fast.bat --no-pause`: **PASS** (`C++ 스킵`, `C# 재빌드`, `MapGen 스킵`, 웹 복사 `0` / 삭제 `0` / 유지 `29`, **31.7초**; 최초 UI 반영 빌드 `28.9초`). `TelemetryWebSocketServer.WriteResponse`가 `POST` 응답 본문을 누락해 타임아웃이 나던 버그와 `nav-guidance.js`의 세그먼트 플래그 인덱스 오프셋(`poly[i + 1][2]`)을 테스트 과정에서 발견·수정함.
- **ETS2 `1.62.4.2` 실데이터 축척 라우팅 실측** (첫 호출 `computeMs`는 7.66 MB `road-graph.json` 초기 파싱 시간 포함):
  - `Berlin → Hamburg`: `scale=1:19`, **`325.5 km`** (world `17.1 km`), 게임 ETA **`300분`**, 실주행 **`15.8분`**, 환승 0, 분기 안내 **11**, `compute=1635.9 ms` (콜드 로드 포함)
  - `Calais → Dover`: `scale=1:19/1:15`, **`200.9 km`** (world `68.2 km`), 게임 ETA **`176분`**, 실주행 **`8.2분`**, 열차 **1**, 분기 안내 **10**, `compute=1.1 ms`
  - `London → Amsterdam`: `scale=1:19/1:15`, **`865.6 km`** (world `106.6 km`), 게임 ETA **`805분`**, 실주행 **`44.3분`**, 열차 **1**, 분기 안내 **16**, `compute=6.6 ms`
- `node tests/nav-unit.cjs`: **PASS** (좌표 변환, POI, 혼합 축척 폴리라인 보간, 역방향 감지, 일시정지 타이머 정지, `resetTransient`, 신뢰 데이터 전용 차선 검증, JSONL 오프라인 재현).
- `powershell -NoProfile -ExecutionPolicy Bypass -File tests/dashboard-smoke.ps1`: **PASS**
  - 합성 그래프(`1:19`, 영국 `1:15`, ATS `1:20`, 페리 혼합 축척, 프리팹 고속도로 우측 진출, 일방통행, 다중 경유지) **PASS**
  - `NavDiagnosticLogger`(기본 ON, 비동기 큐, 1초 주행 스로틀, 14일·용량 제한 정리, ON/OFF 토글, 경로 탐색 방지, ZIP 무결성) **PASS**
  - HTTP 진단 로그 API(`/status`, `/event`, `/session`, `/export.zip`, `/config`, 트래버설 `404` 차단) **PASS**
  - Chromium 모의 주행(`36.1 km → 28.5 km`, `게임 GPS 82.0 km` 구분, `우회전` 배너, 차선 스트립 숨김, `75 m` 이탈 3.6초 후 `reroute=1&cause=lateral_deviation` 자동 재탐색, 연결 해제/재연결 시 경로 보존, 진단 로그 상태 로드 및 오프라인 재현 재생/시크/종료) **PASS**
  - 기존 위젯·경고·프로필·세로 터치·일지·QR 및 직전 커밋 `#layout-reset-design` 호환 **PASS**

---

## 11. 미완료 항목 및 재개 지점

- **ATS 실데이터 생성 및 라우팅**: 이 PC에 ATS가 미설치되어 미검증. ATS 설치 후 `MapGenerator.exe --game ATS` 또는 서버 설정의 **지도 생성/업데이트**로 바로 검증 가능.
- **확장 맵 DLC / 지도 MOD**: 현재 기본 맵(`dlc_*.scs` 96개 중 맵 확장 DLC 없음) 기준 검증 완료. 향후 `mod\` 자동 스캔 및 로드 순서 UI 확장 시 `TsMapper(gameDir, mods)`의 두 번째 인자를 연결하면 됨.
- **NAV 6~7**: 차선 안내·음성 안내 구현은 미착수(6절 기술 조사 완료).
- **최종 구현 커밋 SHA**: `git rev-parse HEAD`로 확인.

---

## 12. 실주행 로그(`session_20261226_222003_9bea7f.jsonl`) 기반 안정화 및 사용성 개선

> 원본 로그 파일(`D:\session_20261226_222003_9bea7f.jsonl`, 총 3,173개 기록 / `drive` 2,823개)은 Git 커밋에서 제외함.

### 12.1 실주행 오류 원인 분석

1. **화물 자동 연동 기본 OFF 및 타 도시 오매칭 위험**:
   - `#nav-auto-cargo` 기본값이 꺼져 있었고, `overlay/nav-poi.js`의 `matchCargoDestination`이 도시 불일치 시 다른 도시의 동일 회사(출발지 최근접)로 매칭하는 결함이 있었음.
   - `cities.json`의 도시 ID(`Frankfurt am Main`, `Nürnberg`, `München`, `Köln`)와 SDK `cityId`(`frankfurt`, `nurnberg`, `muenchen`, `koeln`) 간 표기 차이를 고려하지 못했음.
2. **노드 단위 스냅 및 고속도로 역방향 유턴 경로**:
   - Magdeburg 출발 좌표 `(2530.13, -8768.6)`는 엣지 `3063→3064` 위 **17.3 m** 지점이었으나, 기존 `RoadRouter.SnapToNode`가 81.4 m 앞 노드 `3064`만 스냅해 안내 시작 즉시 `lateralErrorM = 81.4 m`(> 75 m) 오프루트가 발생함.
   - A7 고속도로 `(-835.9, -11506.5)`에서 양방향 노드 스냅 후 첫 엣지 방향 제약 없이 반대편 `26424→26434`(`dot = -0.95`) 유턴 경로가 생성되어 고속 주행 중 역방향 재탐색 루프가 발생함.
   - 그래프 64,030노드 중 약 10,869노드가 고립 소규모 컴포넌트에 속해 회사 진입로/프리팹 말단 오스냅 위험이 존재함.
3. **도시(`1:3`) vs 일반 도로(`1:19`) 축척 차이**:
   - 실주행 로그에서 `localScale = 3.0`(**1,959프레임**, 도시·회사 인근)과 `localScale = 19.0`(**749프레임**, 일반/고속도로)이 혼재함을 확인.
   - Magdeburg → Hamburg 주행 거리 검증: `2,156.4 m × 3 + 9,570.8 m × 19 = 188.31 km` vs 게임 GPS **`186.73 km`**(오차 **0.85%**). 전구간 `1:19` 일괄 적용 시 Erfurt → Frankfurt **`281.5 km`** vs GPS **`223.7 km`**(+25.8%), Hamburg 시내 진입 **`28.3 km`** vs GPS **`5.1 km`**(+459%)로 과대 계산됨.
4. **트래커 재생성 시 재탐색 쿨다운 초기화 및 운송 종료 후 잔존 경로**:
   - `nav-guidance.js`의 `lastRerouteAt`이 재탐색 직후 `createTracker` 재생성 시 `-Infinity`로 초기화되어 정차/후진 중에도 3초 간격 반복 재탐색(총 **53회**)이 발생함.
   - `navigation.js`가 `Math.abs(speed.kph)`만 전달해 후진 음수 속도를 잃었고, `gear`/`parkingBrake`를 전달하지 않았음.
   - Frankfurt 운송 종료(`onJob=false`) 후 위치 급변(6,379 m 이동) 시 기존 화물 경로가 정리되지 않아 재탐색이 지속됨.

### 12.2 주요 변경 사항

- **화물 목적지 매칭·자동 연동** (`overlay/nav-poi.js`, `overlay/navigation.js`):
  - 악센트·구두점 정규화, 독일어 움라우트 치환(`ä/ae`, `ö/oe`, `ü/ue`, `ß/ss`), 다중어 첫 토큰 일치(`frankfurt` → `Frankfurt am Main`) 추가.
  - 도시 정보가 있으면 해당 도시 소속 회사에서만 매칭하고, 없으면 해당 도시 중심으로 폴백(타 도시 동일 회사 오매칭 차단). 도시 미확인 시 `null` 반환.
  - 화물 목적지 자동 경로 설정 기본 ON(`localStorage` 미설정 시 ON). 지도·POI·차량 위치(`!(0,0,localScale==0)`) 준비 완료 후 자동 경로 계산·복원.
  - `jobDelivered`/`jobCancelled`/`jobFinished` 또는 `onJob=false` 2프레임 연속 감지 시 `cargo` 출처 경로를 자동 정리. 수동 경로(`source: 'manual'`)는 덮어쓰지 않고 유지하며 **`화물 목적지 복귀`** 버튼 제공.
- **도로 세그먼트 매칭·방향성·혼합 축척** (`RoadRouter.cs`):
  - `EdgeSpatialGrid`(250 m 셀) 기반 세그먼트 투영 스냅(`SnapToRoad`), 트럭 방향(`heading`) 패널티, 주 강연결 컴포넌트(`InMainComponent`) 우선 선택, 페리/열차 터미널 노드 근접 폴백, 부분 엣지 폴리라인(`AppendStepPolyline`) 및 출발 엣지 즉시 유턴 패널티 추가.
  - 도시 내부(`1:3`) vs 일반 도로(ETS2 `1:19` / 영국 `1:15` / ATS `1:20`)를 엣지 단위로 적용(`graph_flag` → `city_bounds` → `city_poi_zones` [도시 중심 `<= 1,200 m` 또는 회사 POI `<= 650 m`] → `regional_default`). 현재 차량 `localScale`을 경로 전체에 일괄 적용하지 않음.
  - A* 탐색 가중치는 실제 주행시간(`TimeSec * clsMult`) / 월드 거리(`DistM`)로 분리해 `1:3` 시내 도로 우회 왜곡을 방지하고, 선택된 경로의 거리·게임 ETA·폴리라인에만 엣지별 축척을 합산.
  - 응답 JSON에 `startSnapErrorM`, `endSnapErrorM`, `startSnapType`, `endSnapType`, `scaleSource`, `cityWorldM`, `highwayWorldM` 진단 필드 추가. 게임 GPS와 자체 경로는 계속 구분 표시(거리/ETA 강제 일치 없음).
- **재탐색 안정화 및 상태 재검증** (`overlay/nav-guidance.js`, `overlay/navigation.js`):
  - `lastRerouteAtMs`/`lastReroutePos`/`lastRerouteRouteSig`/`consecutiveSameReroutes`를 트래커 외부에 유지하고 `initialLastRerouteAt`/`initialLastReroutePos`/`getRerouteState()`로 승계.
  - 정차(`< 5 km/h`), 주차 브레이크, 후진(`gear < 0` 또는 `signedSpeedKph < -0.5`), 일시정지 중 이탈 타이머 동결 및 재탐색 억제(`suppressionReason` 반환).
  - 동일 위치 재탐색 억제(`sameSpotRadiusM: 35 m`), 동일 경로 반복 시 쿨다운 백오프(`10 s → 25 s → 45 s`), 측면 이탈 히스테리시스(`75 m` 진입 / `55 m` 복귀), 양방향 세그먼트 헤딩 타이브레이크, 출발/도착 마당(35 m) 역방향 오탐 방지, 위치 급변/세이브 로드 시 상태 재검증 추가.
- **UI 사용성 개선** (`overlay/dashboard.html`, `overlay/layout.css`, `overlay/metrics.js`, `overlay/navigation.js`):
  - `'추적 중'` → **`'차량 따라가기'`** (`'따라가기 일시정지'` / `'따라가기 해제'`).
  - `'검색·경로'` → **`'목적지 검색'`**.
  - 안내 자동 시작 + 수동 **`'안내 중지'` / `'안내 재개'`** 지원.
  - 상단 1줄 상태 바(`#nav-status-bar`)에 목적지 출처(`화물 자동`/`수동`), 안내 상태, 목적지명, **`'화물 목적지 복귀'`** 버튼 표시. `nav-route` 위젯에도 출처·중지 상태 반영.
- **진단 로그 및 오프라인 재현 호환** (`NavDiagnosticLogger.cs`, `TelemetryWebSocketServer.cs`, `overlay/nav-replay.js`):
  - `cargo_match` 이벤트 허용, `drive`에 `gear`/`parkingBrake`/`jobDestCityId`/`jobDestCompanyId` 추가(기존 로그 파일과 하위 호환 유지).
  - `route` 로그에 스냅 오차·유형, `scaleSource`, `cityWorldM`, `highwayWorldM` 추가.

### 12.3 실주행 로그 수정 전후 재현 비교

실제 `%LOCALAPPDATA%\ETSTelemetryDashboard\maps\ets2\current` 지도·도로 그래프와 빌드된 `release\ETS2_Telemetry_Server.exe` `RoadRouter` + `overlay/nav-poi.js` + `overlay/nav-guidance.js`로 `D:\session_20261226_222003_9bea7f.jsonl`(2,823 `drive` 프레임)을 재현 비교함:

| 항목 | 수정 전 (원본 로그) | 수정 후 (실데이터 재현) | 비고 |
| --- | ---: | ---: | --- |
| 전체 경로 탐색 | 55회 | **7회** | 초기 2회 + 순간이동 2회 + 이탈 3회 (-87.3%) |
| 자동 재탐색 | 53회 | **5회** | Hamburg 3(순간이동 1), Frankfurt 2(순간이동 1) (-90.6%) |
| 이탈(`off_route entered`) | 65회 | **3회** | -95.4%, 운송 종료 후 재탐색 **0회** |
| Magdeburg 출발 스냅 오차 | 81.4 m (노드) | **17.3 m (세그먼트)** | 즉시 오프루트 해소 |
| Magdeburg → Hamburg 거리 | 299.5 km (GPS 187.0 km) | **188.0 km** (GPS 187.0 km) | +0.5%, `1:19/1:3` |
| Erfurt → Frankfurt 거리 | 281.5 km (GPS 223.7 km) | **213.5 km** (GPS 223.7 km) | -4.6%, `1:19/1:3` |
| Hamburg 시내 진입(`#1151`) | 28.3 km (GPS 5.1 km, +459%) | **5.3 km** (GPS 5.0 km, +6.0%) | 도시 `1:3` 반영 |
| 화물 목적지 자동 매칭 | 미동작(기본 OFF) | **2건 모두 `exact`** | DFH (Hamburg), Sanbuilders (Frankfurt am Main) |
| 운송 종료 후 경로 정리 | 잔존 → 재탐색 발생 | **2건 즉시 자동 정리** | `13:47:03`, `13:55:50` |

- **주행 중 1분 간격 체크포인트(Magdeburg → Hamburg 고속도로 구간)**: GPS `216.4 km` vs 자체 `217.3 km`(+0.4%), `186.6 km` vs `187.5 km`(+0.5%), `141.5 km` vs `142.4 km`(+0.6%), `84.7 km` vs `85.7 km`(+1.2%), `46.8 km` vs `47.8 km`(+2.1%).

### 12.4 빌드 및 자동화 검증 결과

- `.\build_fast.bat --no-pause`: **PASS** (`C++ 스킵`, `C# 재빌드`, `MapGen 스킵`, 웹 복사 7→0/유지 29, 26.6초; 전체 재빌드 미사용).
- `node tests/nav-unit.cjs`: **PASS** (타 도시 동일 회사 오매칭 차단, 움라우트·다중어 매칭, 트래커 재생성 간 쿨다운 유지, 정차/주차/후진/일시정지 억제, 동일 위치 억제, 히스테리시스, `computeRouteSignature`, `NavReplay` 구/신 로그 호환).
- `tests/dashboard-smoke.ps1 -Overlay overlay`: **PASS** (세그먼트 스냅, 도시 `1:3` + 고속도로 `1:19` 혼합 축척, 실데이터 5구간, `NavDiagnosticLogger` 신규 필드, Chromium `driveWithGraph`: 자동 안내 시작·중지/재개·수동 경로 보호·화물 목적지 복귀·운송 종료 자동 정리·이탈 재탐색 및 쿨다운 유지·재연결 보존).
- `tests/dashboard-smoke.ps1` (배포본 `release/` nomap 모드): **PASS** (`목적지 검색`, `차량 따라가기`, `#nav-auto-cargo` 기본 ON, 기존 위젯/프로필/일지/오프라인 재현).

### 12.5 실제 게임 주행 미검증 항목

1. ETS2 실제 주행 중 **도시 `1:3` ↔ 고속도로 `1:19` 경계**(복잡한 분기점·외곽 산업단지·영국 `1:15` 혼합 구간)에서의 실제 남은 거리/ETA 체감 정확도.
2. 게임 내 잦은 **정차·주차·후진·트레일러 도킹·회사 마당 기동** 시 오탐/오재탐색 억제 체감 및 실제 SDK `gear`/`parkingBrake` 값 연동 확인.
3. 실제 **화물 수주/변경/완료/취소 및 빠른 이동(Quick Job·페리·차고 이동)** 직후 자동 경로 계산·정리 타이밍과 UI(`화물 목적지 복귀`, `안내 중지`/`안내 재개`) 조작감.
4. **신규 진단 로그 필드**(`cargo_match`, `gear`, `parkingBrake`, `startSnapErrorM`, `scaleSource`)가 실제 주행 세션 `.jsonl`에 정상 기록되는지 및 오프라인 재현 호환성 확인.
5. **확장 맵 DLC, 지도 MOD, ATS(`1:20` / `1:3`)** 설치 환경에서의 도로 그래프·축척·POI 매칭 검증.

## 13. 전체 경로 지도와 주행 안내 지도

### 13.1 상태 및 화면 구성

- `navigation.js`가 차량·운송·목적지·경유지·현재 경로·안내·재탐색을 한 번 처리합니다. `nav-maps.js`는 두 OpenLayers 뷰에 동일한 타일 소스, POI, 차량, 핀, 경로 지오메트리를 연결합니다. 지도 위치·회전·확대·추적 유예·스타일은 뷰마다 독립적입니다.
- 기존 `nav`는 전체 경로 지도입니다. 새 `nav-drive`는 주행 안내 지도입니다. 내비게이션 기본 프로필은 두 지도를 함께 배치합니다. 기존 프로필의 위젯 추가·제거와 화면별 배치는 유지됩니다. 버전 1 JSON은 기존 항목에 빠진 지도 설정만 기본값으로 채웁니다.
- 지도 클릭과 검색은 하나의 목적지 선택 패널을 사용합니다. 경로 모드, 안내 중지·재개, 경로 삭제, 화물 복귀도 같은 상태에 적용합니다. 수동 경유지 추가 시 화물 자동 안내를 수동 경로로 전환합니다.
- `NavGuidance`의 투영 좌표와 세그먼트 인덱스에서 경로를 분할합니다. 지나온 구간은 회색, 남은 구간은 설정 색상으로 그립니다. 페리·열차는 구간 끝 정점의 플래그로 점선을 유지합니다. 재탐색 시 출발 핀은 유지하고 경로선은 새 탐색 결과에 맞춰 갱신합니다.
- 숨김·제거 시 지도 타깃과 레이어의 소스 연결, 상호작용을 해제합니다. 두 지도 모두 숨겨도 안내와 재탐색은 계속됩니다. 지도 재표시 시 현재 경로와 진행 위치를 복원합니다.

### 13.2 화물과 확대 기준

- SDK `job.cargoLoaded`가 false이면 `job.source`를 픽업지로, true이면 `job.destination`을 배송지로 사용합니다. 단계와 도시·회사 식별자가 바뀌면 이전 자동 경로와 진행 중인 요청을 무효화합니다. 미확인 회사와 중복 매칭은 자동 안내에서 제외합니다. 회사 정보 없이 도시만 제공되면 도시 중심으로 표시합니다.
- 진단 로그의 `drive`에 `cargoLoaded`와 `jobSourceCity`·`jobSourceCityId`·`jobSourceCompany`·`jobSourceCompanyId`를 추가했습니다. 구형 로그에서 적재 여부는 null입니다. 오프라인 재현은 라이브 화물 자동 설정과 재탐색 요청을 억제합니다.
- `RoadRouter`는 기존 6개 정점 필드에 진입 구간의 `RoadClass`를 7번째 값으로 추가했습니다. 기존 응답은 속도와 회전 정보를 사용합니다. 고속도로 등급 2 또는 고속 구간은 타일 최대 줌을 기준으로 하고, 일반 주행은 한 단계, 회전 접근은 두 단계 확대합니다. 회전 접근은 월드 거리 75 m 진입·105 m 해제 기준입니다. 주행 지도는 차량을 높이의 74% 지점에 놓습니다.
- 기존 타일 그리드를 그대로 사용하고 뷰만 최대 2단계(4배) 더 확대합니다. 수동 확대 후 12초간 자동 줌을 유예하고 드래그 후 6초간 추적을 유예합니다. 경로선은 도로 그래프에서 계산된 폴리라인을 벡터로 표시합니다. 주변 도로는 기존 타일 해상도에 따라 흐려질 수 있습니다. 전체 그래프 전송과 추가 타일 생성을 생략했습니다.

### 13.3 검증 결과

- `build_fast.bat --no-pause`로 서버를 증분 빌드했습니다. C++과 MapGenerator는 재사용했습니다. 이후 웹 변경은 `update_overlay.bat --no-pause`로 반영했습니다. 내장 지도 미포함 배포본과 기존 생성 지도 캐시를 유지했습니다.
- `node tests/nav-unit.cjs`와 `tests/dashboard-smoke.ps1 -Overlay overlay`에서 축척·경로 스냅·도로 등급·진단 로그·구형 로그 호환, 두 지도 동시 및 단독 사용, 적재 단계 변경, 매칭 실패, 수동 경유지, 재탐색·재연결, 프로필 전환, 크기·확대 조절을 검증했습니다.
- 기존 로그 `session_20261226_222003_9bea7f.jsonl`의 2,823개 주행 프레임을 로컬 ETS2 도로 그래프와 빌드된 `RoadRouter`, `NavPoi`, `NavGuidance`로 재현했습니다. 회사 정확 일치 2건, 경로 계산 7회(초기 2회, 순간이동 2회, 측면 이탈 3회), 이탈 진입 3회, 종료 후 재탐색 0회였습니다. 해당 로그는 적재 상태를 기록하기 전 자료이므로 픽업 전환은 모의 프레임으로 검증했습니다.
- Chromium 1440×900, 내장 타일 및 모의 경로, 60프레임 기준 메인 스레드 작업 시간은 두 지도 614 ms / 전체 경로 지도 단독 255 ms였습니다. JS 힙은 각각 3,599 KiB / 3,799 KiB였습니다. 단독 화면에서 주행 안내 지도를 10회 추가·제거한 전후 GC 후 DOM 노드는 2,326 → 2,324개, JS 힙은 3,751 → 3,798 KiB였습니다. 해당 구간에서 추가 경로 요청은 0회였습니다. 단일 측정으로 장시간 누수 여부까지 판단하기는 어렵습니다.
- GPU 비활성화 옵션을 제거한 별도 Chromium 실행에서 이동·회전을 포함한 360프레임을 약 6초간 재생했습니다. Windows GPU Engine 카운터의 Chrome 프로세스 3D·Copy 합산 사용률(1초 간격 4회)은 두 지도 1.815~1.862%, 전체 경로 지도 단독 1.303~1.346%였습니다. 메인 스레드 작업 시간은 각각 1,588 ms와 1,040 ms였습니다. 기본 테스트는 GPU를 비활성화합니다.
- 내장 지도 미포함 `release/overlay`를 대상으로 한 `tests/dashboard-smoke.ps1`도 통과했습니다. 생성 지도와 내장 지도가 모두 없을 때 지도 생성 안내와 설정 진입을 확인했습니다.

### 13.4 실주행 미검증

- 실제 화물 수주·픽업·배송·취소 시 SDK 상태 전환, 프로그램 재시작 후 자동 안내, 장거리 이동·페리·고속도로 진출입에서의 두 지도 정렬과 줌 체감.
- ATS, 확장 DLC, 지도 MOD, 버스·승용차 MOD 및 실기기 터치 조작. 지도에 포함된 도로·시설 범위에서 수동 목적지를 지원합니다.
- 게임과 대시보드를 동시에 실행한 환경의 GPU 부하 및 장시간 주행 중 메모리 사용량.

## 14. 해상도 전환과 지도 조작

같은 프로필의 위젯 구성과 디자인을 공유하고 창 해상도별로 위치와 크기를 저장합니다. 기존 프로필의 변환 기준과 JSON 호환 방식은 [대시보드 개발 문서](dashboard-development.md#위젯과-지도-유지보수)에 정리했습니다.

두 지도의 상단에는 목적지 검색과 ⋯ 메뉴를 표시합니다. 메뉴에서 차량 따라가기, 확대·축소를 조작하고 전체 경로 지도에서는 전체 경로 맞춤과 궤적 초기화도 사용할 수 있습니다. 수동 이동 중에는 ↺ 버튼으로 전체 경로 또는 차량 위치로 바로 돌아갈 수 있습니다. 드래그나 두 손가락 제스처가 끝난 뒤 6초간 추적을 유예하고, 휠·터치 확대와 축소 후 12초간 자동 줌을 유예합니다. 지도 크기가 줄면 안내 글자, 마커와 경로선의 표시 크기를 제한합니다.

### 자동 검증

- `node tests/nav-unit.cjs` 통과. 경로 매칭, 이탈·재탐색 제어, 축척, 진단 로그 재현을 확인했습니다.
- `tests/dashboard-smoke.ps1 -Overlay overlay` 통과. Chromium에서 모의 화물 안내 중 1920×1080, 1600×900, 1366×768, 1440×900으로 전환했습니다. 두 지도와 안내 상태를 유지했고 추가 경로 요청, 위젯 겹침, 화면 밖 배치 및 세로 스크롤이 없었습니다. 브라우저 창 상태를 전체 화면으로 바꿨다가 복원했습니다.
- 마우스 드래그 후 6초 경과를 모의해 자동 복귀를 확인했습니다. 휠·두 손가락 확대, 즉시 복귀, ⋯ 메뉴의 차량 추적·전체 경로, 지도 클릭, 검색·수동 경유지, 화물 복귀, 픽업·배송 전환 및 이탈 재탐색을 확인했습니다.
- 구형 프로필의 위젯 제거·숨김·색상·지도 설정, 해상도별 크기 편집, 추가·제거 공유, 기본값 복원, JSON 교환, 페이지 재로드 후 설정 복원을 확인했습니다.
- `update_overlay.bat --no-pause`로 웹 파일 6개를 반영했습니다. `tests/dashboard-smoke.ps1`로 내장 지도 미포함 배포본의 지도 생성 안내, 설정, 진단과 오프라인 재현을 확인했습니다.

### 실제 환경 미검증

- 물리 모니터 간 이동, 서로 다른 Windows 배율, F11 키 입력과 실제 터치 기기의 동작.
- ETS2·ATS 실주행 중 화물 수신, 경로 변경·재탐색 및 지도 전환, 버스·승용차 MOD에서 수동 안내.
- 운영 서버와 브라우저를 완전히 종료한 뒤 재실행할 때의 설정 복원.
