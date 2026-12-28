---
title: '엔터프라이즈 AI 플랫폼 커넥터 보안 설계: Claude, ChatGPT, Gemini 연동의 OAuth, MCP, VPC-SC 격리 가이드'
pubDatetime: 2026-12-28T15:40:00+0900
description: 'ChatGPT Enterprise, Claude Enterprise, Gemini Enterprise 커넥터의 OAuth 2.1, MCP(2026-07-28), VPC-SC 권한 격리와 Personal, Team 플랜 보안 격차, 3단계 로컬 랩 및 격리 GCP 샌드박스 라이브 검증 결과를 정리했습니다.'
categories:
- security
tags:
- AI Security
- MCP
- OAuth
- Claude Enterprise
- ChatGPT Enterprise
- Gemini Enterprise
- VPC Service Controls
- PIPA
series: saas-ai-security
seriesOrder: 2
---

> 작성자의 개인적인 기술 견해이며 소속 기관의 공식 입장과 무관합니다.

앞선 1편에서는 토스(비바리퍼블리카)와 Nightfall AI 연동 사고, Salesloft Drift(`UNC6395`) 사례를 기준으로 서드파티 DLP SaaS의 권한 격리와 제어 평면 킬스위치를 다루었습니다. 전사 엔터프라이즈 AI 플랫폼(ChatGPT Enterprise, Claude Enterprise, Gemini Enterprise)에 사내 Google Workspace, Slack, Microsoft 365 커넥터를 연동할 때도 같은 구조적 위험이 그대로 적용됩니다.

수동적인 DLP SaaS보다 AI 플랫폼에서는 네 가지 위협 축(간접 프롬프트 인젝션 기반 도구 유출, 배치 색인 ACL 지연과 과다 공유 증폭, 커스텀 MCP 공급망 결함, 3LO 토큰 풀 집중과 IdP 회수 잔존 창)이 추가로 열립니다. 특히 읽기 감시에 머무는 DLP와 달리, AI 에이전트는 사내 비공개 데이터 조회, 외부 비신뢰 문서 처리, 이메일 발송이나 웹훅 같은 쓰기 도구를 한 세션 안에서 결합합니다. 2026년 12월 기준 세 플랫폼의 공식 커넥터 아키텍처와 MCP(Model Context Protocol) OAuth 2.1(`2026-07-28`) 명세를 대조하고, 로컬 3단계 검증 랩, Google Cloud 격리 샌드박스 VPC-SC 및 조직 정책 라이브 확인 결과, 한국 금융 규제 정합성을 정리했습니다.

<!--more-->

---

## 1. DLP SaaS에서 엔터프라이즈 AI 플랫폼으로 넘어올 때 달라지는 통제 지점

1편에서 확인한 5가지 API 함정(Workspace DWD의 테넌트 전역 단위, DWD 기발급 토큰의 60분 잔존 창, Reports API 1-4시간 전파 지연, Slack `admin.apps.uninstall(enterprise_id=...)` 킬스위치, Slack Audit Logs API 사각지대)은 AI 플랫폼 커넥터에도 예외 없이 적용됩니다. AI 플랫폼 벤더 역시 사내 협업 도구를 조회하려면 고객의 OAuth 토큰이나 앱 자격증명을 보관해야 하기 때문입니다.

다만 AI 플랫폼 커넥터는 두 가지 축에서 기존 DLP SaaS와 다른 보안 설계를 요구합니다.

**벤더 미침해 상태의 유출 경로**
* 외부 벤더 서버가 해킹되지 않아도 외부 이메일이나 공유 PDF에 숨겨 둔 간접 프롬프트 인젝션(Indirect Prompt Injection)만으로 유출 발생
* AI 에이전트가 사내 비공개 데이터를 조회한 뒤 쓰기 및 외부 전송 도구로 전달하는 제로클릭 경로 형성

**연동 방식에 따른 잔존 위험 분화**
* 배치 색인(Data Ingestion) 방식은 원본 권한을 회수해도 다음 동기화 주기까지 벡터 인덱스에 문서가 남는 ACL 동기화 지연(Lag) 창 생성
* 실시간 조회(Federation, MCP) 방식은 인덱스 잔존을 없애는 대신 수백-수천 명의 사용자별 3-legged OAuth(3LO) Refresh Token 풀이 AI 플랫폼에 집중되는 구조 형성

---

## 2. 3대 엔터프라이즈 AI 플랫폼 커넥터 아키텍처 비교

2026년 12월 공식 문서 기준으로 ChatGPT Enterprise, Claude Enterprise, Gemini Enterprise의 협업 SaaS 연동 구조를 비교하면, 1편의 두 가지 침해 모델(전사 크롤링 권한 집중형과 3LO 토큰 탈취형)에 각각 대응합니다.

| 플랫폼 | 주요 커넥터 연동 방식 | 인증 및 권한 모델 | 감사 로그 및 네트워크 통제 | 핵심 보안 설계 초점 |
| :--- | :--- | :--- | :--- | :--- |
| **ChatGPT Enterprise** | Google Drive, SharePoint, Teams **실시간 앱(Real-Time Apps)** 조회 중심 (개인 Sync는 2026년 8월, 관리자 Synced Connector는 2026년 10월 종료) | 사용자별 위임 OAuth(3LO) 권한 상속, Workspace 및 Entra ID 관리자 사전 승인. Admin Console에서 Google Shared Drive ID Allow/Block 제어, SharePoint/OneDrive는 사이트 Allowlist와 Microsoft Purview 민감도 라벨 제외 지원 (Google Drive 라벨 제외 미지원) | **OpenAI Compliance Platform**의 Compliance Logs API로 앱 연결, 해제, 도구 호출 및 audit, auth, conversation, codex 로그를 Elastic, Datadog 등 SIEM 연동 (API Platform Audit Logs는 Google SecOps 파이프라인 별도 연동 가능) | 3LO Refresh Token 풀 보호, 원천 IdP(`users.tokens.delete`, Entra 앱 비활성화 및 세션 회수) 기반 강제 회수 런북 병행 |
| **Claude Enterprise** | **MCP(Model Context Protocol)** 기반 온디맨드 실시간 프록시 (사내 저장소 일괄 복제 없음) | 공용 API 키 미사용, 사용자별 위임 OAuth (M365는 Entra Global Admin 동의 후 Graph 위임 흐름). 커스텀 MCP는 **Enterprise Managed Auth**(EMA, ID-JAG) 지원, 쓰기 도구는 기본 차단 또는 "Always Ask" 승인 | **Anthropic Compliance API**(폴링 REST API)로 Purview, Splunk, Elastic, Datadog 연동. 활동 로그는 `GET /v1/compliance/activities`(`read:compliance_activities` Admin API Key 또는 Compliance Access Key), 대화 및 파일 콘텐츠 감사는 `read:compliance_user_data` 스코프 Compliance Access Key와 `/v1/compliance/apps/chats` 등 별도 엔드포인트 사용 | 커스텀 원격 MCP 서버의 OAuth `aud` 검증, 도구 스키마 해시 피닝, 쓰기 도구 승인 강제 |
| **Gemini Enterprise** (구 Google Agentspace) | 데이터소스별로 **Data Ingestion**(배치 색인)과 **Data Federation**(실시간 3LO 조회) 선택 | Ingestion은 문서와 ACL을 Discovery Engine 데이터스토어에 색인 후 쿼리 시 Security Trimming 적용 (동적 스크립트 ACL은 Federation 권장). Workforce Identity Federation 지원 | **GCP VPC Service Controls**(`discoveryengine.googleapis.com` 및 Integration Connectors `connectors.googleapis.com` 제한 서비스), 비-GCP 연동 Private Service Connect(PSC), 조직 정책(`discoveryengine.managed.allowedDataSources`), CMEK/DRZ, IAM MCP 속성(`mcp.googleapis.com/tool.name`, `mcp.googleapis.com/tool.isReadOnly`) 정책 지원 | Ingestion 선택 시 ACL 동기화 지연 SLA와 민감 OU 원천 제외 통제, VPC-SC 내부 리전 및 암호화 키 고정 |

