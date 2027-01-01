---
title: '[구오글스토어 B2E 7/7] 엔터프라이즈 AI 에이전트 참조 아키텍처'
pubDatetime: 2026-12-22T18:00:00+0900
description: 구오글스토어(GuogleStore) 1-6편에서 코드와 클라우드 배포로 확인한 패턴을 벤더 중립 범용 엔터프라이즈 AI 에이전트
  참조 아키텍처(5계층)로 일반화하고, Google Cloud 핵심 9개 영역(10개 서비스) 매핑, 시스템 인스트럭션, 코드, IAM 책임 경계,
  3티어 모델 배치, 조직 규모별 도입 로드맵과 운영, 비용 체크리스트를 총정리했습니다.
categories:
- data
tags:
- Reference Architecture
- Google Cloud
- BigQuery
- Cloud Storage
- Vertex AI
- Cloud Run
- Gemini Enterprise
- Spanner
- A2A
- IAM
- B2E
- AI Agent
permalink: /guoglestore/part1-b2e/07-arch/
redirect_from:
- /data/2026/12/22/guoglestore-07-reference-architecture-google-cloud/
series: guoglestore
seriesOrder: 7
---

[1편](/guoglestore/part1-b2e/01-bigquery/)부터 [6편](/guoglestore/part1-b2e/06-graph/)까지 가상 리테일 기업 구오글스토어(GuogleStore)를 대상으로 정형 데이터 카탈로그, 비정형 지식 거버넌스, Read-Only 분석 에이전트, 평가, 힐클라이밍, A2A 기반 멀티 LoB 배포, 운영 Property Graph와 사람 승인(HITL, Human-in-the-Loop) 실행 경계를 코드와 배포 테스트로 확인했습니다. 개별 구성 요소는 Google Cloud 서비스 기준으로 구현했지만, 계층별 책임과 권한 경계는 다른 클라우드나 온프레미스 환경에도 같은 구조로 적용할 수 있습니다.

7편에서는 구오글스토어 아키텍처를 벤더 중립 5계층 참조 모델로 추상화한 뒤, 이를 Google Cloud 핵심 9개 영역(10개 서비스)에 매핑한 구성을 정리합니다. 시스템 인스트럭션, 애플리케이션 코드, IAM 간 책임 경계 매트릭스, 3티어 모델 배치 기준, 조직 규모별 도입 로드맵과 운영, 비용 체크리스트도 함께 제시합니다.

<!--more-->

---

## 1. 벤더 중립 범용 엔터프라이즈 AI 에이전트 참조 아키텍처

특정 클라우드 벤더나 프레임워크에 종속되지 않는 엔터프라이즈 AI 에이전트 구조는 단일 만능 에이전트 대신 **공통 컨텍스트 계층**(SSOT)과 **권한이 격리된 LoB**(Line of Business) 특화 런타임을 분리하는 형태입니다. 아래 그림은 클라우드 벤더와 무관하게 퍼블릭 클라우드나 온프레미스 쿠버네티스 환경 어디에나 적용할 수 있는 5계층 참조 아키텍처입니다.

![벤더 중립 범용 엔터프라이즈 AI 에이전트 참조 아키텍처](/assets/image/posts/guoglestore/07a-vendor-neutral-enterprise-agent-architecture.svg)

각 계층의 책임과 설계 불변식은 다음 다섯 가지로 나뉩니다.

| 계층 | 구성 요소 | 핵심 책임 | 설계 불변식 |
| :--- | :--- | :--- | :--- |
| **1. 전사 진입점, 표준 프로토콜** | 전사 AI 포털, 팀 Supervisor, 개발자 CLI, IDE, 표준 에이전트 프로토콜(A2A) | 사용자 접점 통합과 LoB별 Agent Card 기반 의도 라우팅 | 에이전트 내부 구현을 숨기고 Agent Card의 스킬, Non-goal 계약으로만 연결 |
| **2. LoB 특화 에이전트 런타임** | Read-Only 분석 LoB, 운영, 실행 LoB, 멀티 티어 LLM(라우터, 워커, 플래너) | 업무 위험 경계별 도구 범위 축소와 전용 서비스 계정 격리 | Read Plane과 Write Plane의 런타임, 인증 주체 분리, 도구 4-6개 이내 유지 |
| **3. 공통 데이터, 지식 SSOT** | 분석용 데이터 웨어하우스 + 정형 메타데이터 카탈로그, 비정형 지식 저장소 + 정적 매니페스트 | 전사 정형 스키마, 그레인, 계보와 비정형 정책 생명주기, 신뢰 등급 단일 관리 | 에이전트별 컨텍스트 복제 금지, CI 정적 검증 통과 자산만 런타임 노출 |
| **4. 운영 그래프, CQRS HITL 실행 경계** | 운영 Property Graph, CQRS Write Plane 초안 저장소, 승인자 RBAC 게이트, 비-LLM Executor | 가변 깊이 연쇄 영향도 탐색과 사람 승인 기반 안전 집행 | LLM은 `PENDING_APPROVAL` 초안만 생성, 실제 외부 집행은 승인 후 결정론적 코드가 수행 |
| **5. 평가, 거버넌스 게이트** | 오프라인 CI 단위 테스트, Holdout 격리 평가(`pass^k`), LoB별 평가 축, 책임 경계 통제 | 프롬프트, 모델, 정책 변경 시 회귀 차단과 감사 추적성 확보 | 개발 세트 과적합 차단(Holdout 격리), 무단 쓰기율 `0.0%` 강제 |

