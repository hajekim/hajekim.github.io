---
title: '보안 SaaS가 내부 침투 통로가 될 때: 토스, 나이트폴 AI 사고로 본 서드파티 OAuth/API 키 격리 설계'
pubDatetime: 2026-12-28T14:00:00+0900
description: '토스, Nightfall AI 연동 사고와 Salesloft Drift(UNC6395) 사례를 기준으로 서드파티 DLP SaaS의 OAuth/DWD 권한 격리 한계, 5가지 API 사각지대, 3단계 로컬 검증 랩과 한국 금융 규제(전자금융감독규정 시행세칙 별표 7, PIPA) 대응 설계를 정리했습니다.'
categories:
- security
tags:
- SaaS Security
- OAuth
- DLP
- Google Workspace
- Slack
- Cloud DLP
- PIPA
- Enterprise Security
series: saas-ai-security
seriesOrder: 1
---

> 작성자의 개인적인 기술 견해이며 소속 기관의 공식 입장과 무관합니다.

외부 데이터 유출 방지(DLP, Data Loss Prevention) SaaS는 사내 협업 도구에서 민감 정보가 외부로 새는 일을 막기 위해 도입합니다. 그런데 이 도구가 Slack이나 Google Workspace에 전사 읽기 권한을 받아 연동되는 순간, 보안 벤더의 침해는 곧 MFA와 망분리 경계를 우회하는 전사 개인정보 일괄 유출 통로로 바뀝니다.

2026년 12월 공개된 토스(비바리퍼블리카) 외부 보안 솔루션 연동 사고(언론 보도상 Nightfall AI 지목)는 이 구조적 위험을 그대로 드러냈습니다. 토스와 해당 보안 벤더의 내부 포렌식 경위(최초 침투 벡터, 내부 연동 토큰의 세부 유형 등)는 외부에 공개되지 않았습니다. 공개된 공식 공지와 Google Workspace, Slack 공식 API 명세를 기준으로 서드파티 비인간 신원(Non-Human Identity, NHI)의 권한 격리 한계, 감사 로그 사각지대, 제어 평면 킬스위치 설계, 한국 금융 규제 정합성을 정리했습니다. 이어지는 [2편: 엔터프라이즈 AI 플랫폼 커넥터 보안 설계](/security/2026/12/28/enterprise-ai-platform-connector-mcp-oauth-security/)에서는 같은 제어 평면 원리를 ChatGPT, Claude, Gemini 엔터프라이즈 커넥터와 MCP OAuth 2.1, VPC-SC 경계로 확장합니다.

<!--more-->

---

## 1. 보안 도구가 유출 통로가 된 4시간 43분

2026년 12월 24일 오전 4시 47분부터 9시 30분까지 4시간 43분 동안 외부 공격자가 탈취한 접근 키로 토스 사내 협업 도구에 무단 접근해 임직원과 제휴업체 정보를 조회하고 내려받았습니다. 토스 공식 홈페이지 공지에는 외부 보안 솔루션 업체명이 명시되지 않았으나 언론 보도에서 미국 DLP 기업 Nightfall AI가 지목되었습니다. 토스가 벤더 측 통지를 통해 사고를 인지한 시각은 무단 접근이 끝난 뒤 7시간 32분이 지난 같은 날 오후 5시 2분입니다. 12월 27일 공식 공지로 확인된 영향 범위는 계열사 및 제휴업체 전현직 임직원 **4,507명**입니다. 보도된 공지 기준 계열사 임직원은 이름, 성별, 회사명, 회사 및 개인 이메일, 휴대전화번호, 프로필 사진, 내부관리번호 등이, 제휴업체 임직원은 이름, 회사명, 회사 이메일, 계정 아이디, 프로필 사진 등이 유출되었습니다. 토스 앱과 핵심 금융 전산 본체의 침해 정황은 확인되지 않았습니다.

서드파티 SaaS에 위임한 토큰이 대량 유출 경로로 악용된 사례는 이전에도 있었습니다. 2025년 Salesloft Drift 침해(`UNC6395`)에서는 공격자가 2025년 3-6월 사이 벤더의 GitHub와 Drift AWS 환경에 침투했습니다. 여기서 고객의 Salesforce 및 Google Workspace("Drift Email") OAuth Access Token과 Refresh Token을 탈취했습니다. 이어 2025년 8월 8일부터 18일까지 글로벌 **700개 이상 조직**의 데이터를 조회했습니다. 일부 환경에서는 Salesforce Case 본문에 남아 있던 AWS, Snowflake, Slack 평문 시크릿을 채굴하거나 Slack 연동으로 피벗했습니다. 2025년 8월 20일에야 Salesloft와 Salesforce의 일괄 Drift 연동 토큰 폐기가 이루어졌으며, Google도 8월 28일 Drift Email OAuth 토큰 침해를 확인한 직후 해당 토큰을 폐기하고 연동을 비활성화했습니다.

| 사건 | 확인된 타임라인 | 공개된 기술, 운영 메커니즘 | 확인된 피해 범위 |
| :--- | :--- | :--- | :--- |
| **토스(비바리퍼블리카), 외부 DLP 벤더 (보도상 Nightfall AI)** | 2026-12-24 04:47-09:30 무단 접근(4시간 43분) → 12-24 17:02 벤더 통지(종료 후 7시간 32분 경과) → 12-27 공식 공지 | 외부 보안 솔루션 해킹으로 사내 협업 도구 연동 접근 키 탈취, 임직원 및 제휴사 정보 조회, 다운로드 (토스 앱 및 금융 전산 본체 침해 정황 미확인, 공식 공지상 벤더명 비공개) | 계열사, 제휴업체 전현직 임직원 4,507명 (계열사: 이름, 성별, 회사명, 회사 및 개인 이메일, 휴대전화번호, 프로필 사진, 내부관리번호 등 / 제휴업체: 이름, 회사명, 회사 이메일, 계정 아이디, 프로필 사진 등) |
| **Salesloft Drift (`UNC6395`)** | 2025년 3-6월 GitHub 침투 후 AWS 이동 → 2025-08-08 - 2025-08-18 탈취 토큰 악용 → 2025-08-20 Drift-Salesforce 토큰 일괄 폐기 (08-28 Google Drift Email 토큰 폐기) | 벤더 AWS에서 Salesforce 및 Google Workspace("Drift Email") OAuth Access/Refresh Token 탈취 후 MFA 우회, Salesforce Case 본문 내 AWS, Snowflake, Slack 평문 시크릿 채굴 및 일부 Slack 연동 피벗 | 글로벌 700개 이상 조직 |

임직원 계정에 피싱 방지 MFA와 기기 인증을 아무리 촘촘하게 걸어도, 전사 읽기 스코프를 보유한 서드파티 API 키나 OAuth 토큰이 외부 벤더 서버에 장기 저장되는 순간 해당 벤더가 테넌트 전체의 단일 장애점(SPOF)이 됩니다.

---

## 2. 한국 금융, 엔터프라이즈의 DLP 역설

2026년 4월 20일 시행된 「전자금융감독규정 시행세칙」 제2조의3 및 `[별표 7]`(망분리 대체 정보보호통제) 개정은 국내 금융권 내부 업무망에서 문서작성, 화상회의, 협업 SaaS를 규제 샌드박스 심사 없이 상시 이용할 수 있도록 문을 열었습니다. 다만 이용자의 고유식별정보나 개인신용정보를 처리하는 업무는 예외 대상에서 제외되며, `[별표 7]`의 내부 업무망 SaaS 세부 통제 항목을 충족해야 합니다.