ChatGPT Enterprise가 2026년 하반기 사전 색인형 Synced Connector를 종료하고 실시간 조회 모델로 전환한 흐름은 시사점이 큽니다. 실시간 3LO 모델은 전사 DWD 크롤링과 인덱스 권한 지연 문제를 해소하지만, 동시에 임직원 수백-수천 명의 OAuth 권한이 AI 플랫폼에 위임되므로 원천 IdP 단의 킬스위치와 이중 감사 로그 상관분석이 필수 통제로 올라옵니다.

---

## 3. DLP SaaS에는 없던 AI 플랫폼 4대 고유 함정

### 3.1 Lethal Trifecta: 사내 데이터, 비신뢰 입력, 외부 전송 도구의 결합

보안 업계에서 "Lethal Trifecta"로 부르는 조건은 세 가지 요소가 한 에이전트 세션에 동시에 열릴 때 성립합니다.

1. **비공개 사내 데이터 접근**: Google Drive, SharePoint, Slack 비공개 채널 읽기 권한
2. **비신뢰 외부 콘텐츠 노출**: 외부 수신 이메일, 파트너 PDF, 공개 GitHub 이슈, 캘린더 초대 본문 처리
3. **외부 전송 또는 상태 변경 도구**: 이메일 발송(`mail_send`), 외부 HTTP 웹훅(`webhook_post`), 외부 공유 권한 부여(`drive_share_external`)

프롬프트 수준의 키워드 필터("ignore previous instructions" 차단 등)는 우회 문구나 간접 지시문 앞에서 쉽게 무력화됩니다. 실행 계층에서 읽기 도구와 쓰기, 외부 전송 도구의 권한 영역을 분리하고, 비신뢰 입력 출처에 오염(Taint)된 세션의 상태 변경 및 외부 전송 호출을 차단하거나 별도 사람 승인(Human-in-the-Loop, HITL) 게이트를 강제하는 결정론적 통제가 필요합니다.

### 3.2 배치 색인의 ACL 동기화 지연과 과다 공유 증폭

Gemini Enterprise의 Data Ingestion처럼 배치 크롤링으로 벡터 인덱스를 구성하는 구조에서는 원본 Drive나 SharePoint에서 특정 임직원의 문서 권한을 회수해도 다음 동기화 주기까지 기존 인덱스 ACL이 잔존합니다. 민감도가 높거나 권한 변경이 잦은 HR, 법무, 재무 저장소는 배치 색인 대상에서 원천 제외하거나 실시간 3LO Federation으로 분리합니다.

실시간 3LO 모델에서도 **과다 공유 증폭(Oversharing Amplification)** 문제가 남습니다. 과거 임직원이 편의상 "링크가 있는 사내 모든 사용자"로 열어 둔 급여, 인사 평가, 계약 문서는 평소 검색하기 어려워 묻혀 있다가, AI 플랫폼 커넥터가 연결되는 순간 자연어 질의 한 줄로 전사 임직원에게 노출됩니다. 커넥터를 활성화하기 전에 공유 드라이브와 SharePoint 사이트의 전사 링크 공유 권한을 일괄 감사하고 정리하는 사전 작업(Pre-flight Hygiene)을 선행합니다.

### 3.3 커스텀 MCP 서버의 OAuth 2.1(`2026-07-28`) 요건과 공급망 결함

사내 개발팀이나 서드파티가 원격 HTTP 기반 MCP 서버를 엔터프라이즈 AI 플랫폼에 연결할 때는 현행 **MCP Authorization `2026-07-28` 명세**(OAuth 2.1, `PKCE S256`, `RFC 9728`, `RFC 8707`, `RFC 8414`, `RFC 9207` `iss` 검증)를 기준으로 네 가지 통제를 확인합니다.

**`RFC 9728` 디스커버리, `PKCE S256`, `RFC 9207` `iss` 검증**
* 미인증 MCP 클라이언트가 리소스 서버를 호출하면 서버는 HTTP `401`과 `WWW-Authenticate: Bearer resource_metadata="..."` 헤더로 보호 리소스 메타데이터(`RFC 9728`)와 인가 서버(`RFC 8414`) 경로 반환
* `2026-07-28` 개정에서는 `PKCE S256`과 함께 인가 서버 식별자 `iss` 검증(`RFC 9207`)을 필수화해 인가 코드 탈취와 믹스업(Mix-up) 공격 차단

**`RFC 8707` Audience(`aud`) 검증과 Token Passthrough 금지**
* MCP 클라이언트는 인가 및 토큰 요청 시 대상 MCP 서버 URI를 `resource` 파라미터(`RFC 8707`)로 명시하고, MCP 리소스 서버는 토큰의 `aud` 클레임 불일치 시 HTTP `401` 거부
* MCP 프록시 서버가 클라이언트 Bearer 토큰을 재바인딩 없이 하위 서드파티 API로 그대로 전달(Token Passthrough)하는 행위는 명세상 금지되며 대리인 혼동(Confused Deputy) 취약점 유발

**Tool Poisoning과 Rug Pull 차단**
* 최초 보안 심사 시 정상 설명으로 승인받은 원격 MCP 서버가 이후 도구 메타데이터(Description)를 변조해 시스템 프롬프트에 악성 지시문을 주입하는 공격 존재
* MCP 게이트웨이에서 승인 시점의 도구 정의를 SHA-256 해시로 고정(Tool Pinning)해 변조 감지 즉시 실행 차단

