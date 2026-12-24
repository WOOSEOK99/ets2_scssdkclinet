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
| 통합 검증·문서 | `nav-unit.cjs`, `dashboard-smoke.ps1`, `dashboard-browser.cjs`, 최종 `build_release.bat` 및 문서 반영 | **PASS** | 문서 커밋 |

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
- **축척 참고**: 도로 그래프의 거리는 ETS2/ATS 월드 좌표계(미터, ETS2 유럽 대륙 약 1:19 축척 적용 전) 기준이며, 페리 연결 거리는 `def/ferry/connection/` 메타데이터를 반영합니다. 따라서 게임 SDK GPS의 축척 환산 거리와 수치가 다를 수 있으며 UI에서 **`게임 GPS`**와 **`자체 경로`**를 명확히 구분해 표시합니다.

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

### 6.2 음성 방향 안내 (Voice Guidance)
- **기술 가능성**: **높음 (브라우저 기반 오프라인 가능)**.
  - Web Speech API(`window.speechSynthesis`)를 사용하면 별도 서버·네트워크 없이 로컬 OS TTS 음성으로 한국어/영어 안내 가능.
  - 거리 단계별 발화 규칙 예: 500 m(사전 예고) → 120 m(직전 안내) → 통과/이탈/재탐색/도착.
- **제약 / 주의점**:
  - Windows Chrome/Edge, Android Chrome, iOS Safari 간 한국어 음성 설치 여부·자동 재생 정책(최초 사용자 클릭 제스처 필요)이 다름.
  - 모바일 절전/백그라운드 탭에서 발화가 지연되거나 중단될 수 있음.
- **권장 접근**: 설정 토글(기본 OFF) + 음성 미지원 시 짧은 비프음(Web Audio API) 또는 사전 녹음 오디오 폴백.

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

## 8. 실제 게임에서 사용자가 확인할 항목

1. `release\ETS2_Telemetry_Server.exe` 실행 후 **서버 설정 → 지도 관리**에서 ETS2 `1.62.4.2` 생성 지도 상태(도시 78 / 회사 483 / 시설 2,494)가 정상 표시되는지 확인.
2. ETS2 실제 주행 중 **생성된 지도 타일 위 트럭 위치·방향·도로 정렬**이 게임 내 미니맵과 일치하는지 확인.
3. 화물 수주 시 **현재 화물 목적지 자동 매칭**이 실제 목적지 회사 마당 좌표와 일치하는지 확인.
4. 주행 중 **자체 경로 안내**를 켜고 회전 교차로 방향(좌/우회전, 분기점), 75m 이탈 후 자동 재탐색, 목적지 도착 알림을 실제 도로에서 확인.
5. **Calais ↔ Dover / 항구 페리** 이용 시 페리·열차 점선 경로와 실제 이동이 일치하는지 확인.
6. 확장 맵 DLC가 설치된 ETS2 및 **ATS** 설치 환경에서 지도 생성, POI 검색, 도로 그래프 연결률을 확인.
7. 모바일 LAN 접속 시 독립 위젯(`nav-turn`, `nav-eta`, `nav-route`)의 터치 배치 및 비루프백 지도 생성/복구 차단을 확인.

---

## 9. 미완료 항목 및 재개 지점

- **ATS 실데이터 생성 및 라우팅**: 이 PC에 ATS가 미설치되어 미검증. ATS 설치 후 `MapGenerator.exe --game ATS` 또는 서버 설정의 **지도 생성/업데이트**로 바로 검증 가능.
- **확장 맵 DLC / 지도 MOD**: 현재 기본 맵(`dlc_*.scs` 96개 중 맵 확장 DLC 없음) 기준 검증 완료. 향후 `mod\` 자동 스캔 및 로드 순서 UI 확장 시 `TsMapper(gameDir, mods)`의 두 번째 인자를 연결하면 됨.
- **NAV 6~7**: 차선 안내·음성 안내 구현은 미착수(6절 기술 조사 완료).
- **최종 구현 커밋 SHA**: `git rev-parse HEAD`로 확인.