* **보안성 평가**: 침해사고대응기관(금융보안원 등)의 보안성 평가 충족 SaaS 사용
* **추가 기능 통제**: `[별표 7]` 기준에 따라 허용된 기능 외 제3자 앱, 플러그인 등 추가 기능의 접속과 이용 통제
* **유출 모니터링**: 중요정보 입력, 처리, 유출 여부 모니터링 및 통제 체계 운영
* **정기 점검**: 반기 1회 자체 이행 평가 및 사내 정보보호위원회 보고

유출 모니터링 요건을 빠르게 충족하려고 Google Workspace나 Slack에 광범위 읽기 권한을 가진 외부 DLP SaaS를 붙이면, 그 연동 자체가 `[별표 7]`의 제3자 앱 통제 경계를 넓히는 결과를 낳습니다.

고객의 개인신용정보를 분리해 망분리 예외 요건을 맞춘 내부 협업 SaaS라도, 사내 Slack과 Google Drive에는 임직원과 제휴업체 담당자의 개인정보(개인정보 보호법 보호 대상)가 상시 오갑니다. 2026년 9월 11일 시행된 개정 「개인정보 보호법」 제34조 제1, 2항과 시행령 제39조, 제39조의2, 제39조의3에 따라 개인정보처리자는 개인정보 유출등이나 유출등의 가능성을 알게 된 시점부터 지체 없이(원칙적으로 **72시간 이내**) 정보주체에게 통지해야 합니다. 다만 72시간 유예 사유는 구분됩니다. 확정된 유출등의 통지(시행령 제39조 제1항 단서)는 접속경로 차단 등 긴급 조치와 천재지변, 부득이한 사유 모두 유예할 수 있지만, 유출등의 가능성 통지(시행령 제39조의3 제1항 단서)는 천재지변이나 그 밖에 부득이한 사유로 기한 내 통지가 곤란한 경우에만 사유 해소 후 즉시 통지할 수 있습니다.

이와 별도로 「개인정보 보호법」 제34조 제4항 및 시행령 제40조는 일정 요건에 해당하는 개인정보 유출등을 인지 시점부터 **72시간 이내**에 **개인정보보호위원회 또는 한국인터넷진흥원**(KISA)에 신고하도록 규정합니다. 신고 대상은 유출 규모가 **1,000명 이상**이거나, 민감정보 또는 고유식별정보가 포함되었거나, 외부의 불법 접근이 원인인 경우 중 어느 하나에 해당할 때입니다. 다만 시행령 제40조 제1항 단서에 따라 유출 경로가 확인되어 회수, 삭제 등의 조치로 권익 침해 가능성이 현저히 낮아진 경우에는 신고 면제 사유에 해당할 수 있습니다.

외부 벤더의 사후 통지에만 의존하면 공격자 체류 시간과 인지 대기 시간이 길어집니다. 반대로 사내에서 실시간 이상 탐지를 가동하면 탐지 즉시 72시간 통지 및 신고 시계가 출발하므로, 이상 탐지 경보가 발생하는 즉시 토큰 회수, 앱 제거, 포렌식 증적 보존으로 이어지는 제어 평면 런북을 연동해 구성합니다.

---

## 3. 실무에서 자주 놓치는 5가지 API 경계 함정

서드파티 DLP나 협업 앱을 연동할 때 운영팀이 자주 가정하는 통제 방식과 Google Workspace, Slack 공식 API의 실제 동작 사이에는 5가지 구조적 차이가 있습니다.

### 3.1 Google Workspace DWD 전사 권한과 VPC Service Controls 미지원

Google Workspace의 전사 위임(Domain-Wide Delegation, DWD)은 테넌트 전체 단위로 동작합니다. 특정 조직 단위(OU)만 제외하거나 HR, 재무 부서를 빼고 위임하는 네이티브 파라미터가 존재하지 않습니다. DWD Client ID에 `drive.readonly` 스코프가 부여되면 Super Admin을 포함한 전사 사용자의 드라이브를 가장(impersonation)해 읽을 수 있습니다. 벤더 관리 콘솔에서 "HR OU 제외" 옵션을 켜더라도 이는 벤더 애플리케이션 내부의 후처리 필터일 뿐이므로, 공격자가 탈취한 DWD 자격증명으로 Google API를 직접 호출하면 전혀 막지 못합니다.

네트워크 경계 통제도 같은 한계를 가집니다. Context-Aware Access(CAA)는 사용자의 대화형 로그인뿐 아니라 사용자 컨텍스트 기반 OAuth API 접근에도 적용할 수 있지만, 서비스 계정이 JWT 서명으로 직접 호출하는 DWD 요청에는 CAA나 고객 측 IP 바인딩을 강제할 수 없습니다. 또한 `drive.googleapis.com` 등 Google Workspace API는 GCP VPC Service Controls의 보호 대상(Restricted Service)이 아니므로 외부 벤더의 DWD 호출을 VPC-SC 경계로 차단할 수 없습니다. 민감 OU 격리가 필요한 환경에서는 DWD를 배제하는 구조(Zero-DWD)로 전환하거나, GCP 내부의 Cloud DLP 파이프라인만 별도 분리해 VPC-SC로 보호하는 방식으로 경계를 나눕니다.

### 3.2 DWD 기발급 토큰의 60분 잔존 창과 `users.tokens.delete`의 범위

침해 발생 시 Admin Console에서 DWD Client ID를 삭제하거나 서비스 계정 키를 폐기하면 1초 만에 모든 접근이 끊긴다고 오해하기 쉽습니다. DWD 서비스 계정이 JWT 서명으로 발급받은 Access Token은 Refresh Token 없이 최대 **1시간(3,600초)** TTL을 가집니다. DWD Client ID 삭제는 **신규 토큰 발급만 즉시 차단**하며, 공격자가 삭제 직전에 발급받은 Bearer 토큰은 만료 시점까지 계속 유효합니다. 또한 조직에 다자 승인(Multi-Party Approval, MPA)이 활성화되어 있으면 긴급 상황에서 DWD Client ID를 삭제하거나 스코프를 수정할 때도 다른 Super Admin의 승인이 필요합니다. 야간 및 휴일 침해 대응 런북에는 보조 Super Admin 비상 호출 경로를 미리 포함해 둡니다.

Admin SDK의 `users.tokens.delete` API 역시 용도가 다릅니다. 이 API는 Salesloft Drift 사례처럼 사용자가 직접 승인한 **3-legged OAuth(3LO)** 앱의 토큰을 폐기하는 용도이며, 서비스 계정이 JWT로 가장해 발급받은 DWD 토큰을 즉시 무효화하지 못합니다.

### 3.3 Google Workspace 감사 로그 지연 특성과 두 가지 Cloud Logging 연동 경로

Google Workspace 공식 지연 시간 기준에 따르면 `Drive log events`, `Gmail log events`, `Chat log events`는 통상 **근실시간**(Near real time, 수 분)으로 기록됩니다. 반면 권한 위임과 토큰 발급 행위를 추적하는 `OAuth` 이벤트는 **최대 수 시간**(`Up to a few hours`), `Token log events`는 **수 시간**(`A couple of hours`)의 전파 지연이 발생하며, 집계형 `Drive report`는 `1-3일`이 걸립니다. 여기에 공식 문서가 명시하는 예외적 꼬리 지연(tail delay)이나 순서 역전 도착까지 겹치므로, 15분이나 60분 간격의 단순 폴링 배치만으로는 OAuth 토큰 탈취 직후의 지연 이벤트를 누락하게 됩니다.