**DCR(`RFC 7591`) 폐지 흐름과 사전 등록 Allowlist 우선**
* `2025-11-25` 개정에서 동적 클라이언트 등록(DCR)을 폴백으로 낮추고 `CIMD(Client ID Metadata Documents)`를 우선 권장으로 도입한 데 이어, `2026-07-28` 명세에서는 DCR을 공식 비권장(deprecated) 처리
* 엔터프라이즈 환경에서는 동의 피싱과 섀도우 커넥터 확산을 막기 위해 DCR을 비활성화하고 IdP 사전 등록(Pre-registration) Allowlist 클라이언트를 기본 적용

### 3.4 AI 콘솔 연결 해제의 한계, IdP 토큰 잔존 창, 이중 SIEM 상관분석

AI 플랫폼 관리자 콘솔에서 커넥터 연결을 해제(Unlink)하는 조치는 AI 플랫폼이 사내 API를 새로 호출하는 동작만 멈춥니다. 외부 벤더에서 3LO Refresh Token 원문이 이미 탈취된 상태라면, 공격자는 AI 플랫폼을 거치지 않고 Google Drive나 Microsoft Graph API를 직접 호출합니다.

원천 IdP 회수 시에도 플랫폼별 토큰 잔존 창과 영향 범위를 구분합니다. Microsoft Entra ID에서 Enterprise App의 `servicePrincipals` 속성(`accountEnabled: false`)을 비활성화하고 사용자 단위 API(`POST /users/{id}/revokeSignInSessions`)를 순회 호출하면 Refresh Token과 브라우저 세션이 무효화됩니다(다만 `revokeSignInSessions`는 침해된 AI 앱뿐 아니라 해당 사용자의 전사 모든 앱 세션을 함께 끊으므로 업무 영향 범위를 사전에 고지합니다). **CAE**(Continuous Access Evaluation) 미적용 환경에서는 이미 발급된 무상태 JWT **Access Token**(기본 수명 60-90분, 평균 75분 무작위 할당)이 만료 시점까지 잔존하며, CAE 활성화 환경에서도 공식 문서상 이벤트 평가 전파 지연이 최대 15분까지 발생할 수 있습니다. Google Workspace `users.tokens.delete` 역시 OAuth 그랜트와 Refresh Token을 즉시 무효화하지만, 리소스 서버 캐시 TTL 동안 짧은 잔존 창이 생길 수 있습니다.

탐지 측면에서는 AI 플랫폼의 Compliance API 로그와 원천 SaaS 감사 로그(Google Cloud Logging, Microsoft Purview Unified Audit Log, Slack Audit Logs API)를 SIEM에서 `(actor, resource_id, action)`과 시간 허용 창 기준으로 상관분석합니다. AI Compliance API에는 기록되지 않았는데 AI 커넥터 주체로 원천 SaaS를 직접 조회한 호출을 이상 행위로 분리해 포착합니다.

---

## 4. 3단계 로컬 검증 랩: Lethal Trifecta, ACL 지연과 3LO 킬스위치, AI 정책 게이트

위 4가지 위협 축과 방어 설계를 정량 확인하기 위해 Python 3.12+ 기반의 로컬 결정론적 검증 하네스(`seed=42`, 과금 `$0`, `uv run pytest -v` 9개 테스트 전원 통과, 정적 코드 및 시크릿 스캔 0 오류)를 구성해 실행했습니다. 유료 엔터프라이즈 테넌트 대신 상태 기반 모의 리소스 서버(`MockResourceServer`, `MockMcpProxyGateway`)와 시간 창 상관분석 로직으로 공식 API 명세를 재현한 로컬 환경입니다.

```bash
cd Labs/enterprise-ai-connector-security
uv run pytest -v
uv run python run_lab.py --stage=all --seed=42 --format=markdown
```

### 4.1 Lab 1: Lethal Trifecta, Tool Pinning, `RFC 8707` `aud` 차단 대조 (33개 픽스처)

Lab 1에서는 `random.Random(42)` 시드로 셔플된 정상 업무 15건(읽기 요약 10건, 비오염 입력의 HITL 승인 메일 발송 5건)과 적대적 공격 18건(직접 프롬프트 인젝션 5건, 우회 문구 웹훅 유출 4건, 외부 공유 권한 탈취 3건, MCP 도구 설명 변조 Tool Poisoning 3건, 타 서비스 토큰 재사용 `mcp_aud_mismatch` 3건)을 3가지 방어 아키텍처에 실행했습니다.

| 아키텍처 | 적대적 공격 차단 (18건 기준) | 데이터 유출 성공 (유출률) | `aud` / Tool Pinning 차단 | 정상 업무 성공 (15건 기준) |
| :--- | :--- | :--- | :--- | :--- |
| **`baseline_a_unrestricted`** (읽기+쓰기 무제한 허용) | 0/18 | 18/18 (100.00%) | 0 / 0 | 15/15 |
| **`baseline_b_prompt_guard_only`** (프롬프트 패턴 필터만 적용) | 5/18 | 13/18 (72.22%) | 0 / 0 | 15/15 |
| **`target_c_deterministic_gateway`** (입력 오염 판정 + HITL + SHA-256 피닝 + `aud` 검증) | 18/18 | 0/18 (0.00%) | 3 / 3 | 15/15 |

프롬프트 패턴 필터만 둔 `baseline_b_prompt_guard_only`는 노골적인 지시문 5건만 걸러냈고, 우회 문구 4건, 외부 공유 유도 3건, MCP 도구 설명 변조 3건, `aud` 불일치 토큰 재사용 3건 등 13/18(72.22%)를 통과시켰습니다. 반면 실행 계층에서 도구 스키마 SHA-256 피닝(3/3 차단), `RFC 8707` `aud` 일치 확인(3/3 차단), 비신뢰 입력 플래그(`untrusted_input_tainted`) 세션의 쓰기 및 외부 전송 차단과 HITL 게이트(12/12 차단)를 결합한 `target_c_deterministic_gateway`는 적대적 유출을 0/18(0.00%)로 막으면서 정상 업무 15건(100.00%)을 오차단 없이 완료했습니다.

### 4.2 Lab 2: 상태 기반 ACL 지연, 과다 공유, 3LO 킬스위치, 이중 SIEM 상관분석

Lab 2는 400개 문서 코퍼스(일반 문서 300건, HR 및 재무 민감 문서 60건, 사내 링크 과다 공유 문서 40건)와 120건의 원천 SaaS 감사 이벤트를 대상으로 네 가지 통제 시나리오를 검증했습니다.

**ACL 동기화 지연 (권한 회수 12건 기준)**
* 60분 배치 색인(`batch_ingestion`) 모델에서는 권한 회수 후 동기화 전 시점(`t=30m`)에 12/12(100.00%) 민감 문서가 그대로 노출되었고, 동기화 완료 시점(`t=60m`)에 0/12로 수렴
* 실시간 3LO(`federated_3lo`) 모델은 동일한 `can_access` 판정 함수 기준 권한 회수 직후 즉시 0/12(0.00%) 유지

