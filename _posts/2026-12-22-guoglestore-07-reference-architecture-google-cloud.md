---
layout: post
title: "구오글스토어 리테일 AI 에이전트 7편: 범용 엔터프라이즈 AI 에이전트 참조 아키텍처와 Google Cloud 구성 총정리"
date: 2026-12-22 18:00:00 +0900
categories: data
tags: ["Reference Architecture", "Google Cloud", BigQuery, "Cloud Storage", "Vertex AI", "Cloud Run", "Gemini Enterprise", Spanner, A2A, IAM]
description: "구오글스토어(GuogleStore) 1-6편에서 코드와 라이브 배포로 검증한 패턴을 벤더 중립 범용 엔터프라이즈 AI 에이전트 참조 아키텍처(5계층)로 일반화하고, Google Cloud 9개 서비스 매핑, 시스템 인스트럭션·코드·IAM 책임 경계, 3티어 모델 배치, 조직 규모별 도입 로드맵과 운영·비용 체크리스트를 총정리했습니다."
---

[1편](/data/2026/12/22/guoglestore-01-bigquery-agents-schema/)부터 [6편](/data/2026/12/22/guoglestore-06-ontology-spanner-graph-cqrs-hitl/)까지 가상 리테일 기업 구오글스토어(GuogleStore)를 대상으로 정형 데이터 카탈로그, 비정형 지식 거버넌스, Read-Only 분석 에이전트, 평가·힐클라이밍, A2A 기반 멀티 LoB 배포, 운영 Property Graph와 CQRS HITL 실행 경계를 코드와 라이브 테스트로 검증했습니다. 개별 컴포넌트를 떼어 놓고 보면 특정 클라우드 서비스 사용법에 그치지만, 전체를 한 장의 청사진으로 묶으면 어떤 클라우드나 온프레미스 환경에도 그대로 옮길 수 있는 엔터프라이즈 AI 에이전트 참조 아키텍처가 됩니다.

7편에서는 구오글스토어 아키텍처를 벤더 중립 5계층 참조 모델로 추상화한 뒤, 이를 Google Cloud 9개 서비스에 매핑한 구성을 정리합니다. 시스템 인스트럭션·애플리케이션 코드·IAM 간 책임 경계 매트릭스, 3티어 모델 배치 기준, 조직 규모별 도입 로드맵과 운영·비용 체크리스트도 함께 제시합니다.

<!--more-->