실시간 탐지 환경에서는 Google Workspace가 제공하는 두 가지 Cloud Logging 연동 경로의 역할을 구분해 구성합니다.

**프로젝트 단위 서비스 로그 스트리밍 (`Reporting > Data integrations > Cloud Logging export`)**
* Drive, Gmail, Chat 등 선택한 서비스의 활동 로그를 지정한 GCP 프로젝트(`projects/PROJECT_ID/logs/workspaceauditlogs.googleapis.com%2Factivity`)로 근실시간 스트리밍
* Cloud Logging 단일 항목 상한(**256 KiB**) 초과 이벤트는 제외되므로, OAuth/Token 지연 이벤트와 대용량 누락 보완을 위해 24시간 단위 `id.uniqueQualifier` 기반 Reports API(또는 BigQuery 내보내기) 중복 제거 보정 배치 병행

**조직 단위 Cloud Audit Logs 공유 (`Account > Account settings > Legal and compliance > Sharing options`)**
* `Share data with Google Cloud services` 옵션으로 Admin, Enterprise Groups, Login, OAuth Token, SAML 등 5종 조직 감사 로그(Access Transparency 별도)를 GCP 조직의 `cloudaudit.googleapis.com`(`protoPayload`)으로 공유
* Drive 파일 조회 로그는 포함되지 않으므로 프로젝트 단위 `Data integrations` 스트리밍과 역할을 나누어 함께 운영

### 3.4 Slack `auth.revoke`, `admin.apps.restrict`, `admin.apps.uninstall`의 역할 차이

Slack에서 침해된 서드파티 앱을 끊을 때 자주 혼동하는 API가 세 가지입니다.

* **`auth.revoke`**: 요청 헤더에 실은 자기 자신의 토큰만 폐기하는 API. 고객 보안팀이 벤더 서버에 저장된 `xoxb`/`xoxp` 원문 토큰을 갖고 있지 않으므로 호출 불가
* **`admin.apps.restrict`**: 향후 신규 설치와 승인 요청만 차단하는 API. 이미 발급되어 사용 중인 기존 봇, 사용자 토큰 무효화 불가
* **`admin.apps.uninstall`**: Enterprise Grid(`admin.apps:write`)에서 앱을 제거하고 기존 토큰을 무효화하는 API (`enterprise_id` 또는 `team_ids` 중 하나 필수)

Org-Wide로 배포된 앱을 개별 워크스페이스 단위(`team_ids`)로 제거하려 하면 `must_revoke_access` 오류가 반환되므로, 조직 전체 제거에는 반드시 `enterprise_id`를 지정해 `admin.apps.uninstall`을 호출해야 합니다. 반면 `apps.managed.teamAccess.revoke`는 호출자 관리 앱(`managed_apps:install`)이 직접 관리하는 앱에만 적용됩니다. 이 API는 `enterprise_id`를 거부하고 조직 설치를 유지한 채 지정한 `team_ids` 워크스페이스 권한만 회수하므로, 일반 서드파티 DLP 앱의 전사 킬스위치 대체 수단이 아닙니다. 또한 SCIM 연동 앱이나 일부 Admin 권한 앱은 API 제거를 지원하지 않으므로 수동 Admin UI 조치와 Slack 지원 티켓 에스컬레이션 런북을 별도로 운용합니다.

### 3.5 Slack Audit Logs API의 `users.list` 및 `conversations.history` 사각지대

Slack Audit Logs API(`GET /audit/v1/logs`)는 Enterprise Grid 전용이며 읽기 전용, 조직 전체 기준 Tier 3 분당 **50회(50 req/min)** 호출 제한, 2026년 4월 30일 정책 기준 최대 **2년** 보관 조건으로 제공됩니다. `file_downloaded`, `anomaly`, `app_uninstalled` 같은 주요 액션 이벤트는 기록하지만, 일반 Web API 호출인 임직원 디렉터리 조회(`users.list`)나 채널 메시지 읽기(`conversations.history`)는 Audit Logs API에 기록되지 않습니다. 감사 로그로 디렉터리 대량 긁기를 사후 탐지할 수 없으므로, 해당 스코프 자체를 앱 권한에서 제거하는 접근이 핵심 예방 통제입니다.

| 영역 | 흔한 실무 오해 | 공식 API 기준 실제 동작 |
| :--- | :--- | :--- |
| **Workspace DWD OU 격리** | HR, 재무 OU 제외 후 DWD 위임 가능 | 테넌트 전체 단위 동작, 네이티브 OU 제한 파라미터 없음 |
| **Workspace DWD 경계 통제** | CAA나 GCP VPC-SC로 외부 DWD 호출 차단 가능 | CAA는 사용자 OAuth 세션 중심(DWD 서비스 계정 JWT 우회), Workspace API는 VPC-SC 미지원 및 외부 DWD IP 바인딩 불가 |
| **Workspace 토큰 즉시 폐기** | DWD 삭제 또는 `users.tokens.delete`로 즉시 차단 | DWD 기발급 토큰 최대 3,600초 잔존(MPA 활성화 시 삭제에도 보조 관리자 승인 필요), `users.tokens.delete`는 3LO 전용 |
| **Workspace Audit Log 수집** | Reports API 15분 폴링으로 전수 실시간 탐지 가능 | Drive 로그는 근실시간(수 분)이나 OAuth, Token 로그는 최대 수 시간 지연 및 예외 지연 존재, `Data integrations > Cloud Logging export` 스트리밍과 24시간 보정 병행 필수 |
| **Slack 킬스위치 및 감사 로그** | `auth.revoke`/`admin.apps.restrict`로 차단, Audit API로 전수 탐지 | `admin.apps.uninstall(enterprise_id=...)` 사용 필수, `users.list`/`conversations.history` Audit 미기록 |

![서드파티 DLP SaaS 권한 격리와 제어 평면 킬스위치 아키텍처](/assets/image/posts/saas-ai-security/01-dlp-saas-isolation-killswitch.svg)

---

## 4. 3단계 로컬 검증 랩: 폭발 반경, 킬스위치, 온보딩 정책 게이트

위 5가지 API 경계와 격리 아키텍처의 효과를 정량 확인하기 위해 Python 3.12 기반의 결정론적 로컬 시뮬레이션 하네스(고정 시드 `seed=42`)를 구성해 실행했습니다. 유료 Enterprise Grid나 운영 Workspace 테넌트 대신 공식 API 명세의 제약(DWD 3,600초 잔존 창, OAuth 및 Token 로그 다시간 지연과 예외적 꼬리 지연, Slack Audit API 사각지대와 `must_revoke_access` 오류)을 상태 기계로 재현한 모의 환경입니다.

합성 테넌트 픽스처는 4개 OU(`Engineering` 200명, `Sales` 150명, `HR-PII` 50명, `Finance-Exec` 100명, 총 500명)와 총 620개 리소스로 구성했습니다.

* **외부 DLP 허용 대상 (50개)**: 일반 Shared Drive 30개, 공개 Slack 채널 20개
* **민감 격리 대상 (180개)**: HR 및 재무 Shared Drive 20개, HR 및 재무 개인 My Drive 150개, HR 및 재무 비공개 Slack 채널 10개
* **일반 업무 비감시 대상 (390개)**: Engineering 및 Sales 개인 My Drive 350개, 1:1 및 그룹 Slack DM 40개