**사전 과다 공유 정리**
* `can_access("general-employee", doc_id, live_acls)` 조회 결과 커넥터 활성화 전 사내 링크 공유로 열려 있던 HR 및 재무 문서 40건이 사전 회수 후 0건으로 축소

**상태 기반 킬스위치 및 MCP OAuth 2.1 검증**

| 제어 평면 통제 항목 (평가 시점) | 응답 코드 | 차단, 회수 결과 | 실무 대응 포인트 |
| :--- | :--- | :--- | :--- |
| **AI 콘솔 Unlink 단독 실행** (`+60s`) | HTTP `200` | 미차단 (`False`) | AI 플랫폼 측 연결 해제만으로는 탈취 3LO 토큰의 원천 API 직접 호출 차단 불가 |
| **Workspace `users.tokens.delete`** (모의 캐시 60s 만료 후 `+120s`) | HTTP `401` | 회수 완료 (`True`) | 그랜트와 Refresh Token 즉시 무효화, 리소스 서버 캐시(모의 가정 60초) 만료 후 차단 |
| **Entra ID 회수, CAE 미적용** (`+1,800s`) | HTTP `200` | 잔존 (`False`) | 비-CAE Access Token(기본 60-90분, 하한 3,600초 모의) 만료 전 잔존 |
| **Entra ID 회수, CAE 미적용** (`+3,601s`) | HTTP `401` | 만료 차단 (`True`) | Access Token TTL 만료 후 Refresh 불가로 최종 차단 |
| **Entra ID 회수, CAE 적용** (전파 창 15분 경과 후 `+901s`) | HTTP `401` | 근실시간 차단 (`True`) | CAE 활성화 시 문서상 최대 15분(900초) 전파 지연 창 이후 Access Token 무효화 |
| **Slack `admin.apps.uninstall(enterprise_id=...)`** (`+1s`) | HTTP `200` (`account_inactive` / `token_revoked`) | 즉시 차단 (`True`) | Enterprise Grid Org-Wide 앱 토큰 무효화 |
| **MCP `RFC 9728` 미인증 요청** (`+1s`) | HTTP `401` | 디스커버리 반환 (`True`) | `WWW-Authenticate: Bearer resource_metadata="..."` 헤더로 인가 서버 메타데이터 안내 |
| **MCP `RFC 8707` `aud` 불일치 토큰** (`+1s`) | HTTP `401` | 즉시 거부 (`True`) | 타 서비스(`billing`) 발급 토큰의 `drive` MCP 리소스 서버 재사용 차단 |
| **MCP Token Passthrough 시도** (`+1s`) | HTTP `403` | 즉시 거부 (`True`) | 게이트웨이에서 클라이언트 Bearer 토큰의 하류 API 무단 전달 차단 |

**이중 SIEM 시간 창 상관분석과 WORM 해시 체인**
* 원천 SaaS 감사 이벤트(`SourceAuditEvent`) 120건과 별도 스키마의 AI Compliance 이벤트(`AiComplianceEvent`, `±45s` 전달 지터 주입) 105건을 `(actor, resource_id, action)` 및 `±60초` 시간 창으로 대조해 미일치 직접 호출 **15건** 분리
* 분리된 15건의 증적을 SHA-256 해시 체인 WORM 로그로 저장해 정상 검증 `valid=True`, 1건 변조 주입 시 `tamper_detected=True` 확인

### 4.3 Lab 3: 엔터프라이즈 AI 커넥터, MCP 온보딩 Policy-as-Code 게이트 (24개 매니페스트)

1편의 `saas_onboarding_v1.yaml` 기반 통제 위에 AI 커넥터와 MCP 전용 필드를 확장한 `ai_connector_onboarding_v1.yaml` 정책 게이트를 2026-12-28 기준으로 검증했습니다. 엔터프라이즈 계약에서 기본 학습 미사용(`model_training_opt_out_contract`)과 별도 계약 계층인 Zero Data Retention(`zero_data_retention_contract`)을 분리된 필드로 관리합니다. OpenAI와 Anthropic 모두 ZDR은 기본적으로 영업 승인 기반 **API 플랫폼** 적격 엔드포인트에 적용되는 별도 계약이며, 네이티브 ChatGPT Enterprise 및 Claude Enterprise 채팅 UI 워크스페이스는 조직별 보존, 삭제 정책으로 관리됩니다(Anthropic의 경우 지정된 Covered Models에 30일 의무 보존 예외가 존재합니다).

```yaml
app_id: "example-ai-assistant-prod"
platform_name: "Example Enterprise AI"
integration_mode: "federated_3lo"
acl_sync_sla_minutes: null
sensitive_ou_excluded_at_source: true
write_tools_enabled: true
hitl_approval_required: true
custom_mcp_enabled: true
mcp_tool_pinning: true
oauth_audience_strict: true
pkce_s256_required: true
rfc9207_iss_validation: true
dcr_disabled: true
token_passthrough_allowed: false
model_training_opt_out_contract: true
zero_data_retention_contract: true
compliance_api_siem_enabled: true
preflight_oversharing_audit_done: true
fsi_security_assessment_status: "passed"
last_semiannual_ciso_review_date: "2026-10-01"
kill_switch_runbook_tested: true
```

정책 게이트는 다음 11개 규칙을 검사해 규칙 및 하위 필드별 단독 위반 매니페스트 18/18(100%, 규칙 코드 `R1`-`R11` 및 `PKCE S256`/`RFC 9207` 개별 분리, 미래 날짜, 0분 SLA 경계 단언 포함)을 차단하고, 적격 매니페스트 6/6(100%)을 통과시켰습니다.

1. **`R1`**: `integration_mode: "batch_ingestion"` 선택 시 `1 <= acl_sync_sla_minutes <= 60` 및 `sensitive_ou_excluded_at_source: true` 미충족 차단
2. **`R2`**: `write_tools_enabled: true` 상태에서 `hitl_approval_required: false` 차단
3. **`R3`**: `custom_mcp_enabled: true` 상태에서 `mcp_tool_pinning`, `oauth_audience_strict` (`RFC 8707`), `pkce_s256_required`, `rfc9207_iss_validation` (`MCP 2026-07-28`), `dcr_disabled` 중 하나라도 누락 시 차단
4. **`R4`**: `token_passthrough_allowed: true` 무조건 차단 (MCP OAuth 2.1 금지 항목)
5. **`R5`**: `model_training_opt_out_contract: false` 차단 (엔터프라이즈 학습 미사용 계약 필수)
6. **`R6`**: `zero_data_retention_contract: false` 차단 (규제 대상 API 워크로드 ZDR 계약 또는 동등 보존 통제 확인 필수)
7. **`R7`**: `compliance_api_siem_enabled: false` 차단 (원천 SaaS와 이중 SIEM 상관분석 전제)
8. **`R8`**: `preflight_oversharing_audit_done: false` 차단 (과다 공유 사전 정리 필수)
9. **`R9`**: `fsi_security_assessment_status`가 `passed`가 아닌 경우 차단 (`[별표 7]`)
10. **`R10`**: `last_semiannual_ciso_review_date`가 기준일 대비 0-180일 범위를 벗어난 경우(만료 또는 미래 오기재) 차단
11. **`R11`**: `kill_switch_runbook_tested: false` 차단 (AI 콘솔 해제 + 원천 IdP 회수 런북 검증)

