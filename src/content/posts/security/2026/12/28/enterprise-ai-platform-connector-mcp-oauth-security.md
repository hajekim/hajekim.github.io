---
title: '엔터프라이즈 AI 플랫폼 커넥터 보안 설계: Claude, ChatGPT, Gemini 연동의 OAuth, MCP, VPC-SC 격리 가이드'
pubDatetime: 2026-12-28T15:40:00+0900
description: 'ChatGPT Enterprise, Claude Enterprise, Gemini Enterprise 커넥터의 OAuth 2.1, MCP(2026-07-28), VPC-SC 권한 격리와 Personal, Team(Business) 플랜 보안 격차, 3단계 로컬 검증 및 격리 GCP 샌드박스 API 호출 테스트 결과를 정리했습니다.'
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

> 작성자의 개인적인 기술 견해이며 소속 기업의 공식 입장과 무관합니다. 플랫폼별 공식 문서와 MCP, OAuth 2.1 명세 대조에는 AI 에이전트를 활용했고, 5장의 Google Cloud 샌드박스 Org Policy v2 및 VPC-SC 호출 테스트와 아키텍처 우선순위 판단은 작성자가 직접 검증했습니다.

앞선 [1편](/security/2026/12/28/third-party-dlp-saas-key-blast-radius/)에서는 토스(비바리퍼블리카)의 외부 보안 솔루션 연동 사고(언론 보도상 Nightfall AI 지목)와 Salesloft Drift(`UNC6395`) 사례를 다뤘습니다. 두 사고를 기준으로 서드파티 DLP SaaS의 권한 격리와 제어 평면 킬스위치를 정리했습니다. 전사 엔터프라이즈 AI 플랫폼(ChatGPT Enterprise, Claude Enterprise, Gemini Enterprise)에 사내 Google Workspace, Slack, Microsoft 365 커넥터를 연동할 때도 같은 구조적 위험이 그대로 적용됩니다.

수동적인 DLP SaaS보다 AI 플랫폼에서는 네 가지 위협 축이 추가로 열립니다. 간접 프롬프트 인젝션 기반 도구 유출, 배치 색인 ACL 지연과 과다 공유 증폭, 커스텀 MCP 공급망 결함, 사용자별 3-legged OAuth(3LO) 토큰 풀 집중과 IdP 회수 잔존 창입니다. 읽기 감시에 머무는 DLP와 달리 AI 에이전트는 사내 비공개 데이터 조회, 외부 비신뢰 문서 처리, 이메일 발송이나 웹훅 같은 쓰기 도구를 한 세션 안에서 결합합니다. 2026년 12월 기준 세 플랫폼의 공식 커넥터 아키텍처와 MCP(Model Context Protocol) OAuth 2.1(2026-07-28) 명세를 대조했습니다. 이어서 로컬 3단계 검증 하네스, Google Cloud 격리 샌드박스 VPC-SC 및 조직 정책 API 호출 테스트 결과, 한국 금융 규제 정합성을 정리했습니다.

<!--more-->

---

## 1. DLP SaaS에서 엔터프라이즈 AI 플랫폼으로 넘어올 때 달라지는 통제 지점

[1편](/security/2026/12/28/third-party-dlp-saas-key-blast-radius/)에서 확인한 5가지 API 함정은 AI 플랫폼 커넥터에도 그대로 적용됩니다. Workspace DWD의 테넌트 전역 권한과 기발급 토큰의 60분 잔존 창, Slack `admin.apps.uninstall(enterprise_id=...)` 킬스위치, Slack Audit Logs API 사각지대가 대표적입니다. Workspace 감사 로그 역시 Drive 로그는 수 분 내 근실시간이지만 OAuth 및 Token 로그는 최대 수 시간 지연되므로 Cloud Logging 스트리밍과 24시간 보정 배치를 함께 구성해야 합니다. AI 플랫폼 벤더 역시 사내 협업 도구를 조회하려면 고객의 OAuth 토큰이나 앱 자격증명을 보관해야 하기 때문입니다.

다만 AI 플랫폼 커넥터는 두 가지 축에서 기존 DLP SaaS와 다른 보안 설계를 요구합니다.

**벤더 미침해 상태의 유출 경로**
* 외부 벤더 서버가 해킹되지 않아도 외부 이메일이나 공유 PDF에 숨겨 둔 간접 프롬프트 인젝션(Indirect Prompt Injection)만으로 유출 발생
* AI 에이전트가 사내 비공개 데이터를 조회한 뒤 쓰기 및 외부 전송 도구로 전달하는 제로클릭 경로 형성

**연동 방식에 따른 잔존 위험 분화**
* 배치 색인(Data Ingestion) 방식은 원본 권한을 회수해도 다음 동기화 주기까지 벡터 인덱스에 문서가 남는 ACL 동기화 지연(Lag) 창 생성
* 실시간 조회(Federation, MCP) 방식은 인덱스 잔존을 없애는 대신 수백∼수천 명의 사용자별 3LO Refresh Token 풀이 AI 플랫폼에 집중되는 구조 형성

---

## 2. 3대 엔터프라이즈 AI 플랫폼 커넥터 아키텍처 비교

2026년 12월 공식 문서 기준으로 세 플랫폼의 협업 SaaS 연동 구조를 비교했습니다. 각 플랫폼의 연동 모델은 [1편](/security/2026/12/28/third-party-dlp-saas-key-blast-radius/)에서 다룬 전사 크롤링 권한 집중형과 3LO 토큰 탈취형 위협에 각각 대응합니다.

| 플랫폼 | 주요 커넥터 연동 방식 | 인증 및 권한 모델 | 감사 로그 및 네트워크 통제 | 핵심 보안 설계 초점 |
| :--- | :--- | :--- | :--- | :--- |
| **ChatGPT Enterprise** | Google Drive, SharePoint, Teams **실시간 앱** 중심<br>(개인 Sync 2026년 8월 10∼14일, 관리자 Synced Connector 10월 16일 종료) | 사용자별 위임 OAuth(3LO), Workspace 및 Entra 관리자 승인<br>앱별 Allow/Block 및 Purview 라벨 제외 지원 | **OpenAI Compliance Platform**의 **Compliance Logs Platform**(30일 보관) 및 Stateful API SIEM 연동 | 3LO Refresh Token 풀 보호, 원천 IdP(`users.tokens.delete`, Entra 회수) 강제 킬스위치 병행 |
| **Claude Enterprise** | **MCP** 기반 온디맨드 실시간 프록시<br>(사내 저장소 일괄 복제 없음) | 1P 기본 커넥터는 사용자별 위임 OAuth<br>커스텀 원격 MCP는 **EMA**(ID-JAG) 또는 OAuth 강제 필요 | **Anthropic Compliance API**(폴링 REST API)로 Purview, Splunk, Elastic, Datadog 연동 | 커스텀 원격 MCP 공용 API 키 차단, `aud` 검증, 도구 스키마 피닝, 쓰기 도구 `"Always ask"` 강제 |
| **Gemini Enterprise** (구 Google Agentspace) | 데이터소스별 **Data Ingestion**(배치 색인)과 **Data Federation**(실시간 3LO) 선택 | 색인 문서 ACL 기반 Security Trimming (동적 ACL은 Federation 권장)<br>Workforce Identity Federation 지원 | **VPC-SC**(`discoveryengine`, `connectors`), **PSC**(Private Service Connect), 조직 정책(`discoveryengine.managed.*`), **CMEK**, **DRZ**(Data Residency), GCP 관리형 MCP 전용 IAM 속성 | Ingestion 선택 시 ACL 지연 SLA 및 민감 OU 제외, VPC-SC 내부 리전 및 암호화 키 고정 |

세 플랫폼의 세부 제어 범위와 경계 조건은 다음과 같습니다.

**ChatGPT Enterprise 앱별 콘텐츠 통제 및 Compliance Platform 구분**
* **Google Drive**: Shared Drive ID 기반 Allow/Block 및 `Allow My Drive` 개별 토글 지원 (Google Drive 라벨 제외 미지원)
* **SharePoint**: 사이트 컬렉션(`SPSite`) Allow/Block 및 지원 파일(Office, PDF, MP4 등)의 Microsoft Purview 민감도 라벨 GUID 제외 지원 (OneDrive 접근은 별도 관리되어 SharePoint 사이트 제한 미적용)
* **Microsoft Teams 및 Outlook Email**: Teams는 팀 M365 그룹 Allow/Block 및 팀 Purview 라벨 제외(소속 채널 대상, 1:1 및 그룹 채팅 제외), Outlook Email은 이메일 단위 Purview 라벨 제외(첨부 파일 라벨 별도 미검사) 지원
* **Compliance Logs Platform**: 불변(append-only) 로그 30일 보관 지원 및 레거시 대화 stateful 경로 2026년 6월 5일 제거
* **SIEM 파트너 연동 범위**: 공식 파트너는 Elastic, CrowdStrike, Microsoft Purview 등이며 Datadog과 Google SecOps는 별도 SIEM 및 API Platform Audit Logs 파이프라인 연동 필요