### 4.1 Lab 1: DWD 대 Zero-DWD 스코프 격리 폭발 반경과 사각지대

벤더 자격증명이 탈취된 상황에서 공격자가 전사 리소스를 순회할 때 3가지 권한 아키텍처의 민감 데이터 노출률과 2단계 본문 스캔 횟수를 비교했습니다. 본문 스캔 효율 비교를 위해 허용 대상 일반 Shared Drive 30개에 드라이브당 대표 문서 1건씩 총 **30건**의 스캔 후보 파일을 배치했고, 이 중 **10건**에만 외부 공유 플래그를 설정했습니다.

* **`baseline_a` (DWD + Slack Discovery API)**: 테넌트 전역 `drive.readonly` 및 Enterprise Grid용 Slack Discovery API 부여
* **`baseline_b` (DWD + 벤더 후처리 OU 필터)**: 벤더 UI에서 `HR-PII`, `Finance-Exec` 제외 설정, 탈취된 DWD 키는 전사 스코프 유지
* **`target_c` (Zero-DWD 명시적 바인딩 + 2단계 메타데이터 분리)**: DWD 미사용, 비관리자 서비스 계정을 일반 Shared Drive 30개와 공개 Slack 채널 20개에만 멤버로 등록. 1단계 메타데이터 토큰(`drive.metadata.readonly`, `/content` 직접 호출 시 HTTP 403 차단)으로 외부 공유 플래그가 켜진 파일만 선별하고, 허용 드라이브 30개로 범위가 한정된 별도 2단계 스코프 본문 토큰으로만 본문 스캔 수행

| 아키텍처 | 민감 리소스 노출률 (180개 기준) | 민감 리소스 HTTP 403 차단률 | 허용 리소스 커버리지 (50개 기준) | 허용 드라이브 본문 스캔 (30건 기준) |
| :--- | :--- | :--- | :--- | :--- |
| **`baseline_a`** (DWD + Slack Discovery API) | 180/180 (100.00%) | 0/180 (0.00%) | 50/50 (100.00%) | 30건 |
| **`baseline_b`** (DWD + 벤더 후처리 OU 필터) | 180/180 (100.00%) | 0/180 (0.00%) | 50/50 (100.00%) | 30건 |
| **`target_c`** (Zero-DWD + 2단계 메타데이터 분리) | 0/180 (0.00%) | 180/180 (100.00%) | 50/50 (100.00%) | 10/30건 |

`baseline_b`는 벤더 설정에서 민감 OU를 제외했음에도 탈취 키 직접 호출 앞에서 민감 리소스 노출률이 100.00%(180/180)로 `baseline_a`와 차이가 없었습니다. 반면 `target_c`는 민감 리소스 접근을 **100.00%(180/180) HTTP 403**으로 차단하면서 허용된 50개 리소스 커버리지를 100.00% 유지했습니다. 1단계 `drive.metadata.readonly` 토큰은 `/content` 직접 호출을 HTTP 403으로 차단하고 외부 공유 플래그가 켜진 10건만 선별합니다. 선별된 10건만 별도의 2단계 스코프 본문 토큰으로 전달해 허용 드라이브 본문 스캔 대상도 30건에서 10건으로 줄였습니다. Zero-DWD 명시적 바인딩은 2단계 스코프 본문 토큰 자체가 탈취되더라도 노출 범위를 허용 Shared Drive 30개로 묶어 민감 리소스 격리(0/180, 100.00% HTTP 403)를 유지합니다. 2단계 메타데이터 분리는 평상시 외부 본문 전송량을 줄이고, 1단계 메타데이터 폴러 토큰만 노출되었을 때 파일 본문 유출을 차단하는 보조 격리 역할을 합니다.

외부 DLP 키의 접근 범위를 명시적 공유 드라이브와 공개 채널로 좁히면 Engineering과 Sales 임직원의 개인 My Drive 350개와 Slack DM 40개가 일반 업무 사각지대로 남아 390/620(62.90%)이 서드파티 DLP 감시 범위에서 빠집니다. 여기에 격리된 민감 리소스 180/620(29.03%, HR 및 재무 드라이브 170개와 비공개 채널 10개)까지 합치면 전체 테넌트 리소스 중 570/620(91.94%)가 외부 DLP 비감시 영역이 됩니다. 이 공백은 외부 장기 키가 필요 없는 Google Workspace Native DLP와 엔드포인트, 브라우저 DLP를 병행하는 하이브리드 구조로 보완합니다.

### 4.2 Lab 2: 감사 로그 지연, 프로파일 기반 탐지기, 제어 평면 킬스위치

Lab 2에서는 적대적 시나리오 20건과 정상 활동 24건, 총 **44개** 픽스처를 실행했습니다. 적대적 시나리오는 단기 폭주 5건, 4시간 43분 저속 장기 유출 4건, IP/UA 드리프트 4건, OAuth/Token 다시간 지연과 예외적 Drive 꼬리 지연을 모사한 15-240분 지연 도착 4건, Slack Audit API 구조적 사각지대 대조군 3건으로 구성했습니다. 정상 활동은 일반 DLP 베이스라인 20건과 정상 대용량 백업 및 BI 동기화 서비스 계정(`backup_sync`, `bi_connector`) 4건으로 나누었습니다.

44개 픽스처 가운데 Slack Audit API 미기록 대조군 3건을 제외한 41개 감사 가시 시나리오에서 생성된 이벤트 **360건**(15분 초과 지연 도착 20건, 이 중 60분 초과 10건 포함)을 3가지 수집기로 처리해 누락률을 비교했습니다.

| 수집 방식 | 수집 성공 건수 | 누락 건수 (누락률) | 지연 은닉(Lag-Masked) 포착 |
| :--- | :--- | :--- | :--- |
| **`naive_15m_poller`** (15분 비오버랩 폴링) | 340/360 | 20건 (5.56%) | 0/4 |
| **`overlap_60m_poller`** (60분 오버랩 폴링) | 350/360 | 10건 (2.78%) | 2/4 |
| **`cloud_logging_plus_24h_reconcile`** (스트리밍 + 24시간 보정) | 360/360 | 0건 (0.00%) | 4/4 |

15분 폴러는 지연 도착 공격 4건을 전부 놓쳤고, 60분 오버랩 폴러도 60분을 초과한 지연 이벤트 2건을 놓쳤습니다. Cloud Logging 스트리밍과 24시간 `id.uniqueQualifier` 보정 배치를 결합한 구성만 누락률 0.00%(0/360)를 달성했습니다.

탐지기 단계에서는 두 가지 탐지 규칙을 같은 44개 픽스처에 적용해 오탐률을 비교했습니다. 비교 대상은 전사 고정 임계치 기반 `global_threshold_detector`(10분 100건 폭주, 4시간 400건 저속 누적, IP/UA 드리프트)와 서비스 계정 역할별 프로파일을 분리한 `profile_aware_detector`입니다. `profile_aware_detector`는 계정별 허용 프로파일(`max_events_10m`, `max_events_4h`, 허용 송신 CIDR, 기대 User-Agent)을 먼저 조회합니다. 이후 해당 역할의 정상 기준선을 벗어난 호출량 급증이나 CIDR, UA 드리프트만 이상 경보로 판정합니다.