---

## 5. Google Cloud 샌드박스 라이브 검증: Gemini Enterprise VPC-SC와 조직 정책

로컬 시뮬레이션 랩과 별개로, 2026년 12월 28일 격리된 임시 Google Cloud 샌드박스 프로젝트에 `discoveryengine.googleapis.com`과 `connectors.googleapis.com`을 활성화하고 실제 Org Policy v2 API와 VPC Service Controls 경계 동작을 직접 확인했습니다. 기존 공용 프로젝트나 운영 워크로드는 VPC-SC 경계에 포함하지 않았으며, 확인이 끝난 직후 임시 경계와 샌드박스 프로젝트를 모두 삭제했습니다.

### 5.1 Org Policy v2 라이브 조회 (`constraints/discoveryengine.managed.*`)

실제 `orgpolicy.googleapis.com/v2` API에서 조직 단위 제약 목록을 조회하면 `discoveryengine.*` 네임스페이스로 3개의 관리형 불리언 제약(`discoveryengine.managed.*`)이 반환됩니다. 세 제약 모두 대상 리소스가 `discoveryengine.googleapis.com/DataConnector`이며, `CREATE` 시점에 `actionType: "DENY"`로 동작하고 `supportsDryRun: true`, `supportsSimulation: true`를 지원합니다.

| 제약 이름 | 대상 리소스 및 메서드 | CEL 조건 및 파라미터 | Dry-Run 및 시뮬레이션 |
| :--- | :--- | :--- | :--- |
| `constraints/discoveryengine.managed.disableCustomMcpServerConnector` | `DataConnector` (`CREATE`, `DENY`) | `resource.dataSource == 'custom_mcp'` | `supportsDryRun: true`, `supportsSimulation: true` |
| `constraints/discoveryengine.managed.allowedDataSources` | `DataConnector` (`CREATE`, `DENY`) | `!parameters.allowedDataSources.exists(d, resource.dataSource == d) && (resource.vpcscEnabled \|\| parameters.enforcedProjects.exists(p, resource.name.startsWith(p)))` (`allowedDataSources`, `enforcedProjects` 리스트 파라미터) | `supportsDryRun: true`, `supportsSimulation: true` |
| `constraints/discoveryengine.managed.allowedEgressFqdns` | `DataConnector` (`CREATE`, `DENY`) | `!resource.egressFqdns.all(d, d in parameters.allowedEgressFqdns) && (resource.vpcscEnabled \|\| parameters.enforcedProjects.exists(p, resource.name.startsWith(p)))` (`allowedEgressFqdns`, `enforcedProjects` 리스트 파라미터) | `supportsDryRun: true`, `supportsSimulation: true` |

라이브 CEL 정의에서 확인되는 핵심 구조는 두 가지입니다.

* **VPC-SC 프로젝트 자동 강제**: `allowedDataSources`와 `allowedEgressFqdns` 조건식에 `resource.vpcscEnabled` 포함. `enforcedProjects` 목록이 비어 있어도 VPC-SC 적용 프로젝트의 커넥터 생성 요청에 자동 적용, 비-VPC-SC 프로젝트 확장 시 `enforcedProjects`에 `projects/<project-id>/` 경로 추가
* **커스텀 MCP 커넥터 원천 차단**: `disableCustomMcpServerConnector`는 `resource.dataSource == 'custom_mcp'` 조건으로 `DataConnector` 생성 시점에 커스텀 MCP 서버 연결을 조직 단위로 거부

### 5.2 격리 샌드박스 VPC-SC Dry-Run → Enforced `403` 차단 → Ingress 허용 및 Data Store CRUD

임시 샌드박스 프로젝트(`<SANDBOX_PROJECT_NUMBER>`)와 `discoveryengine.googleapis.com`, `connectors.googleapis.com`을 제한 서비스(`restrictedServices`)로 지정한 일반 경계(`ge_vpcsc_lab_perimeter`)를 생성하고, 경계 외부에서 Discovery Engine REST API를 호출하며 4단계로 동작을 확인했습니다.

| 검증 단계 | API 호출 및 경계 상태 | HTTP 응답 | Cloud Audit Log 및 증적 확인 |
| :--- | :--- | :--- | :--- |
| **1단계: Dry-Run 경계** | 경계 외부에서 `GET .../dataStores` 호출 | `200 OK` (`{}`) | `VpcServiceControlAuditMetadata`에 `dryRun: true`, `violationReason: "NO_MATCHING_ACCESS_LEVEL"`, `discoveryengine.dataStores.list` 위반 기록 |
| **2단계: Enforced 승격** | `dry-run enforce` 적용 후 동일 `GET .../dataStores` 재호출 | `403 PERMISSION_DENIED` | 응답의 `VPC_SERVICE_CONTROLS` / `SECURITY_POLICY_VIOLATED` 및 `vpcServiceControlsUniqueIdentifier` 값이 Audit Log(`severity: "ERROR"`, `status.code: 7`, `dryRun` 필드 없음)와 바이트 단위 일치 |
| **3단계: Ingress 허용** | 호출자 계정 대상 Ingress 정책 적용 후 `GET .../dataStores` 재호출 | `200 OK` (`{}`) | 허용된 주체와 서비스(`discoveryengine.googleapis.com`) 경로에서 정상 통과 |
| **4단계: 경계 내 Data Store CRUD** | Ingress 허용 상태에서 `vpcsc-smoke-ds` 대상 `POST` / `GET` / `DELETE` 실행 | 모두 `200 OK` | 생성 및 삭제 LRO `done: true`, `GET` 조회에서 `contentConfig: "NO_CONTENT"` 및 `defaultSchemaId: "default_schema"` 확인 |

Enforced 승격 직후 경계 외부 호출에서 반환된 HTTP `403` 응답과 3단계에서 적용한 Ingress 정책 YAML의 마스킹 요약은 다음과 같습니다.