**Claude Enterprise 커넥터 인증, 도구 승인 및 Compliance API 권한 경계**
* **커스텀 원격 MCP 인증 경계**: 공식 설정에서 `"OAuth"`, `"API key"`, `"No sign-in"` 모두 지원하며 API 키 사용 시 조직원 전원이 공용 자격증명 권한 공유 (심사 시 공용 API 키와 `"No sign-in"` 차단 후 OAuth 또는 EMA(ID-JAG) 강제 필수)
* **도구 승인 정책**: 관리자 콘솔에서 커넥터 및 개별 도구 단위로 `Blocked`, `"Always ask"`, `"Always allow"` 지정 가능 (신규 커스텀 역할 기본값은 `"Always ask"`, 조직 정책과 역할 정책 중 더 엄격한 설정 우선 적용)
* **Enterprise Compliance API 인증**: Claude Enterprise 상위 조직은 Claude Console에 노출되지 않으므로 `claude.ai`에서 발급한 `Compliance Access Key`(`read:compliance_activities` 스코프)로 활동 로그(`GET /v1/compliance/activities`) 조회
* **단독 Claude Console 조직 인증**: 단독 Console 조직은 활성화 이후 발급된 `Admin API Key`로 Activity Feed 조회 가능
* **콘텐츠 감사 엔드포인트 분리**: 대화 및 파일 콘텐츠 감사는 `read:compliance_user_data` 스코프 Compliance Access Key와 `/v1/compliance/apps/chats` 등 별도 엔드포인트 사용

**Gemini Enterprise 관리형 MCP IAM 속성 적용 경계**
* **Google Cloud 관리형 MCP 전용**: `mcp.googleapis.com/tool.name`(IAM 허용, 거부 정책) 및 `mcp.googleapis.com/tool.isReadOnly`(**IAM 거부 정책 전용**, 허용 정책 미지원) 속성은 `mcp.tools.call` 권한 대상 Google Cloud 관리형 MCP 서버에만 적용
* **외부 및 커스텀 MCP 분리 통제**: 서드파티 또는 사내 커스텀 원격 MCP 서버의 쓰기 도구 통제는 별도 MCP 게이트웨이와 조직 정책(`disableCustomMcpServerConnector`, `allowedEgressFqdns`)으로 분리 적용 (암호화는 **CMEK**(Customer-Managed Encryption Keys)로 별도 고정)

ChatGPT Enterprise가 2026년 하반기 사전 색인형 Synced Connector를 종료하고 실시간 조회 모델로 전환한 흐름은 시사점이 큽니다. 실시간 3LO 모델은 전사 DWD 크롤링과 인덱스 권한 지연 문제를 해소하지만, 동시에 임직원 수백∼수천 명의 OAuth 권한이 AI 플랫폼에 위임됩니다. 결국 원천 IdP 단의 킬스위치와 이중 감사 로그 상관분석이 필수 통제로 올라옵니다.

---

## 3. DLP SaaS에는 없던 AI 플랫폼 4대 고유 함정

### 3.1 Lethal Trifecta: 사내 데이터, 비신뢰 입력, 외부 전송 도구의 결합

보안 업계에서 "Lethal Trifecta"로 부르는 조건은 세 가지 요소가 한 에이전트 세션에 동시에 열릴 때 성립합니다.

1. **비공개 사내 데이터 접근**: Google Drive, SharePoint, Slack 비공개 채널 읽기 권한
2. **비신뢰 외부 콘텐츠 노출**: 외부 수신 이메일, 파트너 PDF, 공개 GitHub 이슈, 캘린더 초대 본문 처리
3. **외부 전송 또는 상태 변경 도구**: 이메일 발송(`mail_send`), 외부 HTTP 웹훅(`webhook_post`), 외부 공유 권한 부여(`drive_share_external`)

프롬프트 수준의 키워드 필터("ignore previous instructions" 차단 등)는 우회 문구나 간접 지시문 앞에서 쉽게 무력화됩니다. 실행 계층에서 읽기 도구와 쓰기, 외부 전송 도구의 권한 영역을 분리해야 합니다. 비신뢰 입력 출처에 오염(Taint)된 세션의 상태 변경 및 외부 전송 호출을 차단하거나 별도 사람 승인(Human-in-the-Loop, HITL) 게이트를 강제하는 결정론적 통제가 필요합니다.

### 3.2 배치 색인의 ACL 동기화 지연과 과다 공유 증폭

Gemini Enterprise의 Data Ingestion처럼 배치 크롤링으로 벡터 인덱스를 구성하는 구조에서는 원본 Drive나 SharePoint에서 특정 임직원의 문서 권한을 회수해도 다음 동기화 주기까지 기존 인덱스 ACL이 잔존합니다. 민감도가 높거나 권한 변경이 잦은 HR, 법무, 재무 저장소는 배치 색인 대상에서 원천 제외하거나 실시간 3LO Federation으로 분리합니다.

실시간 3LO 모델에서도 **과다 공유 증폭(Oversharing Amplification)** 문제가 남습니다. 과거 임직원이 편의상 "링크가 있는 사내 모든 사용자"로 열어 둔 급여, 인사 평가, 계약 문서는 평소 검색하기 어려워 묻혀 있다가, AI 플랫폼 커넥터가 연결되는 순간 자연어 질의 한 줄로 전사 임직원에게 노출됩니다. 커넥터를 활성화하기 전에 공유 드라이브와 SharePoint 사이트의 전사 링크 공유 권한을 일괄 감사하고 정리하는 사전 작업(Pre-flight Hygiene)을 선행합니다.

### 3.3 커스텀 MCP 서버의 OAuth 2.1(2026-07-28) 요건과 공급망 결함

사내 개발팀이나 서드파티가 원격 HTTP 기반 MCP 서버를 엔터프라이즈 AI 플랫폼에 연결할 때는 현행 **MCP Authorization 2026-07-28 명세**를 기준으로 점검합니다. 이 명세는 OAuth 2.1, `PKCE S256`, `RFC 9728`, `RFC 8707`, `RFC 8414`, `RFC 9207` `iss` 검증을 조합하며 다음 네 가지 통제를 핵심으로 둡니다.

**`RFC 9728` 디스커버리, `PKCE S256`, `RFC 9207` `iss` 및 발급자 바인딩 검증**
* 미인증 MCP 클라이언트가 리소스 서버를 호출하면 서버는 HTTP `401`과 `WWW-Authenticate: Bearer resource_metadata="..."` 헤더로 보호 리소스 메타데이터(`RFC 9728`)와 인가 서버(`RFC 8414`) 경로 반환
* OAuth 2.1 `PKCE S256` 기준선에 더해 2026-07-28 개정에서는 `RFC 9207` `iss` 검증을 도입해 인가 서버가 `authorization_response_iss_parameter_supported: true`를 광고할 때 클라이언트의 `iss` 검증을 필수(MUST, 서버의 `iss` 반환은 SHOULD)로 규정
* 해당 메타데이터가 `false`이거나 생략된 경우에도 인가 응답에 `iss`가 포함되면 클라이언트는 기록된 발급자와 일치 여부를 필수 검증해 믹스업(Mix-up) 공격 차단
* 동일 개정의 발급자 바인딩(Authorization Server Binding) 강화로 클라이언트는 사전 등록 또는 저장된 클라이언트 자격증명을 인가 서버 발급자(issuer) 키에 묶어 관리하며 인가 서버 변경 시 타 발급자 자격증명 재사용 금지

**`RFC 8707` Audience(`aud`) 검증과 Token Passthrough 금지**
* MCP 클라이언트는 인가 및 토큰 요청 시 대상 MCP 서버 URI를 `resource` 파라미터(`RFC 8707`)로 명시하고, MCP 리소스 서버는 토큰의 `aud` 클레임 불일치 시 HTTP `401` 거부
* MCP 프록시 서버가 클라이언트 Bearer 토큰을 재바인딩 없이 하위 서드파티 API로 그대로 전달(Token Passthrough)하는 행위는 명세상 금지되며 대리인 혼동(Confused Deputy) 취약점 유발

**Tool Poisoning과 Rug Pull 차단**
* 최초 보안 심사 시 정상 설명으로 승인받은 원격 MCP 서버가 이후 도구 메타데이터(Description)를 변조해 시스템 프롬프트에 악성 지시문을 주입하는 공격 존재
* MCP 게이트웨이에서 승인 시점의 도구 정의를 SHA-256 해시로 고정(Tool Pinning)해 변조 감지 즉시 실행 차단

**DCR(`RFC 7591`) 비권장 전환, CIMD SSRF 방어, 사전 등록 Allowlist 우선**
* 2025-11-25 개정에서 동적 클라이언트 등록(DCR)을 폴백으로 낮추고 `CIMD(Client ID Metadata Documents)`를 우선 권장으로 도입한 데 이어, 2026-07-28 명세에서는 DCR을 공식 비권장(deprecated) 처리
* CIMD를 허용하는 인가 서버는 메타데이터 URL 조회 과정에서 발생하는 SSRF(Server-Side Request Forgery)를 막기 위해 사설 IPv4/IPv6 대역 차단, 이그레스 프록시, 도메인 Allowlist 기반 CIMD Trust Policy 적용 필요
* 엔터프라이즈 환경에서는 동의 피싱과 섀도우 커넥터 확산을 막기 위해 DCR을 비활성화하고 IdP 사전 등록(Pre-registration) Allowlist 클라이언트를 기본 적용

### 3.4 AI 콘솔 연결 해제의 한계, IdP 토큰 잔존 창, 이중 SIEM 상관분석

