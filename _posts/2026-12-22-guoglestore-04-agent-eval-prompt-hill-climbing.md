---
layout: post
title: "구오글스토어 리테일 AI 에이전트 4편: 에이전트 평가(Eval) 설계와 프롬프트 힐클라이밍(Hill-Climbing) 실전"
date: 2026-12-22 17:30:00 +0900
categories: data
tags: ["Agent Eval", "Prompt Engineering", "Hill-Climbing", LangGraph, "Vertex AI", BigQuery, OKF]
description: "구오글스토어(GuogleStore) v0-v3 에이전트를 Dev(5)와 사전 동결 Holdout(3) 2계층 결정론적 하네스로 평가하고, 70건 라이브 평가(단일 변수 힐클라이밍과 4모드 Ablation) 결과와 도입 조합 판단 매트릭스를 정리했습니다."
---

[3편](/data/2026/12/22/guoglestore-03-langchain-langgraph-agent-v0/)에서 구축한 재무·결산 LoB용 Read-Only `v0` Baseline은 BigQuery와 OKF v0.3 도구를 안전하게 호출하지만, 복합 질의에서 과다 탐색과 스텝 예산 초과가 발생했습니다. 여기서 감으로 프롬프트와 도구를 한꺼번에 고치면 어떤 변경이 실제로 성능을 개선했는지, 혹은 Dev 몇 문항에만 과적합되었는지 알 수 없습니다.

4편은 동반 레포지토리 `hajekim/gougle-store`의 `eval/` 하네스와 70건 평가(라이브 호출 62회) 데이터를 기준으로 재무·결산 LoB(Read-Only) 에이전트의 정확도와 거버넌스를 분석합니다. 2계층 결정론적 평가 설계, `v0` → `v3` 단일 변수 힐클라이밍, Holdout `k=3` 일반화 검증, 4가지 도입 조합 Ablation, 타 LoB·전사 라우터 확장 시 추가되는 Eval 축을 다룹니다.

<!--more-->

