# ETS2/ATS 대시보드 개발 계획

시작 브랜치는 `main`, 시작 커밋은 `6c4522f325c74f6e1de722cdba1c1500654d02b6`이다. 작업 트리는 깨끗했다.

1. C++ Release x64, .NET Framework 4.8 서버 및 오버레이의 배포 빌드와 Steam 플러그인 관리를 개선한다.
2. 기존 계기판, 지도, 운송 정보, 조명, 경고 및 이벤트 표시를 위젯 레이아웃에 연결한다.
3. SDK 헤더와 C# 변환에서 확인한 채널로 차량, 연료, 운송 및 트레일러 위젯과 스마트 경고를 추가한다.
4. 드래그 및 크기 조정, 프로필, 표시 옵션, 브라우저별 저장 및 JSON 교환을 구현한다.
5. 기존 OpenLayers에서 지도 추적과 확대, 지도 데이터 선택 및 주행 기록선을 개선한다.
6. LAN 연결, 모바일 편집과 서버 연결 상태를 검증한다.
7. SQLite 운송 일지, 통계와 CSV 내보내기를 구현한다.
8. 배포본 및 모의 데이터로 검증하고 실제 게임 및 모바일 실기기 검증 항목을 기록한다.

네이티브 쓰기 구조와 C# 공유메모리 읽기 구조를 함께 검토한다. 기존 바이너리의 호환성을 위해 공유메모리 레이아웃은 그대로 사용한다.

## 데이터 경로와 단위

`scs-telemetry/src/scs_telemetry.cpp`가 SDK 채널과 이벤트를 `Local\SCSTelemetry`의 32 KiB 버퍼에 기록한다. `scs-telemetry/inc/scs-telemetry-common.hpp`가 버퍼 영역을 정의하고 C#의 `SharedMemory.cs`와 `SCSSdkConvert.cs`가 같은 순서와 자료형으로 읽는다. 배포 DLL의 파일 버전 리소스는 기존 플러그인 리비전과 같은 상수를 사용한다.

| 데이터 | 기존 SDK·C# 채널 | 대시보드와 일지 처리 |
| --- | --- | --- |
| 계기판·브레이크 | 속도 m/s, RPM, 기어, 크루즈, 리타더, 냉각수·오일·브레이크 °C, 오일·에어 psi, 배터리 V | 속도 Kph/Mph 속성 및 원본 단위 사용 |
| 전원·차량 장비 | 엔진·전기, 차동 잠금, 트럭·트레일러 리프트 액슬, 주차·엔진 브레이크, 경고 불리언 | 개별 상태와 시스템 경고 |
| 주행 조작·램프 | 입력/게임 조향 −1~1, 페달 0~1, 방향지시 활성/점멸 및 차체 조명 | 기존 그래픽과 조작 패널 유지 |
| 연료·요소수 | 잔량과 용량 L, 평균 연료 소비 L/km, 예상 주행 가능 거리 km, 주행계 km | 연비는 L/100 km로 환산. 경로 거리와 예상 가용 거리의 비교는 추정 |
| 시계·휴식 | 게임 시작 이후 누적 분, 다음 휴식까지 부호 있는 게임 분, 로컬 시간 배율 | 요일·시각 및 남은 휴식 시간. 값 0만 받은 경우 휴식 채널 가용 여부를 판별할 수 없음 |
| 지도·내비게이션 | 위치 세계 X/Z, 방향 회전 단위, 제한속도 m/s, 내비 거리 m, 예상 소요 시간 초 | 게임에 맞는 좌표 변환과 타일 선택. 예상 게임 도착 시각은 SDK 소요 시간으로 계산한 추정 |
| 운송 | 작업 여부, 도시·회사 ID/이름, 화물 kg·개수·적재 여부, 납품 절대 게임 분, 계획 km, 시장 종류와 수입 | 진행률은 계획 거리와 현재 경로 남은 거리로 추정. 편집한 GPS 경로에서는 추정이 달라질 수 있음 |
| 파손·트레일러 | 부품별 0~1 비율, 연결 플래그와 최대 10개 슬롯의 구성·손상 데이터 | 손상률 %, 연결 수와 트레일러별 상세. 빈 슬롯은 제외 |
| 운송 종료·비용 | 완료 XP, 주행 km, 수익, 손상, 취소 비용, 벌금·위반 유형, 통행료, 페리·열차 비용 | SDK 이벤트 결과 저장. 주유량은 DLL이 감지한 연료 증가량이며 비용 채널은 없음 |
| 기타 수집 영역 | 물리·렌더 타임스탬프, 멀티플레이 시간 오프셋, 서스펜션·타이어·차축별 배열, 선형·각 가속도, H 시프터 구성, 노면 ID | 기존 C# 수집 경로에서 접근 가능 |

관련 파일은 `scs_sdk/include/common/*channels.h`, `scssdk_telemetry_common_configs.h`, `scssdk_telemetry_common_gameplay_events.h` 및 `scs-client/C#/SCSSdkClient/Object/SCSTelemetry.*.cs`다.

## LAN 접속