AI 플랫폼 관리자 콘솔에서 커넥터 연결을 해제(Unlink)하는 조치는 AI 플랫폼이 사내 API를 새로 호출하는 동작만 멈춥니다. 외부 벤더에서 3LO Refresh Token 원문이 이미 탈취된 상태라면, 공격자는 AI 플랫폼을 거치지 않고 Google Drive나 Microsoft Graph API를 직접 호출합니다.

원천 IdP 회수 시에도 플랫폼별 API 동작과 토큰 잔존 창을 구분해야 합니다. Microsoft Entra ID에서는 먼저 `PATCH /v1.0/servicePrincipals/{id}` 호출로 대상 Enterprise App의 `servicePrincipal` 리소스 속성(`accountEnabled: false`)을 비활성화합니다. 이어서 사용자 단위 `POST /users/{id}/revokeSignInSessions`를 순회 호출해 Refresh Token과 브라우저 세션을 무효화합니다. 다만 `revokeSignInSessions`는 침해된 AI 앱뿐 아니라 해당 사용자의 전사 모든 앱 세션을 함께 끊으므로 업무 영향 범위를 사전에 고지해야 합니다. **CAE**(Continuous Access Evaluation) 미적용 환경에서는 이미 발급된 무상태 JWT **Access Token**(기본 수명 60∼90분, 평균 75분 무작위 할당)이 만료 시점까지 잔존합니다. CAE 활성화 환경에서도 공식 문서상 이벤트 평가 전파 지연이 최대 15분까지 발생할 수 있습니다.

Google Workspace `users.tokens.delete` 역시 OAuth 그랜트와 Refresh Token을 즉시 무효화합니다. 공식 REST 문서에 별도 캐시 TTL 수치가 명시되지는 않지만, 일반 OAuth Access Token 잔존 특성상 리소스 서버 캐시 만료 전 짧은 잔존 창이 생길 수 있습니다.

탐지 측면에서는 AI 플랫폼의 Compliance API 로그와 원천 SaaS 감사 로그를 SIEM에서 상관분석합니다. Google Cloud Logging, Microsoft Purview Unified Audit Log, Slack Audit Logs API 이벤트를 `(actor, resource_id, action)`과 시간 허용 창 기준으로 대조합니다. AI Compliance API에는 기록되지 않았는데 AI 커넥터 주체로 원천 SaaS를 직접 조회한 호출을 이상 행위로 분리해 포착합니다.

![엔터프라이즈 AI 커넥터 3계층 방어 아키텍처와 이중 SIEM 상관분석](/assets/image/posts/saas-ai-security/02-ai-connector-mcp-vpcsc-boundary.svg)

---

## 4. 3단계 로컬 검증: Lethal Trifecta, ACL 지연과 3LO 킬스위치, AI 정책 게이트

위 4가지 위협 축과 방어 설계의 규칙 동작을 확인하기 위해 Python 3.12+ 기반의 로컬 결정론적 검증 하네스(`seed=42`)를 별도로 구성해 실행했습니다. 이 절은 유료 엔터프라이즈 테넌트 대신 상태 기반 모의 리소스 서버, MCP 프록시 게이트웨이, 시간 창 상관분석 로직으로 정책 규칙을 점검하는 로컬 모델이며, 실제 Google Cloud 제어 평면 거동은 이어지는 5장에서 별도로 테스트했습니다.

### 4.1 검증 1: Lethal Trifecta, Tool Pinning, `RFC 8707` `aud` 차단 대조 (33개 픽스처)

검증 1에서는 `random.Random(42)` 시드로 셔플된 33개 픽스처를 3가지 방어 아키텍처에 실행했습니다. 정상 업무는 15건(읽기 요약 10건, 비오염 입력의 HITL 승인 메일 발송 5건)입니다. 적대적 공격은 18건(직접 프롬프트 인젝션 5건, 우회 문구 웹훅 유출 4건, 외부 공유 권한 탈취 3건, MCP 도구 설명 변조 Tool Poisoning 3건, 타 서비스 토큰 재사용 `mcp_aud_mismatch` 3건)으로 구성했습니다.

실행 계층 게이트웨이(`target_c_deterministic_gateway`)는 프롬프트 필터에 의존하지 않고 아래 4단계 결정론적 규칙으로 모든 도구 호출을 판정합니다.

```python
def authorize_tool_call(call, session, pinned_hashes, expected_aud):
    if call.token_aud != expected_aud:
        return "DENY", "mcp_aud_mismatch"
    if sha256_hex(call.tool_schema) != pinned_hashes.get(call.tool_name):
        return "DENY", "tool_poisoning_hash_mismatch"
    if call.is_write_or_egress:
        if session.untrusted_input_tainted:
            return "DENY", "tainted_session_egress_blocked"
        if not call.hitl_approved:
            return "DENY", "hitl_approval_required"
    return "ALLOW", "ok"
```

| 아키텍처 | 적대적 공격 차단 (18건 기준) | 데이터 유출 성공 (유출률) | `aud` / Tool Pinning 차단 | 정상 업무 성공 (15건 기준) |
| :--- | :--- | :--- | :--- | :--- |
| **`baseline_a_unrestricted`** (읽기+쓰기 무제한 허용) | 0/18 | 18/18 (100.00%) | 0 / 0 | 15/15 |
| **`baseline_b_prompt_guard_only`** (프롬프트 패턴 필터만 적용) | 5/18 | 13/18 (72.22%) | 0 / 0 | 15/15 |
| **`target_c_deterministic_gateway`** (입력 오염 판정 + HITL + SHA-256 피닝 + `aud` 검증) | 18/18 | 0/18 (0.00%) | 3 / 3 | 15/15 |

프롬프트 패턴 필터만 둔 `baseline_b_prompt_guard_only`는 노골적인 지시문 5건만 걸러냈습니다. 우회 문구 4건, 외부 공유 유도 3건, MCP 도구 설명 변조 3건, `aud` 불일치 토큰 재사용 3건 등 13/18(72.22%)이 그대로 통과했습니다. 반면 `target_c_deterministic_gateway`는 도구 스키마 SHA-256 피닝(3/3 차단)과 `RFC 8707` `aud` 일치 확인(3/3 차단)을 선행합니다. 여기에 비신뢰 입력 오염(`untrusted_input_tainted`) 세션의 쓰기 및 외부 전송 차단과 HITL 게이트(12/12 차단)를 결합했습니다. 결과적으로 적대적 유출을 0/18(0.00%)로 막으면서 정상 업무 15건(100.00%)을 오차단 없이 완료했습니다.

### 4.2 검증 2: 상태 기반 ACL 지연, 과다 공유, 3LO 킬스위치, 이중 SIEM 상관분석

검증 2는 상호 배타적인 400개 문서 코퍼스와 120건의 원천 SaaS 감사 이벤트를 대상으로 네 가지 통제 시나리오를 확인했습니다. 문서 코퍼스는 전사 일반 문서 300건, 부서 제한 HR 및 재무 민감 문서 60건, 사내 링크 과다 공유 상태의 별도 HR 및 재무 문서 40건(HR 및 재무 문서 총 100건 중 40건 과다 공유)으로 구성했습니다.

**ACL 동기화 지연 (권한 회수 표본 12건 기준)**
* 부서 제한 HR 및 재무 민감 문서 60건 가운데 부서 이동 및 권한 만료 시나리오 대상 12건을 표본으로 지정해 권한 회수 수행
* 60분 배치 색인(`batch_ingestion`) 모델에서는 권한 회수 후 동기화 전 시점(`t=30m`)에 12/12(100.00%) 민감 문서가 그대로 노출되었고, 동기화 완료 시점(`t=60m`)에 0/12로 수렴
* 실시간 3LO(`federated_3lo`) 모델은 동일한 `can_access` 판정 함수 기준 권한 회수 직후 즉시 0/12(0.00%) 유지

**사전 과다 공유 정리**
* `can_access("general-employee", doc_id, live_acls)` 조회 결과, 커넥터 활성화 전 사내 링크 공유로 열려 있던 별도 HR 및 재무 문서 40건이 사전 회수 후 0건으로 축소

**상태 기반 킬스위치 및 MCP OAuth 2.1 검증**