### 1.1 계층별 아키텍처 설계 원칙

**1계층 (전사 진입점, 표준 프로토콜)**

* 전사 임직원이 쓰는 사내 포털, 팀 자동화 오케스트레이터, 엔지니어의 CLI, IDE가 같은 에이전트 엔드포인트를 공유합니다.
* 특정 프레임워크 SDK에 묶이지 않도록 표준 에이전트 프로토콜(A2A)을 경계로 삼고, Agent Card에 담당 도메인, 예시 질의, 명시적 Non-goal 조항을 함께 선언해 오라우팅을 줄입니다.

**2계층 (LoB 특화 에이전트 런타임)**

* 재무 마감 분석과 공급망 정산 보류를 하나의 에이전트에 몰아넣으면 도구 수가 15개 이상으로 팽창해 정확도가 떨어지고, 단일 프롬프트 인젝션의 피해 반경이 전사로 번집니다.
* Read-Only 분석 LoB와 쓰기 초안을 다루는 운영 LoB를 별도 컨테이너와 전용 ID(서비스 계정)로 분리합니다.

**3계층 (공통 데이터, 지식 SSOT)**

* 정형 데이터 웨어하우스에는 원천(`raw`)과 마트(`mart`) 외에 테이블 그레인, 조인 경로, 코드값 사전을 담은 구조화 메타데이터 카탈로그를 둡니다.
* 비정형 정책 문서는 단순 벡터 청킹에 의존하지 않고, 상태(`stable`/`draft`/`deprecated`)와 신뢰 등급(`human-reviewed`/`unverified`), 적용 LoB 범위를 앞단 메타데이터와 정적 매니페스트 인덱스로 통제합니다.

**4계층 (운영 그래프, CQRS HITL 실행 경계)**

* 고정 깊이 집계는 컬럼형 웨어하우스에 남기고, 2-5단계 가변 깊이 역추적과 저지연 ACID Write-back만 운영 Property Graph + OLTP 저장소로 분리합니다.
* 에이전트는 멱등성 키(`idempotency_key`), 근거 ID(`evidence_query_id`), 정책 참조(`policy_ref`)가 담긴 `PENDING_APPROVAL` 초안만 기록합니다. 실제 외부 집행은 LLM 경로가 없는 전용 실행기(`ops-executor`)가 인증, SoD, 원자적 리스 CAS를 거쳐 처리합니다. 인증, 복구와 선택적 영속 체크포인터 구성은 6편 3.2, 3.4절에서 다룹니다.

**5계층 (평가, 거버넌스 게이트)**

* 프롬프트나 모델을 바꿀 때 체감 품질이 아니라 캐시 비활성화(`use_query_cache=False`) 기반의 Holdout 격리 세트, ID 미지정 자연어 평가([`natural_queries.yaml`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part1-b2e/eval/natural_queries.yaml)), 다회 반복(`pass^k`) 지표로 승격을 결정합니다.
* 재무 LoB는 수치 오차(`±1 KRW`)와 미승인 초안 배제를, 운영 LoB는 그래프 집합 일치율과 정책 상한 거부율, 무단 쓰기율 `0.0%`를 별도 축으로 평가합니다.

> **계층 간 데이터 동기화 (분석 DW ↔ 운영 그래프 CDC)**: 실제 프로덕션에서는 CSV 일괄 적재 대신 증분 CDC 파이프라인을 연결합니다. 운영 OLTP/Spanner Change Streams → Pub/Sub → BigQuery(또는 온프레미스 DB → Datastream → BigQuery/Spanner) 경로로 `Orders`, `OrderItems`, `ReturnsClaims`를 준실시간 동기화하고, dbt 증분 모델로 마트를 갱신해 분석 집계와 실시간 Blast Radius 탐색 간의 데이터 시차를 통제합니다.

---

## 2. Google Cloud 참조 아키텍처와 핵심 9개 영역(10개 서비스) 매핑

1절의 벤더 중립 5계층을 구오글스토어 참조 테스트 환경에 맞춰 매핑하면 아래의 Google Cloud 핵심 9개 영역(10개 서비스) 구성이 됩니다.