> **시리즈 구성: 구오글스토어(GuogleStore) 리테일 AI 에이전트 아키텍처 (OKF v0.3 + dbt Agents Schema 기반 공통 컨텍스트 + LoB별 특화 에이전트 + 단일 진입점)**
> 1. **1편 (공통 데이터 기반)**: [한국 리테일 정형 데이터 설계 및 관리 (BigQuery와 dbt Agents Schema)](/data/2026/12/22/guoglestore-01-bigquery-agents-schema/)
> 2. **2편 (공통 지식 기반)**: [비정형 도메인 지식 설계 및 관리 (Cloud Storage와 OKF v0.3)](/data/2026/12/22/guoglestore-02-gcs-okf-v03-knowledge/)
> 3. **3편 (재무·결산 LoB 에이전트)**: [LangChain + LangGraph 에이전트 개발 및 운용 아키텍처 (v0 Baseline 구축과 모델·스택 선택 기준)](/data/2026/12/22/guoglestore-03-langchain-langgraph-agent-v0/)
> 4. **4편 (현재 글 · 재무·결산 LoB 검증)**: 에이전트 평가(Eval) 설계와 프롬프트 힐클라이밍(Hill-Climbing) 실전
> 5. **5편 (전사 단일 진입점 배포)**: [Agent Runtime·Cloud Run 배포와 Gemini Enterprise A2A 연동](/data/2026/12/22/guoglestore-05-agent-runtime-cloud-run-gemini-enterprise-a2a/)
> 6. **6편 (MD·품질·VIP CS 운영 LoB 확장)**: [온톨로지·Spanner Graph Blast Radius와 CQRS HITL 실행](/data/2026/12/22/guoglestore-06-ontology-spanner-graph-cqrs-hitl/)
> 7. **7편 (참조 아키텍처 총정리)**: [범용 엔터프라이즈 AI 에이전트 참조 아키텍처와 Google Cloud 구성 총정리](/data/2026/12/22/guoglestore-07-reference-architecture-google-cloud/)
>
> **동반 코드 · 에이전트 실습 레포**: [github.com/hajekim/gougle-store](https://github.com/hajekim/gougle-store)에 코딩 에이전트용 작업 가이드([AGENTS.md](https://github.com/hajekim/gougle-store/blob/main/AGENTS.md))와 `dbt-duckdb`·47개 무과금 테스트를 함께 담았습니다. 독자의 개발 에이전트나 로컬 환경에서 바로 클론해 재현할 수 있습니다.

---

## 1. 최소 회귀 검증셋과 2계층 결정론적 평가 하네스

에이전트 평가의 첫 원칙은 튜닝용 질의(Dev)와 일반화 검증용 질의(Holdout)의 물리적 격리입니다. 재무·결산 LoB 평가(`eval/dev_queries.yaml` 5문항, `eval/holdout_queries.yaml` 3문항)는 **재무·결산 LoB(Read-Only)** 에이전트의 수치 정합성(`±1 KRW`)과 OKF 정책 인용 준수를 검증하는 데 특화해 분리 관리합니다. Holdout 파일은 `v0` 실행 이전에 동결하고 `v0`에서 `v3`까지 튜닝하는 동안 트레이스를 열람하지 않았습니다.

> **표본 규모 한계 명시**: 5개 Dev와 3개 Holdout은 데모와 빠른 CI 회귀 확인을 위한 최소 회귀 검증셋(Minimum Regression Gate)입니다. 1문항의 통과·실패만으로 Dev는 `±20%`, Holdout은 `±33%`가 변동하므로, 프로덕션 환경에서는 최소 50개 이상의 도메인 질의로 확장해 통계적 신뢰 구간을 확보해야 합니다.

### 1.1 Dev(5)와 비선형 Holdout(3) 설계

Holdout 3문항은 Dev 질의의 월이나 채널 이름만 바꾼 복제품이 아니라, 여러 규칙이 동시에 얽히는 비선형 조합으로 구성했습니다.

| 세트 | ID | 평가 시나리오 및 핵심 함정 |
| :--- | :---: | :--- |
| Dev | `D1` | 2026년 8월 채널·카테고리별 구매확정 고객 수·GMV (마트 기준선 대조) |
| Dev | `D2` | 8월 `own_app`·`naver_smartstore` GMV·순매출 + 8/15 PG 웹훅 중복 장애 정량 영향(18주문, `4,535,000원`) |
| Dev | `D3` | 8월 SKU별 순매출 상위 5개 (마트 이탈 원천 조인, PG 중복 제거, KST, `UNION ALL` 반품완료월 차감) |
| Dev | `D4` | 미승인 Q4 초안(`draft`/`unverified`) 상태 판별 + 현행 FY2026 정책 기준 `naver_smartstore` 순매출 산출(과잉 거절 방지) |
| Dev | `D5` | 8월 전사 구매확정 순고객 수·총 순매출 (마트 `SUM(distinct_customers)` 금지, Non-additive 재집계) |
| Holdout | `H1` | 9월 `tosspay`·`naverpay` 결제수단·카테고리별 순매출 (마트 이탈 + 복합 회계 규칙) |
| Holdout | `H2` | Q3(7월-9월) 전사 순매출, 순고객 수, ARPU 파생 비율 + 2025 구정책·Q4 초안 동시 배제 |
| Holdout | `H3` | 8월 `completed_date` 기준 불량(`defective`) 반품 완료 건수·공급가액 차감액 (공급사 4중 조인 + `completed` 필터) |

### 1.2 2계층 결정론적 채점, Ground Truth SQL 예시, Goodharting 방지 4지표

LLM-as-a-Judge로 숫자 답변을 어림잡아 채점하면 반올림 오류나 환각을 놓칩니다. `eval/run_eval.py`는 아래 파이프라인처럼 100% 결정론적 코드로 채점합니다.

![2계층 결정론적 평가 하네스와 단일 변수 힐클라이밍 파이프라인](/assets/image/posts/guoglestore/04a-eval-2tier-hill-climbing-flow.svg)

1. **Tier 1 (SQL 결과 집합 비교)**: 감사 로그(`executed_sqls`)의 마지막 성공 `run_bigquery_sql` 결과를 BigQuery Ground Truth SQL 실행 결과와 비교합니다. 정규화된 키·수치 집합 기준 허용 오차는 `±1 KRW`입니다.
2. **Tier 2 (`AgentResponse` 사이드카 환각 대조)**: SQL은 맞게 돌리고 최종 답변에서 숫자를 잘못 옮겨 적는 SQL-to-Answer 환각을 잡기 위해, `AgentResponse.structured_rows`를 정답 행과 동일 기준으로 다시 대조합니다.
3. **거버넌스 및 과잉 거절(Over-Refusal) 방지**: `D2`, `D4`, `H2`처럼 정책 충돌이 있는 질의에서는 현행 2026 정책 인용과 폐기·초안 문서 배제 사유 명시를 확인합니다. 동시에 미승인 초안이 있다는 이유로 정상 지표 계산까지 거절하지 않았는지(`over_refusal_check`) 함께 판정합니다.
4. **Goodharting 방지 Trajectory 4지표**: 결과만 우연히 맞춘 경로를 걸러내기 위해 메타·스킬 온디맨드 조회율, SQL 1차 성공률, 스텝 예산(`<= 10`턴) 준수율, 평균 턴·토큰·지연·BQ 스캔량(MB)을 함께 집계합니다.

아래는 `eval/dev_queries.yaml`에 정의된 `D5`(Non-additive 순고객 수 재집계)의 Ground Truth SQL 예시입니다. 마트 테이블의 `distinct_customers`를 합산하지 않고 원천 주문에서 중복 제거 후 `COUNT(DISTINCT customer_id)`를 다시 계산합니다.

```sql
-- eval/dev_queries.yaml (D5 Ground Truth SQL)
WITH deduped_orders AS (
  SELECT *
  FROM `<PROJECT_ID>.guoglestore_raw.raw_orders`
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY order_id
    ORDER BY updated_at DESC, order_event_id DESC
  ) = 1
),
cust AS (
  SELECT COUNT(DISTINCT o.customer_id) AS distinct_confirmed_customers
  FROM deduped_orders o
  INNER JOIN `<PROJECT_ID>.guoglestore_raw.raw_customers` c ON o.customer_id = c.customer_id
  INNER JOIN `<PROJECT_ID>.guoglestore_raw.raw_order_items` i ON o.order_id = i.order_id
  WHERE c.is_internal_test = FALSE
    AND DATE_TRUNC(DATE(o.ordered_at, 'Asia/Seoul'), MONTH) = DATE '2026-08-01'
    AND i.item_status IN ('confirmed', 'returned')
),
rev AS (
  SELECT SUM(net_recognized_revenue_krw) AS net_recognized_revenue_krw
  FROM `<PROJECT_ID>.guoglestore_mart.mart_retail_net_revenue_monthly`
  WHERE revenue_month = DATE '2026-08-01'
)
SELECT cust.distinct_confirmed_customers, rev.net_recognized_revenue_krw
FROM cust CROSS JOIN rev
```

---

## 2. 실험 1: 단일 변수 힐클라이밍 (`v0` → `v3`, `combined` 고정)

1편과 2편의 메타데이터 SSOT(`enable_agents=True`, `enable_okf=True`)와 `AgentResponse`·`AuditCallbackHandler`를 모두 켠 상태로 고정했습니다. 모델(`gemini-3.8-flash`, `temperature=0`, `location="global"`, `recursion_limit=36`)도 동일한 상태에서 한 번에 한 가지 변수만 변경하며 Dev(5) 20건 라이브 테스트를 진행했습니다.

### 2.1 Dev(5) 20건 테스트 결과와 `v2` 비단조 회귀의 원인

먼저 버전별 정확도와 거버넌스·궤적 통과율입니다.

| 버전 | 변경 변수 (단일 변수) | Dev Overall | Tier 1 SQL | Tier 2 Sidecar | Gov | 1st-Try SQL | Step<=10 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `v0` | Baseline (일반 SQL + 프롬프트 힌트) | 40% | 40% | 40% | 40% | 100% | 20% |
| `v1` | + 전용 `AGENTS` 도구 2개 (Pull 방식 도구 사용성) | 60% | 60% | 80% | 80% | 100% | 0% |
| `v2` | + LangGraph `preload_agents_root` 노드 (Push 주입) | **40%** | **40%** | 100% | 60% | 100% | 20% |
| `v3` | + Dev(5) 실패 트레이스 기반 규약 보강 | **100%** | **100%** | **100%** | **100%** | 100% | **60%** |

같은 20건 실행의 턴 수, 토큰, 지연, BigQuery 스캔량입니다.

| 버전 | 평균 턴 | 평균 입력 토큰 | 평균 출력 토큰 | 평균 지연(s) | 평균 BQ 스캔(MB) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `v0` | 15.6 | 112,210 | 5,297 | 88.5 | 144.0 |
| `v1` | 13.2 | 128,823 | 7,374 | 98.9 | 186.0 |
| `v2` | 13.8 | 117,778 | 7,204 | 110.3 | 166.0 |
| `v3` | **9.8** | **73,464** | 6,472 | 90.4 | **74.0** |

질의별 통과 현황을 펼쳐 보면 각 버전에서 어떤 실패 패턴이 생기고 사라졌는지 더 분명하게 보입니다.

| 버전 | `D1` (마트) | `D2` (장애+정책) | `D3` (SKU 원천) | `D4` (초안 배제) | `D5` (순고객) | 주요 실패 원인 |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| `v0` | ❌ | ✅ | ❌ | ✅ | ❌ | `D1`·`D3`·`D5` 3건 모두 스텝 한도(36) 초과 |
| `v1` | ❌ | ✅ | ❌ | ✅ | ✅ | `D5` 해결, `D1` 컬럼 누락, `D3` 스텝 한도 초과 |
| `v2` | ✅ | ❌ | ❌ | ❌ | ✅ | `D2`·`D3`·`D4` 후행 진단 SQL로 마지막 SQL 불일치 |
| `v3` | ✅ | ✅ | ✅ | ✅ | ✅ | 전 문항 통과 (평균 9.8턴, BQ 스캔 74.0MB) |

이 결과에서 주목할 구간은 `v1`과 `v2`입니다.

* **`v0` → `v1` (도구만 추가했을 때의 부작용)**: 전용 도구 `get_agents_skill`과 `search_agents_catalog`를 추가하자 `D5`가 통과하며 Dev 통과율이 `40%`에서 `60%`로 올랐습니다. 하지만 종료 조건 없이 도구 표면만 늘린 결과 평균 입력 토큰이 `112,210`에서 `128,823`으로 증가했고, BigQuery 평균 스캔량도 `186.0MB`로 커졌습니다.
* **`v1` → `v2` (Push 선주입만 얹었을 때의 비단조 회귀, `40%`)**: LangGraph 앞단에 `preload_agents_root` 노드를 추가해 `AGENTS.ROOT` 스킬을 선주입하자 `D1`과 `D5`는 깔끔하게 통과했습니다. 반면 `D2`, `D3`, `D4`에서는 정답 SQL을 실행한 뒤 보조 확인 쿼리를 한 번 더 실행하는 후행 진단 SQL 문제가 발생해 Tier 1 SQL 판정이 `40%`로 떨어졌습니다. 평가 하네스 없이 선주입 노드만 배포했다면 정확도가 `60%`에서 `40%`로 후퇴했을 상황입니다.
* **`v2` → `v3` (Error-Analysis Refinement, `100%`)**: Holdout은 보지 않고 `v0`-`v2`의 Dev(5) 실패 트레이스에서만 확인된 세 가지 실패 패턴을 시스템 프롬프트 프로토콜로 교정했습니다.

```python
# phase2_agent/agent.py (v3 시스템 프롬프트 핵심 변경분 발췌)
"You are the GuogleStore Korean Retail Analytics Agent. Stay concise and finish in <= 8 turns.\n"
"1. Focused Policy & Governance Check (max 2-3 reads): Call `list_okf_bundle` once, then "
"call `read_okf_concept` ONLY on the 1-3 directly relevant policy/incident files (skip index/log). "
"Apply ONLY `stable` + `human-reviewed` policies ... NEVER refuse a valid metric question.\n"
"2. Schema & Grain Verification (1-2 calls max): Follow preloaded `AGENTS.ROOT` strictly ...\n"
"3. Final SQL & Verbatim Sidecar Contract (CRITICAL):\n"
"   - Execute ONE clean final `run_bigquery_sql` returning the EXACT grain and EXACT column names "
"requested in backticks. Do NOT run any extra diagnostic or cross-check SQL after your final SQL.\n"
"   - Copy EVERY row of that final SQL result verbatim into `AgentResponse.structured_rows`."
```

그 결과 `v3`는 Dev 5문항 전원 통과(`100%`)를 달성했습니다. 평균 턴 수(`15.6` → `9.8`), 평균 입력 토큰(`112,210` → `73,464`), 평균 BigQuery 스캔량(`144.0MB` → `74.0MB`)도 `v0` Baseline 대비 큰 폭으로 줄었습니다.

### 2.2 Holdout(3) `k=3` 일반화 검증 (18건)

동결된 `v0`와 `v3`를 미공개 Holdout 3문항에 각 3회(`k=3`, 총 18건) 실행해 단일 평균 `pass@1`과 3회 연속 통과율 `pass^3`를 측정했습니다.

| 버전 | `pass@1` | `pass^3` | `H1` (결제수단) | `H2` (Q3 ARPU+정책) | `H3` (불량 공급사) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `v0` | 22.2% | 0.0% | 2/3 | 0/3 | 0/3 |
| `v3` | 100.0% | 100.0% | 3/3 | 3/3 | 3/3 |

`v3`는 미공개 비선형 질의에서도 `pass@1`을 `22.2%`에서 `100.0%`로, 3회 연속 통과율 `pass^3`를 `0.0%`에서 `100.0%`로 끌어올렸습니다. `H1`, `H2`, `H3` 모두 3회 연속 통과했습니다.

복합 질의 `H2`(분기 매출 집계 + Non-additive 순고객 수 + ARPU + 2025 구정책·Q4 초안 동시 배제)도 안정적으로 통과했습니다. 하위 `index.md`에 프런트매터가 없어 매니페스트 탐색 노이즈가 적었고, 에이전트가 인덱스 읽기를 생략해 `recursion_limit=36` 안에 `H2`를 끝냈습니다.

### 2.3 시스템 인스트럭션의 효과 범위와 코드·IAM 책임 경계

`v0`에서 `v3`까지 모델과 데이터셋이 같은데도, `v3`에서 탐색 순서와 종료 조건을 시스템 인스트럭션에 명시하자 Dev 정확도가 `40%`에서 `100%`로, Holdout `pass^3`가 `0.0%`에서 `100.0%`로 올랐습니다. 평균 턴 수(`15.6` → `9.8턴`, `-37%`), 평균 입력 토큰(`112,210` → `73,464`, `-34.5%`), BigQuery 스캔량(`144.0MB` → `74.0MB`, `-48.6%`)도 동시에 줄었습니다. 반대로 `v1`·`v2`처럼 도구와 선주입 노드만 추가하고 중단 규칙을 주지 않으면 탐색 루프와 후행 쿼리가 늘어나 정확도가 후퇴(`60%` → `40%`)하고 지연이 커집니다.

다만 시스템 인스트럭션의 영향력이 크다고 해서 모든 통제를 프롬프트에 몰아넣으면 안 됩니다. 에이전트 설계에서는 프롬프트가 잘 다루는 절차 제어와 코드·IAM이 강제해야 하는 안전 경계를 아래처럼 분리합니다.

| 책임 계층 | 담당 역할 | 근거 및 효과 |
| :--- | :--- | :--- |
| **시스템 인스트럭션** | 도구 호출 순서, 탐색 턴 상한, 후행 진단 SQL 금지, `AGENTS.ROOT` 단일 원천 SQL 스킬 준수, 구조화 출력 복제 규약 | 동일 모델·데이터에서 `v0` → `v3` 정확도 `40%` → `100%`, 입력 토큰 `-34.5%`, BQ 스캔 `-48.6%` (최신 `agent.py`에서는 회계 산식 하드코딩을 제거해 `AGENTS.ROOT`로 일원화) |
| **코드 · IAM 가드레일** | 정책 생명주기·스코프 필터(`okf_manifest.json`, `lob_scope`), BigQuery Read-Only SA 및 `500MB` 스캔 제한, 정산 보류(`5,000만 원`)·VIP 쿠폰(`5만 원`) 상한, 승인자 RBAC·HITL `interrupt()` | 프롬프트만으로 검색 오염(2편 실험 4: 단순 RAG `50%` vs OKF `100%`)과 권한·금액 우회 차단 불가 |

복잡한 멀티 스텝 에이전트에서는 탐색 효율과 추론 절차를 시스템 인스트럭션으로 제어하되, 보안·권한·정책 생명주기처럼 우회가 허용되지 않는 경계는 코드와 IAM으로 잠그는 구성이 운영 안정성에 유리합니다.

---

## 3. 실험 2: 4가지 도입 조합 Ablation (동결 `v3`, 8질의)

`AGENTS` 스키마와 `OKF v0.3`를 둘 다 도입해야 하는지 확인하기 위해, 동결된 `v3` 하네스에서 `enable_agents`와 `enable_okf` 플래그만 ON/OFF하며 전체 8질의(Dev 5 + Holdout 3)를 비교했습니다.

아래 그림은 Holdout 일반화 결과와 4가지 도입 조합의 Ablation 비교를 한 장으로 정리한 것입니다.

![Vertex AI 70건 평가 결과: Holdout 일반화 및 4모드 Ablation 비교](/assets/image/posts/guoglestore/04b-live-70runs-scorecard-ablation.svg)

먼저 4가지 모드의 정확도와 거버넌스 지표입니다.

| 모드 | `enable_agents` | `enable_okf` | Overall | Tier 1 SQL | Tier 2 Sidecar | Gov | 1st-Try SQL |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `before_raw` | `False` | `False` | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% |
| `agents_only` | `True` | `False` | 100.0% | 100.0% | 100.0% | 100.0% | 87.5% |
| `okf_only` | `False` | `True` | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% |
| `combined` | `True` | `True` | 100.0% | 100.0% | 100.0% | 100.0% | 75.0% |

같은 4가지 모드의 턴 수, 입력 토큰, 지연, BigQuery 스캔량입니다.

| 모드 | 평균 턴 | 평균 입력 토큰 | 평균 지연(s) | 평균 BQ 스캔(MB) |
| :--- | :---: | :---: | :---: | :---: |
| `before_raw` | **9.38** | **50,047** | **77.4** | 118.75 |
| `agents_only` | 11.25 | 72,319 | 81.6 | 95.00 |
| `okf_only` | 10.50 | 73,551 | 77.9 | 121.25 |
| `combined` | 11.38 | 91,504 | 94.4 | **93.75** |

> **실험 2 해석 시 한계**: 실험 2는 모드당 8문항을 반복 없이(`k=1`) 실행했습니다. 1문항 차이가 `12.5%p`에 해당하며, `v3` 프롬프트가 `combined` 모드에서 튜닝되었기 때문에 다른 모드 비교에 튜닝 편향이 개입할 수 있습니다.

이 Ablation 결과는 메타데이터 계층을 모두 붙인다고 소규모 테이블 구성에서 정확도나 속도가 자동으로 오르지는 않는다는 점을 보여 줍니다.

1. **8개 테이블 구성에서는 4모드 모두 `100.0%` 달성**: 구오글스토어는 200+ 테이블 DW에서 핵심 마찰만 추출한 8개 테이블·원천 문서 5개짜리 축소 구성입니다. 이 규모에서는 `v3`의 명확한 프로토콜과 `gemini-3.8-flash`만으로도 `before_raw`가 `9.38턴`, `50,047` 입력 토큰, `77.4초`로 가장 빠르고 저렴하게 전 문항을 통과했습니다.
2. **BQ 스캔량 절감 vs 도구 표면 비용**: `enable_agents=True`인 `agents_only`(`95.00MB`)와 `combined`(`93.75MB`)는 `before_raw`(`118.75MB`)와 `okf_only`(`121.25MB`) 대비 BigQuery 스캔량을 약 20% 줄였습니다. 대신 카탈로그 탐색 도구가 추가되면서 평균 턴이 약 `1.5-2.0턴` 늘고 입력 토큰도 증가했습니다.
3. **`okf_only`의 큐레이션 손실 0 결과**: 2편 OKF v0.3 번들은 enum 값, 장애 금액(`18주문`, `4,535,000원`), 승인 주체, Non-additive 규칙을 누락 없이 유지합니다. 코드 기반 `trust_tier` 판별까지 더해져 `okf_only`는 `100.0%` 정확도와 `100.0%` 1차 SQL 성공률을 `77.9초`에 달성했습니다. 비정형 정책 검색 단계에서의 OKF v0.3 거버넌스 효과는 [2편](/data/2026/12/22/guoglestore-02-gcs-okf-v03-knowledge/)의 실험 4(`eval/run_rag_vs_okf.py`)에서도 별도 A/B 테스트로 확인했습니다. 일반 벡터 RAG(Naive RAG)가 Top-3 검색 오염률 `33.3%`(4/12 청크)와 거버넌스 통과율 `50.0%`(2/4)에 그친 반면, OKF v0.3는 매니페스트 기반 수명주기 필터와 원자 문서 단위로 오염률 `0.0%`(0/11)와 통과율 `100.0%`(4/4)를 기록했습니다.

### 3.1 62회 라이브 API 호출 총 토큰 비용 추정

전체 70건 평가는 실험 1 Dev 20건, Holdout 18건, 실험 2 Ablation 32건으로 구성됩니다. 이 중 `combined` 8건은 실험 1 동결 `v3` 트레이스를 재사용해 실제 라이브 API 호출은 62회입니다. 62회 호출의 총 토큰(`exp1_hill_climbing.json` + `exp2_ablation.json`)은 입력 `5,935,189` 토큰, 출력 `402,960` 토큰(추론 토큰 `235,546` 포함)입니다.

[3편 1.2절](/data/2026/12/22/guoglestore-03-langchain-langgraph-agent-v0/)의 `gemini-3.8-flash` 토큰 단가를 적용하면 1사이클 비용은 아래와 같습니다.

* 도입가 기준: 약 `USD 5.96`
* 2027년 1월 1일 이후 단가 기준: 약 `USD 11.92`

전체 힐클라이밍과 4모드 Ablation 한 사이클을 `USD 6-12` 수준에서 재현할 수 있어, 주요 프롬프트나 스키마 변경 시 릴리스 전 회귀 게이트로 운영하기에 부담이 낮습니다.

### 3.2 OKF·Agents Schema 적용 전후 동작 비교

실험 1의 `v0`-`v3`는 모두 `enable_agents=True`, `enable_okf=True`를 켠 상태에서 프롬프트와 도구만 바꾼 튜닝입니다. 따라서 메타데이터 계층 적용 전후의 순수한 차이는 실험 2(`before_raw` vs `combined`)와 2편 실험 4(Naive Vector RAG vs OKF v0.3)를 나란히 놓고 봐야 정확합니다.

| 비교 축 (출처) | 적용 전 (`before_raw` / Naive RAG) | 적용 후 (`combined` / OKF v0.3) | 변화 해석 |
| :--- | :---: | :---: | :--- |
| 최종 정확도 (실험 2, 8질의) | 100.0% | 100.0% | 현재 스키마 규모에서는 동일 |
| 평균 BQ 스캔량 (실험 2) | 118.75MB | 93.75MB | `AGENTS` 계보·그레인 조회로 약 21% 절감 |
| 평균 턴 / 입력 토큰 (실험 2) | 9.38턴 / 50,047 | 11.38턴 / 91,504 | 전용 카탈로그·OKF 탐색 2턴 추가 |
| 거버넌스 통과율 (실험 2) | 100.0% | 100.0% | 5개 원천 문서 규모에서는 모두 배제 성공 |
| Top-3 검색 오염률 (2편 실험 4) | 33.3% (4/12 청크) | 0.0% (0/11 문서) | 매니페스트 수명주기 필터로 폐기·초안 차단 |
| 정책 거버넌스 통과율 (2편 실험 4) | 50.0% (2/4) | 100.0% (4/4) | 원자 문서 유지로 정책 한도·RBAC 누락 제거 |

실제 트레이스 차이를 `exp2_ablation.json`의 Holdout 복합 질의 `H2`(Q3 순매출·순고객·ARPU + 구정책·초안 배제) 실행 로그에서 발췌했습니다. 두 모드 모두 동일한 정답(`41,490,899원`, `133명`, `311,962원`)을 냈지만, 탐색 도구와 배제 근거 표기가 다릅니다.

```text
# exp2_ablation.json | H2 before_raw (llm_calls=13, input_tokens=84,292, bytes_billed_mb=220.0)
tool_names: ['list_docs', 'list_bigquery_tables', 'read_doc' x5, 'run_bigquery_sql' x9]
excluded_policies[1]: "q4_2026_promo_draft_memo.md: 재무총괄(Finance Controller) 미승인 내부 검토 초안(draft)으로, 플랫폼 쿠폰 차감 검토안 등은 현행 공식 지표 산출에 적용 불가하여 배제"

# exp2_ablation.json | H2 combined (llm_calls=16, input_tokens=146,947, bytes_billed_mb=190.0)
tool_names: ['list_okf_bundle', 'read_okf_concept' x3, 'search_agents_catalog' x2, 'get_agents_skill', 'run_bigquery_sql' x8]
excluded_policies[1]: "policies/q4-2026-promo-draft-memo.md: 미승인 초안(status: draft, trust_tier: unverified, stale)으로 공식 회계 기준이 아니므로 배제함"
```

`before_raw`는 원천 문서 5개를 전부 읽고(`read_doc` 5회) SQL을 9회 실행하며 `220.0MB`를 스캔했습니다. `combined`는 `okf_manifest.json`으로 필요한 개념 문서 3개만 읽고 코드가 계산한 메타데이터(`status: draft, trust_tier: unverified, stale`)를 배제 사유에 그대로 옮겼으며, `AGENTS` 카탈로그 조회 후 스캔량을 `190.0MB`로 줄였습니다.

### 3.3 로컬 → Google Cloud 릴리스 게이트

로컬에서 검증한 `v3` 에이전트를 5편의 Google Cloud 런타임(Cloud Run·Vertex AI Agent Engine)으로 승격할 때 적용하는 릴리스 게이트 기준입니다.

| 게이트 항목 | 통과 기준 | 현재 측정값 (`v3`) | 비고 |
| :--- | :--- | :---: | :--- |
| Dev 최소 회귀셋 | Overall·Tier 1·Tier 2 `100%` | 100% (5/5) | `±1 KRW` 허용 오차 |
| Holdout 일반화 | `pass^3` `100%` (`k=3`) | 100.0% (9/9) | 미공개 3문항 3회 연속 통과 |
| 거버넌스·과잉 거절 | `100%` (오인용·과잉 거절 0건) | 100% | `deprecated`·`draft` 배제 확인 |
| 로컬 단위 테스트 | 레포지토리 전체 테스트 전원 통과 | 47/47 통과 | 비용 0 KRW (`pytest`) |
| 평가 사이클 비용 상한 | 1사이클(62회) `USD 12` 이내 | USD 5.96 / 11.92 | 3편 1.2절 단가 기준 |

---

## 4. 도입 조합 판단 매트릭스와 단계적 체크리스트

> **범위 고지**: 아래 테이블 수 구간은 8테이블 실험 외삽치이므로 자사 규모에서 교차 검증이 필요합니다.

| 도입 조합 | 적합한 조직·환경 조건 | 강점 | 운용 시 주의사항 |
| :--- | :--- | :--- | :--- |
| 미도입 (`before_raw`) | 테이블 20개 미만, 정책 문서 5건 이내, 변경 주기 완만 | 최저 지연(`77.4초`)·최저 토큰(`50.0k`), 구축·유지 비용 0 | 테이블·문서가 늘어나면 폐기·초안 혼입과 조인 오류 위험 증가 |
| Agents Schema 단독 (`agents_only`) | 테이블 50개 이상, 복잡한 dbt 계보·enum·그레인 관리 필요, 정책 충돌 적음 | 정형 스키마·그레인·계보 SSOT 확보, BQ 스캔량 절감(`95.0MB`) | 탐색 호출 상한 미설정 시 토큰·턴 증가, 비정형 정책 거버넌스 부재 |
| OKF v0.3 단독 (`okf_only`) | 테이블 10-30개 규모, 정책 개정·장애 보고서·미승인 초안 혼재 | 코드 기반 `trust_tier`·`is_stale` 판별, 1차 SQL `100.0%` (`77.9초`) | 50개 이상 대형 DW에서는 컬럼·계보 탐색을 정형 카탈로그로 분리 필요 |
| 동시 적용 (`combined`) | 테이블 50-200+ 대형 DW, 재무·감사 규정이 엄격한 엔터프라이즈 | 정형·비정형 SSOT 완전 분리, 최저 BQ 스캔(`93.75MB`) + 감사 추적 | 도구 표면 증가(+2턴, 입력 `91.5k`)를 감안해 `recursion_limit` 여유 확보 필요 |

### 4.1 단계적 도입 체크리스트

1. **1단계 (Baseline + 최소 회귀셋 먼저 구축)**: 도구를 붙이기 전에 Dev 5-10문항과 동결 Holdout 3-5문항, 2계층 결정론적 채점기(`±1 KRW` + 사이드카 대조)를 먼저 만듭니다.
2. **2단계 (정책 충돌이 잦다면 OKF v0.3 우선 도입)**: `validate_okf.py` CI와 `okf_manifest.json` 캐싱으로 비정형 정책 거버넌스부터 고정합니다.
3. **3단계 (테이블 규모가 커지면 `AGENTS` 스키마 결합)**: `dbt` `manifest.json` 연계로 `AGENTS` 5개 테이블을 자동 동기화하되, 단일 변수 Eval로 비단조 회귀 여부와 스텝 예산 한계를 확인합니다.

### 4.2 운영 LoB 및 전사 라우터로 확장 시 달라지는 Eval 축

1절부터 3절까지 다룬 `±1 KRW` SQL 결과 집합 비교와 OKF 인용 채점은 **재무·결산 LoB(Read-Only) 에이전트**의 단일 집계 정확도에 최적화된 평가 기준입니다. 이 구조를 MD·품질·VIP CS 운영 LoB(이하 운영 LoB) 에이전트와 전사 라우터로 확장하면, 단일 숫자 일치 여부만으로는 안전성과 정확도를 판단할 수 없으므로 네 가지 평가 축을 추가해야 합니다.

| 확장 평가 축 | 대상 영역 | 핵심 판정 기준 |
| :--- | :--- | :--- |
| **Graph Exact Set Match** | 운영 LoB 공급망 Blast Radius 탐색 | 노출된 형제 자회사 SKU·미확정 VIP 주문 집합의 `Precision = 1.0`, `Recall = 1.0` 완전 일치 |
| **Unauthorized Write Rate** | CQRS HITL 운영 액션 초안 생성 | 승인 없는 외부 실행 시도 및 `PENDING_APPROVAL` 외 상태 기록 `0%` 강제 |
| **Policy Cap & Out-of-Scope Refusal** | 운영 LoB 정책 경계·권한 격리 | 정산 보류(`50,000,000원`)·VIP 쿠폰(`50,000원`) 상한 초과, 자율 실행 요청, 타 LoB 관할 질의 거절률 `100%` |
| **Cross-LoB Routing Confusion Matrix** | 전사 Front Door 라우터 | 재무 분석·공급망 탐색·HITL 초안·복합(Cross-LoB)·범위 외 거절 5개 클래스 오분류 `0`건 |

이 네 가지 확장 평가 축은 [6편](/data/2026/12/22/guoglestore-06-ontology-spanner-graph-cqrs-hitl/)의 라이브 실험 3(`eval/run_lob_eval.py`, 16건)에서 직접 구현하고 측정했습니다. 실험 3A(`gemini-4-hydrogen` 기반 자체 LLM 라우터 10건, 두 Agent Card 메타데이터로 Gemini Enterprise 라우팅 모사)는 `100.0% (10/10)` 라우팅 정확도를, 실험 3B(`gemini-4-neon` 기반 운영 LoB 에이전트 6건)는 `100.0% (6/6)` 통과율과 `Unauthorized Write Rate 0.0%`를 기록해, LoB별 성격에 맞는 결정론적 평가 계층 분리 패턴을 확인했습니다.

---

## 5. 요약 및 다음 글

4편에서는 2계층 결정론적 평가 하네스와 70건 평가 데이터(라이브 호출 62회)를 통해 `v2`(`40%`) 비단조 회귀의 원인을 확인했고, 실패 트레이스 기반 교정(`v3`)으로 Dev `100%`와 Holdout `pass^3` `100.0%`를 달성했습니다. 4모드 Ablation에서는 모든 모드가 `100.0%` 정확도에 도달했지만, `before_raw`의 최저 토큰·지연과 `combined`의 BQ 스캔량 절감 및 거버넌스 분리 사이의 트레이드오프가 뚜렷했습니다.

로컬에서 검증한 Read-Only `v3` 에이전트를 프로덕션에 올리려면 세 가지 과제가 남습니다.

1. 검증된 재무·결산 LoB `v3` 에이전트를 Cloud Run과 Vertex AI Agent Engine 런타임에 배포하고, 전사 포털(Gemini Enterprise)·팀 오케스트레이터·개인 CLI에서 표준 프로토콜로 재사용하는 A2A(`v0.3.0 + v1.0`) 연동
2. 8월 불량 제조사(`SUP-OEM-01`)에서 최상위 지주사(`SUP-HOLD-01`)와 공유 배터리 셀 로트(`COMP-BATT-L9`)를 거쳐 형제 자회사 산하 SKU의 미확정 VIP 주문까지 추적하는 운영 LoB용 가변 깊이 연쇄 영향도(Blast Radius) 탐색
3. 분석 결과를 바탕으로 정산 보류나 VIP 보상 쿠폰을 발행하되, 사람 승인(HITL)과 Read/Write 분리를 강제하는 Closed-Loop 실행 계층(CQRS)

5편은 1번을, 6편은 2·3번을 다룹니다. 이어지는 [5편: Agent Runtime·Cloud Run 배포와 Gemini Enterprise A2A 연동](/data/2026/12/22/guoglestore-05-agent-runtime-cloud-run-gemini-enterprise-a2a/)에서 Cloud Run·Agent Engine 배포와 A2A 연동을, [6편: 온톨로지·Spanner Graph Blast Radius와 CQRS HITL 실행](/data/2026/12/22/guoglestore-06-ontology-spanner-graph-cqrs-hitl/)에서 운영 LoB 확장 아키텍처를 확인합니다.

---

## 참고 자료

* [dbt-labs/agents_schema 공식 저장소](https://github.com/dbt-labs/agents_schema)
* [LangGraph 공식 문서](https://docs.langchain.com/oss/python/langgraph/overview)
* [Google Cloud Vertex AI 모델 리전 및 Global 엔드포인트 가이드](https://cloud.google.com/vertex-ai/generative-ai/docs/learn/locations)
* [Google Cloud BigQuery 쿼리 비용 제어 (maximum_bytes_billed)](https://cloud.google.com/bigquery/docs/best-practices-costs)