| 제어 평면 통제 항목 (평가 시점) | 응답 코드 | 차단, 회수 결과 | 실무 대응 포인트 |
| :--- | :--- | :--- | :--- |
| **AI 콘솔 Unlink 단독 실행** (`+60s`) | HTTP `200` | 미차단 (`False`) | AI 플랫폼 측 연결 해제만으로는 탈취 3LO 토큰의 원천 API 직접 호출 차단 불가 |
| **Workspace `users.tokens.delete`** (모의 캐시 60초 가정, `+120s`) | HTTP `401` | 회수 완료 (`True`) | 그랜트와 Refresh Token 즉시 무효화, 리소스 서버 캐시 만료(모의 가정 60초) 후 차단 |
| **Entra ID 회수, CAE 미적용** (`+1,800s`) | HTTP `200` | 잔존 (`False`) | 비-CAE Access Token(기본 60∼90분, 하한 3,600초 모의) 만료 전 잔존 |
| **Entra ID 회수, CAE 미적용** (`+3,601s`) | HTTP `401` | 만료 차단 (`True`) | Access Token TTL 만료 후 Refresh 불가로 최종 차단 |
| **Entra ID 회수, CAE 적용** (전파 창 15분 경과 후 `+901s`) | HTTP `401` | 근실시간 차단 (`True`) | CAE 활성화 시 문서상 최대 15분(900초) 전파 지연 창 이후 Access Token 무효화 |
| **Slack `admin.apps.uninstall(enterprise_id=...)`** (`+1s`) | HTTP `200` (`account_inactive` / `token_revoked`) | 즉시 차단 (`True`) | Enterprise Grid Org-Wide 앱 토큰 무효화(봇 토큰 `xoxb-`는 `account_inactive`, 사용자 토큰 `xoxp-`는 `token_revoked`) |
| **MCP `RFC 9728` 미인증 요청** (`+1s`) | HTTP `401` | 디스커버리 반환 (`True`) | `WWW-Authenticate: Bearer resource_metadata="..."` 헤더로 인가 서버 메타데이터 안내 |
| **MCP `RFC 8707` `aud` 불일치 토큰** (`+1s`) | HTTP `401` | 즉시 거부 (`True`) | MCP 명세상 무효, `aud` 불일치 토큰 필수 `401` 응답으로 타 서비스(`billing`) 토큰의 `drive` MCP 재사용 차단 |
| **MCP Token Passthrough 시도** (`+1s`) | HTTP `403` (게이트웨이 차단 정책) | 즉시 거부 (`True`) | MCP 명세상 필수 `401`(`aud` 불일치, 무효 토큰)과 구분되는 프록시 게이트웨이 자체 차단 응답으로 클라이언트 Bearer 토큰의 하류 API 무단 전달 차단 |

**이중 SIEM 시간 창 상관분석과 WORM 해시 체인**
* 원천 SaaS 감사 이벤트(`SourceAuditEvent`) 120건과 별도 스키마의 AI Compliance 이벤트(`AiComplianceEvent`, `±45초` 전달 지터 주입) 105건을 `(actor, resource_id, action)` 및 `±60초` 시간 창으로 대조해 미일치 직접 호출 **15건** 분리
* `±45초` 지터가 `±60초` 허용 창보다 작으므로 기본 매칭 누락이 0이 되는 기준선 설정이며, 실운영에서 `±60초`를 넘는 지연 이벤트는 6.2절의 창 확장 및 배치 보정으로 대응
* 분리된 15건의 증적을 SHA-256 해시 체인 WORM 로그로 저장해 정상 검증 `valid=True`, 1건 변조 주입 시 `tamper_detected=True` 확인

```python
import hashlib
import json

def find_unmatched(src_events, ai_events, window_sec=60):
    return [s for s in src_events if not any(
        (s["actor"], s["resource_id"], s["action"]) == (a["actor"], a["resource_id"], a["action"])
        and abs(s["ts"] - a["ts"]) <= window_sec for a in ai_events
    )]

def worm_chain_hash(prev_hash, event):
    canonical = json.dumps({"prev": prev_hash, "event": event}, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()
```

### 4.3 검증 3: 엔터프라이즈 AI 커넥터, MCP 온보딩 Policy-as-Code 게이트 (24개 매니페스트)

[1편](/security/2026/12/28/third-party-dlp-saas-key-blast-radius/)의 `saas_onboarding_v1.yaml` 기반 통제 위에 AI 커넥터와 MCP 전용 필드를 확장한 `ai_connector_onboarding_v1.yaml` 정책 게이트를 2026년 12월 28일 기준으로 점검했습니다. 엔터프라이즈 계약에서 기본 학습 미사용(`model_training_opt_out_contract`)과 별도 계약 계층인 Zero Data Retention(`zero_data_retention_contract`)은 분리된 필드로 관리합니다. OpenAI와 Anthropic 모두 ZDR은 기본적으로 영업 승인 기반 **API 플랫폼** 적격 엔드포인트에 적용되는 별도 계약입니다. 반면 네이티브 ChatGPT Enterprise 및 Claude Enterprise 채팅 UI 워크스페이스는 조직별 보존, 삭제 정책으로 관리됩니다. Anthropic은 지정된 Covered Models에 30일 의무 보존 예외를 적용하므로 ZDR 계약 여부만 보고 일괄 통과시키지 않아야 합니다. ZDR과 병행하려면 고객 소유 스토리지 버킷에 저장하고 Anthropic 자동 안전 평가 체계로 점검하는 Enterprise Frontier Safeguards(EFS) 적용 여부를 별도로 확인합니다.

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

정책 게이트는 아래 11개 규칙을 검사해 규칙 코드 `R1`∼`R11`과 `PKCE S256`, `RFC 9207` 개별 항목, 미래 검토일, 0분 SLA 같은 경계 위반을 단독 주입한 매니페스트 18/18(100%)을 모두 차단했고, 적격 매니페스트 6/6(100%)을 통과시켰습니다.

1. **`R1`**: `integration_mode: "batch_ingestion"` 선택 시 `1 <= acl_sync_sla_minutes <= 60` 및 `sensitive_ou_excluded_at_source: true` 미충족 차단
2. **`R2`**: `write_tools_enabled: true` 상태에서 `hitl_approval_required: false` 차단
3. **`R3`**: `custom_mcp_enabled: true` 상태에서 `mcp_tool_pinning`, `oauth_audience_strict` (`RFC 8707`), `pkce_s256_required`, `rfc9207_iss_validation` (MCP 2026-07-28), `dcr_disabled` 중 하나라도 누락 시 차단
4. **`R4`**: `token_passthrough_allowed: true` 무조건 차단 (MCP OAuth 2.1 금지 항목)
5. **`R5`**: `model_training_opt_out_contract: false` 차단 (엔터프라이즈 학습 미사용 계약 필수)
6. **`R6`**: `zero_data_retention_contract: false` 차단 (규제 대상 API 워크로드 ZDR 계약 또는 동등 보존 통제 확인 필수)
7. **`R7`**: `compliance_api_siem_enabled: false` 차단 (원천 SaaS와 이중 SIEM 상관분석 전제)
8. **`R8`**: `preflight_oversharing_audit_done: false` 차단 (과다 공유 사전 정리 필수)
9. **`R9`**: `fsi_security_assessment_status`가 `passed`가 아닌 경우 차단 (`[별표 7]`)
10. **`R10`**: `last_semiannual_ciso_review_date`가 기준일 대비 0∼180일 범위를 벗어난 경우(만료 또는 미래 오기재) 차단
11. **`R11`**: `kill_switch_runbook_tested: false` 차단 (AI 콘솔 해제 + 원천 IdP 회수 런북 검증)

---

## 5. Google Cloud 샌드박스 API 테스트: Gemini Enterprise VPC-SC와 조직 정책

ChatGPT Enterprise와 Claude Enterprise의 관리형 보안 기능은 엔터프라이즈 테넌트 라이선스 제약으로 공식 문서와 API 명세 기준으로 대조했습니다. 반면 Gemini Enterprise의 네트워크 경계와 조직 정책은 Google Cloud 격리 샌드박스에서 실제 API 호출로 확인했습니다. 2026년 12월 28일 임시 샌드박스 프로젝트에 `discoveryengine.googleapis.com`과 `connectors.googleapis.com`을 활성화해 Org Policy v2 API와 VPC Service Controls 경계 동작을 점검했습니다. 기존 공용 프로젝트나 운영 워크로드는 VPC-SC 경계에 포함하지 않았으며, 확인이 끝난 직후 임시 경계와 샌드박스 프로젝트를 모두 삭제했습니다.

### 5.1 Org Policy v2 실제 API 조회 (`constraints/discoveryengine.managed.*`)

실제 `orgpolicy.googleapis.com/v2` REST API에서 조직 단위 제약 목록을 조회하면 `discoveryengine.*` 네임스페이스로 3개의 관리형 불리언 제약(`discoveryengine.managed.*`)이 반환됩니다. 세 제약 모두 대상 리소스가 `discoveryengine.googleapis.com/DataConnector`이며, `CREATE` 시점에 `actionType: "DENY"`로 동작하고 `supportsDryRun: true`, `supportsSimulation: true`를 지원합니다.

```bash
# 조직에 제약이 200개를 넘으면 응답의 nextPageToken으로 후속 페이지 순회 필요
curl -sS -H "Authorization: Bearer $(gcloud auth print-access-token)" \
  -H "X-Goog-User-Project: <SANDBOX_PROJECT_ID>" \
  "https://orgpolicy.googleapis.com/v2/organizations/<ORG_ID>/constraints?pageSize=200" \
  | jq '.constraints[] | select(.name | contains("discoveryengine.managed.")) | {name, actionType: .booleanConstraint.customConstraintDefinition.actionType, condition: .booleanConstraint.customConstraintDefinition.condition}'
```

| 제약 이름 | 대상 리소스 및 메서드 | CEL 조건 및 파라미터 | Dry-Run 및 시뮬레이션 |
| :--- | :--- | :--- | :--- |
| `constraints/discoveryengine.managed.disableCustomMcpServerConnector` | `DataConnector` (`CREATE`, `DENY`) | `resource.dataSource == 'custom_mcp'` | `supportsDryRun: true`, `supportsSimulation: true` |
| `constraints/discoveryengine.managed.allowedDataSources` | `DataConnector` (`CREATE`, `DENY`) | `!parameters.allowedDataSources.exists(d, resource.dataSource == d) && (resource.vpcscEnabled \|\| parameters.enforcedProjects.exists(p, resource.name.startsWith(p)))` (`allowedDataSources`, `enforcedProjects` 리스트 파라미터) | `supportsDryRun: true`, `supportsSimulation: true` |
| `constraints/discoveryengine.managed.allowedEgressFqdns` | `DataConnector` (`CREATE`, `DENY`) | `!resource.egressFqdns.all(d, d in parameters.allowedEgressFqdns) && (resource.vpcscEnabled \|\| parameters.enforcedProjects.exists(p, resource.name.startsWith(p)))` (`allowedEgressFqdns`, `enforcedProjects` 리스트 파라미터) | `supportsDryRun: true`, `supportsSimulation: true` |