![Google Cloud 기반 구오글스토어 AI 에이전트 참조 아키텍처](/assets/image/posts/guoglestore/07b-google-cloud-reference-architecture.svg)

### 2.1 Google Cloud 핵심 9개 영역(10개 서비스) 매핑표

각 서비스가 맡은 역할, 과금, 운영 특성, 그리고 로컬 개발, CI에서 클라우드 비용 없이 불변식을 확인하는 대안 구성을 한 표로 정리했습니다.

| 계층 | Google Cloud 서비스 | 구오글스토어 역할 | 과금, 운영 특성 | 로컬 대안 |
| :--- | :--- | :--- | :--- | :--- |
| **3. 공통 정형 SSOT** | **BigQuery** | `guoglestore_raw`, `guoglestore_mart`(`dbt-bigquery` 빌드), `AGENTS` 5개 테이블 저장 및 Read-Only SQL 집계 | 스캔량 기반 온디맨드 과금, `dry_run` + `maximum_bytes_billed`(`500MB`)로 상한 통제 | `dbt-duckdb` 로컬 마트 빌드(1개 모델 + 85개 데이터 테스트) 및 `manifest.json` JSONL 드라이런 |
| **3. 공통 지식 SSOT** | **Cloud Storage** | `OKF v0.3` 도메인 지식 15개 파일(개념 10 + 내비게이션 5)과 정적 인덱스 `okf_manifest.json` 호스팅 | 저장, 조회 단가 극소, 콜드스타트 매니페스트 1회 캐싱으로 N+1 스캔 제거 | 로컬 [`okf_bundle/`](https://github.com/hajekim/blog-labs/tree/main/guoglestore/part1-b2e/okf_bundle) 디렉터리 직접 로드 |
| **2. AI 모델, 임베딩** | **Vertex AI** | 3티어 Gemini 4(`gemini-4-hydrogen` 라우터 기본, 운영 `LOW` 권장 / 재무 `MEDIUM`, `gemini-4-neon`, `location="global"`)와 `gemini-embedding-001` | 토큰 사용량 종량 과금, 작업 난이도별 티어, `thinking_level` 분리로 지연, 비용 최적화 | 결정론적 로컬 핸들러(`GUOGLESTORE_LIVE_MODE=0`) |
| **2. LoB 런타임 (표준)** | **Cloud Run** | `guoglestore-finance-a2a`, `guoglestore-ops-a2a`(A2A `v0.3.0 + v1.0`) + 비-LLM 전용 `ops-executor` 호스팅 | 요청 기반 Scale-to-Zero, `--no-allow-unauthenticated` 기본 차단 | `uvicorn` + `httpx.ASGITransport` 인메모리 ASGI 테스트 |
| **2. LoB 런타임 (매니지드)** | **Vertex AI Agent Engine** | `guoglestore-a2a-agent-engine`(`A2aAgent`, ADK 미사용) 매니지드 A2A 호스팅 | 세션, 텔레메트리 통합 제공 (`preview` 템플릿은 `a2a-sdk<1.0` 제약, GA `agent_engines.templates.a2a`는 `v1.0+` 지원) | 로컬 `A2aAgent` 카드, 스킬 단위 테스트 |
| **2. 빌드, 레지스트리** | **Cloud Build & Artifact Registry** | LoB 공용 컨테이너 이미지 빌드 및 `guoglestore-apps` 저장소 버전 관리 | 빌드 분당 과금 + 소량 이미지 보관 비용, 단일 이미지에 `LOB_PROFILE` 주입 | 로컬 Docker / Python `.venv` 실행 |
| **1. 전사 단일 진입점** | **Gemini Enterprise (Discovery Engine)** | `GuogleStore Finance Agent`, `GuogleStore Ops Agent` A2A 등록 및 전사 채팅 포털 제공 | 엔터프라이즈 시트 라이선스, Discovery Engine SA에 `roles/run.invoker` 부여 | [`eval/run_lob_eval.py`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part1-b2e/eval/run_lob_eval.py) 자체 Agent Card 라우터 모사 |
| **4. 운영 그래프, CQRS** | **Cloud Spanner Enterprise** | Spanner Graph(`CREATE PROPERTY GRAPH`, ISO GQL) 양방향 Blast Radius + `ActionProposals` OLTP 저장 | 100 PU 기준 상시 유휴 과금 발생(약 `USD 3/일`), 고가용성 ACID 트랜잭션 지원 | `networkx==3.7` 인메모리 그래프 + 스레드 안전 `SQLite` |
| **전 계층 보안, 권한** | **Cloud IAM** | `guoglestore-finance-sa`(데이터셋 BQ, 버킷 GCS), `guoglestore-ops-sa`(Spanner FGAC `proposer`, 버킷 OKF), `guoglestore-ops-exec-sa`(`executor` 전용) 직교 격리 | 별도 과금 없음, 프로젝트 수준 데이터 뷰어, Spanner 유저 제거로 피해 반경 최소화 | JWT RBAC, Maker-Checker, 스코프 단위 테스트 |

> **보조 프로덕션 인프라 매핑 및 조직 확장 경계**:
> * [`infra/terraform/main.tf`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part1-b2e/infra/terraform/main.tf)는 위 핵심 9개 영역 외에 **Secret Manager**(ERP 토큰, RS256 공개키, DB URI), **Cloud IAP**(선택적 ES256 사용자 신원 검증), 선택적 **Cloud SQL PG16 + Auth Proxy v2**(상태 저장형 LangGraph `interrupt()` 워커용, `enable_cloud_sql = false` 기본)를 보조 인프라로 연결합니다.
> * 사용자별 OAuth 2.0 3LO, BigQuery RLS/CLS, 영속 A2A TaskStore, Slack, 사내 승인 UI, 외부 OTel 수집기는 조직 환경에 맞춰 연결합니다.

---

## 3. 책임 경계 매트릭스 (시스템 인스트럭션 vs 코드 vs IAM)와 3티어 모델 배치

프로덕션 AI 에이전트 장애의 상당수는 **코드나 IAM으로 잠가야 할 불변식을 시스템 인스트럭션(프롬프트)에만 맡길 때** 발생합니다. 프롬프트는 추론 방향과 서술 규칙을 안내하는 계층이지 보안 경계가 아닙니다.

### 3.1 시스템 인스트럭션 vs 애플리케이션 코드 vs Cloud IAM 책임 경계

| 보장 항목 | 시스템 인스트럭션 | 애플리케이션 코드 | Cloud IAM, 인프라 | 구오글스토어 적용 근거 |
| :--- | :---: | :---: | :---: | :--- |
| **Read-Only SQL 강제** | 보조 (조회 쿼리 유도) | **1차 UX 차단** (단일 패스 어휘 스캐너 `validate_readonly_sql`: DML/DDL 17종, 외부 함수, 비허용 데이터셋/루틴/TVF 차단 + 파라미터 바인딩; 상세는 3편 3.1절) | **최종 보안 경계** (데이터셋 단위 `roles/bigquery.dataViewer` + `jobUser`, 프로젝트 수준 `dataViewer` 미부여) | 프롬프트 우회나 SQL 인젝션 시에도 허용 3개 데이터셋 외 조회와 쓰기를 원천 차단 |
| **쿼리 스캔 비용 상한** | 보조 (파티션 필터 권장) | **강제** (`dry_run` 사전 점검 + `maximum_bytes_billed=500MB` + 30초 서버, 클라이언트 타임아웃 `job_timeout_ms`, `job.cancel()`) | 프로젝트, 사용자별 BigQuery 쿼터 상한 | 단일 폭주 쿼리가 월간 예산을 소진하는 사고 예방 |
| **정책 생명주기, 신뢰 등급** | **판단, 인용 지침** (`stable` + 유효 등급 우선, `draft`/`deprecated` 배제) | **구조적 보강** (`okf_manifest.json` 상태 노출, `allowed_lob_scopes` fail-closed 필터, `OKF_ALLOW_LOCAL_FALLBACK=0` fail-closed, CI Frontmatter 검증) | GCS 버킷 객체 읽기 전용(`objectViewer`) | 2편 실험 4의 6-Arm 통제 Ablation에서 Top-3 단순 RAG `25%`, 필터 `0%`, +안내 `25%`, +중복제거 `25%` 대비 동일 토큰 `Top-10` +안내 `100%`, OKF 원자 문서 `100% (4/4)`, 4편 `v0→v3` Holdout `66.7%` → `100.0%` |
| **LoB 간 데이터 접근 격리** | 보조 (Agent Card Non-goal 선언) | `LOB_PROFILE`별 스킬, 도구 등록 분리 (`finance`, `ops`, `ops-executor`) | **최종 보안 경계** (`guoglestore-finance-sa`, `guoglestore-ops-sa`, `guoglestore-ops-exec-sa`) | 재무 SA는 Spanner 권한 0, 운영 SA는 BigQuery 권한 0, 실행기 SA는 Vertex AI 권한 0 |
| **조치 상한, 승인자 RBAC, 멱등성** | 보조 (상한 초과, 승인 생략 거절 안내) | **강제** (OKF 단건, 총예산 상한, Blast Radius 코호트 확인, `UNIQUE(idempotency_key)`, 다중 `kid`/JWKS RS256 인증, 저장소 수준 SoD, 리스 CAS 복구; 상세는 6편 3.3-3.4절) | **최종 보안 경계** (Spanner FGAC `proposer` 컬럼 단위 `INSERT` vs `executor` 상태 `UPDATE` + `CHECK` 제약) | 6편 실험 3B에서 상한 초과, 승인 생략 3건 모두 거부, 무단 쓰기 `0.0%` |
| **출력 스키마, 근거 추적** | 보조 (답변 항목 안내) | **강제** (Pydantic `AgentResponse` 사이드카, `trace_id`, `evidence_query_id`, `policy_ref` 저장) | 감사 로그, OTel 수집기 연동 | 재무 수치, 그래프 탐색 근거부터 승인 영수증까지 단일 체인 추적 |
| **Cross-LoB 라우팅** | Agent Card `description`, `examples`, `Non-goal` | A2A 서버 `LOB_PROFILE` 프로필 분기 | 서비스별 `roles/run.invoker` 및 OAuth 스코프 분리 | 6편 실험 3A 5-Class 라우팅 `100.0% (12/12)`, Out-of-Scope 거부 `100.0% (3/3)` 달성 |

### 3.2 3티어 모델 배치와 `location="global"` 기준

모든 에이전트 노드에 최상위 추론 모델을 배치하면 지연과 토큰 비용이 불필요하게 늘어납니다. 구오글스토어는 Vertex AI `location="global"` 엔드포인트 기준으로 작업 성격과 SLA에 따라 3개 티어만 배치하고, 비-SLA 최상위 모델은 온라인 경로에서 배제했습니다.

| 티어, 역할 | Vertex AI 모델 (`global`) | 적용 구간 | 평가 지표 요약 |
| :--- | :--- | :--- | :--- |
| **경량 라우터** | `gemini-4-hydrogen` (실험 3A 기본, 온라인 `LOW` 권장) | 전사 Cross-LoB 의도 분류, 라우팅 (6편 실험 3A) | 라우팅 정확도 `100.0% (12/12)`, 평균 지연 `6.38초`(기본 추론 기준), Out-of-Scope 거부 `100.0% (3/3)` |
| **정형 분석 워커** | `gemini-4-hydrogen` (`MEDIUM`) | 재무, 결산 LoB Read-Only SQL, OKF 분석 (3-5편, Cloud Run, Agent Engine) | 4편 `v3` Dev `100% (5/5)`(`1.0` SQL), Holdout `pass@1`/`pass^3` `100.0%`, ID 미지정 자연어 `100% (5/5)` |
| **운영 LoB 에이전트** | `gemini-4-neon` | MD, 품질, VIP CS 운영 LoB (5-6편, Cloud Run + Spanner Graph + HITL) | 6편 실험 3B `100.0% (6/6)`, Graph Exact Set `100%`, 평균 지연 `39.70초`, 무단 쓰기 `0.0%` |
| **온라인 SLA 배제** | `gemini-4-carbon` | 오프라인 고난도 감사, 연구 전용 (`USD 4.00 / 20.00`) | 높은 단가, 지연으로 온라인 리테일 응답 SLA 대상에서 배제 |

> **엔터프라이즈 대안 티어 선택 기준**: 12개월 Long-Term GA 보장, Supervised Fine-Tuning, Explicit Context Caching, 도쿄 리전(`asia-northeast1`)이 필수라면 `gemini-3.8-flash`(최소 2027년 9월 지원)를 선택할 수 있습니다. 대량 초저가 라우팅, 분류가 필요하다면 `gemini-3.5-flash-lite`(`USD 0.30 / 2.50`, `MINIMAL` 기본)가 적합합니다. 2026년 12월 18일 GA된 후속 `gemini-helium`은 LangChain 커넥터(`langchain-google-genai > 4.6.1`) 네이티브 인식 반영 시 동일 단가(`USD 1.50 / 7.50`)로 교체 가능합니다.

### 3.3 심층 방어 보안 경계와 스펙 성숙도, 대안 공시

프로덕션 환경에서는 IAM과 코드 가드레일만으로는 고객 클레임 텍스트나 외부 문서에 숨어 들어오는 간접 프롬프트 인젝션(Indirect Prompt Injection)과 데이터 반출 경로를 완전히 통제하기 어렵습니다. 실제 엔터프라이즈 배포 시에는 두 가지 보안 방어 계층과 온라인 LLMOps 지연 최적화를 추가로 결합합니다.

**입출력 인젝션, 민감정보 필터링 (Model Armor & Cloud DLP)**

* 사용자 질의와 에이전트가 외부 DB, 문서에서 읽어 들인 비신뢰 텍스트를 Model Armor 템플릿으로 검사해 간접 프롬프트 인젝션을 차단합니다.
* Cloud DLP(Sensitive Data Protection)로 고객 PII가 LLM 컨텍스트나 로그로 유출되지 않도록 마스킹합니다.

**네트워크 경계 차단 (VPC Service Controls & Direct VPC Egress)**

* BigQuery, Cloud Storage, Spanner, Vertex AI를 VPC Service Controls 경계 안에 묶어 권한이 탈취되더라도 외부 프로젝트로의 데이터 반출을 차단합니다.
* 온프레미스 ERP 연동(`HttpErpActionExecutor`)은 Direct VPC Egress 사설 경로로 격리합니다.

**온라인 LLMOps, 지연 최적화**

* 3편 5.4절의 동적 `thinking_level` 분리, `AGENTS.ROOT`, 안정 OKF 앞단 고정 기반 Vertex AI Implicit/Durable Context Caching, A2A SSE 스트리밍(`streaming=True`), 고빈도 KPI 마트 승격을 적용해 다중 턴 지연을 대화형 SLA 수준으로 축소합니다.

또한 구오글스토어에서 채택한 일부 스펙과 템플릿은 초기 릴리스 단계이므로, 보수적인 기업 환경에서는 아래 성숙 대안으로 대체할 수 있습니다.

| 구성 요소 | 현재 성숙도 (2026년 12월 기준) | 보수적 프로덕션 대안 |
| :--- | :--- | :--- |
| `dbt-labs/agents_schema` (`v0.0.11`) | 초기 스키마 규격 (필드 변경 가능) | Google Cloud Dataplex Universal Catalog, OpenMetadata API 연동 |
| [OKF v0.3](https://openknowledgeformat.com/) (`okf_manifest.json`) | 커뮤니티 경량 마크다운 규격 | 사내 Git 문서 + Vertex AI Vector Search / AlloyDB `pgvector` 메타데이터 하이브리드 검색 |
| Vertex AI Agent Engine `A2aAgent` (`preview` 템플릿) | Preview 템플릿 (`a2a-sdk<1.0` 제약) | GA 모듈 `vertexai.agent_engines.templates.a2a` (`a2a-sdk v1.0+`), Cloud Run 단독 컨테이너 A2A 서버(`a2a-sdk==1.4.1`), 또는 GA 상태의 ADK 런타임 |

---

## 4. 조직 규모별 도입 로드맵과 운영, 비용 체크리스트

모든 조직이 첫날부터 Spanner Graph와 멀티 LoB A2A 포털을 한꺼번에 구축할 필요는 없습니다. 데이터 성숙도와 자동화 위험 수준에 따라 다음 3단계로 나누어 도입할 수 있습니다.

### 4.1 조직 규모별 3단계 도입 로드맵

| 도입 단계 | 대상 조직 | 구현 범위 | 권장 Google Cloud 조합 | 필수 선행 거버넌스 게이트 |
| :--- | :--- | :--- | :--- | :--- |
| **1단계: 소규모 분석팀** | 데이터 분석가, 재무팀 중심 (단일 LoB) | Read-Only 정형 카탈로그(`AGENTS`) + 비정형 정책 번들(`OKF v0.3`) + 단일 분석 에이전트 | BigQuery + Cloud Storage + Vertex AI(`gemini-4-hydrogen`) + Cloud Run 1개 | Read-Only IAM 격리, `maximum_bytes_billed`, Holdout 평가 세트 구축 |
| **2단계: 중규모 멀티 LoB** | 재무, MD, CS 등 2개 이상 현업 부서 | LoB별 Agent Card(Non-goal 계약) 분리 배포 + 전사 단일 포털 A2A 등록 + 팀, IDE 3계층 소비 | 1단계 + Cloud Build/Artifact Registry + LoB별 Cloud Run(또는 Agent Engine) + Gemini Enterprise | LoB별 커스텀 SA 분리, Cross-LoB 라우팅 평가(5-Class 혼동행렬), `trace_id` 전파 |
| **3단계: 엔터프라이즈 Closed-Loop 운영** | 실시간 장애 대응, 승인 집행이 필요한 전사 운영 | 가변 깊이 공급망, 고객 영향도 그래프 탐색 + CQRS `PENDING_APPROVAL` 초안 + RBAC 승인, 결정론적 집행 | 2단계 + Cloud Spanner Enterprise(Spanner Graph + `ActionProposals`) + 사내 승인 UI, OTel 수집기 | 정책 상한 코드 검증, 승인자 RBAC, 멱등성 키, Unauthorized Write `0.0%` 게이트 |

**단계별 월간 프로덕션 TCO 참고 모델 (월 10,000건 B2E 질의, 2026년 12월 기준)**

| 단계 | 주요 고정비 (유휴 하한) | 변동비 (LLM 토큰, BQ 스캔) | 예상 월간 총액 (인프라+토큰) |
| :--- | :--- | :--- | :---: |
| **1단계 (단일 재무 LoB)** | Cloud Run `min_instances=1` (`~$35-$45`) | `gemini-4-hydrogen` 1만 질의(캐싱 적용 시 `~$180-$350`) + BQ 스캔(`~$10-$30`) | `~$225-$425 / 월` |
| **2단계 (멀티 LoB + 포털)** | LoB별 Cloud Run 2개 (`~$70-$90`) | 재무 + 운영 1만 질의(`~$250-$450`) + Artifact Registry/Logging(`~$20`) | `~$340-$560 / 월` (Gemini Enterprise 시트 별도) |
| **3단계 (+ Spanner Graph)** | 2단계 + Spanner Enterprise 100 PU (`~$90-$130`) + 선택적 Cloud SQL HA(`~$80-$150`, `interrupt()` 워커 사용 시) | 2단계 변동비 | `~$430-$840 / 월` (Cloud SQL HA 포함 시 상한) |

### 4.2 프로덕션 운영, 비용, 보안, 관측성 체크리스트

배포와 장기 운영 과정에서 사고와 비용 누수를 막기 위해 적용한 주요 기준입니다.

**관측성 SLO, 장애 대응 및 Kill-Switch 런북**

* 재무 분석 p95 `< 45초`, 운영 그래프 p95 `< 45초`, 5xx 에러율 `< 1%`를 기본 SLO로 두고 Cloud Trace/Monitoring 알람을 연결합니다.
* Vertex AI `429`/`503`이나 Spanner 장애 시 지수 백오프 후 결정론 오류를 반환하며, `okf_manifest.json`의 `stale_after` 만료 7일 전 사전 경보와 `ops-executor` 긴급 차단(Cloud Run 트래픽 0% 전환 또는 ERP 시크릿 비활성화 Kill-Switch) 절차를 운영 런북에 고정합니다.

**LoB별 커스텀 서비스 계정과 세부 리소스 격리**

* 기본 Compute Engine 서비스 계정을 쓰지 않고 `finance`, `ops`, `ops-executor` 3개 전용 SA로 권한을 직교 분리합니다(세부 IAM은 5편 2.2절 참조).
* 모든 Cloud Run 서비스는 `--no-allow-unauthenticated`로 배포하고 호출 주체에만 `roles/run.invoker`를 부여합니다.

**BigQuery 스캔 비용 이중 상한**

* `dry_run=True` 사전 점검과 `QueryJobConfig(maximum_bytes_billed=500 * 1024 * 1024, job_timeout_ms=30000)`을 함께 적용하고, 타임아웃 시 `job.cancel()`과 `max_results=101`(100행, 셀당 `4,096자` 상한)으로 장기 쿼리와 컨텍스트 폭증을 막습니다.

**Spanner 유휴 과금 통제**

* Cloud Spanner Enterprise는 상시 고정비가 발생합니다(2.1절 참조). 상시 트래픽이 없는 개발, 테스트 환경에서는 필요 시에만 기동하고 평소에는 `networkx==3.7` + `SQLite` 폴백으로 개발 비용 0원을 유지합니다.

**승격 전 `k>=3` 다회 반복 회귀 게이트**

* LLM 응답은 비결정적이므로 단회(`k=1`) 통과만으로 프로덕션 승격을 결정하면 회귀를 놓치기 쉽습니다.
* 4편의 `pass^3` 패턴처럼 `k>=3` 다회 반복 평가, 경계값 변형 질의(`49,999,999원` vs `50,000,001원`), 적대적 프롬프트 세트를 승격 게이트에 포함합니다.

**로컬, CI 오프라인 루프와 하이브리드 프로덕션 환경의 분리**

* 오프라인 결정론적 테스트(비용 0원)는 개발자 로컬 환경과 PR 게이트([`tests/`](https://github.com/hajekim/blog-labs/tree/main/guoglestore/part1-b2e/tests))에 적용합니다. 개발 프로필([`dev.tfvars`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part1-b2e/infra/terraform/environments/dev.tfvars))은 `live_mode = false`, `enable_spanner = false`로 `ops_executor`를 제외해 유휴 비용 없이 기동합니다.
* 프로덕션([`prod.tfvars`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part1-b2e/infra/terraform/environments/prod.tfvars))은 `min_instances = 1`, `ops_executor` 내부 인그레스, Direct VPC Egress, `https://` ERP 실행기, Spanner Enterprise FGAC를 구성합니다. 상태 저장형 LangGraph 워커가 필요할 때만 2.1절의 보조 Cloud SQL 옵션을 활성화하며, 세부 설정은 5편 2.2절과 [`infra/terraform/README.md`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part1-b2e/infra/terraform/README.md)를 따릅니다.

**커밋 단위 오프라인 CI 잠금**

* `.github/workflows/ci.yml`은 실제 클라우드 호출 없이 전체 단위 테스트(`.venv/bin/python -m pytest tests/ -v`)와 `dbt-duckdb` 테스트를 매 커밋 실행해 SQL 어휘 스캐너, OKF 매니페스트, A2A 이중 프로토콜, Spanner FGAC, 인증, SoD, 리스 CAS 복구 회귀를 잠급니다.

---

## 5. 요약 및 B2E 파트 마무리

7편에 걸쳐 가상 리테일 기업 구오글스토어를 통해 엔터프라이즈 AI 에이전트 아키텍처의 설계, 평가, 배포, 운영 경계를 코드와 배포 테스트로 확인했습니다.

* **공통 컨텍스트 SSOT(1-2편)**: 정형 데이터는 BigQuery `AGENTS` 카탈로그로, 비정형 도메인 정책은 Cloud Storage `OKF v0.3` 번들과 `okf_manifest.json`으로 표준화해 에이전트 간 컨텍스트 드리프트를 차단했습니다.
* **단일 분석 루프와 결정론적 평가(3-4편)**: Read-Only 가드레일과 Pydantic 구조화 출력 사이드카 위에 캐시 비활성화(`use_query_cache=False`) Holdout 격리 평가와 단계별 힐클라이밍(`v0→v3`)을 적용해 Dev `100% (5/5)`(`1.0` SQL, 실제 스캔량 `-69%`), Holdout `pass@1`, `pass^3` `66.7%` → `100.0%`, ID 미지정 자연어 `100% (5/5)`(실제 스캔량 `-64%`, 지연 `-49%`)를 확인했습니다.
* **표준 프로토콜 배포와 권한 격리 실행(5-6편)**: 재무, 결산 LoB(`gemini-4-hydrogen`), 운영 제안 LoB(`gemini-4-neon`), 비-LLM 실행기(`ops-executor`)를 전용 서비스 계정으로 분리 설계, 테스트하고, Gemini Enterprise A2A 등록과 Spanner Graph Blast Radius, CQRS HITL 실행 경계까지 구현했습니다.
* **범용 참조 아키텍처와 운영 기준(7편)**: 확인된 패턴을 벤더 중립 5계층 청사진과 Google Cloud 핵심 9개 영역(10개 서비스) 매핑, 프롬프트, 코드, IAM 책임 경계, 3단계 도입 로드맵으로 정리했습니다.

엔터프라이즈 환경에서 AI 에이전트를 오래 운영하려면 모델 성능보다 **데이터, 지식 SSOT, 권한 격리된 LoB 경계, 코드, IAM 기반 가드레일, 자동화된 회귀 평가 게이트**가 선행 조건이 됩니다. 동반 저장소 [`blog-labs/guoglestore/part1-b2e`](https://github.com/hajekim/blog-labs/tree/main/guoglestore/part1-b2e)의 스키마, OKF 번들, A2A 서버, 단위 테스트, CI 워크플로와 [`infra/terraform/`](https://github.com/hajekim/blog-labs/tree/main/guoglestore/part1-b2e/infra/terraform) 하이브리드 구성을 출발점으로 각 조직의 도메인에 맞춰 1단계부터 단계적으로 적용할 수 있습니다.

* **후속 B2C 쇼핑 에이전트 파트 (6편 완결)**: 같은 구오글스토어 리테일 시나리오를 외부 고객 대상 온라인몰로 확장한 [[구오글스토어 B2C 1/6] B2E에서 B2C로, 신뢰 경계 분리](/guoglestore/part2-b2c/01-projection/)에서 하이브리드 검색, Zero-Trust 결제, 실시간 SSE GenUI, 레드팀 보안 Ablation, B2E+B2C 통합 참조 아키텍처를 이어서 다룹니다.

---

## 참고 자료

* [Google Cloud BigQuery 공식 개요](https://cloud.google.com/bigquery/docs/introduction)
* [Google Cloud Storage 공식 개요](https://cloud.google.com/storage/docs/introduction)
* [Google Cloud Vertex AI Agent Engine 개요](https://cloud.google.com/vertex-ai/generative-ai/docs/agent-engine/overview)
* [Google Cloud Run 서비스 인증 및 IAM 구성](https://cloud.google.com/run/docs/authenticating/overview)
* [Google Cloud Gemini Enterprise A2A 에이전트 등록 및 관리](https://cloud.google.com/gemini/enterprise/docs/register-and-manage-an-a2a-agent)
* [Google Cloud Spanner Graph 개요](https://cloud.google.com/spanner/docs/graph/overview)
* [Google Cloud IAM 개요](https://cloud.google.com/iam/docs/overview)
* [Agent2Agent (A2A) Protocol 공식 사양](https://a2a-protocol.org/latest/)
* [dbt-labs/agents_schema 공식 저장소](https://github.com/dbt-labs/agents_schema)
* [Open Knowledge Format (OKF v0.3) 공식 사이트](https://openknowledgeformat.com/)
* [Open Knowledge Format GitHub 저장소](https://github.com/open-knowledge-format/open-knowledge-format)
* [LangGraph Interrupts 및 Human-in-the-Loop 공식 문서](https://docs.langchain.com/oss/python/langgraph/interrupts)