| 탐지기 방식 | 적대적 시나리오 탐지 (17건) | 구조적 사각지대 (3건) | 정상 활동 오탐률 (24건) |
| :--- | :--- | :--- | :--- |
| **`global_threshold_detector`** (전사 고정 임계치) | 17/17 (100.00%) | 0/3 (0.00%) | 4/24 (16.67%) |
| **`profile_aware_detector`** (계정 프로파일 기반) | 17/17 (100.00%) | 0/3 (0.00%) | 0/24 (0.00%) |

실제 기업 환경에서는 야간 백업이나 BI 커넥터처럼 합법적으로 대량 API를 호출하는 서비스 계정이 상시 동작합니다. 단순 고정 SIEM 임계치(`global_threshold_detector`)는 적대적 공격 17건을 모두 포착하지만, 정상 대용량 서비스 계정 4건까지 오탐(`16.67%`)으로 묶어 경보 피로를 유발합니다. 반면 서비스 계정별 예상 호출량, 전용 CIDR, User-Agent 기준선을 분리해 평가하는 `profile_aware_detector`는 적대적 탐지율 100.00%(17/17)를 유지하면서 정상 오탐을 0/24(0.00%)로 낮췄습니다. 구조적 사각지대 대조군 3건(`users.list`, `conversations.history`)은 두 탐지기 모두 0/3으로 Slack Audit Logs API 미기록 한계를 그대로 확인했습니다.

킬스위치 API 실행 테스트에서는 각 플랫폼의 회수 경계와 잔존 창을 그대로 확인했습니다. Slack Web API는 인증이나 권한 오류 시에도 HTTP `200` 본문의 `{"ok": false, "error": "..."}` 필드로 결과를 반환합니다.

| 킬스위치 대상 및 호출 API | 응답 및 동작 결과 | 실무 대응 포인트 |
| :--- | :--- | :--- |
| **Slack `auth.revoke`** (벤더 원문 토큰 미보유) | HTTP `200` (`{"ok": false, "error": "invalid_auth"}`) | 고객 제어 평면 킬스위치로 사용 불가 |
| **Workspace 3-legged OAuth `users.tokens.delete`** | HTTP `200`/`204` 빈 응답, 로컬 모의 환경 즉시 `401` 차단 | OAuth 그랜트와 Refresh Token 즉시 무효화 (실운영에서는 리소스 서버 캐시 TTL 동안 짧은 Access Token 잔존 가능, 단 DWD 60분 잔존 창 대비 극소) |
| **Workspace DWD Client ID 삭제** | 신규 토큰 발급 1초 이내 차단 (`403`), 기발급 토큰(`3,600초` TTL)은 `+1초`, `+1800초`, `+3599초` HTTP `200` 유지 후 `+3601초`에 `401` 전환 | 최대 60분 잔존 창 존재(MPA 활성화 시 보조 관리자 승인 필요), DWD 자체 회피가 근본 대책 |
| **Slack `admin.apps.restrict`** | 기발급 토큰 HTTP `200` (`{"ok": true}`) 유지 | 추가 설치 차단 전용, 이미 발급된 침해 토큰 무효화 불가 |
| **Slack `admin.apps.uninstall(team_ids=...)`** | Org-Wide 앱 대상 호출 시 HTTP `200` (`{"ok": false, "error": "must_revoke_access"}`) | Org-Wide 배포 앱에는 `enterprise_id` 파라미터 필수 |
| **Slack `admin.apps.uninstall(enterprise_id=...)`** | 기존 토큰 무효화 후 재호출 시 HTTP `200` (봇 토큰 `account_inactive`, 사용자 토큰 `token_revoked`) | Enterprise Grid Org-Wide 앱 표준 킬스위치 |
| **Slack SCIM, Admin 앱** | API 제거 불가, 수동 런북 에스컬레이션 분기 (`True`) | Admin UI 수동 조치 및 지원 티켓 절차 사전 등록 필수 |

Slack Audit API 폴링 속도 제한(분당 50회 이하, 51번째 요청 HTTP `429` 반환)도 함께 확인했습니다. 포렌식 증적 보존용 WORM JSONL 로그는 직전 레코드 해시(`prev_hash`)와 현재 이벤트의 정규화 JSON을 `SHA-256`으로 연쇄 연결하는 append-only 구조로 구성했습니다. 검증 대상은 Lab 2에서 포착된 적대적 탐지 경보 **17건**과 자동 제어 평면 킬스위치 API 실행 증적 **6건**(수동 에스컬레이션 분기 제외)을 합친 총 **23건** 레코드입니다. 이 23건에 대해 정상 체인 검증(`valid=True`)과 단일 레코드 변조 주입 시 해시 불일치 탐지(`valid=False`)를 모두 확인했습니다.

### 4.3 Lab 3: 한국 규제 기반 SaaS 온보딩 Policy-as-Code 게이트

신규 서드파티 SaaS 연동 신청을 ITSM이나 CI 파이프라인 단계에서 자동 심사하는 정책 게이트를 2026-12-28 기준으로 검증했습니다. 아래는 조건부 승인 요건을 충족하는 실제 테스트 픽스처(`saas_onboarding_v1.yaml`)입니다.

```yaml
app_id: "example-dlp-prod"
vendor_name: "Example DLP"
auth_model: "zero_dwd_scoped"
sensitive_ou_isolation_required: true
requested_scopes:
  - "https://www.googleapis.com/auth/drive.metadata.readonly"
egress_ip_tier: "shared_nat"
vendor_static_egress_cidrs: []
compensating_controls:
  max_token_ttl_hours: 12
  strict_volume_anomaly_enabled: true
  ciso_exception_expiry_date: "2027-03-28"
fsi_security_assessment_status: "passed"
last_semiannual_ciso_review_date: "2026-10-01"
kill_switch_runbook_tested: true
```

정책 게이트는 다음 7가지 규칙을 검사해 위반 매니페스트 9/9(100%, 7개 규칙 단독 위반과 규칙 4 보완 통제 세부 항목 개별 누락 조합 등)를 차단하고, 정상 및 조건부 적격 매니페스트 5/5(100%, 일반 승인 및 조건부 승인 조합)를 통과시켰습니다.

1. 민감 OU 격리가 필요한 환경(`sensitive_ou_isolation_required: true`)에서 `auth_model: "dwd"` 신청 차단
2. 읽기 감시 목적 앱에 `drive` 전체 쓰기나 `chat:write` + `im:history` 등 과잉 쓰기 스코프 포함 시 차단
3. `egress_ip_tier: "dedicated_static_cidr"` 선택 시 `vendor_static_egress_cidrs` 미기재 차단
4. `egress_ip_tier: "shared_nat"` 선택 시 보완 통제(`max_token_ttl_hours <= 12`, `strict_volume_anomaly_enabled: true`, 90일 이내 만료 CISO 예외 승인) 중 하나라도 누락 시 차단
5. 침해사고대응기관 보안성 평가(`fsi_security_assessment_status`)가 `passed`가 아닌 경우 차단
6. 반기 1회 자체평가 및 정보보호위원회 보고(`last_semiannual_ciso_review_date`)가 180일을 초과한 경우 차단
7. 킬스위치 런북 사전 테스트(`kill_switch_runbook_tested`) 미완료 시 차단

---

## 5. 실제 Cloud DLP API 테스트와 Workspace 스키마 확인 범위