기본 주소는 `http://127.0.0.1:25555/`다. 서버 설정에서 LAN 접속을 선택한 경우에도 서버는 감지된 사설 IPv4 주소와 해당 장치의 서브넷만 허용한다. HTTP와 WebSocket은 같은 호스트와 포트를 사용한다. URL 예약이 없는 Windows에서는 로컬 접속을 유지하고 LAN 바인딩 오류를 로그와 QR 페이지에 표시한다.

LAN URL 등록이 거부되면 Windows 관리자가 로그에 나온 **정확한 사설 IP**와 서버를 실행할 사용자 계정으로 예약을 만들 수 있다. 아래 명령에서 IP와 컴퓨터·계정 이름을 바꾸고, 변경 후 서버의 연결을 다시 시작한다. 접속을 허용해야 하는 Windows 방화벽 규칙도 사용자가 직접 관리한다.

```powershell
netsh http add urlacl url=http://192.168.1.23:25555/ user="PCNAME\username"
```

해당 예약이 더 이상 필요하지 않을 때는 같은 URL로 `netsh http delete urlacl url=http://192.168.1.23:25555/`를 실행한다. IP가 바뀌면 새 IP를 예약한다. QR 생성기는 배포본에 포함된 MIT 라이선스의 [QRCode.js 1.0.0](https://github.com/davidshimjs/qrcodejs)이다.

## 운송 일지 복구와 내보내기

Windows 10/11의 `winsqlite3.dll`을 사용한다. 서버는 활성 운송을 DB에 저장하고 다음 수집 시 운송 식별 정보와 게임 시작 시간을 비교해 이어서 기록한다. 일시적인 SDK 단절이나 일시정지만으로 중단 상태를 기록하지 않는다. 새 작업을 확인하거나, 활성 수신 중 작업 없음이 15초 동안 이어지면 기존 작업을 중단으로 처리한다. [Windows SQLite API](https://learn.microsoft.com/en-us/uwp/win32-and-com/win32-extension-apis) · [SQLite C 인터페이스](https://www.sqlite.org/cintro.html)

완료·취소는 SDK 결과로 확정하고, 일반 비용과 주유는 활성 플래그 상태를 DB에 함께 기록해 서버 재시작 직후 같은 활성 이벤트가 중복 저장되는 것을 방지한다. 서버가 꺼져 있는 동안의 이벤트는 수집할 수 없다. CSV에는 관측한 UTC 시각과 확인 가능한 게임 내 시각, 통화별 원본 수치 및 추정한 주행계 차이를 별도 필드로 남긴다.

## 위젯과 지도 유지보수

`overlay/layout.js`의 `register`가 기존 패널과 신규 위젯을 같은 격자에 등록한다. `overlay/metrics.js`의 `register`에 표시 이름과 최소 크기, 필드 변환 함수를 추가하면 설정 화면과 프로필에서 선택할 수 있다. `dashboard_pro_settings`의 기존 표시 여부는 최초 실행 때 새 프로필로 옮긴다. 편집과 저장 단위는 브라우저, 프로필, 화면 크기·방향이다.

`overlay/navigation.js`에서 ETS2의 `z/x/y.png`와 ATS의 `z/x_y.png`를 각각 사용한다. 두 타일 팩의 좌표 변환도 다르다. ETS2 1.48은 타일 변경 커밋 `6c4522f3`에서 확인했다. ATS 타일은 버전 정보가 없어서 미기록으로 표시한다. 타일을 교체할 때는 해당 팩의 `config.json` 버전과 좌표 변환을 함께 확인한다.

스마트 경고는 제한속도 2 km/h 전부터 표시하며 5 km/h 이상 여유가 생기면 해제한다. 휴식 경고는 45 게임 분 이내, 손상 증가는 직전 수신값과 0.2%p 이상 차이가 날 때 발생한다. 경고는 조건이 유지되는 동안 한 번 표시하며, 프로필마다 종류별로 끌 수 있다.

## 자동화 검증 실행

`build_release.bat --no-pause`는 배포본을 생성하고 `build.bat --no-pause`는 Debug 서버와 웹 파일을 갱신한다. Windows PowerShell 5.1에서 다음 명령으로 배포본을 검증한다. Node.js 22 이상과 Chrome 또는 Edge가 필요하다. 브라우저 검증을 제외하려면 `-SkipBrowser`를 지정한다.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tests/dashboard-smoke.ps1
```

테스트는 별도 로컬 포트와 `build/smoke/`의 임시 게임 폴더, SQLite DB 및 Chromium 프로필을 사용한다. 테스트 프레임을 웹 화면에 `모의 데이터`로 표시하며 실제 Steam 게임 폴더나 운영 일지를 변경하지 않는다.

## 변경 파일 및 구현 커밋

| 범위 | 주요 파일 | 커밋 |
| --- | --- | --- |
| x64 빌드와 플러그인 관리 | `build_release.bat`, `build_release.ps1`, `scs-telemetry/inc/plugin-version.h`, `scs-telemetry/vs2012/scs-telemetry.rc`, `PluginInstallation.cs`, `ServerSettingsForm.cs` | `5f4c4c77` |
| 서버 및 운송 기록 | `SCSSdkClientDemo.cs`, `TelemetryWebSocketServer.cs`, `JournalDatabase.cs`, `TripJournal.cs`, 프로젝트 파일과 매니페스트 | `d59d42bd` |
| 대시보드와 모바일 접속 | `overlay/dashboard.html`, `layout.js`, `layout.css`, `metrics.js`, `navigation.js`, `journal.js`, `connect.html`, `connect.js`, QR 리소스와 ETS2 지도 설정 | `6766b0f8` |
| 자동 검증과 Debug 빌드 | `build.bat`, `build_release.ps1`, `tests/dashboard-smoke.ps1`, `tests/dashboard-browser.cjs` | `ef671f47` |

서버 파일은 `scs-client/C#/SCSSdkClient.Demo/SCSSdkClient.Demo/` 아래에 있다. 최신 구현 및 자동화 테스트 커밋은 `ef671f475064f581fcb584d4d312be70d4892e25`다. 문서 변경을 포함한 현재 브랜치의 SHA는 `git rev-parse HEAD`로 확인한다.

## 빌드 및 통합 검증 결과

요청한 10단계에서 계획, 구현, 자동화 검증과 문서 반영을 진행했다. 아래 결과는 로컬 Windows 빌드와 모의 데이터 테스트에 한정한다.

| 검증 범위 | 결과 |
| --- | --- |
| 배포 빌드 | `build_release.bat --no-pause` 종료 코드 0. Visual Studio 2026, v145, .NET Framework 4.8 사용. 네이티브 C4996 경고 39건이 남아 있다. |
| Debug 서버 | `build.bat --no-pause` 종료 코드 0. Debug 프로젝트에서 XML 문서 주석 관련 CS1591 경고가 발생했다. |
| 산출물 | `release/ETS2_Telemetry_Server.exe`와 `release/plugins/scs-telemetry.dll` 생성. 네이티브 DLL 값은 `0x8664`와 `0x20b`로 x64 PE32+를 확인했다. 리비전은 `12.0.0.0`이다. |
| 리소스 | 원본과 배포본에서 각각 109,823개 파일의 상대 경로가 일치했다. PNG 이외의 파일은 바이트 내용도 일치했다. 두 게임의 표본 타일을 확인했다. |
| 설치 관리 | 임시 게임 디렉터리에서 경로 검사, 플러그인 복사, 백업과 복구 후 해시 일치를 확인했다. |
| 통신 | 대시보드·타일·일지·CSV 응답, 없는 파일의 404, 두 WebSocket의 동시 수신, 게임·SDK 상태 구분과 종료 후 클라이언트 정리를 확인했다. |
| 일지 | SQLite를 다시 열어 운송과 활성 이벤트를 복구했다. 반복 벌금과 서로 다른 벌금, 통행료·페리·열차·주유, 완료·취소·중단 및 일시 단절, 통계, CSV 수식 방지를 확인했다. |
| Chromium | 기존 속도·RPM·연료·운송·파손·페달·조명 표시, 스마트 경고 중복 방지, 지도 전환, 격자 이동·크기 변경과 겹침 방지, 프로필 저장·복제·삭제·JSON 교환, 세로 화면 터치 및 일지 상세를 확인했다. QR은 모의 LAN 주소로 렌더링했다. |

`tests/dashboard-smoke.ps1`의 최종 배포본 실행은 종료 코드 0이었다. 이 PC의 일반 사용자 권한으로 루프백 등록에 성공했고 사설 LAN IP 등록은 Windows에서 거부됐다. 실제 LAN 접속에는 해당 주소의 URL 예약과 네트워크 설정이 필요하다. 게임 폴더의 실제 DLL은 교체하지 않았다.

## 실제 게임 및 기기 확인 항목

1. 실제 Steam 라이브러리에서 두 게임이 감지되는지, 설치된 DLL의 버전과 해시가 표시되는지 확인한다. 게임 실행 중에는 설치·업데이트·복구가 차단되는지 확인한다.
2. ETS2와 ATS를 각각 실행해 게임, SDK, WebSocket 상태가 따로 바뀌는지 확인한다. 운전 중에는 조향·조명·기어·연비·휴식·납품 시간과 다중 트레일러 정보를 게임 계기판과 비교한다.
3. 두 게임에서 위치와 방향, 자동 확대·축소, 이동한 경로와 초기화를 확인한다. 지도 팩에 없는 도로나 변경된 지형은 위치가 어긋날 수 있다.
4. 운송 중 서버와 게임을 재시작한 뒤 작업이 이어지는지 확인한다. 실제 완료·취소, 벌금, 통행료, 주유, 페리·열차 이용과 CSV의 비용·주유량을 대조한다.
5. LAN을 활성화하고 QR로 스마트폰과 태블릿을 연결한다. 기기별 레이아웃 저장, 가로·세로 전환, 터치 편집, 전체 화면 및 연결 복구를 확인한다. 전체 화면 지원은 브라우저에 따라 다르다.