> **시리즈 구성: 구오글스토어(GuogleStore) 리테일 AI 에이전트 아키텍처 (OKF v0.3 + dbt Agents Schema 기반 공통 컨텍스트 + LoB별 특화 에이전트 + 단일 진입점)**
> 1. **1편 (공통 데이터 기반)**: [한국 리테일 정형 데이터 설계 및 관리 (BigQuery와 dbt Agents Schema)](/data/2026/12/22/guoglestore-01-bigquery-agents-schema/)
> 2. **2편 (공통 지식 기반)**: [비정형 도메인 지식 설계 및 관리 (Cloud Storage와 OKF v0.3)](/data/2026/12/22/guoglestore-02-gcs-okf-v03-knowledge/)
> 3. **3편 (재무·결산 LoB 에이전트)**: [LangChain + LangGraph 에이전트 개발 및 운용 아키텍처 (v0 Baseline 구축과 모델·스택 선택 기준)](/data/2026/12/22/guoglestore-03-langchain-langgraph-agent-v0/)
> 4. **4편 (재무·결산 LoB 검증)**: [에이전트 평가(Eval) 설계와 프롬프트 힐클라이밍(Hill-Climbing) 실전](/data/2026/12/22/guoglestore-04-agent-eval-prompt-hill-climbing/)
> 5. **5편 (전사 단일 진입점 배포)**: [Agent Runtime·Cloud Run 배포와 Gemini Enterprise A2A 연동](/data/2026/12/22/guoglestore-05-agent-runtime-cloud-run-gemini-enterprise-a2a/)
> 6. **6편 (MD·품질·VIP CS 운영 LoB 확장)**: [온톨로지·Spanner Graph Blast Radius와 CQRS HITL 실행](/data/2026/12/22/guoglestore-06-ontology-spanner-graph-cqrs-hitl/)
> 7. **7편 (현재 글 · 참조 아키텍처 총정리)**: 범용 엔터프라이즈 AI 에이전트 참조 아키텍처와 Google Cloud 구성 총정리
>
> **동반 코드 · 에이전트 실습 레포**: [github.com/hajekim/gougle-store](https://github.com/hajekim/gougle-store)에 코딩 에이전트용 작업 가이드([AGENTS.md](https://github.com/hajekim/gougle-store/blob/main/AGENTS.md))와 `dbt-duckdb`·47개 무과금 테스트를 함께 담았습니다. 독자의 개발 에이전트나 로컬 환경에서 바로 클론해 재현할 수 있습니다.

---

## 1. 벤더 중립 범용 엔터프라이즈 AI 에이전트 참조 아키텍처

특정 클라우드 벤더나 프레임워크에 종속되지 않는 엔터프라이즈 AI 에이전트 플랫폼을 설계하려면, 단일 만능 에이전트 대신 **공통 컨텍스트 계층**(Shared SSOT)과 **권한이 격리된 LoB**(Line of Business) 특화 런타임을 분리해야 합니다. 아래 그림은 클라우드 벤더와 무관하게 퍼블릭 클라우드나 온프레미스 쿠버네티스 환경 어디에나 적용할 수 있는 5계층 참조 아키텍처입니다.

![벤더 중립 범용 엔터프라이즈 AI 에이전트 참조 아키텍처](/assets/image/posts/guoglestore/07a-vendor-neutral-enterprise-agent-architecture.svg)

각 계층의 책임과 설계 불변식은 다음 다섯 가지로 나뉩니다.

| 계층 | 구성 요소 | 핵심 책임 | 설계 불변식 |
| :--- | :--- | :--- | :--- |
| **1. 전사 진입점·표준 프로토콜** | 전사 AI 포털, 팀 Supervisor, 개발자 CLI·IDE, 표준 에이전트 프로토콜(A2A) | 사용자 접점 통합과 LoB별 Agent Card 기반 의도 라우팅 | 에이전트 내부 구현을 숨기고 Agent Card의 스킬·Non-goal 계약으로만 연결 |
| **2. LoB 특화 에이전트 런타임** | Read-Only 분석 LoB, 운영·실행 LoB, 멀티 티어 LLM(라우터·워커·플래너) | 업무 위험 경계별 도구 표면 축소와 전용 서비스 계정 격리 | Read Plane과 Write Plane의 런타임·인증 주체 분리, 도구 4-6개 이내 유지 |
| **3. 공통 데이터·지식 SSOT** | 분석용 데이터 웨어하우스 + 정형 메타데이터 카탈로그, 비정형 지식 저장소 + 정적 매니페스트 | 전사 정형 스키마·그레인·계보와 비정형 정책 생명주기·신뢰 등급 단일 관리 | 에이전트별 컨텍스트 복제 금지, CI 정적 검증 통과 자산만 런타임 노출 |
| **4. 운영 그래프·CQRS HITL 실행 경계** | 운영 Property Graph, CQRS Write Plane 초안 저장소, 승인자 RBAC 게이트, 비-LLM Executor | 가변 깊이 연쇄 영향도 탐색과 사람 승인 기반 안전 집행 | LLM은 `PENDING_APPROVAL` 초안만 생성, 실제 외부 집행은 승인 후 결정론적 코드가 수행 |
| **5. 평가·거버넌스 게이트** | 무과금 CI 단위 테스트, Holdout 격리 평가(`pass^k`), LoB별 평가 축, 책임 경계 통제 | 프롬프트·모델·정책 변경 시 회귀 차단과 감사 추적성 확보 | 개발 세트 과적합 차단(Holdout 격리), 무단 쓰기율 `0.0%` 강제 |

### 1.1 계층별 아키텍처 설계 원칙

* **1계층 (전사 진입점·표준 프로토콜)**: 전사 임직원이 쓰는 사내 포털, 팀 자동화 오케스트레이터, 엔지니어의 CLI·IDE가 같은 에이전트 엔드포인트를 공유합니다. 특정 프레임워크 SDK에 묶이지 않도록 표준 에이전트 프로토콜(A2A)을 경계로 삼고, Agent Card에 담당 도메인·예시 질의·명시적 Non-goal 조항을 함께 선언해 오라우팅을 줄입니다.
* **2계층 (LoB 특화 에이전트 런타임)**: 재무 마감 분석과 공급망 정산 보류를 하나의 에이전트에 몰아넣으면 도구 표면이 15개 이상으로 팽창해 정확도가 떨어지고, 단일 프롬프트 인젝션의 피해 반경이 전사로 번집니다. Read-Only 분석 LoB와 쓰기 초안을 다루는 운영 LoB를 별도 컨테이너와 전용 ID(서비스 계정)로 분리합니다.
* **3계층 (공통 데이터·지식 SSOT)**: 정형 데이터 웨어하우스에는 원천(`raw`)과 마트(`mart`) 외에 테이블 그레인·조인 경로·코드값 사전을 담은 구조화 메타데이터 카탈로그를 둡니다. 비정형 정책 문서는 단순 벡터 청킹에 의존하지 않고, 상태(`stable`/`draft`/`deprecated`)와 신뢰 등급(`human-reviewed`/`unverified`), 적용 LoB 범위를 앞단 메타데이터와 정적 매니페스트 인덱스로 통제합니다.
* **4계층 (운영 그래프·CQRS HITL 실행 경계)**: 고정 깊이 집계는 컬럼형 웨어하우스에 남기고, 2-5단계 가변 깊이 공급망·조직 계층 역추적과 저지연 ACID Write-back만 운영 Property Graph + OLTP 저장소로 분리합니다. CQRS 패턴에 따라 에이전트는 멱등성 키(`idempotency_key`), 근거 조회 ID(`evidence_query_id`), 정책 참조(`policy_ref`)가 포함된 승인 대기 초안만 기록하며, 역할 기반 승인(RBAC)을 통과한 뒤 비-LLM 결정론적 Executor가 실제 조치를 집행합니다.
* **5계층 (평가·거버넌스 게이트)**: 프롬프트나 모델을 바꿀 때 체감 품질이 아니라 Holdout 격리 세트와 다회 반복(`pass^k`) 지표로 승격을 결정합니다. 재무 LoB는 수치 오차(`±1 KRW`)와 미승인 초안 배제를, 운영 LoB는 그래프 집합 일치율과 정책 상한 거부율·무단 쓰기율 `0.0%`를 별도 축으로 검증합니다.

---

## 2. Google Cloud 참조 아키텍처와 9개 서비스 매핑

1절의 벤더 중립 5계층을 구오글스토어 프로덕션 검증 환경에 맞춰 매핑하면 아래의 Google Cloud 9개 서비스 구성이 됩니다.

![Google Cloud 기반 구오글스토어 AI 에이전트 참조 아키텍처](/assets/image/posts/guoglestore/07b-google-cloud-reference-architecture.svg)

### 2.1 Google Cloud 서비스 9종 매핑표

각 서비스가 맡은 역할, 과금·운영 특성, 그리고 로컬 개발·CI에서 클라우드 비용 없이 불변식을 검증하는 대안 구성을 한 표로 정리했습니다.

| 계층 | Google Cloud 서비스 | 구오글스토어 역할 | 과금·운영 특성 | 로컬 무과금 대안 |
| :--- | :--- | :--- | :--- | :--- |
| **3. 공통 정형 SSOT** | **BigQuery** | `guoglestore_raw`·`guoglestore_mart`(`dbt-bigquery` 빌드)·`AGENTS` 5개 테이블 저장 및 Read-Only SQL 집계 | 스캔량 기반 온디맨드 과금, `dry_run` + `maximum_bytes_billed`(`500MB`)로 상한 통제 | `dbt-duckdb` 로컬 마트 빌드·86개 데이터 테스트 및 `manifest.json` JSONL 드라이런 |
| **3. 공통 지식 SSOT** | **Cloud Storage** | `OKF v0.3` 도메인 지식 15개 문서와 정적 인덱스 `okf_manifest.json` 호스팅 | 저장·조회 단가 극소, 콜드스타트 매니페스트 1회 캐싱으로 N+1 스캔 제거 | 로컬 `okf_bundle/` 디렉터리 직접 로드 |
| **2. AI 모델·임베딩** | **Vertex AI** | 3티어 Gemini(`gemini-4-hydrogen` · `gemini-3.8-flash` · `gemini-4-neon`, `location="global"`)와 `gemini-embedding-001` | 토큰 사용량 종량 과금, 작업 난이도별 티어 분리로 지연·비용 최적화 | 결정론적 로컬 핸들러(`GUOGLESTORE_LIVE_MODE=0`) |
| **2. LoB 런타임 (표준)** | **Cloud Run** | `guoglestore-finance-a2a`·`guoglestore-ops-a2a` A2A(`v0.3.0 + v1.0`) ASGI 컨테이너 호스팅 | 요청 기반 스케일 투 제로(Scale-to-Zero), `--no-allow-unauthenticated` 기본 차단 | `uvicorn` + `httpx.ASGITransport` 인메모리 ASGI 테스트 |
| **2. LoB 런타임 (매니지드)** | **Vertex AI Agent Engine** | `guoglestore-a2a-agent-engine`(`A2aAgent`, ADK 미사용) 매니지드 A2A 호스팅 | 세션·텔레메트리 통합 제공, `a2a-sdk<1.0`·`google-genai<3.0` 별도 배포 환경 필요 | 로컬 `A2aAgent` 카드·스킬 단위 검증 |
| **2. 빌드·레지스트리** | **Cloud Build & Artifact Registry** | LoB 공용 컨테이너 이미지 빌드 및 `guoglestore-apps` 저장소 버전 관리 | 빌드 분당 과금 + 소량 이미지 보관 비용, 단일 이미지에 `LOB_PROFILE` 주입 | 로컬 Docker / Python `.venv` 실행 |
| **1. 전사 단일 진입점** | **Gemini Enterprise (Discovery Engine)** | `GuogleStore Finance Agent`·`GuogleStore Ops Agent` A2A 등록 및 전사 채팅 포털 제공 | 엔터프라이즈 시트 라이선스, Discovery Engine SA에 `roles/run.invoker` 부여 | `eval/run_lob_eval.py` 자체 Agent Card 라우터 모사 |
| **4. 운영 그래프·CQRS** | **Cloud Spanner Enterprise** | Spanner Graph(`CREATE PROPERTY GRAPH`, ISO GQL) 양방향 Blast Radius + `ActionProposals` OLTP 저장 | 100 PU 기준 상시 유휴 과금 발생(약 `USD 3/일`), 고가용성 ACID 트랜잭션 지원 | `networkx==3.7` 인메모리 그래프 + 스레드 안전 `SQLite` |
| **전 계층 보안·권한** | **Cloud IAM** | `guoglestore-finance-sa`(BQ·GCS·Vertex)와 `guoglestore-ops-sa`(Spanner·버킷 단위 GCS OKF·Vertex) 권한 격리 | 별도 과금 없음, 프롬프트 인젝션 시에도 타 LoB 리소스 접근 원천 차단 | 코드 수준 역할·스코프 단위 검증 |

> **검증·정리 및 조직 확장 범위**: 1-6편의 모든 라이브 구성은 실제 Google Cloud 프로젝트에서 배포·호출까지 확인했습니다. 검증을 마친 뒤에는 불필요한 상시 과금과 중복 리소스를 막기 위해 Cloud Spanner Enterprise(100 PU) 인스턴스를 삭제하고 `guoglestore-ops-a2a`를 무과금 NetworkX·SQLite 폴백으로 전환했으며, 운영 LoB의 중복 Agent Engine(`guoglestore-ops-a2a-engine`)도 정리해 Cloud Run 단일 런타임으로 일원화했습니다. 사용자별 OAuth 2.0 3LO와 BigQuery 행·열 수준 보안(RLS/CLS), Slack·사내 어드민 승인 UI, Gemini Enterprise 내부 멀티에이전트 자동 연쇄 호출, 외부 OpenTelemetry 수집기 연동은 각 조직의 보안·인프라 정책에 맞춰 연결하는 프로덕션 확장 범위입니다.

---

## 3. 책임 경계 매트릭스 (시스템 인스트럭션 vs 코드 vs IAM)와 3티어 모델 배치

프로덕션 AI 에이전트 장애의 상당수는 **코드나 IAM으로 잠가야 할 불변식을 시스템 인스트럭션(프롬프트)에만 맡길 때** 발생합니다. 프롬프트는 추론 방향과 서술 규칙을 안내하는 계층이지 보안 경계가 아닙니다.

### 3.1 시스템 인스트럭션 vs 애플리케이션 코드 vs Cloud IAM 책임 경계

| 보장 항목 | 시스템 인스트럭션 | 애플리케이션 코드 | Cloud IAM · 인프라 | 구오글스토어 적용 근거 |
| :--- | :---: | :---: | :---: | :--- |
| **Read-Only SQL 강제** | 보조 (조회 쿼리 유도) | **1차 UX 차단** (`validate_readonly_sql`, DML·DDL 17종·허용 데이터셋 화이트리스트·`ScalarQueryParameter` 바인딩) | **최종 보안 경계** (`roles/bigquery.dataViewer` + `jobUser`) | 프롬프트 우회나 SQL 인젝션 시에도 허용 데이터셋 외 조회와 쓰기를 원천 차단 |
| **쿼리 스캔 비용 상한** | 보조 (파티션 필터 권장) | **강제** (`dry_run` 사전 점검 + `maximum_bytes_billed=500MB` + 30초 타임아웃) | 프로젝트·사용자별 BigQuery 쿼터 상한 | 단일 폭주 쿼리가 월간 예산을 소진하는 사고 예방 |
| **정책 생명주기·신뢰 등급** | **판단·인용 지침** (`stable` + `human-reviewed` 우선, `draft`/`deprecated` 배제) | **구조적 보강** (`okf_manifest.json` 상태 노출, CI Frontmatter 검증) | GCS 버킷 객체 읽기 전용(`objectViewer`) | 4편 힐클라이밍에서 `v0→v3`로 미승인 초안 인용 `0건` 달성 |
| **LoB 간 데이터 접근 격리** | 보조 (Agent Card Non-goal 선언) | `LOB_PROFILE`별 스킬·도구 등록 분리 | **최종 보안 경계** (`guoglestore-finance-sa` vs `guoglestore-ops-sa`) | 재무 SA는 Spanner 권한 0, 운영 SA는 BigQuery 권한 0 (OKF 정책만 `lob_scope` 필터 읽기) |
| **조치 상한·승인자 RBAC·멱등성** | 보조 (상한 초과·승인 생략 요청 거절 안내) | **강제** (OKF 정책 상한 코드 검증, `UNIQUE(idempotency_key)`, `interrupt()` + 역할 접두사 RBAC) | Write Plane 전용 SA 및 OLTP 유니크 인덱스 | 6편 실험 3B에서 상한 초과·승인 생략 3건 모두 거부, 무단 쓰기 `0.0%` |
| **출력 스키마·근거 추적** | 보조 (답변 항목 안내) | **강제** (Pydantic `AgentResponse` 사이드카, `trace_id`·`evidence_query_id`·`policy_ref` 저장) | 감사 로그·OTel 수집기 연동 | 재무 수치·그래프 탐색 근거부터 승인 영수증까지 단일 체인 추적 |
| **Cross-LoB 라우팅** | Agent Card `description`·`examples`·`Non-goal` | A2A 서버 `LOB_PROFILE` 프로필 분기 | 서비스별 `roles/run.invoker` 및 OAuth 스코프 분리 | 6편 실험 3A 5-Class 라우팅 `100.0% (10/10)` 달성 |

### 3.2 3티어 모델 배치와 `location="global"` 기준

모든 에이전트 노드에 최상위 추론 모델을 배치하면 지연과 토큰 비용이 불필요하게 늘어납니다. 구오글스토어는 Vertex AI `location="global"` 엔드포인트 기준으로 작업 성격과 SLA에 따라 3개 티어만 배치하고, 비-SLA 최상위 모델은 온라인 경로에서 배제했습니다.

| 티어 · 역할 | Vertex AI 모델 (`global`) | 적용 구간 | 검증 지표 요약 |
| :--- | :--- | :--- | :--- |
| **경량 라우터** | `gemini-4-hydrogen` | 전사 Cross-LoB 의도 분류·라우팅 (6편 실험 3A) | 라우팅 정확도 `100.0% (10/10)`, 평균 지연 `4.03초`, Out-of-Scope 거부 `100.0%` |
| **정형 분석 워커** | `gemini-3.8-flash` (GA) | 재무·결산 LoB Read-Only SQL·OKF 분석 (3-5편, Cloud Run · Agent Engine) | 4편 4개 모드 `v3` `100%` 도달, `combined` 모드 스캔량 약 `20%` 절감 |
| **운영 LoB 에이전트** | `gemini-4-neon` | MD·품질·VIP CS 운영 LoB (5-6편, Cloud Run + Spanner Graph + HITL) | 6편 실험 3B `100.0% (6/6)`, Graph Exact Set `100%`, 평균 지연 `27.28초`, 무단 쓰기 `0.0%` |
| **온라인 SLA 배제** | `gemini-4-carbon` | 오프라인 고난도 감사·연구 전용 | 높은 단가·지연으로 온라인 리테일 응답 SLA 대상에서 배제 |

임베딩 모델(`gemini-embedding-001`)은 2편에서 순수 벡터 RAG와 OKF v0.3의 거버넌스 차이를 비교할 때만 사용했습니다. 정책 문서 수가 수십-수백 건 규모이고 생명주기·신뢰 등급 통제가 우선인 도메인에서는 벡터 DB 상시 운영 대신 `okf_manifest.json` 정적 인덱스와 파일 단위 조회 조합이 운영 복잡도와 정확도 모두에서 유리했습니다.

---

## 4. 조직 규모별 도입 로드맵과 운영·비용 체크리스트

모든 조직이 첫날부터 Spanner Graph와 멀티 LoB A2A 포털을 한꺼번에 구축할 필요는 없습니다. 데이터 성숙도와 자동화 위험 수준에 따라 3단계로 확장하는 편이 안전합니다.

### 4.1 조직 규모별 3단계 도입 로드맵

| 도입 단계 | 대상 조직 | 구현 범위 | 권장 Google Cloud 조합 | 필수 선행 거버넌스 게이트 |
| :--- | :--- | :--- | :--- | :--- |
| **1단계: 소규모 분석팀** | 데이터 분석가·재무팀 중심 (단일 LoB) | Read-Only 정형 카탈로그(`AGENTS`) + 비정형 정책 번들(`OKF v0.3`) + 단일 분석 에이전트 | BigQuery + Cloud Storage + Vertex AI(`gemini-3.8-flash`) + Cloud Run 1개 | Read-Only IAM 격리, `maximum_bytes_billed`, Holdout 평가 세트 구축 |
| **2단계: 중규모 멀티 LoB** | 재무·MD·CS 등 2개 이상 현업 부서 | LoB별 Agent Card(Non-goal 계약) 분리 배포 + 전사 단일 포털 A2A 등록 + 팀·IDE 3계층 소비 | 1단계 + Cloud Build/Artifact Registry + LoB별 Cloud Run(또는 Agent Engine) + Gemini Enterprise | LoB별 커스텀 SA 분리, Cross-LoB 라우팅 평가(5-Class 혼동행렬), `trace_id` 전파 |
| **3단계: 엔터프라이즈 Closed-Loop 운영** | 실시간 장애 대응·승인 집행이 필요한 전사 운영 | 가변 깊이 공급망·고객 영향도 그래프 탐색 + CQRS `PENDING_APPROVAL` 초안 + RBAC 승인·결정론적 집행 | 2단계 + Cloud Spanner Enterprise(Spanner Graph + `ActionProposals`) + 사내 승인 UI·OTel 수집기 | 정책 상한 코드 검증, 승인자 RBAC, 멱등성 키, Unauthorized Write `0.0%` 게이트 |

### 4.2 프로덕션 운영·비용·보안 체크리스트

실제 배포와 장기 운영 과정에서 사고와 비용 누수를 막기 위해 반드시 점검해야 할 항목입니다.

* **LoB별 커스텀 서비스 계정 분리**: 기본 Compute Engine 서비스 계정을 쓰지 않고 `guoglestore-finance-sa`(데이터셋 단위 BigQuery·버킷 단위 GCS·Vertex AI)와 `guoglestore-ops-sa`(Spanner·버킷 단위 GCS OKF 읽기·Secret Manager·Vertex AI)처럼 권한을 직교 분리합니다. Cloud Run 서비스는 `--no-allow-unauthenticated`로 배포하고 호출 주체(Discovery Engine SA 또는 상위 Supervisor SA)에만 `roles/run.invoker`를 부여합니다.
* **BigQuery 스캔 비용 이중 상한**: `dry_run=True` 사전 검증과 `QueryJobConfig(maximum_bytes_billed=500 * 1024 * 1024)`를 함께 적용하고, `timeout=30.0`과 `MAX_ROWS=100`으로 장기 쿼리와 컨텍스트 폭증을 막습니다.
* **Spanner 유휴 과금 통제와 무과금 로컬 대체**: Cloud Spanner Enterprise는 최소 100 PU만 유지해도 일 약 `USD 3` 수준의 상시 비용이 발생합니다. 상시 운영 트래픽이 없는 개발·검증 환경에서는 테스트 직후 인스턴스를 정리하고, 일상 개발과 CI는 `networkx==3.7` + 스레드 안전 `SQLite` 폴백으로 비용 0원을 유지합니다.
* **승격 전 `k>=3` 다회 반복 회귀 게이트**: LLM 응답은 비결정적이므로 단회(`k=1`) 통과만으로 프로덕션 승격을 결정하면 회귀를 놓치기 쉽습니다. 4편의 `pass^3` 패턴처럼 `k>=3` 다회 반복 평가, 경계값 변형 질의(`49,999,999원` vs `50,000,001원`), 적대적 프롬프트 세트를 승격 게이트에 포함합니다.
* **로컬·CI 무과금 루프와 하이브리드 프로덕션 환경의 분리**: 무과금 원칙은 개발자 노트북과 PR 게이트(`.github/workflows/ci.yml`)에만 적용합니다. 실제 프로덕션에서는 온프렘 ERP·원장이나 상시 가용 클라우드 데이터베이스를 전제로 `infra/terraform/environments/prod.tfvars`(Cloud Run `min_instances = 1` + Direct VPC Egress + Spanner Enterprise + Cloud SQL 영속 체크포인터 + Secret Manager)와 `HttpErpActionExecutor`(`ONPREM_ERP_BASE_URL`, `Idempotency-Key`, `X-Trace-Id`)로 분리 운영합니다.
* **커밋 단위 무과금 CI 잠금**: 동반 레포지토리 `hajekim/gougle-store`는 `.github/workflows/ci.yml`에서 라이브 LLM이나 클라우드 리소스를 호출하지 않고도 `dbt-duckdb` 마트 빌드·86개 데이터 테스트, SQL 가드레일·레드팀, OKF 매니페스트 검증, A2A 이중 프로토콜(`v0.3.0 + v1.0`), Spanner 어댑터·RBAC·`sha256` 멱등성·`429` Rate Limit·`trace_id` 전파를 검증하는 **47개 무과금 단위 테스트**(`pytest tests/ -q`)를 자동 실행합니다.

---

## 5. 요약 및 시리즈 마무리

7편에 걸쳐 가상 리테일 기업 구오글스토어를 통해 엔터프라이즈 AI 에이전트 아키텍처의 설계, 검증, 배포, 운영 경계를 코드와 라이브 테스트로 확인했습니다.

* **공통 컨텍스트 SSOT(1-2편)**: 정형 데이터는 BigQuery `AGENTS` 카탈로그로, 비정형 도메인 정책은 Cloud Storage `OKF v0.3` 번들과 `okf_manifest.json`으로 표준화해 에이전트 간 컨텍스트 드리프트를 차단했습니다.
* **단일 분석 루프와 결정론적 평가(3-4편)**: Read-Only 가드레일과 Pydantic 구조화 출력 사이드카 위에 Holdout 격리 평가와 단일 변수 힐클라이밍(`v0→v3`)을 적용해 4개 모드 모두 `100%` 정확도에 도달했습니다.
* **표준 프로토콜 배포와 권한 격리 실행(5-6편)**: 재무·결산 LoB(`gemini-3.8-flash`)와 운영 LoB(`gemini-4-neon`)를 전용 서비스 계정으로 Cloud Run·Agent Engine에 분리 배포하고, Gemini Enterprise A2A 등록과 Spanner Graph Blast Radius · CQRS HITL 실행 경계까지 검증했습니다.
* **범용 참조 아키텍처와 운영 기준(7편)**: 검증된 패턴을 벤더 중립 5계층 청사진과 Google Cloud 9개 서비스 매핑, 프롬프트·코드·IAM 책임 경계, 3단계 도입 로드맵으로 정리했습니다.

엔터프라이즈 환경에서 AI 에이전트를 오래 운영하려면 모델 성능보다 **데이터·지식 SSOT, 권한 격리된 LoB 경계, 코드·IAM 기반 가드레일, 자동화된 회귀 평가 게이트**가 먼저 서야 합니다. 동반 레포지토리 `hajekim/gougle-store`의 스키마, OKF 번들, A2A 서버, 47개 무과금 단위 테스트, CI 워크플로와 `infra/terraform/` 하이브리드 청사진을 출발점으로 각 조직의 도메인에 맞게 1단계부터 점진적으로 확장해 보시기 바랍니다.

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
* [LangGraph Interrupts 및 Human-in-the-Loop 공식 문서](https://docs.langchain.com/oss/python/langgraph/interrupts)