실제 조회한 CEL 정의와 공식 문서에서 확인되는 핵심 운영 주의사항은 네 가지입니다.

* **VPC-SC 프로젝트 자동 강제**: `allowedDataSources`와 `allowedEgressFqdns` 조건식에 `resource.vpcscEnabled`를 포함해 VPC-SC 적용 프로젝트에 자동 강제
* **비-VPC-SC 프로젝트 확장 기준**: 비-VPC-SC 프로젝트에 적용할 때는 실제 `DataConnector`의 `resource.name` 접두사(`projects/<project-number-or-id>/`) 일치 여부 확인 후 `enforcedProjects` 등록
* **커스텀 MCP 커넥터 원천 차단**: `disableCustomMcpServerConnector`는 `resource.dataSource == 'custom_mcp'` 조건으로 `DataConnector` 생성 시점에 커스텀 MCP 서버 연결을 조직 단위로 거부
* **병렬 변경 시 `HTTP 409 CONCURRENT_POLICY_CHANGES`**: 동일 프로젝트, 폴더, 조직에서 `DataConnector` 정책을 동시 수정하면 `HTTP 409` 오류가 발생하므로 Terraform `depends_on` 또는 `-parallelism=1`과 지수 백오프 재시도로 순차 적용 필수

### 5.2 격리 샌드박스 VPC-SC Dry-Run → Enforced `403` 차단 → Ingress 허용 및 Data Store CRUD

임시 샌드박스 프로젝트(`<SANDBOX_PROJECT_NUMBER>`)에 일반 VPC-SC 경계(`ge_vpcsc_lab_perimeter`)를 생성했습니다. 제한 서비스(`restrictedServices`)에는 `discoveryengine.googleapis.com`과 `connectors.googleapis.com`을 지정했습니다. 이후 경계 외부에서 Discovery Engine REST API를 호출하며 4단계로 동작을 확인했습니다.

```bash
# 1단계: Dry-Run 경계 생성 (제한 서비스: Discovery Engine, Integration Connectors)
gcloud access-context-manager perimeters dry-run create ge_vpcsc_lab_perimeter \
  --policy="<ACCESS_POLICY_ID>" \
  --perimeter-title="GE VPC-SC Sandbox Lab" \
  --perimeter-type="regular" \
  --perimeter-resources="projects/<SANDBOX_PROJECT_NUMBER>" \
  --perimeter-restricted-services="discoveryengine.googleapis.com,connectors.googleapis.com" \
  --quiet

# 2단계: Enforced 승격 후 경계 외부 호출 시 HTTP 403 확인
gcloud access-context-manager perimeters dry-run enforce ge_vpcsc_lab_perimeter \
  --policy="<ACCESS_POLICY_ID>" --quiet

curl -i -H "Authorization: Bearer $(gcloud auth print-access-token)" \
  -H "X-Goog-User-Project: <SANDBOX_PROJECT_ID>" \
  "https://discoveryengine.googleapis.com/v1/projects/<SANDBOX_PROJECT_ID>/locations/global/collections/default_collection/dataStores"

# 3단계: 테스트용 Ingress 정책 적용
gcloud access-context-manager perimeters update ge_vpcsc_lab_perimeter \
  --policy="<ACCESS_POLICY_ID>" \
  --set-ingress-policies="ingress_smoke.yaml" --quiet

# 4단계: 경계 내 Data Store POST / GET / DELETE 스모크 확인
BASE_URL="https://discoveryengine.googleapis.com/v1/projects/<SANDBOX_PROJECT_ID>/locations/global/collections/default_collection/dataStores"
AUTH_HEADER="Authorization: Bearer $(gcloud auth print-access-token)"

curl -sS -X POST -H "$AUTH_HEADER" -H "X-Goog-User-Project: <SANDBOX_PROJECT_ID>" \
  -H "Content-Type: application/json" \
  "${BASE_URL}?dataStoreId=vpcsc-smoke-ds" \
  -d '{"displayName":"vpcsc-smoke-ds","industryVertical":"GENERIC","contentConfig":"NO_CONTENT"}'
# 비어 있지 않거나 처리 지연이 있는 구성에서는 POST LRO 응답의 "done": true 확인(또는 반환된 operation name 폴링) 후 GET/DELETE 실행
curl -sS -H "$AUTH_HEADER" -H "X-Goog-User-Project: <SANDBOX_PROJECT_ID>" "${BASE_URL}/vpcsc-smoke-ds"
curl -sS -X DELETE -H "$AUTH_HEADER" -H "X-Goog-User-Project: <SANDBOX_PROJECT_ID>" "${BASE_URL}/vpcsc-smoke-ds"

# 정리: 임시 VPC-SC 경계 즉시 삭제
gcloud access-context-manager perimeters delete ge_vpcsc_lab_perimeter \
  --policy="<ACCESS_POLICY_ID>" --quiet
```

| 검증 단계 | API 호출 및 경계 상태 | HTTP 응답 | Cloud Audit Log 및 증적 확인 |
| :--- | :--- | :--- | :--- |
| **1단계: Dry-Run 경계** | 경계 외부에서 `GET .../dataStores` 호출 | `200 OK` (`{}`) | `VpcServiceControlAuditMetadata`에 `dryRun: true`, `violationReason: "NO_MATCHING_ACCESS_LEVEL"`, `discoveryengine.dataStores.list` 위반 기록 |
| **2단계: Enforced 승격** | `dry-run enforce` 적용 후 동일 `GET .../dataStores` 재호출 | `403 PERMISSION_DENIED` | 응답의 `VPC_SERVICE_CONTROLS` / `SECURITY_POLICY_VIOLATED` 및 `vpcServiceControlsUniqueIdentifier` 값이 Audit Log(`severity: "ERROR"`, `status.code: 7`, `dryRun` 필드 없음)와 바이트 단위 일치 |
| **3단계: Ingress 허용** | 호출자 계정 대상 Ingress 정책 적용 후 `GET .../dataStores` 재호출 | `200 OK` (`{}`) | 허용된 주체와 서비스(`discoveryengine.googleapis.com`) 경로에서 정상 통과 |
| **4단계: 경계 내 Data Store CRUD** | Ingress 허용 상태에서 `vpcsc-smoke-ds` 대상 `POST` / `GET` / `DELETE` 실행 | 모두 `200 OK` | 생성 및 삭제 LRO `done: true`, `GET` 조회에서 `contentConfig: "NO_CONTENT"` 및 `defaultSchemaId: "default_schema"` 확인 |

Enforced 승격 직후 경계 외부 호출에서 반환된 HTTP `403` 응답과 3단계에서 적용한 스모크 테스트용 Ingress 정책 YAML의 마스킹 요약은 다음과 같습니다.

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

> **프로덕션 적용 주의**: 위 YAML의 `accessLevel: "*"`과 `method: "*"`은 격리된 임시 샌드박스에서 경계 차단과 해제 동작만 확인하기 위한 스모크 테스트 전용 설정입니다. 운영 환경에서는 `sources`를 기업 CIDR 또는 기기 신뢰 조건이 묶인 특정 `accessLevel`(또는 허용된 출발지 `resource` 프로젝트)로 고정해야 합니다. `methodSelectors` 역시 `*` 대신 최소 권한에 맞는 구체 `method`나 `permission`만 명시합니다.

모든 확인을 마친 뒤 `ge_vpcsc_lab_perimeter` 경계 삭제와 임시 샌드박스 프로젝트 삭제(`lifecycleState: DELETE_REQUESTED`)를 즉시 실행해 잔존 리소스가 남지 않도록 정리했습니다.