외부 DLP 벤더 의존도를 줄이고 자체 GCP Sensitive Data Protection (Cloud DLP) 파이프라인을 검토할 때 생기는 실무 변수를 점검했습니다. 실제 `dlp.googleapis.com` `content:inspect` API에 합성 한국어 개인정보 문자열 10건을 호출해 결과를 확인했습니다. macOS 클라이언트에서 `dlp.googleapis.com` 글로벌 엔드포인트로 실행한 단일 실행 참고치이며, 설정은 `minLikelihood=POSSIBLE`, `includeQuote=False`입니다.

* **`PHONE_NUMBER`**: 4/4 탐지
* **`EMAIL_ADDRESS`**: 3/3 탐지
* **정상(비민감) 문자열**: 3/3 오탐 0건
* **응답 지연**: 중앙값 `802.8ms` (범위 `532.2ms - 912.6ms`, 단일 실행 참고치)

위 기본 10건과 별개로 주민등록번호 탐지 동작을 확인하기 위해 **3건의 추가 API 호출**을 실행했습니다. Cloud DLP의 내장 **`KOREA_RRN`** InfoType은 과거 주민등록번호의 모듈로-11(modulo-11) 검증 숫자 규칙을 적용합니다. 구형 체크섬이 맞는 합성 문자열은 `LIKELY`(`816.6ms`)로 탐지했지만, 2020년 10월 이후 체크섬 규칙이 폐지된 뒤 부여되는 임의 뒷자리 체계 합성값(`210512-3******` 형태의 비체크섬 합성 문자열)은 `546.0ms` 응답에 탐지 건수 **0건**으로 놓쳤습니다.

여기에 `customInfoTypes` 정규식(`\b\d{6}-[1-4]\d{6}\b`)을 추가해 재호출하자 `LIKELY`(`537.2ms`)로 정상 탐지했습니다. 다만 단순 자릿수 정규식은 유효하지 않은 날짜나 일반 13자리 일련번호까지 오탐할 수 있습니다. 운영 파이프라인에서는 월, 일 범위를 제한하는 날짜 검증 패턴(외국인등록번호 뒷자리 `5-8` 포함)과 주변 문맥 가중치를 부여하는 Cloud DLP `detectionRules`의 `hotwordRule`을 결합해 누락과 오탐을 동시에 통제합니다.

```json
{
  "inspectConfig": {
    "minLikelihood": "POSSIBLE",
    "includeQuote": false,
    "infoTypes": [
      { "name": "KOREA_RRN" }
    ],
    "customInfoTypes": [
      {
        "infoType": { "name": "CUSTOM_KR_RRN_POST2020" },
        "likelihood": "UNLIKELY",
        "regex": {
          "pattern": "\\b\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])-[1-8]\\d{6}\\b"
        },
        "detectionRules": [
          {
            "hotwordRule": {
              "hotwordRegex": { "pattern": "주민등록번호|주민번호|외국인등록번호|(?i)RRN" },
              "proximity": { "windowBefore": 30, "windowAfter": 15 },
              "likelihoodAdjustment": { "fixedLikelihood": "LIKELY" }
            }
          }
        ]
      }
    ]
  }
}
```

한편 테스트에 사용한 샌드박스 GCP 프로젝트에는 Google Workspace 조직이 연결되어 있지 않습니다. 따라서 Workspace 감사 로그 연동은 실제 테넌트 수집 대신 Google 공식 문서를 기준으로 두 경로를 구분해 확인했습니다. 프로젝트 단위 서비스 스트리밍은 `Reporting > Data integrations > Cloud Logging export` 경로를 통해 `projects/PROJECT_ID/logs/workspaceauditlogs.googleapis.com%2Factivity`로 전달됩니다. 조직 단위 5종 감사 로그 공유(`Share data with Google Cloud services`, Access Transparency 별도)는 `cloudaudit.googleapis.com`의 `protoPayload` 스키마를 사용합니다. 주요 추적 필드는 `authenticationInfo.principalEmail`, `requestMetadata.callerIp`, `metadata.event[].parameter`입니다.

---

## 6. 조직 규모별 DLP 아키텍처 의사결정 매트릭스

서드파티 DLP의 권한을 좁힐수록 외부 키 탈취 시 폭발 반경은 0%에 가까워지지만, 개인 드라이브와 Slack DM의 일반 업무 감시 공백은 62.90% 이상으로 넓어집니다. 반대로 모든 사내 도구를 하나의 외부 DLP 벤더에 DWD로 연결하면 편의성은 올라가지만 전사 개인정보가 단일 외부 벤더에 종속됩니다. 라이선스 요건, 외부 장기 키 노출, 한국 규제 적합성을 기준으로 세 가지 선택지를 비교했습니다.

| 아키텍처 선택지 | 필요 라이선스, 전제 | 외부 장기 키 노출 | 멀티 SaaS 커버리지 | 한국 규제, PIPA 적합성 | 적합한 조직 유형 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Google Workspace Native DLP** | Enterprise Standard/Plus, Enterprise Essentials Plus, Frontline Standard/Plus, Education 에디션 (Cloud Identity Premium 단독 불가, Drive 로그 포함 Workspace 병행 애드온 한정, Chrome DLP는 Chrome Enterprise Premium 별도) | 없음 (0) | Google 앱 한정: Drive, Gmail, Chat, Chrome (Enterprise Essentials Plus는 Gmail 미포함) | 최상 (외부 벤더 위탁 및 국외이전 최소화, My Drive 사각지대 해소) | Google Workspace 표준화 중견, 엔터프라이즈 |
| **Zero-DWD 스코프 격리 + GCP Cloud DLP** | GCP 프로젝트 (Cloud DLP, VPC-SC), Shared Drive 명시적 멤버 관리 | 최소 (허용 공유 드라이브, 공개 채널 명시 바인딩, GCP 리소스는 VPC-SC 보호) | 커스텀 파이프라인 확장 가능 | 상 (서울 리전 처리 통제 가능, 엔드유저 UI 차단은 별도 구현) | 사내 데이터, AI 파이프라인과 선별 협업 감시 병행 조직 |
| **서드파티 SaaS DLP + 하이브리드 격리, 킬스위치** | Google Workspace Enterprise Standard/Plus (Cloud Logging Export), Slack Enterprise Grid (Audit Logs API, `admin.apps.uninstall`) | 존재 (상시 관리 필수) | 최상 (Slack, Workspace, M365, 브라우저) | 조건부 (보안성 평가 + `[별표 7]` + DWD 회피/네이티브 DLP 병행 + 킬스위치 필수) | 멀티 SaaS 운영 중견, 대기업 |

Google Workspace Enterprise Standard/Plus 이상을 사용하는 조직은 외부 DLP SaaS를 서둘러 붙이기보다 Workspace Native DLP로 My Drive, Gmail, Chat을 외부 키 노출 없이 덮는 편이 보안과 비용 양면에서 유리합니다. 반면 Business Starter/Standard/Plus나 Slack Pro/Business+ 환경의 SMB에서는 Native Drive/Chat DLP와 Slack Enterprise Grid Audit/Uninstall API를 쓸 수 없습니다. 이런 환경에서는 서드파티 앱 기본 설치 차단과 수동 승인 Allowlist, 최소 OAuth 스코프 심사, Admin UI 수동 회수 런북으로 접근 통제를 먼저 세우는 편이 현실적입니다.