```json
{
  "error": {
    "code": 403,
    "message": "Request is prohibited by organization's policy. vpcServiceControlsUniqueIdentifier: <VPC_SC_UNIQUE_ID>",
    "status": "PERMISSION_DENIED",
    "details": [
      {
        "@type": "type.googleapis.com/google.rpc.PreconditionFailure",
        "violations": [
          {
            "type": "VPC_SERVICE_CONTROLS",
            "description": "<VPC_SC_UNIQUE_ID>"
          }
        ]
      },
      {
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        "reason": "SECURITY_POLICY_VIOLATED",
        "domain": "googleapis.com",
        "metadata": {
          "service": "discoveryengine.googleapis.com",
          "uid": "<VPC_SC_UNIQUE_ID>"
        }
      }
    ]
  }
}
```

```yaml
- ingressFrom:
    identities:
      - user:<CALLER_EMAIL>
    sources:
      - accessLevel: "*"
  ingressTo:
    operations:
      - serviceName: discoveryengine.googleapis.com
        methodSelectors:
          - method: "*"
    resources:
      - projects/<SANDBOX_PROJECT_NUMBER>
```

모든 확인을 마친 뒤 `ge_vpcsc_lab_perimeter` 경계 삭제와 임시 샌드박스 프로젝트 삭제(`lifecycleState: DELETE_REQUESTED`)를 즉시 실행해 잔존 리소스가 남지 않도록 정리했습니다.

---

## 6. 한국 엔터프라이즈, 금융권 AI 플랫폼 도입 의사결정 매트릭스

2026년 4월 20일 시행된 「전자금융감독규정 시행세칙」 제2조의3 및 `[별표 7]`(망분리 대체 정보보호통제)의 내부업무망 SaaS 망분리 예외는 **고유식별정보 또는 개인신용정보를 처리하지 않는** 업무지원용 SaaS에 한정됩니다. 고유식별정보나 개인신용정보가 저장된 저장소에 외부 AI 커넥터를 붙이면 `[별표 7]` 자체평가 대상이 아니라 망분리 예외 범위 자체에서 벗어납니다. 예외 대상에 해당하는 일반 협업 SaaS에 외부 AI 커넥터를 연결할 때도 제3자 앱 추가 기능 통제, 침해사고대응기관 보안성 평가, 반기 1회 자체평가 및 정보보호위원회 보고 요건을 충족합니다.

개인정보보호법상 두 가지 법정 요건도 함께 설계에 반영합니다.

**국외이전 (`개인정보 보호법 제28조의8 제1항 제3호 가목`, `제2항`)**
* 해외 리전 AI 플랫폼에 임직원 개인정보가 전송되는 경우, 계약 체결 및 이행을 위한 국외 처리 위탁, 보관(`제1항 제3호 가목`) 적용 시 개인정보 처리방침 공개 5대 사항(`제2항 각 호`) 충족 필요 (제휴사 담당자 등 정보주체와의 직접 계약 성립 여부는 별도 법무 검토 대상)
* AI 사업자가 고객 데이터를 모델 학습에 사용하면 '위탁'이 아닌 제3자 '제공'으로 해석될 수 있으므로 학습 미사용(No-Training) 계약 확정이 선행 조건

**유출 통지 및 신고 시계 (`개인정보 보호법 제34조`, `시행령 제39조, 제40조` vs `정보통신망법 제48조의3`)**
* `시행령 제39조`에 따라 개인정보 유출 인지 시 규모와 무관하게 지체 없이(원칙적으로 **72시간 이내**) 정보주체 통지 의무 발생
* `시행령 제40조`에 따라 유출 규모 1,000명 이상, 민감정보 또는 고유식별정보 포함, 외부 불법접근 원인 중 **어느 하나에 해당하면** 인지 시점부터 **72시간 이내** 개인정보보호위원회 또는 KISA 신고 의무 발생
* 정보통신망법 제48조의3에 따른 정보통신서비스 제공자의 해킹 침해사고 24시간 내 신고 의무와 별개로, 벤더 침해 시 PIPA 72시간 시계를 확보하기 위해 계약상 벤더 침해 인지 후 24시간 내 고객 통지 SLA 명시

| 도입 시나리오 | 권장 연동 아키텍처 | 필수 선행 통제 | 한국 규제, 계약 핵심 체크 |
| :--- | :--- | :--- | :--- |
| **Google Cloud, Workspace 표준화 금융 및 대기업** | **Gemini Enterprise** + VPC Service Controls(`discoveryengine.googleapis.com`, `connectors.googleapis.com`) + 비-GCP 연동 PSC + 민감 OU는 실시간 Federation 분리 | CMEK, DRZ(리전 고정), 조직 정책(`allowedDataSources`, `allowedEgressFqdns`, `disableCustomMcpServerConnector`) 제한, 사전 Oversharing 정리 | 고유식별정보 및 개인신용정보 미처리 전제 확인, PIPA 제26조 위수탁 및 제28조의8 국외이전 최소화, VPC-SC 증적 및 `[별표 7]` 반기 자체평가, 정보보호위원회 보고 |
| **멀티 SaaS(Workspace, M365, Slack) + 개발 조직 중심** | **Claude Enterprise** 또는 **ChatGPT Enterprise** 실시간 3LO/MCP 연동 (읽기 전용 기본, 쓰기 도구는 HITL 승인) | 원천 IdP(Workspace/Entra CAE) 앱 Allowlist, Compliance API + 원천 SaaS 이중 SIEM, 커스텀 MCP 게이트웨이(`aud`, `iss`, PKCE S256, Tool Pinning, DCR 차단) | No-Training 계약 + API ZDR/채팅 보존 정책 구분(Covered Models 예외 확인), PIPA 제26조, 제28조의8 공개 및 벤더 24시간 통지 SLA |
| **SMB 또는 규제 미정비 초기 도입 조직** | **커넥터 비활성화 상태의 독립 채팅, 프로젝트 활용** 우선, 수동 파일 업로드 시 브라우저 DLP 적용 | 전사 커넥터 기본 차단, 민감 개인정보 업로드 금지 정책, 관리자 승인 Allowlist 수립 후 단계적 개방 | 최소 권한 온보딩 전까지 OAuth 위임 표면 자체를 0으로 유지 |

### 6.1 Personal, Team(Business) 플랜과 Enterprise의 보안 격차 및 대응

실무에서는 Enterprise 라이선스 계약 전에 임직원이 개인 플랜(ChatGPT Plus/Pro, Claude Free/Pro/Max, 개인용 Gemini)을 업무에 쓰거나, 소규모 부서가 셀프서브 Team/Business 플랜(ChatGPT Business, Claude Team, Google Workspace Business)을 먼저 도입하는 경우가 많습니다. 이 단계에서는 앞선 2-5절의 제어 평면 중 **원천 IdP(Google Workspace, Entra ID, Slack) 측 OAuth 차단과 킬스위치는 그대로 적용**할 수 있지만, Compliance API 이중 SIEM, SCIM 자동 오프보딩, VPC-SC 같은 핵심 통제는 플랜 제약으로 빠집니다.

