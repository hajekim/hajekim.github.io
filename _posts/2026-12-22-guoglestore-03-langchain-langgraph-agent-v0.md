---
layout: post
title: "구오글스토어 B2E 리테일 에이전트 3편: LangChain + LangGraph 에이전트 개발 및 운용 아키텍처 (v0 Baseline 구축과 모델·스택 선택 기준)"
date: 2026-12-22 17:20:00 +0900
categories: data
tags: [LangChain, LangGraph, "Vertex AI", Gemini, BigQuery, "Cloud Storage", B2E, "AI Agent"]
description: "구오글스토어(GuogleStore)의 정형 BigQuery AGENTS와 비정형 OKF v0.3 계층 위에 LangChain 1.7.1, LangGraph 1.3.5, Vertex AI gemini-4-hydrogen 기반 v0 Baseline 에이전트를 구축하고, 모델·스택·오케스트레이션 선택 기준과 다층 가드레일을 정리했습니다."
permalink: /guoglestore/03-agent/
redirect_from:
  - /data/2026/12/22/guoglestore-03-langchain-langgraph-agent-v0/
---

[1편](/guoglestore/01-bigquery/)과 [2편](/guoglestore/02-okf/)에서 BigQuery `AGENTS` 데이터셋과 Cloud Storage `OKF v0.3` 번들로 데이터·지식 계층의 SSOT를 구축했습니다. 3편에서는 동반 코드 레포지토리 [`hajekim/gougle-store`](https://github.com/hajekim/gougle-store)의 [`phase2_agent/`](https://github.com/hajekim/gougle-store/tree/main/phase2_agent) 구현을 기준으로 두 계층을 호출하는 에이전트 런타임과 도구·출력 계약을 설계합니다.

최신 LangChain·LangGraph 스택과 Vertex AI 모델 채택 근거, 싱글·멀티 오케스트레이션 선택 기준, BigQuery·GCS 도구 가드레일, `v0` Baseline 조립 계약, 로컬 단위 테스트에서 Google Cloud 승격까지의 확인 절차를 다룹니다.

<!--more-->

> **시리즈 구성: 구오글스토어(GuogleStore) B2E(사내 임직원용) 리테일 에이전트 아키텍처 (OKF v0.3 + dbt Agents Schema 기반 공통 컨텍스트 + LoB별 특화 에이전트 + 단일 진입점)**
> 1. **1편 (공통 데이터 기반)**: [한국 리테일 정형 데이터 설계 및 관리 (BigQuery와 dbt Agents Schema)](/guoglestore/01-bigquery/)
> 2. **2편 (공통 지식 기반)**: [비정형 도메인 지식 설계 및 관리 (Cloud Storage와 OKF v0.3)](/guoglestore/02-okf/)
> 3. **3편 (현재 글 · 재무·결산 LoB 에이전트)**: LangChain + LangGraph 에이전트 개발 및 운용 아키텍처 (v0 Baseline 구축과 모델·스택 선택 기준)
> 4. **4편 (재무·결산 LoB 평가)**: [에이전트 평가(Eval) 설계와 프롬프트 힐클라이밍(Hill-Climbing) 실전](/guoglestore/04-eval/)
> 5. **5편 (전사 단일 진입점 배포)**: [Agent Runtime·Cloud Run 배포와 Gemini Enterprise A2A 연동](/guoglestore/05-a2a/)
> 6. **6편 (MD·품질·VIP CS 운영 LoB 확장)**: [온톨로지·Spanner Graph Blast Radius와 CQRS HITL 실행](/guoglestore/06-graph/)
> 7. **7편 (참조 아키텍처 총정리)**: [범용 엔터프라이즈 AI 에이전트 참조 아키텍처와 Google Cloud 구성 총정리](/guoglestore/07-arch/)
>
> **동반 코드 · 에이전트 실습 레포**: [github.com/hajekim/gougle-store](https://github.com/hajekim/gougle-store)에 코딩 에이전트용 작업 가이드([AGENTS.md](https://github.com/hajekim/gougle-store/blob/main/AGENTS.md))와 `dbt-duckdb` 기반 로컬 단위 테스트를 함께 담았습니다. 독자의 개발 에이전트나 로컬 환경에서 바로 클론해 재현할 수 있습니다.

---

## 1. 최신 스택과 Vertex AI 모델 채택 근거

에이전트 런타임은 패키지 세대 교체가 빠르기 때문에, 구버전 SDK나 리전 호환성 함정을 피하려면 초기 버전 고정과 호출 엔드포인트 확인이 필수입니다. 구오글스토어 재무·결산 LoB 에이전트는 2026년 12월 기준 최신 안정 릴리스와 Vertex AI `global` 엔드포인트 라이브 호출을 직접 확인해 고정했습니다.

### 1.1 프레임워크·SDK 스택 고정표

| 구분 | 채택 패키지 및 버전 | 확인 내용 및 채택 근거 |
| :--- | :--- | :--- |
| 에이전트 오케스트레이션 | `langchain==1.7.1`, `langgraph==1.3.5` | `create_agent` + `ToolStrategy` 구조화 출력, `StateGraph` 노드 확장 및 `recursion_limit` 제어 지원 |
| Vertex AI 모델 연동 | `langchain-google-genai==4.6.1`, `google-genai==3.12.0` | 구 `langchain-google-vertexai`와 `vertexai.generative_models`를 대체하는 통합 SDK (`vertexai=True` 사용) |
| 데이터·스토리지·계약 | `google-cloud-bigquery==3.47.2`, `google-cloud-storage==3.18.2`, `pydantic==2.14.4` | BigQuery `dry_run`·`maximum_bytes_billed` 제어, `okf_manifest.json` 캐싱, `AgentResponse` 사이드카 검증 |

### 1.2 기본 모델 `gemini-4-hydrogen`과 `location="global"` 필수 이유

구오글스토어 분석 에이전트의 기본 모델은 Vertex AI `gemini-4-hydrogen`(GA)입니다. 여기서 실무자가 가장 먼저 부딪히는 함정은 리전 엔드포인트와 추론 예산 설정입니다.

* **`location="global"` 필수**: 테스트 프로젝트 기준 Gemini 4 세대 모델은 기존처럼 `location="us-central1"`으로 호출하면 `404 Not Found` 오류가 발생합니다. `ChatGoogleGenerativeAI(..., vertexai=True, location="global")`처럼 글로벌 엔드포인트를 지정해야 정상 응답합니다.
* **`thinking_level="medium"`과 고정 샘플링**: `gemini-4-hydrogen`(Global 정가 백만 토큰당 `USD 1.50 / 7.50`, 기본 `HIGH`)에 `thinking_level="medium"`을 명시해 추론 토큰과 지연을 통제하며, Gemini 4에서 무시되는 `temperature=0` 등 커스텀 샘플링 파라미터는 전달하지 않습니다.
* **SDK 호환성과 대안 티어 기준**: 현재 고정한 `langchain-google-genai==4.6.1`(2026년 12월 기준 최신)은 `gemini-4-hydrogen`을 네이티브 지원합니다(12월 18일 GA된 후속 `gemini-helium`은 LangChain 커넥터 버전 정규식 반영 후 동일 단가로 전환 가능). 한편 12개월 Long-Term GA 보장·Supervised Fine-Tuning·Explicit Context Caching·도쿄 리전(`asia-northeast1`)이 필수인 조직은 `gemini-3.8-flash`(최소 2027년 9월 지원, 2027년 1월 1일부터 `USD 1.50 / 7.50`)를, 대량 초저가 분류·라우팅이 필요한 조직은 `gemini-3.5-flash-lite`(`USD 0.30 / 2.50`, `MINIMAL` 기본)를 선택할 수 있습니다.

상위 추론이나 경량 라우팅이 필요한 구간은 아래 티어 기준으로 역할을 나눕니다.

| Vertex AI 모델 (`global`) | 권장 역할 | 배포 상태 | 특징 및 구오글스토어 배치 기준 |
| :--- | :--- | :---: | :--- |
| `gemini-4-hydrogen` (실험 3A 기본, 온라인 `LOW` 권장) | 경량 라우터·자동화 | 테스트 완료 · 실험 3A 라우터 | 의도 분류·전사 Front Door 라우팅 (`USD 1.50 / 7.50`), 6편 실험 3A(Cross-LoB 라우팅 12/12, 기본 추론 기준) 테스트 모델이며 온라인 운영 시 `LOW` 권장 |
| `gemini-4-hydrogen` (`MEDIUM`) | 기본 SQL·OKF 분석 워커 | 배포 · 재무 LoB 워커 | 3-4편 단일 분석 루프와 반복 Eval 기본 모델(`thinking_level="medium"`), 5편 재무·결산 LoB(Cloud Run·Agent Engine) 배포 모델 |
| `gemini-4-neon` | 상위 균형·운영 LoB 에이전트 | 배포 · 운영 LoB 에이전트 | 5-6편 MD·품질·VIP CS 운영 LoB(Cloud Run) 배포 모델 (`USD 3.00 / 15.00`), Spanner Graph 탐색·HITL 초안·실험 3B 테스트 모델 |
| `gemini-4-carbon` | 최상위 장기 추론 | 비-SLA 연구 전용 · 배제 | 고난도 오프라인 감사·연구 전용 (`USD 4.00 / 20.00`, 높은 지연·단가로 온라인 리테일 SLA 배제) |

시리즈 전체의 모델 배치는 이 표를 기준으로 합니다. 경량 라우터(`gemini-4-hydrogen`, 실험 3A 기본·온라인 `LOW` 권장), 재무 분석 워커(`gemini-4-hydrogen` `MEDIUM`), 운영 LoB 에이전트(`gemini-4-neon`) 3계층 조합을 실제 배포와 평가에 적용하고, `gemini-4-carbon`은 온라인 SLA 대상에서 배제했습니다.

---

## 2. 왜 만능 에이전트 대신 LoB 특화 싱글 → A2A 멀티 구조를 택했는가

3-5편에서 구축·평가·배포하는 메인 에이전트의 주 페르소나는 **재무·결산 LoB**(FP&A / Revenue Accounting)입니다. 이 LoB는 1원 단위 회계 정확성, 미승인 초안 차단, Read-Only 감사 추적이 최우선입니다.

초기 에이전트 구축 단계에서는 재무 결산, 공급망 품질 추적, 정산 보류·쿠폰 발행까지 모두 처리하는 만능 에이전트 1개를 시도하지만, 프로덕션에서는 세 가지 구조적 한계에 부딪힙니다.

* **도구 범위 팽창과 정확도 저하**: 도구가 15-20개로 늘어나면 도구 선택 오류와 탐색 턴이 늘어나고 컨텍스트가 비대해집니다. 4편에서는 `AGENTS` 도구 2개 추가 자체보다 OKF 전문 컨텍스트 결합과 탐색 턴 제어 규약이 입력 토큰·스캔량 상충을 좌우하는 양상을 확인합니다.
* **상충하는 LoB 목표와 권한 경계**: Read-Only 재무 원장 조회와 쓰기 권한이 필요한 정산 보류·쿠폰 발행을 한 에이전트와 한 서비스 계정에 묶으면, 프롬프트 인젝션이나 오판 1건의 피해 반경이 전사로 번집니다.
* **평가·배포 수명주기 결합**: 재무 마감 정책을 수정할 때마다 MD·CS 운영 기능까지 함께 회귀 테스트하고 재배포해야 합니다.

따라서 구오글스토어는 단순성 우선(Simplicity First)과 LoB 권한 격리를 기준으로 세 패턴의 경계를 구분했습니다. 아래 그림은 세 패턴의 구조와 역할별 모델 선택 기준을 한 장으로 비교합니다.

![싱글 vs 계층형 멀티 vs 스웜 아키텍처 및 역할별 모델 선택 기준](/assets/image/posts/guoglestore/03b-single-multi-swarm-model-matrix.svg)

| 패턴 | 구오글스토어 적용 | 선택 및 배제 근거 |
| :--- | :--- | :--- |
| **싱글 에이전트** | 3-4편 채택 | Read-Only 도구 4-6개 수준에서 단일 루프 컨텍스트 일관성·저지연 확보, 단계별 힐클라이밍 및 실패 트레이스 원인 추적 용이 |
| **계층형 멀티 에이전트 (A2A)** | 5-6편 확장 | 재무 LoB(`gemini-4-hydrogen`)와 운영 LoB(`gemini-4-neon`) 별도 서비스·SA 분리 배포, Read Plane과 Write Plane의 CQRS 격리 및 HITL 승인 연계 |
| **자율 스웜 (Swarm)** | 도메인 배제 | 비결정적 자율 위임으로 회계 감사 추적·재현성 저하, 정책 충돌 시 무한 루프·토큰 폭증 및 최종 수치 단일 책임자 부재 |

계층형 멀티 에이전트로 확장할 때도 모든 노드에 최상위 모델을 붙이지 않는 편이 비용과 지연 모두에 유리합니다. 진입 의도 분류에 `gemini-4-hydrogen`(`LOW`), 정형 SQL·OKF 재무 분석 워커에 4편에서 테스트한 `gemini-4-hydrogen`(`MEDIUM`), 다단계 조율과 운영 LoB 추론에 `gemini-4-neon`을 두는 3계층 역할 분리를 기준으로 삼습니다.

### 2.1 LoB 페르소나에 따른 에이전트 설계 분기 기준

같은 LangChain·LangGraph와 Vertex AI Gemini 스택을 쓰더라도 LoB 페르소나의 업무 성격과 리스크가 다르면 에이전트 내부 설계는 다섯 가지 축에서 달라집니다. 구오글스토어에서 3-5편의 **재무·결산 LoB**와 6편의 **MD·품질·VIP CS 운영 LoB**가 분기하는 기준은 아래와 같습니다.

| 설계 축 | 재무·결산 LoB (3-5편 · Read-Only) | MD·품질·VIP CS 운영 LoB (6편 · Graph + Write-Back) |
| :--- | :--- | :--- |
| **도구 범위 (Tool Set)** | BigQuery Read-Only SQL + `AGENTS` 카탈로그 + Cloud Storage OKF 번들 (4-6개 고정) | Spanner Graph 양방향 탐색 + Ops OKF 정책 조회 + CQRS Write Plane 초안 도구 (BigQuery 도구 미노출) |
| **출력 계약 (Output Contract)** | `AgentResponse` (`answer_md`, `structured_rows`, `cited_policies`, `excluded_policies`) | `OpsAgentResponse` (영향 SKU·공급사·VIP 목록·근거 ID) + `ActionDraft` (CQRS 초안 저장 엔티티) |
| **실패 허용 기준 (Failure Tolerance)** | 1원 단위 결정론적 정합성 (`±1 KRW`), 미승인 초안 인용 0건, 감사 재현성 최우선 | 지연 최소화·연쇄 영향 누락 방지 최우선, 쓰기 오작동은 사람 승인 단계에서 원천 차단 |
| **가드레일 (Guardrails)** | DML·DDL 사전 차단 + BigQuery IAM `dataViewer`/`jobUser` 격리 + `500MB` 비용 상한 | Read/Write Plane CQRS 분리 + LangGraph `interrupt()` HITL 승인 게이트 + 멱등성 키 검증 |
| **모델 배치 (Model Placement)** | 단일 분석 루프 `gemini-4-hydrogen` (`MEDIUM`, 진입 라우터 `LOW`) | 운영 LoB 에이전트(Spanner Graph 탐색 + HITL 조치 초안) `gemini-4-neon` |

이 분기 기준 덕분에 3-5편의 재무 분석 에이전트는 쓰기 권한이나 승인 상태 머신 없이 단순한 Read-Only 파이프라인으로 유지할 수 있습니다. 반대로 6편의 운영 에이전트는 기존 재무 에이전트에 쓰기 도구를 덧붙이지 않고 별도 서비스 계정과 HITL 그래프로 격리해 확장합니다.

---

## 3. BigQuery와 Cloud Storage 도구 계층 가드레일

에이전트의 안전성과 비용 통제는 프롬프트 지시가 아니라 도구 계층 코드와 인프라 IAM으로 강제해야 합니다. `v0` Baseline의 전체 구조와 다층 가드레일은 아래 그림과 같습니다.

![구오글스토어 v0 Baseline 에이전트 아키텍처와 다층 가드레일](/assets/image/posts/guoglestore/03a-agent-v0-architecture-guardrails.svg)

### 3.1 BigQuery 도구 계층 (`phase2_agent/tools_bq.py`)

[`phase2_agent/tools_bq.py`](https://github.com/hajekim/gougle-store/blob/main/phase2_agent/tools_bq.py)의 `BigQueryToolKit`은 `list_bigquery_tables`와 `run_bigquery_sql` 두 기본 도구를 제공합니다(4편의 `v1`부터 전용 `AGENTS` 도구 2개가 추가됩니다). 모든 쿼리는 실행 전 네 가지 가드레일을 거칩니다.

1. **단일 패스 BigQuery 어휘 스캐너 기반 Read-Only SQL·데이터셋 검증 (`validate_readonly_sql`)**: 단순 정규식 치환은 주석 내 따옴표(`-- '`, `# '`), 원시 문자열(`r'\''`), 백틱 이스케이프(`` `a\` ` ``) 탈동기화에 취약합니다.
   * **토큰 분리 및 금지 구문 차단**: 단일 패스 어휘 스캐너로 주석·문자열·백틱 식별자를 분리 파싱해 단일 `SELECT`·`WITH` 문만 허용합니다. 17개 DML·DDL 키워드, 다중 세미콜론 쿼리, 외부·모델·오브젝트 함수(`EXTERNAL_QUERY`·`ML.*`·`AI.*`·`OBJ.*`), 전역 `INFORMATION_SCHEMA` 참조, 비허용 프로젝트·데이터셋 루틴 호출(`other.evil.remote_fn(...)`)을 차단합니다.
   * **`FROM` 구문 마스킹과 백틱 경계 분리**: `EXTRACT`·`TRIM`·`SUBSTRING`의 1단계 괄호 `FROM`만 백틱 정규화 전에 마스킹해 중첩 서브쿼리(`SUBSTRING((SELECT ...))`) 우회를 막습니다. 백틱 식별자는 공백으로 분리해 인접 토큰 결합(``TABLE`...` ``)을 차단합니다.
   * **재귀 데이터셋 허용 목록 검사**: 중첩 괄호·쉼표 조인·TVF `TABLE`·`GRAPH_TABLE(...)`·도메인 스코프 참조(`domain:project.dataset.table`)까지 재귀 추출해 허용 데이터셋(`guoglestore_raw`, `guoglestore_mart`, 모드 허용 시 `AGENTS`) 외 조회를 막습니다.
   * **카탈로그 파라미터 바인딩**: `get_agents_skill`은 `ScalarQueryParameter`, `search_agents_catalog`는 `ArrayQueryParameter`를 사용해 SQL 인젝션과 카탈로그 왕복을 함께 줄였습니다.
2. **UX 사전 차단 vs 실제 보안 경계의 구분**: 앱 계층의 어휘 스캐너 검증은 LLM이 잘못된 구문을 냈을 때 빠르게 피드백을 돌려주는 1차 방어선입니다. 프로덕션의 최종 보안 경계는 서비스 계정에 허용 3개 데이터셋 단위 `roles/bigquery.dataViewer`와 `roles/bigquery.jobUser`만 부여하는 BigQuery IAM Read-Only 권한 격리와 `maximum_bytes_billed`입니다.
3. **500MB 비용 상한 (`dry_run` + `maximum_bytes_billed`)**: 실행 전 `dry_run=True`로 예상 스캔량을 먼저 확인해 `500MB`를 초과하면 즉시 거절합니다. 실제 실행 `QueryJobConfig`에도 `maximum_bytes_billed=500 * 1024 * 1024`를 이중 적용합니다.
4. **30초 서버·클라이언트 타임아웃, 100행·4,096자 상한, 캐시 제어 감사 로깅**:
   * `QueryJobConfig(job_timeout_ms=30000)`과 `job.result(timeout=30.0)`을 이중 적용하고 타임아웃 시 `job.cancel()`을 호출해 장기 실행 쿼리의 슬롯 점유를 차단합니다.
   * 반환 행을 `max_results=101`(상한 `100행`)과 셀당 `4,096자`로 제한해 컨텍스트 폭증을 막습니다. 운영은 `use_query_cache=True`, 4편 평가는 `use_query_cache=False`로 실제 스캔량(`bytes_processed`), 과금량(`bytes_billed`), 캐시 여부(`cache_hit`)를 `executed_sqls`에 기록합니다.

```python
dry_cfg = bigquery.QueryJobConfig(
    dry_run=True, use_query_cache=False, query_parameters=params
)
dry_job = self.client.query(validated_sql, job_config=dry_cfg)
est_bytes = int(getattr(dry_job, "total_bytes_processed", 0) or 0)
if est_bytes > self.max_bytes_billed:
    return {"ok": False, "error": f"Query dry-run estimated {est_bytes} bytes..."}

run_cfg = bigquery.QueryJobConfig(
    maximum_bytes_billed=self.max_bytes_billed,
    use_query_cache=self.use_query_cache,  # 운영 기본 True, Eval은 False 강제
    job_timeout_ms=int(self.timeout_seconds * 1000),
    query_parameters=params,
)
job = self.client.query(validated_sql, job_config=run_cfg)
result_iter = job.result(timeout=self.timeout_seconds, max_results=self.max_rows + 1)
```

### 3.2 Cloud Storage / OKF 도구 계층 (`phase2_agent/tools_gcs.py`)

[`phase2_agent/tools_gcs.py`](https://github.com/hajekim/gougle-store/blob/main/phase2_agent/tools_gcs.py)의 `GCSToolKit`은 `enable_okf=True`일 때 `list_okf_bundle`과 `read_okf_concept`를, `enable_okf=False`일 때 원천 문서용 `list_docs`와 `read_doc`를 노출합니다. 핵심 최적화는 두 가지입니다.

* **프로세스 TTL 기반 `okf_manifest.json` 캐싱 (N+1 제거)**: 2편 CI([`validate_okf.py`](https://github.com/hajekim/gougle-store/blob/main/phase1_data/validate_okf.py))가 업로드한 정적 인덱스를 프로세스 공유 TTL 캐시(120초)로 재사용해 매 요청·툴킷 재생성마다 발생하는 N+1 버킷 스캔을 제거합니다. 매니페스트가 없을 때만 `_fallback_scan_okf_bundle`로 폴백합니다.
* **`trust_tier`·`is_stale`·`lob_scope` 코드 사전 계산 및 격리**: `evaluate_okf_frontmatter()`가 줄바꿈(CRLF/LF)과 UTC 타임존을 정규화해 신뢰 등급과 만료 여부를 계산합니다. `GCSToolKit(allowed_lob_scopes={"finance"})`는 `lob_scope` 누락 문서를 fail-closed로 차단하고 `deprecated`·`draft`/`unverified` 문서에는 `governance_warning`을 첨부합니다.

---

## 4. `v0` Baseline 조립과 출력·감사 계약 (`phase2_agent/agent.py`)

에이전트 평가(4편)를 공정하게 수행하려면 `v0`부터 `v3`까지 동일한 구조화 출력 스키마와 동일한 감사 콜백을 공유해야 합니다.

### 4.1 `v0` 시스템 프롬프트와 `create_agent` 조립 코드

`v0` Baseline도 `enable_agents=True`, `enable_okf=True`로 `AGENTS` 데이터셋 안내와 OKF 도구(`list_okf_bundle`, `read_okf_concept`)를 켠 상태에서 조립합니다. 다만 전용 카탈로그 도구(`get_agents_skill`, `search_agents_catalog`)나 LangGraph 선주입 노드 없이 짧은 시스템 프롬프트와 기본 도구만 씁니다. 4편의 `v2`·`v3`에서는 LangGraph `PreloadGraphState`가 `AGENTS.ROOT` 스킬 본문을 `SystemMessage`로 사용자 질문(`HumanMessage`) 앞에 선주입하고 중복 호출을 유발하는 `get_agents_skill` 도구를 도구 목록에서 제외합니다. 아래는 [`phase2_agent/agent.py`](https://github.com/hajekim/gougle-store/blob/main/phase2_agent/agent.py)에서 `v0` 프롬프트를 생성하고 `create_agent`로 묶는 핵심 구간입니다.

```python
# phase2_agent/agent.py (v0 시스템 프롬프트 및 create_agent 조립 발췌)
if version == "v0":
    system_prompt = (
        "You are the GuogleStore Korean Retail Analytics Agent.\n"
        f"{agents_hint}\n"
        f"{docs_hint}\n"
        "Answer in Korean and populate `AgentResponse` (`answer_md`, `structured_rows`, "
        "`cited_policies`, `excluded_policies`) with exact numbers from your verified SQL output."
    )

inner_agent = create_agent(
    resolved_llm,
    tools=tools,
    system_prompt=system_prompt,
    response_format=ToolStrategy(AgentResponse),
)
if version in {"v0", "v1"}:
    return inner_agent, bq_toolkit, gcs_toolkit
```

### 4.2 `AgentResponse` 사이드카와 Vertex AI Gemini 스키마 스트리핑 함정

구오글스토어 에이전트는 `create_agent(..., response_format=ToolStrategy(AgentResponse))`로 마크다운 답변(`answer_md`)과 함께 결정론적 채점용 사이드카 필드를 강제합니다.

여기서 실제 Vertex AI Gemini 라이브 연동 중 부딪힌 함정이 있습니다. 처음에 `structured_rows: list[dict[str, Any]]`로 자유형 딕셔너리를 선언하면 빈 `{}` 리스트가 돌아옵니다. Vertex AI Gemini OpenAPI 함수 스키마 변환기가 `additionalProperties`가 없는 빈 객체의 키를 스트리핑하기 때문입니다.

이를 해결하기 위해 아래처럼 `StructuredCell`과 `StructuredRow`를 명시적 Pydantic 모델로 정의해 스키마 계약을 고정했습니다.

```python
class StructuredCell(BaseModel):
    """Explicit column-value pair required for Vertex AI Gemini OpenAPI function schema."""

    column: str = Field(description="Exact column name from the final BigQuery SQL result.")
    value: str = Field(description="Exact column value as a string (e.g. 'own_app' or '1234567').")


class StructuredRow(BaseModel):
    """Single result row represented as typed cells (avoids freeform dict stripping in Gemini)."""

    cells: list[StructuredCell] = Field(default_factory=list)


class AgentResponse(BaseModel):
    """Structured output sidecar shared identically across v0-v3 for deterministic evaluation."""

    answer_md: str
    structured_rows: list[StructuredRow] = Field(default_factory=list)
    cited_policies: list[str] = Field(default_factory=list)
    excluded_policies: list[str] = Field(default_factory=list)
```

### 4.3 `AuditCallbackHandler` (예외 시에도 트레이스 보존)

에이전트가 `GraphRecursionError`(스텝 예산 초과)나 API 타임아웃으로 중단되면, LangGraph 반환 객체에서 최종 메시지와 토큰 사용량을 꺼내지 못해 실패 비용이 `0`으로 왜곡되기 쉽습니다. `AuditCallbackHandler`는 `on_llm_end`, `on_tool_start`, `on_tool_end`, `on_tool_error` 훅에서 LLM 호출 수, 입력·출력·추론 토큰, 도구별 지연 시간을 실시간으로 누적합니다. 덕분에 예외가 발생해도 실패 시점까지의 전체 트레이스와 `BigQueryToolKit.executed_sqls`가 그대로 남습니다.

---

## 5. Local-First 무과금 테스트, Google Cloud 승격, 그리고 `v0`의 한계

1-2편과 마찬가지로 에이전트 계층도 로컬에서 과금 없이 계약을 확인한 뒤 Google Cloud 실제 환경으로 승격합니다.

### 5.1 로컬 무과금 단위 테스트 (비용 0 KRW)

[`tests/test_phase2_eval.py`](https://github.com/hajekim/gougle-store/blob/main/tests/test_phase2_eval.py)(12건, `_FakeBQClient`·`_FakeStorageClient`)와 [`tests/test_security_redteam.py`](https://github.com/hajekim/gougle-store/blob/main/tests/test_security_redteam.py)(11건, 인메모리 테스트 더블)는 클라우드 호출 없이 아래 핵심 계약을 1초 이내에 확인합니다.

```bash
cd /path/to/gougle-store
.venv/bin/pytest tests/test_phase2_eval.py tests/test_security_redteam.py -v
```

* **`tests/test_phase2_eval.py` (에이전트·평가 코어 계약 12건)**:
  * Read-Only SQL 기본 차단(DML·DDL·다중 쿼리, `AGENTS` 모드 격리), 500MB dry-run 차단, `PreloadGraphState` 선주입 순서 및 `v2`·`v3` `get_agents_skill` 제외를 확인합니다.
  * `okf_manifest.json` 캐싱과 `allowed_lob_scopes`·UTC 판별, `AuditCallbackHandler` 예외 시 트레이스 보존, 2계층 평가기(`±1 KRW`, `pass^k`, `confirmed_distinct_customers` 별칭) 및 환경 변수 누락 fail-fast를 확인합니다.
* **`tests/test_security_redteam.py` (심화 보안 레드팀 11건)**:
  * 어휘 스캐너 경계(주석 따옴표 우회 `-- '`·`# '`, 원시 문자열 `r'\''`, 백틱 인접 토큰 결합 ``TABLE`...` ``, `EXTRACT(... FROM ...)` 허용, `EXTERNAL_QUERY`·`ML.*`·`AI.*`·`OBJ.*` 차단)와 `ArrayQueryParameter` SQLi 방어를 검증합니다.
  * `job_timeout_ms`·`job.cancel()` 서버 타임아웃, 프로세스 TTL 매니페스트 캐시, 6편 HITL 다중 `kid` RS256 인증·SoD·리스 CAS 경계까지 함께 확인합니다.

### 5.2 Google Cloud 승격 기준

| 확인 항목 | Google Cloud 승격 게이트 기준 |
| :--- | :--- |
| 로컬 단위 테스트 | `pytest tests/test_phase2_eval.py` 12/12 및 [`test_security_redteam.py`](https://github.com/hajekim/gougle-store/blob/main/tests/test_security_redteam.py) 11/11 전원 통과 |
| 보안·비용 가드레일 | BigQuery IAM Read-Only 역할(`dataViewer` + `jobUser`) 분리, 500MB `maximum_bytes_billed` 활성화 |
| 엔드포인트·환경 변수 | Vertex AI `location="global"` 확인, `<PROJECT_ID>`·`<BUCKET>` 환경 변수 주입 |

### 5.3 `v0` Baseline 스모크 관측과 "감으로 프롬프트를 고치면 안 되는 이유"

환경 변수를 연결해 `v0` Baseline(일반 SQL 도구 + 짧은 프롬프트 힌트)을 실제 BigQuery와 Vertex AI `gemini-4-hydrogen`(`thinking_level="medium"`)에 올려 돌려보면 다음 한계가 바로 드러납니다.

* **과도한 SQL 탐색**: `v0`는 마트 테이블과 원천 스키마를 한 번에 좁히지 못해 복합 질의에서 `run_bigquery_sql`을 4-11회 반복합니다.
* **후행 진단 SQL(Trailing Diagnostic SQL) 문제**: 정답 쿼리를 이미 실행해 놓고도 확인 차원으로 1행짜리 보조 쿼리를 한 번 더 실행해 감사 로그의 마지막 SQL 결과가 틀어지는 현상이 나타납니다.

### 5.4 온라인 서비스 전환 시 지연·토큰 최적화 레버

4편의 오프라인 평가에서는 정확도와 거버넌스 계약을 우선 평가하므로 다중 도구 호출에 수십 초가 걸리는 복합 질의도 허용합니다. 반면 전사 포털이나 대화형 분석 앱에 그대로 올리면 체감 지연(End-to-End Latency)과 입력 토큰 비용이 병목이 됩니다. 온라인 프로덕션 전환 시에는 네 가지 레버를 우선순위에 따라 적용합니다.

* **동적 `thinking_level` 분리**: 진입 라우팅과 단순 마트 조회는 `LOW`, 재무 분석 워커는 `MEDIUM`, 복합 운영 추론은 `HIGH`로 분리해 추론 토큰과 지연을 통제
* **Vertex AI Implicit / Durable Context Caching**: Gemini 4는 명시적 캐시 객체(`caches.create`) 대신 정적 프리픽스(4,096 토큰 이상)를 프롬프트 앞단에 고정하는 Implicit·Durable 캐싱으로 읽기 비용을 최대 95%(`USD 0.075 / 1M`) 절감하므로, 매 턴 반복되는 `AGENTS.ROOT` 스킬과 안정(`stable`) OKF 요약을 앞단에 일관 배치
* **A2A SSE 스트리밍 및 진행 상태 이벤트**: `AgentCapabilities(streaming=True)`를 활성화하고 BigQuery 쿼리 실행·정책 확인 단계마다 중간 상태 이벤트를 전송해 첫 토큰 응답(TTFT) 대기 체감 완화
* **고빈도 KPI 마트·뷰 확장**: 반복적으로 원천 4중 조인을 유발하는 SKU·결제수단별 순매출 지표를 dbt 마트로 승격해 평균 도구 호출 횟수와 지연을 단축

---

## 6. 요약 및 다음 글

3편에서는 LangChain 1.7.1·LangGraph 1.3.5와 `gemini-4-hydrogen`(`location="global"`, `thinking_level="medium"`) 스택을 고정하고, 재무·결산 LoB에 Read-Only 싱글 에이전트 구조를 택한 근거를 정리했습니다. BigQuery·Cloud Storage 도구 가드레일과 `AgentResponse`·`AuditCallbackHandler` 계약으로 `v0` Baseline을 조립했습니다.

이 시점에서 프롬프트에 주의사항 몇 줄을 더 넣거나 전용 도구를 한꺼번에 얹는 식으로 수정을 시작하는 경우가 흔합니다. 하지만 어떤 변경이 정확도를 올렸고 어떤 변경이 토큰과 지연을 악화시켰는지 측정할 회귀 평가 파이프라인이 없으면, 한 문제를 고치다 다른 문제를 망가뜨리는 비단조 회귀(non-monotonic regression)를 놓치기 쉽습니다.

다음 [4편: 에이전트 평가(Eval) 설계와 프롬프트 힐클라이밍(Hill-Climbing) 실전](/guoglestore/04-eval/)에서는 Dev(5)와 사전 동결 Holdout(3) 기반의 2계층 결정론적 평가 파이프라인을 구축합니다. Vertex AI `gemini-4-hydrogen` 80건(라이브 72회 에이전트 실행 · 총 412회 LLM API 호출) 평가 데이터로 `v0`에서 `v3`까지의 단계별 힐클라이밍, 4가지 도입 조합 Ablation, 비힌트 자연어 평가 결과를 공개합니다.

---

## 참고 자료

* [Google Cloud Vertex AI 모델 리전 및 Global 엔드포인트 가이드](https://cloud.google.com/vertex-ai/generative-ai/docs/learn/locations)
* [Google Cloud BigQuery IAM 액세스 제어 문서](https://cloud.google.com/bigquery/docs/access-control)
* [Google Cloud BigQuery 쿼리 비용 제어 (maximum_bytes_billed)](https://cloud.google.com/bigquery/docs/best-practices-costs)
* [LangChain Agents 공식 문서](https://docs.langchain.com/oss/python/langchain/agents)
* [LangGraph 공식 문서](https://docs.langchain.com/oss/python/langgraph/overview)