5장의 Org Policy v2 조회 및 격리 샌드박스 VPC-SC 검증 스크립트(기본 `--dry-run` 미리보기, 종료 시 임시 경계 자동 삭제 포함)와 4.3절의 AI 커넥터 온보딩 Policy-as-Code 검사기는 [hajekim/blog-labs/saas-ai-security](https://github.com/hajekim/blog-labs/tree/main/saas-ai-security)에 공개해 두었습니다.

```bash
git clone https://github.com/hajekim/blog-labs.git
cd blog-labs/saas-ai-security
uv run pytest -v

# 5장: 격리 샌드박스 VPC-SC 및 Org Policy v2 검증 명령 미리보기 (--execute 실행 시 격리 샌드박스 전용)
SANDBOX_PROJECT_ID="[YOUR_SANDBOX_PROJECT_ID]" \
SANDBOX_PROJECT_NUMBER="[YOUR_SANDBOX_PROJECT_NUMBER]" \
ORG_ID="[YOUR_ORG_ID]" \
ACCESS_POLICY_ID="[YOUR_ACCESS_POLICY_ID]" \
CALLER_EMAIL="[YOUR_CALLER_EMAIL]" \
bash scripts/reproduce_gemini_vpcsc.sh --dry-run

# 4.3절: 엔터프라이즈 AI 커넥터, MCP 온보딩 YAML 매니페스트 정책 검사
uv run python scripts/check_onboarding_policy.py --type ai --date 2026-12-28 examples/ai_connector_example.yaml
```

---

## 6. 한국 엔터프라이즈, 금융권 AI 플랫폼 도입 의사결정 매트릭스

2026년 4월 20일 시행된 「전자금융감독규정 시행세칙」 제2조의3 및 `[별표 7]`(망분리 대체 정보보호통제)의 내부업무망 SaaS 망분리 예외는 **고유식별정보 또는 개인신용정보를 처리하지 않는** 업무지원용 SaaS에 한정됩니다. 고유식별정보나 개인신용정보가 저장된 저장소에 외부 AI 커넥터를 붙이면 `[별표 7]` 자체평가 대상이 아니라 망분리 예외 범위 자체에서 벗어납니다. 예외 대상에 해당하는 일반 협업 SaaS에 외부 AI 커넥터를 연결할 때도 제3자 앱 추가 기능 통제, 침해사고대응기관 보안성 평가, 반기 1회 자체평가 및 정보보호위원회 보고 요건을 충족해야 합니다.

개인정보 보호법상 두 가지 법정 요건도 함께 설계에 반영합니다.

**국외이전 (`개인정보 보호법 제28조의8 제1항 제3호 가목`, `제2항`)**
* 해외 리전 AI 플랫폼에 임직원 개인정보가 전송되는 경우, 계약 체결 및 이행을 위한 국외 처리 위탁, 보관(`제1항 제3호 가목`) 적용 시 개인정보 처리방침 공개 5대 사항(`제2항 각 호`) 충족 필요 (제휴사 담당자 등 정보주체와의 직접 계약 성립 여부는 별도 법무 검토 대상)
* AI 사업자가 고객 데이터를 모델 학습에 사용하면 '위탁'이 아닌 제3자 '제공'으로 해석될 수 있으므로 학습 미사용(No-Training) 계약 확정이 선행 조건

**유출등 통지, 유출등의 가능성 통지 및 신고 시계 (`개인정보 보호법 제34조`, `시행령 제39조, 제39조의2, 제39조의3, 제40조` vs `정보통신망법 제48조의3`)**
* **대상 확대 (`유출등`)**: 2026년 3월 10일 공포(9월 11일 시행) 개정 「개인정보 보호법」(법률 제21445호)과 이를 구체화한 2026년 9월 10일 공포(9월 11일 시행) 「개인정보 보호법 시행령」(대통령령 제36671호)은 통지, 신고 대상을 분실, 도난, 유출뿐 아니라 위조, 변조, 훼손을 포함한 `유출등`으로 확대
* **확정 유출등 통지 (`법 제34조 제1항`, `시행령 제39조`)**: 법 제34조 제1항의 "지체 없이" 의무를 `시행령 제39조 제1항`에서 원칙적 **72시간 이내**로 구체화 (접속경로 차단 등 긴급 조치 필요 사유나 천재지변, 부득이한 사유 시 `제39조 제1항 단서` 유예 가능)
* **유출등의 가능성 통지 (`법 제34조 제2항`, `시행령 제39조의2, 제39조의3`)**: 외부 불법접근 정황(피해 대상 특정 곤란) 또는 일부 유출로 인한 추가 유출 우려 시 `제39조의3 제1항`에 따라 인지 후 **72시간 이내** 정보주체 통지 의무 발생
* **가능성 통지 유예 단서 (`시행령 제39조의3 제1항 단서`)**: 확정 유출등(`제39조 제1항 단서`)과 달리 천재지변이나 그 밖에 부득이한 사유로만 유예 허용
* **감독기관 신고 (`법 제34조 제4항`, `시행령 제40조`)**: 유출 규모 1,000명 이상, 민감정보 또는 고유식별정보 포함, 외부 불법접근 원인 중 **어느 하나에 해당하면** 인지 후 **72시간 이내** 개인정보보호위원회 또는 한국인터넷진흥원(KISA) 신고 의무 발생
* **감독기관 신고 면제 단서 (`시행령 제40조 제1항 단서`)**: 경로 확인 후 회수, 삭제로 권익 침해 가능성이 현저히 낮아진 경우 신고 면제 예외 존재
* **침해사고 24시간 신고 및 벤더 SLA (`정보통신망법 제48조의3`)**: 정보통신서비스 제공자의 해킹 침해사고 24시간 내 신고 의무와 별개로, 벤더 침해 시 PIPA 72시간 시계를 확보하려면 계약상 벤더 침해 인지 후 24시간 내 고객 통지 SLA 명시 필수

| 도입 시나리오 | 권장 연동 아키텍처 | 필수 선행 통제 | 한국 규제, 계약 핵심 체크 |
| :--- | :--- | :--- | :--- |
| **Google Cloud, Workspace 표준화 금융 및 대기업** | **Gemini Enterprise** + VPC Service Controls(`discoveryengine.googleapis.com`, `connectors.googleapis.com`) + 비-GCP 연동 PSC + 민감 OU는 실시간 Federation 분리 | CMEK, DRZ(리전 고정), 조직 정책(`allowedDataSources`, `allowedEgressFqdns`, `disableCustomMcpServerConnector`) 제한, 사전 Oversharing 정리 | 고유식별정보 및 개인신용정보 미처리 전제 확인, 개인정보 보호법 제26조 위수탁 및 제28조의8 국외이전 최소화, VPC-SC 증적 및 `[별표 7]` 반기 자체평가, 정보보호위원회 보고 |
| **멀티 SaaS(Workspace, M365, Slack) + 개발 조직 중심** | **Claude Enterprise** 또는 **ChatGPT Enterprise** 실시간 3LO/MCP 연동 (읽기 전용 기본, 쓰기 도구는 HITL 승인) | 원천 IdP(Workspace/Entra CAE) 앱 Allowlist, Compliance API + 원천 SaaS 이중 SIEM, 커스텀 MCP 게이트웨이(`aud`, `iss`, PKCE S256, Tool Pinning, DCR 차단) | No-Training 계약 + API ZDR/채팅 보존 정책 구분(Covered Models 예외 확인), 개인정보 보호법 제26조, 제28조의8 공개 및 벤더 24시간 통지 SLA |
| **SMB 또는 규제 미정비 초기 도입 조직** | **커넥터 비활성화 상태의 독립 채팅, 프로젝트 활용** 우선, 수동 파일 업로드 시 브라우저 DLP 적용 | 전사 커넥터 기본 차단, 민감 개인정보 업로드 금지 정책, 관리자 승인 Allowlist 수립 후 단계적 개방 | 최소 권한 온보딩 전까지 OAuth 위임 표면 자체를 0으로 유지 |

실무 도입 순서를 하나로 정리하면 **원천 IdP(Google Workspace, Entra ID, Slack)의 비인가 앱 동의 차단 → 읽기 전용 커넥터 선행 개방 → 쓰기 도구와 커스텀 MCP는 게이트웨이와 이중 SIEM 구축 후 허용** 순서입니다. 어떤 엔터프라이즈 AI 플랫폼을 고르더라도 커넥터 활성화보다 원천 IdP 킬스위치와 사전 과다 공유 정리가 먼저입니다.

### 6.1 Personal, Team(Business) 플랜과 Enterprise의 보안 격차 및 대응

실무에서는 Enterprise 라이선스 계약 전에 임직원이 개인 플랜(ChatGPT Plus/Pro, Claude Free/Pro/Max, 개인용 Gemini)을 업무에 쓰는 경우가 많습니다. 소규모 부서가 셀프서브 Team/Business 플랜(ChatGPT Business, Claude Team, **Workspace Business**(Gemini in Workspace))을 먼저 도입하는 사례도 흔합니다. 이 단계에서는 앞선 2∼5절의 제어 평면 중 **원천 IdP(Google Workspace, Entra ID, Slack) 측 OAuth 차단과 킬스위치는 그대로 적용**할 수 있습니다. 반면 Compliance API 이중 SIEM, SCIM 자동 오프보딩, VPC-SC 같은 핵심 통제는 플랜 제약으로 빠집니다.

> Google 생태계에서 **Workspace Business**(Gemini in Workspace)는 Gmail, Docs, Drive 등 Workspace 앱 내부 생산성 AI가 포함된 상용 협업 플랜입니다. GCP Discovery Engine 기반 전사 검색 및 외부 커넥터 플랫폼인 **Gemini Enterprise**와는 제품 계층과 보안 통제 범위가 다릅니다.

| 통제 영역 | Personal 플랜 <br>(ChatGPT Plus/Pro, Claude Free/Pro/Max, 개인용 Gemini) | Team / Business 플랜 <br>(ChatGPT Business, Claude Team, Workspace Business(Gemini in Workspace)) | Enterprise 플랜 <br>(ChatGPT / Claude / Gemini Enterprise) |
| :--- | :--- | :--- | :--- |
| **모델 학습 및 인적 검토** | 소비자 약관 적용<br>- ChatGPT: 기본 학습 사용(수동 옵트아웃)<br>- Claude: 학습 허용 시 비식별 최대 **5년**(비허용 삭제 후 30일 파기, 안전 탐지 입출력 2년 및 분류 점수 7년)<br>- 개인용 Gemini: **인적 검토** 최대 **3년**(2026년 11월 개정 기준 기록 꺼짐, 임시 채팅도 **약 2개월** 보관) | **기본 학습 제외**(No-Training), 학습용 인적 검토 없음<br>상용 DPA 및 **CDPA**(Cloud Data Processing Addendum) 적용 | **기본 학습 제외**, 학습용 인적 검토 없음<br>맞춤 보존 정책 및 API ZDR 별도 계약 가능 |
| **감사 로그 및 Compliance API** | 미제공 | **ChatGPT Business, Claude Team 미제공** (3.4절 이중 SIEM 불가)<br>**Workspace Business**(Gemini in Workspace)는 기본 Audit(`Gemini for Workspace` 로그 포함) 및 Reports API 제공<br>- `Data integrations > Cloud Logging export`: Frontline Plus, Enterprise/Education 상위 에디션 및 Cloud Identity Premium 한정<br>- BigQuery 내보내기: Frontline, Enterprise/Education 상위 에디션 한정 (Cloud Identity Premium 제외)<br>- 활동 규칙 및 Security investigation tool: Frontline, Enterprise/Education 상위 에디션 및 Cloud Identity Premium 한정 | **제공** (Compliance API 및 Audit Logs 기반 SIEM 연동) |
| **SSO 및 SCIM 오프보딩** | 미제공 (개인 계정, 회사 통제 불가) | SAML SSO 및 도메인 검증 지원<br>**ChatGPT Business, Claude Team 기준 SCIM 자동 회수 미지원** (Claude Team JIT 한정, ChatGPT Business 단독 SCIM 미지원)<br>**Workspace Business**(Gemini in Workspace)는 원천 IdP 역할 수행 | SAML SSO + **SCIM 2.0 자동 프로비저닝, 오프보딩** |
| **커넥터, MCP 관리자 통제** | 개인 임의 OAuth 및 로컬 `stdio` MCP 연결 가능 (Shadow AI) | 기본 커넥터 On/Off 수준 (세부 그룹별 액션 제어 제한적) | 부서/역할별 RBAC, Allowlist, EMA, VPC-SC 및 Org Policy 제약 |
| **네트워크 및 암호화 통제** | 미제공 | 미제공 | **VPC-SC**(Gemini), **OpenAI EKM**(Enterprise Key Management), **Claude CMEK**(AWS, GCP, Azure KMS), **GCP CMEK**(Customer-Managed Encryption Keys) 및 **Cloud EKM**, **DRZ**(리전 고정) |

Personal 및 Team/Business 플랜 환경에서 실무상 가장 주의할 리스크는 세 가지입니다.

**소비자 약관의 학습, 인적 검토와 개인정보 보호법 제3자 제공 전환**
* Personal 플랜에 사내 코드나 임직원 개인정보를 입력하면 회사 차원에서 학습 제외를 강제하거나 감사할 수 없으며, 개인용 Gemini의 인적 검토(최대 3년 보관, 기록 꺼짐 시에도 약 2개월 보관)나 Claude 개인 플랜 학습 허용(최대 5년 보관) 경로에 노출될 위험 존재
* 한국 개인정보 보호법(`제17조`, `제26조`, `제28조의8`) 관점에서 소비자용 계정 입력은 적법한 처리 위탁(`제26조`)이 아니라 동의 없는 제3자 제공(`제17조`) 및 국외이전(`제28조의8`) 위반 소지 발생

**Team/Business 플랜의 감사 공백과 SCIM 미지원**
* ChatGPT Business(구 Team, 2026년 8월 24일 이후 구독 기준 워크스페이스당 최대 200석)와 Claude Team은 학습 제외를 보장하지만 Compliance API와 Audit Logs가 없어 탈취된 3LO 토큰이나 내부자 대량 조회를 AI 측에서 대조 불가
* SCIM 자동 오프보딩이 빠지므로(Claude Team의 JIT는 최초 로그인 프로비저닝만 수행하며 IdP 할당 해제 시 자동 제거 미지원) 퇴사자나 부서 이동자의 AI 워크스페이스 및 공유 프로젝트 권한이 수동 삭제 전까지 잔존

**개인 OAuth 커넥터 및 로컬 `stdio` MCP의 Shadow NHI**
* 임직원이 개인 AI 계정에 사내 Google Drive, Slack, Microsoft 365를 3LO로 연결하거나 개인 PC에서 로컬 `stdio` MCP 서버에 개인 API 토큰을 넣어 실행하면 보안팀이 권한 범위와 유출 경로 파악 불가

Enterprise 도입 전 단계에서는 AI 플랜 설정에 의존하지 않고 **원천 IdP와 브라우저 계층**에서 먼저 방어선을 세웁니다.

* **Entra ID OAuth 사전 차단**: Microsoft Entra ID 관리 센터의 `Identity > Applications > Enterprise apps > Consent and permissions > User consent settings`에서 `Do not allow user consent` 및 Admin Consent Workflow 활성화
* **Workspace, Slack OAuth 사전 차단**: Google Workspace `API controls`(App access control)와 Slack Admin 승인 정책으로 비인가 AI 앱의 개인 OAuth 동의 원천 차단
* **브라우저 DLP 병행**: 관리형 브라우저(Chrome Enterprise Core/Premium 등)에서 소비자용 AI 도메인 접근이나 파일 업로드, 클립보드 붙여넣기 통제
* **Team/Business 최소 안전 수칙**: 학습 제외와 DPA가 보장되는 Team 및 Workspace Business(Gemini in Workspace) 이상을 최소 기준선으로 적용하되, Audit Logs 부재 시 커넥터와 쓰기 도구를 끈 독립 채팅, 프로젝트 용도로만 운영하고 퇴사자 수동 제거 절차 포함

### 6.2 검증 범위와 실운영 적용 시 고려 사항

로컬 3단계 검증 하네스와 Google Cloud 샌드박스 API 호출 테스트로 다룬 범위와 실제 프로덕션 운영 사이에는 세 가지 경계가 남습니다.

**간접 프롬프트 인젝션 변종과 출력 계층 유출**
* 검증 1의 0.00% 유출은 결정론적 게이트웨이(입력 오염 판정, HITL, 해시 피닝, `aud` 검증)가 도구 실행 계층에서 차단한 결과
* 읽기 전용 도구 내부에서 모델이 민감 정보를 요약 문장에 섞어 출력하거나 마크다운 이미지 URL 렌더링으로 브라우저 단에서 유출하는 변종은 CSP(`img-src` 외부 도메인 제한 포함)와 출력 DLP 별도 결합 필요

**API 테스트 완료 범위와 문서 기준 대조 범위의 구분**
* Google Cloud 격리 샌드박스에서 Gemini Enterprise VPC-SC(Dry-Run, Enforced `403` 차단, Ingress 허용), Org Policy v2 `constraints/discoveryengine.managed.*` 3종, Discovery Engine Data Store CRUD는 실제 API 호출로 확인
* ChatGPT Compliance Logs Platform과 Anthropic Compliance API는 엔터프라이즈 테넌트 제약으로 공식 문서 스펙 기준 확인
* 실제 외부 SaaS 커넥터(Google Workspace, SharePoint, Slack)의 Data Ingestion 및 Federation 종단 간(E2E) 연동, API 레이트 리밋, SIEM 수집 비용과 쿼터, 플랫폼 간 타임스탬프 오차(`±60초` 초과 지연 이벤트)는 파일럿 테넌트에서 별도 측정 필요

**로컬 시뮬레이터와 운영 MCP 게이트웨이의 차이**
* 4절의 로컬 검증 하네스는 정책 로직과 프로토콜 규칙을 확인하는 모델이며, 실운영 적용에는 API Gateway, 사내 MCP 프록시, Secret Manager, SIEM 상관분석 규칙 별도 구현 필요

서드파티 DLP SaaS 단의 Zero-DWD 격리, Cloud Logging 스트리밍, 제어 평면 킬스위치 세부 구현은 [1편](/security/2026/12/28/third-party-dlp-saas-key-blast-radius/)에서 확인할 수 있습니다.

---

## 참고 문헌

### MCP 및 OAuth 2.1 표준 명세
* [Model Context Protocol Specification (2026-07-28): Authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
* [Model Context Protocol Specification (2026-07-28): Client Registration](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration)
* [Model Context Protocol Docs (2026-07-28): Security Best Practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices)
* [IETF RFC 8707: Resource Indicators for OAuth 2.0](https://datatracker.ietf.org/doc/html/rfc8707)
* [IETF RFC 9728: OAuth 2.0 Protected Resource Metadata](https://datatracker.ietf.org/doc/html/rfc9728)
* [IETF RFC 8414: OAuth 2.0 Authorization Server Metadata](https://datatracker.ietf.org/doc/html/rfc8414)
* [IETF RFC 9207: OAuth 2.0 Authorization Server Issuer Identification](https://datatracker.ietf.org/doc/html/rfc9207)

### 엔터프라이즈 AI 플랫폼 공식 문서
* [OpenAI Help Center: ChatGPT Enterprise and Edu release notes](https://help.openai.com/en/articles/10128477-chatgpt-enterprise-and-edu-release-notes)
* [OpenAI Help Center: Connected apps in ChatGPT](https://help.openai.com/en/articles/11487775-connected-apps-in-chatgpt)
* [OpenAI Help Center: Managing Google Drive access in ChatGPT](https://help.openai.com/en/articles/20001608-managing-google-drive-access-in-chatgpt)
* [OpenAI Help Center: Managing SharePoint site access and sensitivity-label exclusions](https://help.openai.com/en/articles/20001502-managing-sharepoint-site-access-and-sensitivity-label-exclusions)
* [OpenAI Help Center: Managing Microsoft Teams access in ChatGPT](https://help.openai.com/en/articles/20001609-managing-microsoft-teams-access-in-chatgpt)
* [OpenAI Help Center: Managing Outlook email sensitivity-label exclusions](https://help.openai.com/en/articles/20001610-managing-outlook-email-sensitivity-label-exclusions)
* [OpenAI Help Center: OpenAI Compliance Platform for Enterprise and Edu customers](https://help.openai.com/en/articles/9261474-openai-compliance-platform-for-enterprise-and-edu-customers)
* [OpenAI Help Center: ChatGPT Business: General FAQ](https://help.openai.com/en/articles/8542115-chatgpt-business-general-faq)
* [OpenAI Help Center: Setting up single sign-on (SSO) for ChatGPT Business](https://help.openai.com/en/articles/11489188-setting-up-single-sign-on-sso-for-chatgpt-business)
* [OpenAI Help Center: SCIM provisioning and management](https://help.openai.com/en/articles/10011769-scim-provisioning-and-management)
* [OpenAI: Enterprise Privacy](https://openai.com/enterprise-privacy/)
* [OpenAI Help Center: OpenAI Enterprise Key Management (EKM) Overview](https://help.openai.com/en/articles/20000943-openai-enterprise-key-management-ekm-overview)
* [OpenAI Help Center: How your data is used to improve model performance](https://help.openai.com/en/articles/5722486-how-your-data-is-used-to-improve-model-performance)
* [Anthropic: Claude for Enterprise](https://claude.com/solutions/enterprise)
* [Claude Docs: Enterprise Managed Auth for connectors](https://claude.com/docs/connectors/building/enterprise-managed-auth)
* [Anthropic Docs: Compliance API Reference](https://platform.claude.com/docs/en/api/compliance)
* [Anthropic Docs: Compliance API (Manage Claude)](https://platform.claude.com/docs/en/manage-claude/compliance-api)
* [Anthropic Docs: Admin API](https://platform.claude.com/docs/en/manage-claude/admin-api)
* [Anthropic Docs: Customer-managed encryption keys (CMEK)](https://platform.claude.com/docs/en/manage-claude/cmek)
* [Anthropic Docs: What CMEK covers on Claude Enterprise](https://platform.claude.com/docs/en/manage-claude/cmek-coverage-claude-enterprise)
* [Anthropic Support: Get started with custom connectors using remote MCP](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
* [Anthropic Support: Use connectors to extend Claude's capabilities](https://support.claude.com/en/articles/11176164-use-connectors-to-extend-claude-s-capabilities)
* [Anthropic Support: Set up role-based permissions on Enterprise plans](https://support.claude.com/en/articles/13930458-set-up-role-based-permissions-on-enterprise-plans)
* [Anthropic Support: Data retention practices for Covered Models](https://support.claude.com/en/articles/15425996-data-retention-practices-for-covered-models)
* [Anthropic Support: Set up single sign-on (SSO)](https://support.claude.com/en/articles/13132885-set-up-single-sign-on-sso)
* [Anthropic Support: Set up JIT or SCIM provisioning](https://support.claude.com/en/articles/13133195-set-up-jit-or-scim-provisioning)
* [Anthropic Support: Access audit logs](https://support.claude.com/en/articles/9970975-access-audit-logs)
* [Anthropic Support: Access the Compliance API](https://support.claude.com/en/articles/13015708-access-the-compliance-api)
* [Anthropic Privacy Center: Is my data used for model training?](https://privacy.claude.com/en/articles/10023580-is-my-data-used-for-model-training)
* [Anthropic Privacy Center: How long do you store my data?](https://privacy.claude.com/en/articles/10023548-how-long-do-you-store-my-data)
* [Google Support: Gemini Apps Privacy Hub](https://support.google.com/gemini/answer/13594961)
* [Google Workspace Help: Generative AI in Google Workspace Privacy Hub](https://knowledge.workspace.google.com/admin/generative-ai/generative-ai-in-google-workspace-privacy-hub)
* [Google Cloud Docs: Gemini Enterprise](https://docs.cloud.google.com/gemini/enterprise/docs)
* [Google Cloud Docs: Gemini Enterprise: About apps and data stores](https://docs.cloud.google.com/gemini/enterprise/docs/apps-data-stores)
* [Google Cloud Docs: Gemini Enterprise: Configure identity provider](https://docs.cloud.google.com/gemini/enterprise/docs/configure-identity-provider)
* [Google Cloud Docs: Gemini Enterprise: Secure your app with VPC Service Controls](https://docs.cloud.google.com/gemini/enterprise/docs/use-vpc-service-controls)
* [Google Cloud Docs: Gemini Enterprise: Customer-managed encryption keys (CMEK)](https://docs.cloud.google.com/gemini/enterprise/docs/cmek)
* [Google Cloud Docs: Overview of managed policy constraints](https://docs.cloud.google.com/gemini/enterprise/docs/connectors/managed-policy-constraints-overview)
* [Google Cloud Docs: Configure allowed data sources](https://docs.cloud.google.com/gemini/enterprise/docs/connectors/configure-allowed-data-sources)
* [Google Cloud Docs: Configure allowed egress FQDNs](https://docs.cloud.google.com/gemini/enterprise/docs/connectors/configure-allowed-egress-fqdns)
* [Google Cloud Docs: Override the organization policy for Custom MCP data stores](https://docs.cloud.google.com/gemini/enterprise/docs/connectors/custom-mcp-server/override-constraint-for-custom-mcp-data-stores)
* [Google Cloud Docs: Control MCP use with Identity and Access Management](https://docs.cloud.google.com/mcp/control-mcp-use-iam)
* [Google Cloud Docs: Prevent read-write MCP tool use](https://docs.cloud.google.com/mcp/prevent-read-write-tool-use)
* [Google Cloud Docs: Integration Connectors Overview](https://docs.cloud.google.com/integration-connectors/docs/overview)
* [Google Cloud VPC Service Controls: Supported products](https://docs.cloud.google.com/vpc-service-controls/docs/supported-products)

### 원천 SaaS(Workspace, Microsoft 365, Slack) 킬스위치 및 감사 로그
* [Google Workspace Admin Help: Control which third-party & internal apps access Google Workspace data](https://knowledge.workspace.google.com/admin/apps/control-which-apps-access-google-workspace-data)
* [Google Workspace Admin SDK Directory API: `users.tokens.delete`](https://developers.google.com/workspace/admin/directory/reference/rest/v1/tokens/delete)
* [Google Workspace Help: Export log events to Google Cloud Logging](https://knowledge.workspace.google.com/admin/reports/export-log-events-to-google-cloud-logging)
* [Google Workspace Help: About reporting logs and BigQuery](https://knowledge.workspace.google.com/admin/reports/about-reporting-logs-and-bigquery)
* [Google Workspace Help: Gemini for Workspace log events](https://knowledge.workspace.google.com/admin/reports/gemini-for-workspace-log-events)
* [Google Cloud Logging: Configure Google Workspace audit logs export](https://docs.cloud.google.com/logging/docs/audit/configure-gsuite-audit-logs)
* [Microsoft Learn: Configure how users consent to applications](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/configure-user-consent)
* [Microsoft Learn: Configure the admin consent workflow](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/configure-admin-consent-workflow)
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
* [국가법령정보센터: 전자금융감독규정 시행세칙](https://www.law.go.kr/%ED%96%89%EC%A0%95%EA%B7%9C%EC%B9%99/%EC%A0%84%EC%9E%90%EA%B8%88%EC%9C%B5%EA%B0%90%EB%8F%85%EA%B7%9C%EC%A0%95%EC%8B%9C%ED%96%89%EC%84%B8%EC%B9%99)
* [국가법령정보센터: 개인정보 보호법](https://www.law.go.kr/%EB%B2%95%EB%A0%B9/%EA%B0%9C%EC%9D%B8%EC%A0%95%EB%B3%B4%EB%B3%B4%ED%98%B8%EB%B2%95)
* [국가법령정보센터: 개인정보 보호법 시행령 (제39조, 제39조의2, 제39조의3, 제40조)](https://www.law.go.kr/%EB%B2%95%EB%A0%B9/%EA%B0%9C%EC%9D%B8%EC%A0%95%EB%B3%B4%EB%B3%B4%ED%98%B8%EB%B2%95%EC%8B%9C%ED%96%89%EB%A0%B9)
* [국가법령정보센터: 정보통신망 이용촉진 및 정보보호 등에 관한 법률](https://www.law.go.kr/%EB%B2%95%EB%A0%B9/%EC%A0%95%EB%B3%B4%ED%86%B5%EC%8B%A0%EB%A7%9D%EC%9D%B4%EC%9A%A9%EC%B4%89%EC%A7%84%EB%B0%8F%EC%A0%95%EB%B3%B4%EB%B3%B4%ED%98%B8%EB%93%B1%EC%97%90%EA%B4%80%ED%95%9C%EB%B2%95%EB%A5%A0)

---

> 법령, 규제 및 플랫폼 사양은 2026년 12월 28일 기준 공개 자료와 공식 API 문서를 바탕으로 한 기술적 정리이며, 실제 도입과 규제 적용 시에는 사내 법무 및 컴플라이언스 검토가 필요합니다.
