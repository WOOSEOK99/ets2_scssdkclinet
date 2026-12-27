# ETS2 / ATS 텔레메트리 대시보드 서버

<p align="center">
  <img src="images/dashboard.png" alt="대시보드 미리보기" width="100%"/>
</p>

---

## 🔗 원본 참조 (원본 저장소)

이 프로젝트는 다음 오픈소스 프로젝트들을 기반으로 제작되었습니다.

| 역할 | 저장소 |
|---|---|
| **SCS SDK 플러그인 (C++)** | [nlhans/ets2-sdk-plugin](https://github.com/nlhans/ets2-sdk-plugin) (원본) |
| **SCS SDK C# 클라이언트** | [RenCloud/scs-sdk-plugin](https://github.com/RenCloud/scs-sdk-plugin) |
| **ETS2 지도 타일 및 내비게이션** | [mike-koch/ets2-mobile-route-advisor](https://github.com/mike-koch/ets2-mobile-route-advisor) |
| **ETS2 지도 타일 및 내비게이션 최신맵 주소** | [Unicor-p/SCS_Map_Tiles](https://github.com/Unicor-p/SCS_Map_Tiles) |

---

## ✨ 원본 대비 수정/추가 사항

### C# 서버 (`TelemetryWebSocketServer.cs`)
- WebSocket 기반 실시간 텔레메트리 데이터 스트리밍 서버 직접 구현
- `overlay/`의 대시보드 리소스와 지도 타일을 HTTP로 제공
- **연결 시작**을 누르면 `http://127.0.0.1:25555/`에서 웹 대시보드를 엽니다.

### 대시보드 UI (`overlay/dashboard.html`)
- 기존 단순 텍스트 출력 → **완전한 프리미엄 실시간 대시보드**로 전면 재설계
- **주행 클러스터**: 속도계/RPM 원형 게이지 (SVG 애니메이션), 크루즈 컨트롤 상태, 기어 표시
- **내비게이션 맵**은 OpenLayers에서 ETS2·ATS 타일을 게임별로 표시하며 트럭 위치와 방향을 추적합니다.
- **차량 파손도**: 엔진·미션·섀시·캐빈·타이어·트레일러 개별 파손 게이지 및 제동 조작 바 표시
- **현재 운송 작업**: 경로, 화물, 무게, 예상 수익, 납품 기한 표시
- **연료 정보**: 디젤 잔량(L/주행가능km), 요소수, 총 주행거리를 RPM 게이지 하단에 배치
- **자동차 조명 그래픽**: SVG 트럭 도형으로 전조등·깜빡이·주차등 실시간 시각화
- **시스템 경고 패널**: 속도위반 벌금, 연료 부족, 요소수 부족, 에어 부족 실시간 토스트 알림
- **위젯 설정**에서 표시, 위치, 크기, 강조색과 프로필을 관리합니다. 브라우저에 자동 저장되며 JSON으로 옮길 수 있습니다.
- **운송 일지**는 운송, 벌금, 확인 가능한 비용과 주유량을 SQLite에 기록합니다. 게임별 통계와 CSV를 제공합니다.
- 다크 모드 프리미엄 디자인 (CSS 커스텀 속성, 그라디언트, 트랜지션 애니메이션)

---

## 📋 전체 구조

```
ets2_scssdkclinet/
├── scs-telemetry/          # C++ 게임 플러그인 소스
│   └── vs2012/             # Release x64 빌드 프로젝트
├── scs-client/             # C# SDK 클라이언트 + 서버
│   └── C#/SCSSdkClient.Demo/
├── overlay/                # 대시보드 웹 UI
│   ├── dashboard.html          ← 메인 대시보드
│   └── map/                    ← ETS2·ATS 지도 타일 및 OpenLayers
│       ├── maps/ets2/tiles/    ← ETS2 지도 타일 (zoom 0~8)
│       ├── maps/ats/tiles/     ← ATS 지도 타일 (zoom 0~7)
│       ├── maps/ets2/js/       ← OpenLayers (ol.js)
│       └── img/                ← 트럭 마커 이미지
├── images/                 # README 이미지
├── build_release.bat       # 릴리즈 빌드 스크립트 (내장 지도 타일 포함)
├── build_release_nomap.bat # 릴리즈 빌드 스크립트 (내장 지도 타일 제외)
└── release/                # 빌드 결과물 (배포용)
    ├── ETS2_Telemetry_Server.exe
    ├── overlay/
    └── plugins/
        └── scs-telemetry.dll
```

---

## 🚀 사용법

### 1단계: 게임 플러그인 설치

게임을 종료하고 `release/ETS2_Telemetry_Server.exe`의 **서버 설정**을 엽니다. Steam에서 찾은 경로를 사용하거나 게임 폴더를 직접 선택하고 **설치**를 누릅니다. 업데이트할 때 기존 DLL을 같은 폴더에 백업합니다. **이전 DLL 복구**로 교체 이전 상태를 복원할 수 있습니다.

수동으로 설치하려면 `release/plugins/scs-telemetry.dll`을 아래 경로에 복사합니다. `plugins` 폴더가 없으면 생성합니다.

**ETS2 (유로 트럭 시뮬레이터 2)**
```
<Steam 라이브러리>\steamapps\common\Euro Truck Simulator 2\bin\win_x64\plugins\scs-telemetry.dll
```

**ATS (아메리칸 트럭 시뮬레이터)**
```
<Steam 라이브러리>\steamapps\common\American Truck Simulator\bin\win_x64\plugins\scs-telemetry.dll
```

> 처음 게임 실행 시 "SDK 플러그인이 활성화되었습니다" 메시지가 뜨면 OK를 누르세요. 이후에도 매 실행마다 표시됩니다.

---

### 2단계: 서버 실행

<p align="center">
  <img src="images/ets2_server.png" alt="서버 실행 화면" width="500"/>
</p>

`release/` 폴더에서 `ETS2_Telemetry_Server.exe`를 실행합니다.

- **연결 시작**을 누르면 `http://127.0.0.1:25555/`의 대시보드가 열립니다. 게임 실행 여부, SDK 수신 여부와 브라우저 WebSocket 연결을 별도로 확인할 수 있습니다.
- 서버는 시작 시 URL 예약을 확인하고, `127.0.0.1`과 `localhost` 모두에서 대시보드가 HTTP 200으로 응답하면 브라우저를 엽니다.
- 권한 오류가 발생하면 **URL 권한 해결**에서 **예**를 선택하세요. 설정 작업에만 관리자 권한을 요청하며 기존 계정의 권한을 유지합니다. `http://+:25555/` 예약을 제거할 때는 별도 확인을 받고 복구 명령을 관리자 계정의 `%LOCALAPPDATA%\ETS2-urlacl-*.txt`에 저장합니다.
- 서버를 먼저 실행한 뒤 게임을 시작하는 것을 권장합니다.
- 서버 창을 닫으면 연결이 종료됩니다.

---

### 3단계: 게임 실행 및 대시보드 확인

<p align="center">
  <img src="images/dashboard.png" alt="대시보드 화면" width="100%"/>
</p>

ETS2/ATS를 실행하면 실시간으로 다음 정보가 대시보드에 표시됩니다.

| 패널 | 표시 정보 |
|---|---|
| 🚗 **주행 클러스터** | 속도, RPM, 기어, 크루즈 컨트롤, 디젤/요소수/주행거리 |
| 🗺️ **내비게이션** | 게임별 지도, 트럭 위치·방향, 제한속도, 남은 거리·시간 |
| 📦 **현재 운송 작업** | 경로, 화물, 무게, 예상 수익, 납품 기한 |
| 🔧 **차량 파손도** | 엔진/미션/섀시/캐빈/타이어/트레일러 파손도, 스티어링/엑셀/브레이크/클러치 바 |
| 💡 **자동차 조명** | 전조등(상·하향등), 방향지시등, 주차등 SVG 시각화 |
| ⚠️ **시스템 경고** | 연료 부족, 요소수 부족, 에어 부족, 속도위반 벌금 알림 |

**레이아웃 편집**은 웹 대시보드의 **설정 → 레이아웃 편집**에서 시작합니다. 위젯의 **이동**과 우측 아래 핸들을 드래그하거나, 해당 버튼에 포커스를 둔 채 방향키를 누릅니다. **편집 종료**를 누르면 주행 중 배치가 잠깁니다. 브라우저마다 프로필을 저장합니다. 위젯 구성·표시 여부·디자인은 같은 프로필의 모든 화면에 적용되며 위치와 크기는 창 해상도별로 저장됩니다.

**기기 접속**은 서버 프로그램의 **서버 설정**에서 LAN을 켠 뒤 **연결 시작**을 누릅니다. 프로그램 로그의 접속 주소를 같은 네트워크에 있는 기기에서 열거나 웹 설정의 **기기 접속 QR**을 스캔합니다. Windows가 LAN 주소 등록을 거부한 경우에는 관리자 권한으로 해당 주소만 URL 예약할 수 있습니다. 자세한 절차는 [개발 및 검증 문서](guides/dashboard-development.md)를 참고하세요.

**운송 일지**는 웹 설정 또는 운송 일지 위젯에서 엽니다. 오늘·이번 주·이번 달·전체 통계, 개별 운송 상세와 운송·이벤트 CSV를 제공합니다. DB는 `%LOCALAPPDATA%\ETSTelemetryDashboard\trips.db`에 저장합니다. 주유 비용처럼 SDK에서 수집할 수 없는 비용은 빈 값으로 표시합니다.

---

## 🛠️ 빌드 방법 (개발자용)

### 사전 요구사항
- Windows 10/11 및 .NET Framework 4.8 개발자 팩
- Visual Studio 또는 Build Tools 2022 이상, **C++를 사용한 데스크톱 개발**의 x64 도구 및 Windows SDK

### 릴리즈 빌드

```bat
.\build_release.bat
```

변경된 구성요소만 빠르게 갱신하거나 웹 리소스만 복사하려면 다음 스크립트를 사용합니다 (모두 `--no-pause` 지원).

| 스크립트 | 역할 |
| --- | --- |
| `build_release.bat` | C++, C#, `MapGenerator`(+`libdeflate`) 전체 빌드 및 지도 타일 포함 최종 `release\` 게시 |
| `build_release_nomap.bat` | `build_release.ps1 -Mode Full -ExcludeBuiltinMaps`로 ETS2/ATS 내장 지도 타일을 제외하고 배포본 게시 (OpenLayers, `MapGenerator`, 관련 리소스 유지, 사용자 생성 지도 캐시 미변경) |
| `build_fast.bat` | 변경된 구성요소만 증분 빌드하고 지도 타일 복사 없이 `release\` 갱신 (내장 지도 포함/미포함 배포본 모두 지원) |
| `update_overlay.bat` | 컴파일 없이 HTML/CSS/JS 웹 리소스만 증분 복사 및 삭제·이름변경 동기화 (내장 지도 포함/미포함 배포본 모두 지원) |

> 내장 지도 미포함 배포본(`build_release_nomap.bat`)은 `%LOCALAPPDATA%\ETSTelemetryDashboard\maps\`의 기존 생성 지도를 건드리지 않으며, 생성 지도와 내장 지도가 모두 없으면 대시보드와 서버 설정에 **지도 생성 안내**(웹 **설정 → 지도 관리** / 데스크톱 **서버 설정**)가 표시됩니다.

### 화물 운송 내비게이션과 지도 위젯

- **전체 경로 지도**(`nav`)와 **주행 안내 지도**(`nav-drive`)를 내비게이션 프로필에서 함께 사용하거나 설정 → 위젯에서 따로 추가할 수 있습니다. 기존 프로필은 저장된 배치를 유지합니다.
- 전체 경로 지도는 출발지·차량·경유지·목적지를 표시하고 지나온 구간을 회색으로 구분합니다. 경로가 바뀌면 자동으로 맞춥니다. 지도 상단의 **⋯**에서 차량 따라가기, 전체 경로, 확대·축소와 궤적 초기화를 사용할 수 있습니다.
- 지도를 드래그하면 6초 후 추적을 재개합니다. 휠과 두 손가락으로 확대·축소하면 자동 줌을 12초간 유예합니다. 수동 조작 중 표시되는 **↺**를 누르면 차량 위치 또는 전체 경로로 바로 복귀합니다.
- 주행 안내 지도는 차량을 하단 중앙에 두고 진행 방향을 위로 표시합니다. 교차로 접근 시 확대하고 고속도로·고속 주행 시 축소합니다. 다음 회전·거리와 자체 경로 ETA를 표시하며 속도와 제한속도는 각각 숨길 수 있습니다.
- 각 위젯의 **디자인**에서 확대 단계, 자동 줌, 회전, 경로선 색상·굵기, 차량 마커, 도시·시설 POI, 안내 글자 크기를 조절합니다. 위젯 크기와 지도 확대는 별도로 저장되며 기존 버전 1 JSON을 가져올 수 있습니다.
- 생성 지도에서 화물 자동 안내는 기본 ON입니다. SDK의 적재 상태에 따라 픽업 회사에서 배송 회사로 전환합니다. 회사가 지정된 경우 정확히 확인된 위치만 사용합니다. 운송 완료·취소 시 자동 경로를 정리합니다.
- 자유 주행 및 버스·승용차 MOD는 **돋보기** 또는 지도 클릭으로 수동 안내를 시작할 수 있습니다. 수동 목적지와 경유지는 화물 변경 시에도 유지되며 **화물 복귀**로 전환할 수 있습니다. 안내 중지·재개와 경로 삭제는 목적지 검색 패널에서 가능합니다.

- **최신 지도 생성 및 관리**: Steam 설치 경로의 ETS2/ATS 게임 파일에서 MIT `TsMap` 기반 `MapGenerator.exe`로 최신 타일·도시·회사·시설 POI·도로 그래프를 `%LOCALAPPDATA%\ETSTelemetryDashboard\maps\<ets2|ats>\`에 생성합니다 (서버 재컴파일 불필요, 실패·취소 시 기존 정상 지도 유지, 미생성 시 내장 지도 폴백).
- **검색 및 POI**: 도시·국가·회사·주유소·휴게소·정비소·차고·페리·열차 검색, 가까운 시설 조회, POI 카테고리 토글, 지도 클릭 목적지/경유지 선택, 현재 운송 화물 목적지 회사 자동 매칭.
- **지도 축척 반영 경로 탐색 및 실시간 안내**:
  - 도로·`.ppd` 프리팹 `navi_node`·페리/열차 그래프 기반 A* 경로 탐색(최단거리/고속도로 우선, 일방통행, 다중 경유지).
  - ETS2 유럽 대륙 `1:19`, 영국 `1:15`, ATS `1:20` 축척을 반영해 게임 내 예상 거리/ETA와 실주행 예상 시간을 함께 계산하며, 페리·열차 연결의 게임 스케일 거리를 혼합 보정합니다.
  - 게임 SDK GPS 수치와 자체 경로 수치를 UI·위젯에서 명확히 구분 표시합니다.
  - 프리팹 구간 통합·로컬 곡선 접선 기반 교차로/고속도로 진출입 회전 안내 정확도를 개선했으며, 차선 안내는 검증된 신뢰 데이터(`lanes.reliable === true`)가 있을 때만 표시합니다.
  - 측면 이탈(`75 m`)과 역방향 주행을 감지하고 3초 지속 시 자동 재탐색합니다. 기본 10초 쿨다운과 반복 재탐색 시 25초·45초 대기, 정차·후진·일시정지 중 억제, 지난 경유지 자동 제외와 일시적 실패 시 기존 경로 유지를 지원합니다.
  - 두 지도는 하나의 경로와 실시간 안내 상태를 공유합니다. 수동 줌 유예, 추적 일시정지·해제, 연결 해제·재연결 시 경로 보존 및 WebSocket 지수 백오프를 적용했습니다.
  - 독립 위젯 3종(`nav-turn`, `nav-eta`, `nav-route`) 제공.
- **음성 안내 정책**: 별도 TTS 엔진은 구현하지 않고 ETS2/ATS 자체 음성 안내 및 음성 MOD 사용을 우선합니다.
- **자동 진단 로깅 및 오프라인 재현**:
  - 주행 데이터(기본 1초 간격)와 경로 탐색·회전 안내·이탈·재탐색·연결 전환·예외(즉시)를 비동기 큐로 `%LOCALAPPDATA%\ETSTelemetryDashboard\logs\navigation\<YYYY-MM-DD>\session_*.jsonl`에 자동 저장합니다.
  - 최근 14일 보관 및 전체 100 MB 용량 제한을 자동 유지합니다.
  - 설정(웹 설정 모달 및 데스크톱 **서버 설정**)에서 자동 로깅 ON/OFF(기본 ON), 로그 폴더 열기, 진단 로그 ZIP 내보내기, 저장된 세션 또는 로컬 `.jsonl` 파일 기반 오프라인 주행 재현(재생/일시정지/배속/탐색/이벤트 점프)을 제공합니다.
- 상세 설계, 외부 라이선스([THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)), 실측 결과, 실게임 검증 항목은 [내비게이션 개발 문서](guides/navigation-development.md)를 참고하세요.

스크립트가 Visual Studio를 찾아 C++ Release x64와 C# 서버를 새로 빌드하고, DLL 아키텍처와 필수 파일을 확인한 뒤 `release/`에 게시합니다. 이전 배포본은 해당 빌드의 `build/release-…/previous/`에 남습니다. 자동 실행에는 `build_release.bat --no-pause`를 사용합니다.

자동화 검증은 `powershell -NoProfile -File tests/dashboard-smoke.ps1`로 실행합니다. 브라우저 검증에는 Node.js 22 이상과 Chrome 또는 Edge가 필요합니다. 구현 범위, SDK 데이터 단위, 검증 기록과 실기기 확인 항목은 [개발 및 검증 문서](guides/dashboard-development.md)에 기록합니다.

```
release/
├── ETS2_Telemetry_Server.exe
├── SCSSdkClient.dll
├── overlay/
│   ├── dashboard.html
│   └── map/  (지도 타일)
└── plugins/
    └── scs-telemetry.dll
```


---

## 개발 및 검증 현황

요청한 10단계의 소스 구현, 자동화 검증 및 문서 반영을 마쳤습니다. **실제 게임과 모바일 실기기 연동은 확인이 남아 있습니다.** 최신 구현 및 테스트 커밋은 `ef671f475064f581fcb584d4d312be70d4892e25`입니다. 현재 HEAD는 `git rev-parse HEAD`로 확인할 수 있습니다.

| 구분 | 검증 결과 |
| --- | --- |
| 빌드 | Visual Studio 2026의 MSBuild로 Release x64 플러그인, .NET Framework 4.8 서버와 Debug 서버 빌드 성공. DLL 버전 `12.0.0.0`, PE32+ x64 확인 |
| 배포본 | `release/ETS2_Telemetry_Server.exe`, `release/plugins/scs-telemetry.dll` 생성. 오버레이 파일 109,823개의 경로 일치 확인 |
| 서버·일지 | 임시 게임 폴더에서 DLL 설치·교체·복구, 로컬 HTTP 및 WebSocket 2개 동시 연결, SQLite 재시작·중복 방지·상태 변경·비용·CSV 테스트 통과 |
| 브라우저 | Chromium 모의 데이터로 기존 계기판, 파손·입력·조명, 스마트 경고, ETS2·ATS 지도, 프로필·JSON·크기 변경, 세로 화면 터치 편집, 일지 및 QR 렌더링 확인 |
| 현장 확인 | 실제 Steam 자동 검색, 게임 실행 중 교체 차단, 실제 SDK 값·지도 좌표·이벤트와 모바일 LAN 연결은 미검증. 이 PC에서는 일반 사용자 권한으로 LAN IP 등록이 거부됨 |

기능별 변경 파일, 검사 범위, 알려진 제약과 실제 게임에서 확인할 절차는 [개발 및 검증 문서](guides/dashboard-development.md)에 정리했습니다.

## ❓ 자주 묻는 질문

**Q. 대시보드가 아무 데이터도 안 나와요.**
> 서버가 실행 중인지 확인하고, 게임이 실행 중인 상태에서 새로고침(F5)을 눌러보세요.

**Q. 지도가 표시되지 않아요.**
> `overlay/map/` 폴더가 올바르게 복사되었는지 확인하세요. 서버 콘솔 창에서 404 오류가 보이면 타일 파일 경로를 점검하세요.

**Q. 게임 맵과 지도 위치가 다르게 표시돼요.**
> 내장 ETS2 타일은 1.48이며 ATS 타일의 게임 버전은 기록이 없습니다. 이후 지도 변경이나 지도 모드의 위치는 타일과 어긋날 수 있습니다.

---

---
---

# ETS2 / ATS Telemetry Dashboard Server

<p align="center">
  <img src="images/dashboard.png" alt="Dashboard Preview" width="100%"/>
</p>

---

## 🔗 Original References

This project is built upon the following open-source projects.

| Role | Repository |
|---|---|
| **SCS SDK Plugin (C++)** | [nlhans/ets2-sdk-plugin](https://github.com/nlhans/ets2-sdk-plugin) (original) |
| **SCS SDK C# Client** | [RenCloud/scs-sdk-plugin](https://github.com/RenCloud/scs-sdk-plugin) |
| **ETS2 Map Tiles & Navigation** | [mike-koch/ets2-mobile-route-advisor](https://github.com/mike-koch/ets2-mobile-route-advisor) |

---

## ✨ Changes & Additions from Original

### C# Server (`TelemetryWebSocketServer.cs`)
- Implemented a real-time telemetry data streaming server based on WebSocket
- Added HTTP static file serving: all files under `overlay/` (HTML, JS, PNG tiles, etc.) are served directly
- **Connect (연결 시작)** opens the dashboard at `http://127.0.0.1:25555/`.

### Dashboard UI (`overlay/dashboard.html`)
- Completely redesigned from a basic text output into a **premium real-time dashboard**
- **Driving Cluster**: Circular SVG gauges for speed/RPM with animation, cruise control status, gear display
- **Navigation Map** uses local ETS2 and ATS tiles via OpenLayers with heading tracking, automatic zoom and a trail.
- **Vehicle Damage**: Individual damage gauges for engine, transmission, chassis, cabin, tires, trailer + input bars
- **Current Job**: Route, cargo, weight, estimated income, delivery deadline
- **Fuel Info**: Diesel level (L / range km), AdBlue, total odometer — placed below the RPM gauge
- **Car Lighting SVG**: Visual truck diagram showing headlights, blinkers, and parking lights in real-time
- **System Warnings**: Real-time toast notifications for speeding fines, low fuel, low AdBlue, low air pressure
- **Widget settings** support drag, resize, display options, color, screen-specific profiles and JSON import/export.
- **Trip journal** provides SQLite storage, statistics and CSV export for trips and events.
- Premium dark mode design with CSS custom properties, gradients, and transition animations

---

## 📋 Project Structure

```
ets2_scssdkclinet/
├── scs-telemetry/          # C++ game plugin source
│   └── vs2012/Release/
│       └── scs-telemetry.dll   ← DLL to install in the game
├── scs-client/             # C# SDK client + server
│   └── C#/SCSSdkClient.Demo/
├── overlay/                # Dashboard web UI
│   ├── dashboard.html          ← Main dashboard
│   └── map/                    ← ETS2 and ATS map tiles & OpenLayers
│       ├── maps/ets2/tiles/    ← ETS2 map tiles (zoom 0~8)
│       ├── maps/ats/tiles/     ← ATS map tiles (zoom 0~7)
│       ├── maps/ets2/js/       ← OpenLayers (ol.js)
│       └── img/                ← Truck marker image
├── images/                 # README images
├── build_release.bat       # Release build script (with built-in map tiles)
├── build_release_nomap.bat # Release build script (without built-in map tiles)
└── release/                # Build output (for distribution)
    ├── ETS2_Telemetry_Server.exe
    ├── overlay/
    └── plugins/
        └── scs-telemetry.dll
```

---

## 🚀 How to Use

### Step 1: Install the Game Plugin

Close the game and use **Server Settings (서버 설정)** to find your Steam installation and install the plugin. The application backs up a DLL before replacing it and provides a restore action. To install manually, copy `release/plugins/scs-telemetry.dll` to the corresponding folder below and create `plugins` if needed.

**ETS2 (Euro Truck Simulator 2)**
```
<Steam library>\steamapps\common\Euro Truck Simulator 2\bin\win_x64\plugins\scs-telemetry.dll
```

**ATS (American Truck Simulator)**
```
<Steam library>\steamapps\common\American Truck Simulator\bin\win_x64\plugins\scs-telemetry.dll
```

> You will see an "SDK plugin has been activated" prompt every time you launch the game. Simply press OK to proceed.

---

### Step 2: Run the Server

<p align="center">
  <img src="images/ets2_server.png" alt="Server Window" width="500"/>
</p>

Run `ETS2_Telemetry_Server.exe` from the `release/` folder.

- Click **Connect (연결 시작)** to open `http://127.0.0.1:25555/`. The game process, SDK and browser connection have separate indicators.
- The server checks URL reservations at startup and opens the browser after both `127.0.0.1` and `localhost` return the dashboard with HTTP 200.
- For a permission error, choose **Yes** in **URL 권한 해결**. Only the repair requires administrator approval. It preserves existing account permissions and asks separately before removing `http://+:25555/`. Recovery commands are saved in the administrator's `%LOCALAPPDATA%\ETS2-urlacl-*.txt`.
- It is recommended to start the server **before** launching the game.
- Closing the server window stops the connections.

---

### Step 3: Launch Game & Enjoy the Dashboard

<p align="center">
  <img src="images/dashboard.png" alt="Dashboard" width="100%"/>
</p>

Once ETS2/ATS is running, the dashboard displays real-time telemetry.

| Panel | Information |
|---|---|
| 🚗 **Driving Cluster** | Speed, RPM, Gear, Cruise Control, Diesel/AdBlue/Odometer |
| 🗺️ **Navigation** | Game-specific map tiles, truck position and heading, speed limit, distance and ETA |
| 📦 **Current Job** | Route, cargo, weight, estimated income, delivery deadline |
| 🔧 **Vehicle Damage** | Engine/transmission/chassis/cabin/tires/trailer damage, steering/throttle/brake/clutch bars |
| 💡 **Car Lighting** | Headlights (low/high beam), blinkers, parking lights SVG visualization |
| ⚠️ **System Warnings** | Low fuel, low AdBlue, low air pressure, speeding fine alerts |

**Dashboard settings (설정)** provides widget editing, screen-specific profiles, JSON import/export, mobile connection QR codes and the SQLite trip journal. Enable LAN access in the server settings before starting the connection. Some Windows configurations require an explicit URL reservation for the private LAN address. The [development guide](guides/dashboard-development.md) lists the verification scope and setup steps.

---

## 🛠️ Building from Source (For Developers)

### Prerequisites
- Windows 10/11 with the .NET Framework 4.8 Developer Pack
- Visual Studio or Build Tools 2022 or later with Desktop development with C++, x64 tools and a Windows SDK

### Release Build

```bat
.\build_release.bat
```

To build a lightweight distribution without bundled ETS2/ATS map tiles (reusing `build_release.ps1 -Mode Full -ExcludeBuiltinMaps`), run:

```bat
.\build_release_nomap.bat
```

| Script | Description |
| --- | --- |
| `build_release.bat` | Full rebuild of C++, C#, and `MapGenerator` (+`libdeflate`) including built-in map tiles |
| `build_release_nomap.bat` | Full rebuild excluding built-in ETS2/ATS map tiles while keeping OpenLayers (`ol.js`), `MapGenerator.exe`, and related resources |
| `build_fast.bat` | Incremental build of changed components without copying map tiles (supports both full and no-map releases) |
| `update_overlay.bat` | Syncs managed HTML/CSS/JS overlay resources without compiling (supports both full and no-map releases) |

`build_release_nomap.bat` never modifies user-generated map caches in `%LOCALAPPDATA%\ETSTelemetryDashboard\maps\`. When neither generated nor built-in maps are present, the dashboard and desktop server settings show guidance to generate the latest map via **설정 → 지도 관리** / **서버 설정**.

After the build, distribution files are generated in the `release/` folder.

```
release/
├── ETS2_Telemetry_Server.exe
├── SCSSdkClient.dll
├── overlay/
│   ├── dashboard.html
│   └── map/  (map tiles)
└── plugins/
    └── scs-telemetry.dll
```


---

## ❓ FAQ

**Q. The dashboard shows no data.**
> Make sure the server is running, then refresh (F5) while the game is active.

**Q. The map is not showing.**
> Verify that the `overlay/map/` folder was copied correctly. Check the server console for 404 errors and inspect the tile file paths.

**Q. The map position doesn't match my in-game location.**
> The included ETS2 tiles are version 1.48. The game version of the ATS tiles is undocumented. New map areas and map mods may disagree with the bundled tiles.