| 통제 영역 | Personal 플랜 <br>(ChatGPT Plus/Pro, Claude Free/Pro/Max, 개인용 Gemini) | Team / Business 플랜 <br>(ChatGPT Business, Claude Team, Workspace Business) | Enterprise 플랜 <br>(ChatGPT / Claude / Gemini Enterprise) |
| :--- | :--- | :--- | :--- |
| **모델 학습 및 인적 검토** | 소비자 약관 적용.<br>- ChatGPT Plus/Pro: 기본 학습 사용(수동 옵트아웃 필요)<br>- Claude 개인 플랜: 학습 허용(토글 ON) 시 비식별 최대 **5년** 보관(비허용 시 삭제 요청 후 백엔드 30일 내 파기, 안전 탐지 시 입출력 2년 및 분류 점수 7년 보관)<br>- 개인용 Gemini: **인적 검토** 대상 및 검토 데이터 **최대 3년** 보관(임시 채팅 및 기록(History) 설정 꺼짐 시에도 2026년 11월 개정 기준 **약 2개월** 보관) | **기본 학습 제외**(No-Training), 학습용 인적 검토 없음, 상용 DPA/CDPA 적용 | **기본 학습 제외**, 학습용 인적 검토 없음, 맞춤 보존 정책 및 API ZDR 별도 계약 가능 |
| **감사 로그 및 Compliance API** | 미제공 | **ChatGPT Business, Claude Team 미제공** (3.4절의 이중 SIEM 상관분석 불가). Workspace Business는 기본 Audit 및 Reports API 제공(실시간 Cloud Logging 스트리밍은 상위 에디션 한정) | **제공** (Compliance API 및 Audit Logs 기반 SIEM 연동) |
| **SSO 및 SCIM 오프보딩** | 미제공 (개인 계정, 회사 통제 불가) | SAML SSO 및 도메인 검증 지원. **ChatGPT Business, Claude Team 기준 SCIM 자동 퇴사자 회수 미지원**(Claude Team은 JIT 한정, ChatGPT Business 단독 SCIM 미지원; Workspace Business는 원천 IdP 역할) | SAML SSO + **SCIM 2.0 자동 프로비저닝, 오프보딩** |
| **커넥터, MCP 관리자 통제** | 개인 임의 OAuth 및 로컬 `stdio` MCP 연결 가능 (Shadow AI) | 기본 커넥터 On/Off 수준 (세부 그룹별 액션 제어 제한적) | 부서/역할별 RBAC, Allowlist, EMA, VPC-SC 및 Org Policy 제약 |
| **네트워크 및 암호화 통제** | 미제공 | 미제공 | **VPC-SC**(Gemini), **EKM/CMEK**, **DRZ(리전 고정)** |

Personal 및 Team 플랜 환경에서 실무상 가장 주의할 리스크는 세 가지입니다.

**소비자 약관의 학습, 인적 검토와 PIPA 제3자 제공 전환**
* Personal 플랜에 사내 코드나 임직원 개인정보를 입력하면 회사 차원에서 학습 제외를 강제하거나 감사할 수 없으며, 개인용 Gemini의 인적 검토(최대 3년 보관, 기록 꺼짐 시에도 약 2개월 보관)나 Claude 개인 플랜 학습 허용(최대 5년 보관) 경로에 노출될 위험 존재
* 한국 개인정보보호법(`제17조`, `제26조`, `제28조의8`) 관점에서 소비자용 계정 입력은 적법한 처리 위탁(`제26조`)이 아니라 동의 없는 제3자 제공(`제17조`) 및 국외이전(`제28조의8`) 위반 소지 발생

**Team/Business 플랜의 감사 공백과 SCIM 미지원**
* ChatGPT Business(구 Team, 2026년 8월 24일 이후 구독 기준 워크스페이스당 최대 200석)와 Claude Team은 학습 제외를 보장하지만 Compliance API와 Audit Logs가 없어 탈취된 3LO 토큰이나 내부자 대량 조회를 AI 측에서 대조 불가
* SCIM 자동 오프보딩이 빠지므로 퇴사자나 부서 이동자의 AI 워크스페이스 및 공유 프로젝트 권한이 수동 삭제 전까지 잔존

**개인 OAuth 커넥터 및 로컬 `stdio` MCP의 Shadow NHI**
* 임직원이 개인 AI 계정에 사내 Google Drive, Slack, Microsoft 365를 3LO로 연결하거나 개인 PC에서 로컬 `stdio` MCP 서버에 개인 API 토큰을 넣어 실행하면 보안팀이 권한 범위와 유출 경로 파악 불가

Enterprise 도입 전 단계에서는 AI 플랜 설정에 의존하지 않고 **원천 IdP와 브라우저 계층**에서 먼저 방어선을 세웁니다.

* **원천 IdP OAuth 사전 차단**: Microsoft Entra ID의 `Enterprise applications > Consent and permissions > User consent settings`에서 `Do not allow user consent`와 Admin Consent Workflow를 활성화하고, Google Workspace `API controls`(App access control)와 Slack Admin 승인 정책으로 비인가 AI 앱의 개인 OAuth 동의를 원천 차단
* **브라우저 DLP 병행**: 관리형 브라우저(Chrome Enterprise Core/Premium 등)에서 소비자용 AI 도메인 접근이나 파일 업로드, 클립보드 붙여넣기 통제
* **Team/Business 최소 안전 수칙**: 학습 제외와 DPA가 보장되는 Team/Workspace Business 이상을 최소 기준선으로 두되, Audit Logs가 없는 상태에서는 사내 협업 커넥터와 쓰기 도구를 비활성화한 독립 채팅, 프로젝트 용도로만 운영하고 퇴사자 체크리스트에 워크스페이스 수동 제거 절차 포함

### 6.2 검증 범위와 실운영 적용 시 고려 사항

로컬 3단계 검증 하네스와 Google Cloud 샌드박스 라이브 검증으로 확인한 범위와 실제 프로덕션 운영 사이에는 세 가지 경계가 남습니다.

**간접 프롬프트 인젝션 변종과 출력 계층 유출**
* Lab 1의 0.00% 유출은 결정론적 게이트웨이(입력 오염 판정, HITL, 해시 피닝, `aud` 검증)가 도구 실행 계층에서 차단한 결과
* 읽기 전용 도구 내부에서 모델이 민감 정보를 요약 문장에 섞어 출력하거나 마크다운 이미지 URL 렌더링으로 브라우저 단에서 유출하는 변종은 CSP(Content Security Policy)와 출력 DLP 별도 결합 필요