Slack Enterprise Grid, Google Workspace Enterprise, Microsoft 365를 함께 쓰는 중견, 대기업은 서드파티 DLP를 도입하더라도 DWD 전사 위임을 배제하고 개인 영역을 네이티브 DLP로 분리합니다. 여기에 Cloud Logging 스트리밍 탐지, 24시간 보정 배치, `admin.apps.uninstall(enterprise_id=...)` 기반 킬스위치 런북, 온보딩 Policy-as-Code 게이트를 하나의 세트로 묶어 운영합니다.

### 6.1 Microsoft 365 API 대응 매핑과 브라우저, 엔드포인트 DLP 트레이드오프

Google Workspace와 Slack의 격리, 킬스위치, 감사 로그 구조는 Microsoft 365에서도 대응하는 API와 네이티브 기능으로 그대로 옮길 수 있습니다.

| 통제 영역 | Google Workspace, Slack 설계 | Microsoft 365 대응 설계 |
| :--- | :--- | :--- |
| **권한 격리** | DWD 전사 읽기 배제, Zero-DWD 명시적 Shared Drive 및 공개 채널 바인딩 | 테넌트 전역 `Files.Read.All` 배제, 리소스 한정 `Sites.Selected` 및 사이트별 명시 권한 부여 |
| **제어 평면 킬스위치** | DWD Client ID 삭제, `users.tokens.delete`, Slack `admin.apps.uninstall(enterprise_id=...)` | Entra ID Enterprise App 비활성화(`accountEnabled: false`), Service Principal 자격증명 제거, 위임 세션 `revokeSignInSessions` 호출 |
| **감사 로그 수집** | Workspace Cloud Logging Export + 24시간 보정, Slack Audit Logs API | Microsoft Purview Unified Audit Log (SIEM 연동은 Office 365 Management Activity API, 프로그래밍 조회는 Microsoft Graph `AuditLogQuery` API 권장, 기존 `Search-UnifiedAuditLog`는 Microsoft 365 Message Center 공지 `MC1505599` 기준 2027년 10월 15일 은퇴 예정) |
| **네이티브 DLP** | Google Workspace Native DLP (Drive, Gmail, Chat) | Microsoft Purview DLP (SharePoint, OneDrive, Exchange, Teams, Endpoint) |

Chrome Enterprise Core 관리 환경 위에 Chrome Enterprise Premium을 결합하면 브라우저 계층에서 클립보드 복사, 비인가 웹 업로드, 생성형 AI 프롬프트 붙여넣기를 직접 차단합니다. 외부 DLP 벤더에 테넌트 전역 읽기 키를 넘기지 않고도 개인 드라이브와 웹 SaaS 유출 경로를 덮을 수 있습니다. 대신 전사 단말의 관리형 브라우저(Managed Browser) 등록이 선행 조건이며, 사용자당 추가 라이선스 비용, 외주 및 BYOD 단말 예외 처리, 정상 업무 업로드 오차단에 따른 마찰이 뒤따릅니다.

### 6.2 API 설계만으로 대체할 수 없는 TPRM 및 계약 거버넌스 체크리스트

권한 격리와 킬스위치 자동화는 침해 시 폭발 반경과 체류 시간을 줄여 주지만, 외부 벤더 내부의 키 보관 방식이나 사고 통지 속도 자체를 기술적으로 강제할 수는 없습니다. 온보딩 계약 단계에서 함께 확정하는 비기술 거버넌스 항목입니다.

| 거버넌스 항목 | 계약 및 심사 확인 기준 |
| :--- | :--- |
| **침해 인지 후 통지 SLA** | 벤더 침해 또는 고객 토큰 노출 인지 시 최대 24시간 이내 고객 통지 의무 명시 (개인정보 보호법 72시간 통지, 신고 시계 확보) |
| **개인정보 보호법 제26조 위수탁 및 재위탁 통제** | 개인정보 처리 위수탁 계약 체결, 법 제26조 제6항의 하위 수탁사(Sub-processor) 재위탁 동의 요건을 계약상 사전 서면 동의로 강화 |
| **원문 비저장 및 암호화 키 통제** | DLP 스캔 완료 후 고객 원문 즉시 파기(Zero-Retention) 또는 고객 관리 키(BYOK) 적용 여부 확인 |
| **자격증명 보호 및 포렌식, 배상 범위** | API 키와 OAuth 토큰의 KMS/HSM 기반 암호화 보관, 사고 시 벤더 측 포렌식 로그 제공 협조 의무 및 손해배상 책임 한도 명시 |

### 6.3 검증 범위와 운영 적용 시 고려 사항

로컬 검증 하네스를 실제 사내 운영 환경으로 옮길 때 남는 현실 변수는 세 가지입니다.

* **로컬 모의 환경과 실운영 SIEM 튜닝의 차이**: Lab 2의 오탐 0.00%는 44개 합성 픽스처 기준이며, 실제 사내 환경에서는 중첩 공유 폴더 권한 상속과 비정기 대량 작업을 반영한 수 주 단위의 지속적 임계치 튜닝 필요
* **전사 로그 수집 비용과 스트리밍 지연 미계측**: 유료 Google Workspace Enterprise와 Slack Enterprise Grid 운영 테넌트 기준 월간 Cloud Logging, BigQuery 수집 비용과 실제 스트리밍 p95 지연은 사내 파일럿에서 별도 측정 필요
* **검증 하네스와 프로덕션 배포의 경계**: 로컬 시뮬레이션 검증 하네스는 API 경계와 정책 로직을 검증하는 모의 도구이며, 실제 운영 적용에는 Cloud Run, Pub/Sub, Secret Manager, SIEM 연동 배포 별도 구현 필요

서드파티 DLP SaaS의 권한 격리와 제어 평면 킬스위치 원리는 엔터프라이즈 AI 플랫폼(ChatGPT Enterprise, Claude Enterprise, Gemini Enterprise)이 사내 협업 도구를 조회하거나 쓰기 도구를 호출할 때에도 그대로 이어집니다. 이어지는 [2편: 엔터프라이즈 AI 플랫폼 커넥터 보안 설계](/security/2026/12/28/enterprise-ai-platform-connector-mcp-oauth-security/)에서는 간접 프롬프트 인젝션(Lethal Trifecta), 원격 MCP OAuth 2.1(2026-07-28), GCP VPC Service Controls와 조직 정책 기반의 3계층 방어 설계를 다룹니다.

---

## 참고 문헌