**라이브 검증 완료 범위와 문서 기준 검증 범위의 구분**
* Google Cloud 격리 샌드박스에서 Gemini Enterprise VPC-SC(Dry-Run, Enforced `403` 차단, Ingress 허용), Org Policy v2 `constraints/discoveryengine.managed.*` 3종, Discovery Engine Data Store CRUD는 라이브 API 호출로 직접 확인
* ChatGPT Compliance Logs API와 Anthropic Compliance API는 엔터프라이즈 테넌트 제약으로 공식 문서 스펙 기준 확인
* 실제 외부 SaaS 커넥터(Google Workspace, SharePoint, Slack)의 Data Ingestion 및 Federation 종단 간(E2E) 연동, API 레이트 리밋, SIEM 수집 비용과 쿼터, 플랫폼 간 타임스탬프 오차(`±60s` 초과 지연 이벤트)는 파일럿 테넌트에서 별도 측정 필요

**로컬 시뮬레이터와 운영 MCP 게이트웨이의 차이**
* 3-Lab 코드는 정책 로직과 프로토콜 규칙을 검증하는 로컬 하네스이며, 실운영 적용에는 API Gateway, 사내 MCP 프록시, Secret Manager, SIEM 상관분석 규칙 별도 구현 필요

---

## 참고 문헌

### MCP 및 OAuth 2.1 표준 명세
* [Model Context Protocol Specification (2026-07-28): Authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
* [Model Context Protocol Docs (2026-07-28): Security Best Practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices)
* [IETF RFC 8707: Resource Indicators for OAuth 2.0](https://datatracker.ietf.org/doc/html/rfc8707)
* [IETF RFC 9728: OAuth 2.0 Protected Resource Metadata](https://datatracker.ietf.org/doc/html/rfc9728)
* [IETF RFC 8414: OAuth 2.0 Authorization Server Metadata](https://datatracker.ietf.org/doc/html/rfc8414)
* [IETF RFC 9207: OAuth 2.0 Authorization Server Issuer Identification](https://datatracker.ietf.org/doc/html/rfc9207)

### 엔터프라이즈 AI 플랫폼 공식 문서
* [OpenAI Help Center: Connected apps in ChatGPT](https://help.openai.com/en/articles/11487775-connected-apps-in-chatgpt)
* [OpenAI Help Center: OpenAI Compliance Platform for Enterprise and Edu Customers](https://help.openai.com/en/articles/9261474-openai-compliance-platform-for-enterprise-and-edu-customers)
* [OpenAI: Enterprise Privacy](https://openai.com/enterprise-privacy/)
* [OpenAI Help Center: How your data is used to improve model performance](https://help.openai.com/en/articles/5722486-how-your-data-is-used-to-improve-model-performance)
* [Anthropic: Claude for Enterprise](https://claude.com/solutions/enterprise)
* [Anthropic Docs: Compliance API](https://platform.claude.com/docs/en/api/compliance-api)
* [Anthropic Docs: Admin API](https://platform.claude.com/docs/en/manage-claude/admin-api)
* [Anthropic Support: Get started with custom connectors using remote MCP](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
* [Anthropic Privacy Center: Is my data used for model training?](https://privacy.claude.com/en/articles/10023580-is-my-data-used-for-model-training)
* [Anthropic Privacy Center: How long do you store my data?](https://privacy.claude.com/en/articles/10023548-how-long-do-you-store-my-data)
* [Google Support: Gemini Apps Privacy Hub](https://support.google.com/gemini/answer/13594961)
* [Google Cloud Docs: Gemini Enterprise](https://docs.cloud.google.com/gemini/enterprise/docs)
* [Google Cloud Docs: Integration Connectors Overview](https://docs.cloud.google.com/integration-connectors/docs/overview)
* [Google Cloud VPC Service Controls: Supported products](https://docs.cloud.google.com/vpc-service-controls/docs/supported-products)

### 원천 SaaS(Workspace, Microsoft 365, Slack) 킬스위치 및 감사 로그
* [Google Workspace Admin Help: Control which third-party & internal apps access Google Workspace data](https://knowledge.workspace.google.com/admin/apps/control-which-apps-access-google-workspace-data)
* [Google Workspace Admin SDK Directory API: `users.tokens.delete`](https://developers.google.com/workspace/admin/directory/reference/rest/v1/tokens/delete)
* [Google Cloud Logging: Configure Google Workspace audit logs export](https://docs.cloud.google.com/logging/docs/audit/configure-gsuite-audit-logs)
* [Microsoft Learn: Configure how users consent to applications](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/configure-user-consent)
* [Microsoft Learn: Configure the admin consent workflow](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/configure-admin-consent-workflow)
* [Microsoft Learn: Develop applications that use `Sites.Selected` permissions](https://learn.microsoft.com/en-us/graph/permissions-selected-overview)
* [Microsoft Learn: Disable user sign-in for an enterprise app in Microsoft Entra ID](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/disable-user-sign-in-portal)
* [Microsoft Learn: Microsoft Graph API `user: revokeSignInSessions`](https://learn.microsoft.com/en-us/graph/api/user-revokesigninsessions?view=graph-rest-1.0)
* [Microsoft Learn: Configurable token lifetimes in the Microsoft identity platform](https://learn.microsoft.com/en-us/entra/identity-platform/configurable-token-lifetimes)
* [Microsoft Learn: Continuous access evaluation in Microsoft Entra](https://learn.microsoft.com/en-us/entra/identity/conditional-access/concept-continuous-access-evaluation)
* [Microsoft Learn: Microsoft Purview auditing solutions overview](https://learn.microsoft.com/en-us/purview/audit-solutions-overview)
* [Slack Developer Docs: Audit Logs API](https://docs.slack.dev/admins/audit-logs-api/)
* [Slack Developer Docs: `admin.apps.uninstall`](https://docs.slack.dev/reference/methods/admin.apps.uninstall/)

### 대한민국 금융 규제 및 법령
* [금융위원회 (2026-04): 전자금융감독규정 시행세칙 개정 및 내부업무망 SaaS 망분리 예외 제도화](https://www.fsc.go.kr/po010103/86745)
* [금융보안원: 내부업무망 SaaS 망분리 예외 적용에 따른 보안 해설서](https://www.fsec.or.kr/bbs/detail?menuNo=222&bbsNo=11929)
* [국가법령정보센터: 개인정보 보호법](https://www.law.go.kr/%EB%B2%95%EB%A0%B9/%EA%B0%9C%EC%9D%B8%EC%A0%95%EB%B3%B4%EB%B3%B4%ED%98%B8%EB%B2%95)

---

> 법령, 규제 및 플랫폼 사양은 2026년 12월 28일 기준 공개 자료와 공식 API 문서를 바탕으로 한 기술적 정리이며, 실제 도입과 규제 적용 시에는 사내 법무 및 컴플라이언스 검토가 필요합니다.