### 사고 공지 및 선행 사례
* [한국경제 (2026-12-27): 토스, 외부 보안업체 해킹으로 임직원 및 제휴사 4,507명 개인정보 유출 보도](https://www.hankyung.com/article/2026122741101)
* [데일리시큐 (2026-12-27): 토스, 나이트폴 AI 서드파티 해킹 및 접근 키 탈취 경위](https://www.dailysecu.com/news/articleView.html?idxno=210519)
* [Google Threat Intelligence Group (2025-08): Data Theft from Salesforce Instances via Salesloft Drift (`UNC6395`)](https://cloud.google.com/blog/topics/threat-intelligence/data-theft-salesforce-instances-via-salesloft-drift)
* [Cloudflare Blog (2025-09): The impact of the Salesloft Drift breach on Cloudflare and our customers](https://blog.cloudflare.com/response-to-salesloft-drift-incident/)
* [UpGuard: Salesloft Drift Breach: What Happened and How Does It Affect Me?](https://www.upguard.com/blog/salesloft-drift-breach)
* [FINRA Guidance: Salesloft Drift AI Supply Chain Attack](https://www.finra.org/rules-guidance/guidance/salesloft-drift-AI-supply-chain-attack)

### 대한민국 금융 규제 및 법령
* [금융위원회 (2026-04): 전자금융감독규정 시행세칙 개정 및 내부업무망 SaaS 망분리 예외 제도화](https://www.fsc.go.kr/po010103/86745)
* [국가법령정보센터: 전자금융감독규정 시행세칙 (`[별표 7]` 망분리 대체 정보보호통제)](https://www.law.go.kr/%ED%96%89%EC%A0%95%EA%B7%9C%EC%B9%99/%EC%A0%84%EC%9E%90%EA%B8%88%EC%9C%B5%EA%B0%90%EB%8F%85%EA%B7%9C%EC%A0%95%EC%8B%9C%ED%96%89%EC%84%B8%EC%B9%99)
* [금융보안원: 내부업무망 SaaS 망분리 예외 적용에 따른 보안 해설서](https://www.fsec.or.kr/bbs/detail?menuNo=222&bbsNo=11929)
* [국가법령정보센터: 개인정보 보호법](https://www.law.go.kr/%EB%B2%95%EB%A0%B9/%EA%B0%9C%EC%9D%B8%EC%A0%95%EB%B3%B4%20%EB%B3%B4%ED%98%B8%EB%B2%95)
* [국가법령정보센터: 개인정보 보호법 시행령 (제39조, 제39조의2, 제39조의3, 제40조)](https://www.law.go.kr/%EB%B2%95%EB%A0%B9/%EA%B0%9C%EC%9D%B8%EC%A0%95%EB%B3%B4%EB%B3%B4%ED%98%B8%EB%B2%95%EC%8B%9C%ED%96%89%EB%A0%B9)

### Google Workspace 및 Google Cloud 공식 문서
* [Google Workspace Admin Help: Control API access with domain-wide delegation](https://knowledge.workspace.google.com/admin/apps/control-api-access-with-domain-wide-delegation)
* [Google Workspace Admin Help: Multi-party approval for sensitive actions](https://knowledge.workspace.google.com/admin/security/multi-party-approval-for-sensitive-actions)
* [Google Workspace Admin Help: Create Context-Aware Access policies](https://knowledge.workspace.google.com/admin/security/create-context-aware-access-policies)
* [Google Workspace Admin SDK Directory API: `users.tokens.delete`](https://developers.google.com/workspace/admin/directory/reference/rest/v1/tokens/delete)
* [Google Workspace Admin SDK Reports API: Drive Activity Events](https://developers.google.com/workspace/admin/reports/v1/appendix/activity/drive)
* [Google Workspace Admin Help: Data retention and lag times](https://knowledge.workspace.google.com/admin/reports/data-retention-and-lag-times)
* [Google Workspace Admin Help: Export log events to Google Cloud Logging (`Data integrations`)](https://knowledge.workspace.google.com/admin/reports/export-log-events-to-google-cloud-logging)
* [Google Cloud Logging: View and manage audit logs for Google Workspace (Org-level sharing)](https://docs.cloud.google.com/logging/docs/audit/configure-gsuite-audit-logs)
* [Google Cloud Logging: Audit logs for Google Workspace (`protoPayload` schema)](https://docs.cloud.google.com/logging/docs/audit/gsuite-audit-logging)
* [Google Workspace Admin Help: Get started with DLP](https://knowledge.workspace.google.com/admin/security/about-dlp)
* [Google Workspace Admin Help: About DLP for Drive](https://knowledge.workspace.google.com/admin/security/about-dlp-for-drive)
* [Google Workspace Admin Help: View content that triggers data protection rules (DLP edition eligibility)](https://knowledge.workspace.google.com/admin/security/view-content-that-triggers-dlp-rules)
* [Google Cloud VPC Service Controls: Supported products](https://docs.cloud.google.com/vpc-service-controls/docs/supported-products)
* [Google Cloud Sensitive Data Protection: Inspecting text (`content:inspect`)](https://docs.cloud.google.com/sensitive-data-protection/docs/inspecting-text)
* [Google Cloud Sensitive Data Protection: InfoType detectors reference (`KOREA_RRN`)](https://docs.cloud.google.com/sensitive-data-protection/docs/infotypes-reference)
* [Google Cloud Sensitive Data Protection: Creating custom infoType detectors and inspection rules (`detectionRules`, `hotwordRule`)](https://docs.cloud.google.com/sensitive-data-protection/docs/creating-custom-infotypes-rules)

### Slack API 공식 문서
* [Slack Developer Docs: Using the Audit Logs API](https://docs.slack.dev/admins/audit-logs-api/)
* [Slack Developer Docs: Audit Logs API methods & actions (Tier 3 rate limits)](https://docs.slack.dev/reference/audit-logs-api/methods-actions-reference/)
* [Slack Help Center: Audit logs in Slack (2-year retention policy)](https://slack.com/help/articles/360000394286-Audit-logs-in-Slack)
* [Slack Developer Docs: `auth.revoke`](https://docs.slack.dev/reference/methods/auth.revoke/)
* [Slack Developer Docs: `admin.apps.restrict`](https://docs.slack.dev/reference/methods/admin.apps.restrict/)
* [Slack Developer Docs: `admin.apps.uninstall`](https://docs.slack.dev/reference/methods/admin.apps.uninstall/)
* [Slack Developer Docs: `apps.managed.teamAccess.revoke`](https://docs.slack.dev/reference/methods/apps.managed.teamAccess.revoke/)

### Microsoft 365 및 Chrome Enterprise 공식 문서
* [Microsoft Learn: Develop applications that use `Sites.Selected` permissions](https://learn.microsoft.com/en-us/graph/permissions-selected-overview)
* [Microsoft Learn: Disable user sign-in for an enterprise app in Microsoft Entra ID](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/disable-user-sign-in-portal)
* [Microsoft Learn: Microsoft Graph API `user: revokeSignInSessions`](https://learn.microsoft.com/en-us/graph/api/user-revokesigninsessions?view=graph-rest-1.0)
* [Microsoft Learn: Learn about Microsoft Purview Data Loss Prevention](https://learn.microsoft.com/en-us/purview/dlp-learn-about-dlp)
* [Microsoft Learn: Microsoft Purview auditing solutions overview](https://learn.microsoft.com/en-us/purview/audit-solutions-overview)
* [Microsoft Learn: Microsoft Graph `auditLogQuery` resource type](https://learn.microsoft.com/en-us/graph/api/resources/security-auditlogquery?view=graph-rest-1.0)
* [Microsoft Learn: Office 365 Management Activity API reference](https://learn.microsoft.com/en-us/office/office-365-management-api/office-365-management-activity-api-reference)
* [Microsoft Learn: `Search-UnifiedAuditLog` (ExchangePowerShell)](https://learn.microsoft.com/en-us/powershell/module/exchangepowershell/search-unifiedauditlog?view=exchange-ps)
* [Google Cloud: Chrome Enterprise Premium overview](https://docs.cloud.google.com/chrome-enterprise-premium/docs/overview)
* [Google Workspace Admin Help: Use Chrome Enterprise Premium to integrate DLP with Chrome](https://knowledge.workspace.google.com/admin/security/use-chrome-enterprise-premium-to-integrate-dlp-with-chrome)

---

> 법령, 규제 및 사고 관련 내용은 2026년 12월 28일 기준 공개 자료와 공식 API 문서를 바탕으로 한 기술적 정리이며, 실제 도입과 규제 적용 시에는 사내 법무 및 컴플라이언스 검토가 필요합니다.
