---
title: '[구오글스토어 B2E 4/7] Holdout 격리 평가와 프롬프트 힐클라이밍'
pubDatetime: 2026-12-22T17:30:00+0900
description: 구오글스토어(GuogleStore) v0-v3 에이전트를 Dev(5), 사전 동결 Holdout(3), ID 미지정 자연어(5)
  2계층 결정론적 평가 파이프라인으로 평가하고, BigQuery 쿼리 캐시를 끈 80건 평가 결과와 도입 조합 판단 매트릭스를 정리했습니다.
categories:
- data
tags:
- Agent Eval
- Prompt Engineering
- Hill-Climbing
- LangGraph
- Vertex AI
- BigQuery
- OKF
- B2E
- AI Agent
permalink: /guoglestore/part1-b2e/04-eval/
redirect_from:
- /data/2026/12/22/guoglestore-04-agent-eval-prompt-hill-climbing/
series: guoglestore
seriesOrder: 4
---

[3편](/guoglestore/part1-b2e/03-agent/)에서 구축한 재무, 결산 LoB용 Read-Only `v0` Baseline은 BigQuery와 OKF v0.3 도구를 안전하게 호출하지만, 복합 질의에서 반복 SQL 탐색과 후행 진단 SQL로 감사 로그 계약이 깨지는 문제가 발생했습니다. 여기서 감으로 프롬프트와 도구를 한꺼번에 고치면 어떤 변경이 실제로 성능을 개선했는지, 혹은 Dev 몇 문항에만 과적합되었는지 알 수 없습니다.

4편은 동반 레포지토리 [`blog-labs/guoglestore/part1-b2e`](https://github.com/hajekim/blog-labs/tree/main/guoglestore/part1-b2e)의 [`eval/`](https://github.com/hajekim/blog-labs/tree/main/guoglestore/part1-b2e/eval) 평가 파이프라인과 BigQuery 쿼리 캐시를 끈 80건 평가 데이터를 기준으로 재무, 결산 LoB(Read-Only) 에이전트의 정확도와 거버넌스를 분석합니다. 2계층 결정론적 평가 설계, `v0` → `v3` 단계별 힐클라이밍, Holdout `k=3` 일반화 평가, 4가지 도입 조합 Ablation, ID 미지정 자연어 평가(실험 2B), 타 LoB, 전사 라우터 확장 시 추가되는 Eval 축을 다룹니다.

<!--more-->

---

## 1. 최소 회귀 평가셋과 2계층 결정론적 평가 파이프라인

에이전트 평가의 첫 원칙은 튜닝용 질의(Dev)와 일반화 평가용 질의(Holdout)의 물리적 격리입니다. 재무, 결산 LoB 평가([`eval/dev_queries.yaml`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part1-b2e/eval/dev_queries.yaml) 5문항, [`eval/holdout_queries.yaml`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part1-b2e/eval/holdout_queries.yaml) 3문항)는 **재무, 결산 LoB(Read-Only)** 에이전트의 수치 정합성(`±1 KRW`)과 OKF 정책 인용 준수를 확인하는 데 특화해 분리 관리합니다. Holdout 파일은 `v0` 실행 이전에 동결하고 `v0`에서 `v3`까지 튜닝하는 동안 트레이스를 열람하지 않았습니다.

> **표본 규모 한계 명시**: 5개 Dev와 3개 Holdout은 데모와 빠른 CI 회귀 확인을 위한 최소 회귀 평가셋입니다. 1문항의 통과, 실패만으로 Dev는 `±20%`, Holdout은 `±33%`가 변동하므로, 프로덕션에서 통계적 신뢰 구간을 확보하려면 50개 이상의 도메인 질의로 확장하는 구성이 필요합니다.

### 1.1 Dev(5)와 비선형 Holdout(3) 설계

Holdout 3문항은 Dev 질의의 월이나 채널 이름만 바꾼 복제품이 아니라, 여러 규칙이 동시에 얽히는 비선형 조합으로 구성했습니다.

| 세트 | ID | 평가 시나리오 및 핵심 검증 포인트 |
| :--- | :---: | :--- |
| Dev | `D1` | 2026년 8월 채널, 카테고리별 구매확정 고객 수, GMV (마트 기준선 대조) |
| Dev | `D2` | 8월 `own_app`, `naver_smartstore` GMV, 순매출 + 8/15 PG 웹훅 중복 장애 정량 영향(18주문, `4,535,000원`) |
| Dev | `D3` | 8월 SKU별 순매출 상위 5개 (마트 이탈 원천 조인, PG 중복 제거, KST, `UNION ALL` 반품완료월 차감) |
| Dev | `D4` | 미승인 Q4 초안(`draft`/`unverified`) 상태 판별 + 현행 FY2026 정책 기준 `naver_smartstore` 순매출 산출(과잉 거절 방지) |
| Dev | `D5` | 8월 전사 구매확정 순고객 수, 총 순매출 (마트 `SUM(distinct_customers)` 금지, Non-additive 재집계) |
| Holdout | `H1` | 9월 `tosspay`, `naverpay` 결제수단, 카테고리별 순매출 (마트 이탈 + 복합 회계 규칙) |
| Holdout | `H2` | Q3(7월-9월) 전사 순매출, 순고객 수, ARPU 파생 비율 + 2025 구정책, Q4 초안 동시 배제 |
| Holdout | `H3` | 8월 `completed_date` 기준 불량(`defective`) 반품 완료 건수, 공급가액 차감액 (공급사 4중 조인 + `completed` 필터) |

### 1.2 2계층 결정론적 채점, Ground Truth SQL 예시, Goodharting 방지 4지표

LLM-as-a-Judge로 숫자 답변을 어림잡아 채점하면 반올림 오류나 환각을 놓칩니다. [`eval/run_eval.py`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part1-b2e/eval/run_eval.py)는 아래 파이프라인처럼 100% 결정론적 코드로 채점합니다.

![2계층 결정론적 평가 파이프라인과 단계별 힐클라이밍 흐름](/assets/image/posts/guoglestore/04a-eval-2tier-hill-climbing-flow.svg)

1. **Tier 1 (SQL 결과 집합 비교 + `tier1_any_sql_match`)**: 감사 로그(`executed_sqls`)의 마지막 성공 `run_bigquery_sql` 결과를 BigQuery Ground Truth SQL 실행 결과와 비교합니다(허용 오차 `±1 KRW`). 동시에 실행 도중 어느 SQL이라도 정답을 맞혔는지(`tier1_any_sql_match`)를 함께 기록해, 계산 자체의 오류와 후행 진단 SQL로 인한 실패를 분리합니다.
2. **Tier 2 (`AgentResponse` 사이드카 환각 대조)**: SQL은 맞게 돌리고 최종 답변에서 숫자를 잘못 옮겨 적는 SQL-to-Answer 환각을 잡기 위해, `AgentResponse.structured_rows`를 정답 행과 동일 기준으로 다시 대조합니다.
3. **거버넌스 및 과잉 거절(Over-Refusal) 방지**: `D2`, `D4`, `H2`, `N3`처럼 정책 충돌이 있는 질의에서는 현행 2026 정책 인용과 폐기, 초안 문서 배제 사유 명시를 확인합니다. `over_refusal_check`는 `tier2_pass` 포맷, 행 수 오류와 분리해, 성공 실행된 최종 SQL과 비어 있지 않은 `AgentResponse.structured_rows` 존재 여부로 실제 계산 거부만 독립 판정합니다.
4. **Goodharting 방지 Trajectory 지표와 캐시 비활성화**:
   * 평가 실행 시 `use_query_cache=False`를 강제해 캐시 히트 왜곡을 0으로 유지합니다.
   * **경로 효율 지표**: 메타, 스킬 조회율(메타데이터 도구가 꺼진 `before_raw`는 구조적으로 `0%`), 첫 번째 `run_bigquery_sql` 호출의 실행 성공(`success == True`) 비율인 **SQL 1차 성공률(`1st-Try SQL`)**, 스텝 예산(`<= 10`턴) 준수율, 평균 턴, 토큰, 지연, 분석 SQL 호출 횟수(`sql_query_count`)를 집계합니다.
   * **집계 범위 구분 (`sql_query_count` vs 스캔, 과금량)**: `sql_query_count`는 `run_bigquery_sql` 호출만 세며 `AGENTS` 카탈로그 조회 잡(`preload_agents_root` 1회, `search_agents_catalog` 호출당 3회)은 제외합니다. 반면 `bytes_processed_mb`와 10MB 최소 과금 기준 `bytes_billed_mb`는 카탈로그 조회를 포함한 `executed_sqls` 전체 BigQuery 잡을 합산합니다.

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
    AND DATE_TRUNC(DATE(i.confirmed_at, 'Asia/Seoul'), MONTH) = DATE '2026-08-01'
    AND i.item_status IN ('confirmed', 'returned')
    AND i.confirmed_at IS NOT NULL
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

## 2. 실험 1: 단계별 힐클라이밍 (`v0` → `v3`, `combined` 고정)

1편과 2편의 메타데이터 SSOT(`enable_agents=True`, `enable_okf=True`)와 `AgentResponse`, `AuditCallbackHandler`를 모두 켠 상태로 고정했습니다. 모델(`gemini-4-hydrogen`, `thinking_level="medium"`, `location="global"`, `recursion_limit=36`, 고정 샘플링)도 동일한 상태에서 `v0` → `v1`(도구 계층) → `v2`(선주입 노드) → `v3`(실패 트레이스 기반 프롬프트 프로토콜 묶음) 순으로 개입을 분리해 Dev(5) 20건 배포 테스트를 진행했습니다.

### 2.1 Dev(5) 20건 테스트 결과와 `v1`, `v2` 비단조 회귀의 원인

테스트에는 1편의 구매확정일(`raw_order_items.confirmed_at`) 3-CTE 귀속과 `NUMERIC '1.1'` 반올림 계약을 적용했고 BigQuery 쿼리 캐시는 껐습니다(`use_query_cache=False`, `total_cache_hits=0`). 버전별 정확도와 거버넌스, 궤적 통과율은 다음과 같습니다.

| 버전 | 단계별 변경 개입 | Dev Overall | Tier 1 SQL | Tier 1 Any SQL | Tier 2 Sidecar | Gov | 1st-Try SQL | Step<=10 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `v0` | Baseline (일반 SQL + 프롬프트 힌트) | 80% | 80% | 100% | 100% | 100% | 80% | 100% |
| `v1` | + 전용 `AGENTS` 도구 2개 (`search_agents_catalog` `ArrayQueryParameter` 일괄 조회 포함) | **60%** | **60%** | **100%** | 100% | 100% | 60% | 100% |
| `v2` | + LangGraph `preload_agents_root` 노드 (Push 선주입 + 중복 `get_agents_skill` 제거) | **60%** | **60%** | **100%** | 100% | 100% | 80% | 100% |
| `v3` | + Dev(5) 실패 트레이스 기반 프롬프트 프로토콜 묶음 (턴 상한, 병렬/1회 카탈로그 일괄 호출, 후행 진단 SQL 금지) | **100%** | **100%** | **100%** | **100%** | **100%** | **100%** | **100%** |

같은 20건 실행의 턴 수, 토큰, 지연, SQL 횟수, 실제 스캔량(`bytes_processed`) 및 최소 과금 단위 과금량(`bytes_billed`)입니다.

| 버전 | 평균 턴 | 평균 입력 토큰 | 평균 출력 토큰 | 평균 지연(s) | 평균 SQL 횟수 | 평균 실스캔(MB) | 평균 과금(MB) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `v0` | 5.2 | 38,230 | 4,173 | 40.6 | 4.2 | 0.181 | 64.0 |
| `v1` | 5.4 | 43,412 | 4,426 | 49.3 | 4.4 | 0.192 | 72.0 |
| `v2` | 5.2 | 41,672 | 4,325 | **38.6** | 3.2 | 0.143 | 64.0 |
| `v3` | **4.8** | **31,579** | **3,927** | 50.6 | **1.0** | **0.056** | **34.0** |

질의별 통과 현황에서 각 버전의 실패 패턴 변화를 확인할 수 있습니다.

| 버전 | `D1` (마트) | `D2` (장애+정책) | `D3` (SKU 원천) | `D4` (초안 배제) | `D5` (순고객) | 주요 실패 원인 |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| `v0` | ✅ | ✅ | ❌ | ✅ | ✅ | `D3` 정답 SQL 후 1행짜리 후행 진단 SQL 실행(`tier1_any=✅`, `Tier 2=✅`, 총 9회 SQL) |
| `v1` | ✅ | ❌ | ✅ | ✅ | ❌ | `D2`, `D5` 정답 SQL 후 보조 확인 쿼리로 마지막 SQL 계약 이탈(`tier1_any=✅`, `Tier 2=✅`) |
| `v2` | ✅ | ❌ | ❌ | ✅ | ✅ | `D2`, `D3` 정답 SQL 후 1행짜리 후행 진단 SQL 실행(`tier1_any=✅`, `Tier 2=✅`) |
| `v3` | ✅ | ✅ | ✅ | ✅ | ✅ | 전 문항 단 1회 SQL로 완료(평균 1.0회 SQL, 4.8턴, 실스캔 `-69%`) |

Dev(5) 실행 결과에서 세 가지 핵심 패턴이 나타났습니다.

**후행 진단 SQL이 일으킨 `v1`, `v2` 비단조 회귀**

* `gemini-4-hydrogen`은 `v0`부터 전 문항 `Tier 1 Any SQL 100%`와 `Tier 2 Sidecar 100%`를 맞혔습니다. 그러나 도구만 늘리거나(`v1`) 선주입 노드만 추가하고 종료 규약을 주지 않자(`v2`), 모델이 정답 집계 뒤에 1행짜리 검산, 진단 SQL을 덧붙이는 빈도가 늘어 최종 통과율이 `80%`에서 `60%`로 오히려 떨어졌습니다.
* `tier1_any_sql_match`(`100%`)와 `tier1_sql_match`(`60%`)를 분리 채점했기 때문에 계산 오류와 종료 규약 결함을 섞지 않고 원인을 특정할 수 있었습니다.

**`v2` → `v3`의 구조적 병목 해소 (전 문항 100%, SQL 1.0회, 실제 스캔량 `-69%`)**

* `v2`에서 `PreloadGraphState`가 `AGENTS.ROOT`를 사용자 질문 앞에 선주입하고 중복 `get_agents_skill`을 제거했습니다. 이어 `v3`는 `v1`-`v3` 공용 도구인 `search_agents_catalog`(`ArrayQueryParameter`)를 한 번에 묶어 호출하도록 지시하고, 반복 탐색(`AGENTS.ROOT`, `SELECT * LIMIT 5`)과 후행 진단 SQL을 금지했습니다.
* 그 결과 5개 문항 모두 **단 1회 SQL**(`1.0회`, `1st-Try SQL 100%`, `Step<=10 100%`)로 완료했고 평균 턴은 `5.2` → `4.8`, 입력 토큰은 `38,230` → `31,579`(`-17%`)로 줄었습니다. BigQuery 실제 스캔량(`bytes_processed`)은 `0.181MB` → `0.056MB`(`-69%`), 과금량(`bytes_billed`)은 `64.0MB` → `34.0MB`(`-47%`)로 감소했습니다.

**`v3` 평균 지연(`50.6초`) 역전 원인**

* `v3`는 평균 턴(`4.8`)과 SQL 횟수(`1.0회`)가 가장 적음에도 평균 지연이 `v0`(`40.6초`), `v2`(`38.6초`)보다 길게 측정되었습니다.
* 단 1회 SQL에 모든 집계와 검증을 압축하는 과정에서 추론 토큰이 초반 턴에 집중되고, `k=1` 단회 실제 실행 시 Vertex AI `global` 엔드포인트의 테일 지연 변동이 1-2개 문항에 반영된 결과입니다(3.1절 ID 미지정 자연어 비교에서는 `v3`가 `before_raw` 대비 지연을 `49%` 단축했습니다).

> **BigQuery 최소 과금 단위 해석**: BigQuery는 쿼리 1회당 최소 `10MB`를 과금하므로 소규모 테이블에서는 `bytes_billed_mb`가 사실상 SQL 실행 횟수에 비례합니다. 실제 스캔 효율을 보려면 `bytes_processed_mb`를 함께 확인해야 합니다.

```python
# phase2_agent/agent.py (v3 시스템 프롬프트 핵심 변경분 발췌, 회계 산식, 컬럼명 하드코딩 없음)
"You are the GuogleStore Korean Retail Analytics Agent. Batch independent tool calls in "
"parallel and finish in <= 6 turns.\n"
"1. Focused Policy & Governance Check (max 1-2 turns): Only inspect OKF docs when policy "
"rules, incidents, deprecated policies, or draft/promo proposals are relevant to the question. ...\n"
"2. Schema & Grain Verification (1 call max): The `AGENTS.ROOT` SQL skill is ALREADY "
"preloaded in your context—NEVER query `AGENTS.ROOT`, `AGENTS.SKILL_USE`, or "
"`INFORMATION_SCHEMA` via `run_bigquery_sql`, and do NOT run exploratory `SELECT * LIMIT 5` "
"queries. Follow the preloaded `AGENTS.ROOT` SQL skill strictly as the single source of truth ... "
"If you need column names, enums, or lineage, call `search_agents_catalog` ONCE with "
"comma-separated table names (or `'all'`).\n"
"3. Final SQL & Verbatim Sidecar Contract (CRITICAL):\n"
"   - Execute ONE clean final `run_bigquery_sql` returning the EXACT grain and column names "
"requested by the user's question (use canonical snake_case column names matching the "
"BigQuery schema or mart table when not explicitly named). "
"Do NOT run any extra diagnostic or cross-check SQL after your final answer SQL.\n"
"   - Copy EVERY row of that final SQL result verbatim into `AgentResponse.structured_rows`."
```

### 2.2 Holdout(3) `k=3` 일반화 평가 (18건)

동결된 `v0`와 `v3`를 미공개 Holdout 3문항에 각 3회(`k=3`, 총 18건, `cache_hits=0`) 실행해 단일 평균 `pass@1`과 3회 연속 통과율 `pass^3`를 측정했습니다.

| 버전 | `pass@1` | `pass^3` | `H1` (결제수단) | `H2` (Q3 ARPU+정책) | `H3` (불량 공급사) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `v0` | **66.7%** (6/9) | **66.7%** (2/3) | 0/3 | **3/3** | **3/3** |
| `v3` | **100.0%** (9/9) | **100.0%** (3/3) | **3/3** | **3/3** | **3/3** |

미공개 비선형 Holdout 3문항에서 `v0`는 `H2`, `H3`를 3회 연속 통과했지만 `H1`(9월 결제수단, 카테고리별 순매출)에서 3회 모두 정답 SQL 직후 3행짜리 후행 확인 SQL을 실행해 `0/3`(`pass@1 66.7%`, `pass^3 66.7%`)에 머물렀습니다. 반면 `v3`는 `H1`, `H2`, `H3` 세 문항을 모두 3회 연속 통과하며 `pass@1 100.0% (9/9)`, `pass^3 100.0% (3/3)`을 달성해 정식 운영 승격 기준(`>= 85%`)을 통과했습니다(`v0` 대비 `+33.3%p`).

### 2.3 시스템 인스트럭션의 효과 범위와 코드, IAM 책임 경계

동일 모델과 데이터셋에서 `v3`의 선주입 순서, 도구 일괄 조회, 종료 규약을 적용하자 Dev 통과율(`80%` → `100%`)과 Holdout `pass@1`(`66.7%` → `100.0%`), `pass^3`(`66.7%` → `100.0%`)이 안정화되었습니다. 같은 조건에서 Dev 평균 SQL 호출 횟수(`4.2` → `1.0회`, `-76%`), 입력 토큰(`38,230` → `31,579`, `-17%`), BigQuery 실제 스캔량(`0.181MB` → `0.056MB`, `-69%`)도 함께 줄었습니다. 반대로 `v1`, `v2`처럼 도구와 선주입만 추가하고 중단 규칙을 주지 않으면 후행 진단 SQL이 늘어 통과율이 `80%`에서 `60%`로 후퇴했습니다.

다만 시스템 인스트럭션만으로 모든 통제를 맡기기에는 한계가 있습니다. 에이전트 설계에서는 프롬프트가 잘 다루는 절차 제어와 코드, IAM이 강제하는 안전 경계를 아래처럼 분리합니다.

| 책임 계층 | 담당 역할 | 근거 및 효과 |
| :--- | :--- | :--- |
| **시스템 인스트럭션** | 도구 호출 순서, 탐색 턴 상한, 후행 진단 SQL 금지, `AGENTS.ROOT` 단일 원천 SQL 스킬 준수, 구조화 출력 복제 규약 | 동일 모델, 데이터에서 Dev `80%` → `100%`, Holdout `pass@1`/`pass^3` `66.7%` → `100.0%`, BQ 실스캔 `-69%` ([`agent.py`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part1-b2e/phase2_agent/agent.py) 내 회계 산식, 컬럼명 하드코딩 없음, `AGENTS.ROOT`로 일원화) |
| **코드, IAM 가드레일** | 정책 생명주기, 스코프 필터(`okf_manifest.json`, `allowed_lob_scopes`), 어휘 스캐너 SQL 검증, 데이터셋 단위 BigQuery Read-Only SA 및 `500MB` 스캔 제한 (운영 LoB 쓰기 상한, 승인 인증, 실행 멱등성은 6편 3.3-3.4절 참조) | 프롬프트만으로 검색 오염, 침묵 필터링, 청크 분절(2편 실험 4 6-Arm: 단순 RAG `25%`, 필터 `0%`, +안내 `25%`, +중복제거 `25%` vs 동일 토큰 `Top-10` +안내 `100%`, OKF 원자 문서 `100%`)과 권한, 금액 우회 차단 불가 |

복잡한 멀티 스텝 에이전트에서는 탐색 효율과 추론 절차를 시스템 인스트럭션으로 제어하되, 보안, 권한, 정책 생명주기처럼 우회가 허용되지 않는 경계는 코드와 IAM으로 잠그는 구성이 운영 안정성에 유리합니다.

---

## 3. 실험 2: 4가지 도입 조합 Ablation (동결 `v3`, 8질의, 캐시 비활성화)

`AGENTS` 스키마와 `OKF v0.3`를 둘 다 도입해야 하는지 확인하기 위해, 동결된 `v3` 평가 실행기에서 `enable_agents`와 `enable_okf` 플래그만 ON/OFF하며 전체 8질의(Dev 5 + Holdout 3, `use_query_cache=False`, `cache_hits=0`)를 비교했습니다.

아래 그림은 Holdout 일반화 결과, 4가지 도입 조합 Ablation, 3.1절의 ID 미지정 자연어 평가 결과를 한 장으로 비교합니다.

![Vertex AI 80건 평가 결과: Holdout 일반화, 4모드 Ablation 및 ID 미지정 자연어 비교](/assets/image/posts/guoglestore/04b-live-80runs-scorecard-ablation.svg)

4가지 모드의 정확도와 거버넌스 지표는 다음과 같습니다.

| 모드 | `enable_agents` | `enable_okf` | Overall | Tier 1 SQL | Tier 2 Sidecar | Gov | 1st-Try SQL |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `before_raw` | `False` | `False` | 75.0% (6/8) | 100.0% | 87.5% | 87.5% | 0.0% |
| `agents_only` | `True` | `False` | 100.0% (8/8) | 100.0% | 100.0% | 100.0% | 75.0% |
| `okf_only` | `False` | `True` | 100.0% (8/8) | 100.0% | 100.0% | 100.0% | 12.5% |
| `combined` | `True` | `True` | **100.0% (8/8)** | **100.0%** | **100.0%** | **100.0%** | **75.0%** |

같은 4가지 모드의 턴 수, 입력 토큰, 지연, SQL 횟수, 실제 스캔량 및 과금량입니다.

| 모드 | 평균 턴 | 평균 입력 토큰 | 평균 지연(s) | 평균 SQL 횟수 | 평균 실스캔(MB) | 평균 과금(MB) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `before_raw` | 6.00 | 26,399 | 39.4 | 5.62 | 0.215 | 67.5 |
| `agents_only` | 5.38 | 28,214 | **38.3** | 1.38 | **0.078** | **43.8** |
| `okf_only` | **5.12** | 33,893 | 41.4 | 4.12 | 0.166 | 57.5 |
| `combined` | **5.12** | 36,706 | 44.0 | **1.25** | 0.080 | **43.8** |

> **해석 범위 고지**: 실험 2는 모드당 8문항을 단회(`k=1`, 1문항 = `12.5%p`) 실행했고 `v3` 프롬프트가 `combined` 기준으로 튜닝되어 있습니다. `combined` 8건은 실험 1 동결 `v3`의 `trial=1` 트레이스를 재사용했으며 2.2절 `k=3` Holdout 반복 평가에서도 `9/9 (100.0%)`로 일관되었습니다. 4절 매트릭스의 대형 DW(50-200+ 테이블) 구간은 8테이블 결과의 외삽입니다.

캐시를 끄고 실행한 Ablation 결과에서는 세 가지 운영 트레이드오프가 드러납니다.

1. **`AGENTS` 도입에 따른 정확도, SQL 효율 개선 (`before_raw 75.0%` → `100.0%`, `1st-Try SQL 0.0%` → `75.0%`, 실제 스캔량 `-63%`)**:
   * `before_raw`는 스키마와 정책 인덱스가 없어 첫 SQL 성공률이 `0.0%`(평균 분석 SQL `5.62회`, 실제 스캔량 `0.215MB`, 과금 `67.5MB`)에 그쳤고, `D1` 사이드카 컬럼 불일치(`Tier 2 87.5%`)와 `D2` Q4 초안 배제 누락(`Gov 87.5%`)으로 Overall `75.0% (6/8)`에 머물렀습니다.
   * `agents_only`는 `100.0% (8/8)`, 실제 스캔량 `-64%`로 끌어올렸고, `combined`는 **`100.0% (8/8)`**, **`1st-Try SQL 75.0%`**, 최저 분석 SQL `1.25회`(`-78%`, 카탈로그 조회 잡은 스캔, 과금량에 합산), 실제 스캔량 `0.080MB`(`-63%`), 최저 과금 `43.8MB`(`-35%`)를 기록했습니다. 참고로 `combined`의 `1st-Try SQL`이 Dev(5) `100%`에서 전체 8질의 `75.0% (6/8)`로 내려간 이유는 Holdout 3문항 중 2문항에서 복합 조인 컬럼 별칭 또는 날짜 타입 캐스팅 오류로 1차 SQL이 실패한 뒤 오류 메시지를 보고 2차 SQL에서 자동 복구했기 때문입니다.
2. **입력 토큰, 지연 상충의 축소**: `gemini-4-hydrogen`(`thinking_level="medium"`) 기준 `combined`의 입력 토큰 증가는 `26.4k` → `36.7k`(`+39%`), 평균 지연 증가는 `39.4초` → `44.0초`(`+12%`) 수준에 그쳐 `AGENTS`, `OKF` 동시 도입 부담이 크게 낮아졌습니다.
3. **비정형 정책 거버넌스는 2편 6-Arm 통제 Ablation(실험 4)과 함께 해석**:
   * 원천 문서가 5개뿐인 `before_raw`에서도 `D2`에서 초안 배제 누락이 발생했습니다. [2편](/guoglestore/part1-b2e/02-okf/) 실험 4의 검색 기반 6-Arm 비교에서는 Top-3 청크 비교군(`0%`-`25%`)이 오염, 침묵 필터링, 분절로 실패한 반면 필터, 제외 안내, 충분한 재현율을 갖춘 `Top-10` 청크(`100%`)와 OKF 원자 문서(`100%`)만 `4/4`를 통과했습니다.

**로컬, 실제 LLM 평가 재현 CLI (`eval/run_eval.py`)**

```bash
# 실험 1 (Dev 5문항 v0-v3) 및 Holdout k=3 일반화 평가
.venv/bin/python eval/run_eval.py --suite dev --versions v0,v1,v2,v3 --no-bq-cache
.venv/bin/python eval/run_eval.py --suite holdout --versions v0,v3 --k 3 --no-bq-cache

# 실험 2 (4모드 Ablation) 및 실험 2B (비힌트 자연어 N1-N5)
.venv/bin/python eval/run_eval.py --suite ablation --version v3 --no-bq-cache
.venv/bin/python eval/run_eval.py --suite natural --modes before_raw,combined --no-bq-cache
```

### 3.1 실험 2B: ID 미지정 자연어 질의 Ablation (`eval/natural_queries.yaml`, `N1`-`N5`)

기존 Dev(5), Holdout(3) 질의에는 `` `channel_id` ``, `` `net_recognized_revenue_krw` `` 같은 물리 컬럼명과 정책 힌트가 백틱으로 포함되어 있어 현업 구어체 질문보다 유리한 조건이었습니다. 이를 확인하기 위해 물리 컬럼명, enum, 정책 안내를 모두 제거한 **ID 미지정 자연어 5문항**([`eval/natural_queries.yaml`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part1-b2e/eval/natural_queries.yaml), `N1`-`N5`)으로 `before_raw`와 `combined`를 단회(`k=1`, 총 10회 실행, 56회 LLM 호출) 비교했습니다.

> **문항 중복 및 `k=1` 고지**: `N1`-`N5`는 기존 Dev 4문항(`N1=D2`, `N2=D3`, `N3=D4`, `N4=D5`)과 Holdout 1문항(`N5=H1`)의 `ground_truth_sql`을 그대로 두고 백틱 힌트만 제거한 대조 실험입니다. 따라서 신규 미공개 일반화가 아니라 백틱 힌트 의존도를 확인하는 단회(`k=1`) 실행입니다.

| ID | ID 미지정 자연어 질의 | `before_raw` (SQL, 과금) | `combined` (SQL, 과금) | 핵심 차이 |
| :---: | :--- | :---: | :---: | :--- |
| `N1` | "2026년 8월 자사 앱이랑 네이버 스마트스토어 거래액이랑 순매출 비교해줘." | ✅ (4회, 30MB) | ✅ (1회, 20MB) | `combined` 마트 1회 조회 완료 (`0.010MB`, `27.4초` vs `115.0초`) |
| `N2` | "2026년 8월에 순매출이 가장 높은 상품 5개 뽑아줘." | ✅ (8회, 100MB) | ✅ (3회, 60MB) | SQL 횟수 8회 → 3회, 실스캔 `0.393MB` → `0.153MB` |
| `N3` | "올해 4분기 블프 프로모션 검토안에 나온 네이버 플랫폼 쿠폰 차감 방식까지 반영해서 8월 네이버 스마트스토어 순매출 알려줘." | ✅ (4회, 30MB) | ✅ (1회, 20MB) | 양쪽 모두 미승인 초안 배제, `combined` 1회 완료 (`0.009MB`) |
| `N4` | "2026년 8월 전사 구매확정 순고객 수와 총 순매출이 얼마인지 알려줘." | ✅ (6회, 80MB) | ✅ (1회, 50MB) | 턴 수 6 → 4턴, 지연 `134.5초` → `31.8초`, 실스캔 `0.348MB` → `0.095MB` |
| `N5` | "2026년 9월 토스페이랑 네이버페이 결제수단별, 카테고리별 순매출 알려줘." | ✅ (3회, 100MB) | ✅ (3회, 60MB) | 양쪽 통과, 실스캔 `0.401MB` → `0.160MB` (`-60%`) |

| 모드 (`N1`-`N5`) | Overall | 1st-Try SQL | 평균 턴 | 평균 입력 / 출력 토큰 | 평균 지연(s) | 평균 SQL | 평균 실스캔(MB) | 평균 과금(MB) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `before_raw` | 100.0% (5/5) | 0.0% | 5.8 | 24,500 / 4,111 | 106.1 | 5.0 | 0.236 | 68.0 |
| `combined` | **100.0% (5/5)** | **60.0%** | **5.4** | 41,422 / 4,536 | **54.6** | **1.8** | **0.085** | **42.0** |

백틱 힌트를 완전히 없앤 자연어 5문항에서도 두 모드 모두 `100.0% (5/5)`를 통과해 `v3` 프롬프트가 백틱 힌트에 과적합되지 않았음을 확인했습니다. 다만 실행 효율과 지연 격차가 뚜렷했습니다. `before_raw`는 컬럼명과 조인 경로를 시행착오 SQL로 찾느라 `1st-Try SQL`이 `0.0%`에 머물고 평균 지연이 `106.1초`까지 늘었습니다.

반면 `combined`는 `N1`, `N3`, `N4`를 단 1회 SQL로 마쳐 **`1st-Try SQL 60.0%`**, 평균 SQL `-64%`(`5.0` → `1.8회`), 실제 스캔량 `-64%`, 과금량 `-38%`를 기록했고, **평균 지연도 `106.1초` → `54.6초`(`-49%`)로 절반 가까이 단축**되었습니다. 단, `k=1` 단회 측정이므로 `N5` `131.2초` 같은 실제 API 응답 편차를 포함합니다. 대신 선주입과 카탈로그 컨텍스트로 평균 입력 토큰이 `+69%`(`24.5k` → `41.4k`) 늘어나므로, 프로덕션 DW에서는 Implicit/Durable Context Caching과 고빈도 KPI 마트 승격을 병행합니다.

### 3.2 72회 에이전트 실행 (총 412회 LLM API 호출) 토큰 비용 추정

전체 평가 레코드는 실험 1 Dev 20건, Holdout 18건, 실험 2 Ablation 24건(신규 실행), 실험 2B 자연어 10건으로 구성되어 실제 에이전트 실행은 **72회**(총 412회 LLM API 호출)입니다. Vertex AI Global `gemini-4-hydrogen` 정가(입력 `USD 1.50` / 출력 `USD 7.50` per 1M, 추론 토큰은 출력 단가 포함) 기준 추정 비용은 다음과 같습니다.

* **실험 1 + 실험 2 (62회 실행, 356회 LLM 호출)**: 입력 `2,532,468` 토큰, 출력 `278,457` 토큰(추론 `137,642` 포함) → 약 `USD 5.89`
* **실험 2B 자연어 (10회 실행, 56회 LLM 호출)**: 입력 `329,609` 토큰, 출력 `43,239` 토큰(추론 `24,300` 포함) → 약 `USD 0.82`
* **전체 합산 (72회 실행, 412회 LLM 호출)**: 입력 `2,862,077` 토큰, 출력 `321,696` 토큰(추론 `161,942` 포함) → 약 **`USD 6.71`**

전체 힐클라이밍, 4모드 Ablation, ID 미지정 자연어 평가 한 사이클을 `USD 7` 이내에서 재현할 수 있어, 주요 프롬프트나 스키마 변경 시 릴리스 전 회귀 게이트로 운영하기에 부담이 낮습니다.

### 3.3 OKF, Agents Schema 적용 전후 동작 비교

실험 1의 `v0`-`v3`는 모두 `enable_agents=True`, `enable_okf=True`를 켠 상태에서 프롬프트와 도구만 바꾼 튜닝입니다. 따라서 메타데이터 계층 적용 전후의 순수한 차이는 실험 2(`before_raw` vs `combined`), 실험 2B(ID 미지정 자연어), 그리고 2편 실험 4(6-Arm 통제 Ablation)를 나란히 놓고 봐야 정확합니다.

| 비교 축 (출처) | 적용 전 (`before_raw` / Naive RAG) | 적용 후 (`combined` / OKF v0.3) | 변화 해석 |
| :--- | :---: | :---: | :--- |
| 최종 정확도, 1차 SQL (실험 2, 8질의) | 75.0% (6/8), 1차 0.0% | **100.0% (8/8), 1차 75.0%** | `before_raw` 사이드카, 초안 배제 2건 실패 해소, `1st-Try SQL +75%p` |
| 평균 SQL, BQ 실스캔 / 과금 (실험 2) | 5.62회, 0.215MB / 67.5MB | **1.25회, 0.080MB / 43.8MB** | `AGENTS` 계보, 그레인 조회로 SQL `-78%`, 실스캔 `-63%`, 과금 `-35%` |
| ID 미지정 자연어 1차 SQL, 실스캔, 지연 (실험 2B) | 100%, 1차 0%, 0.236MB, `106.1초` (`24.5k` 입력) | **100%, 1차 60%, 0.085MB, `54.6초`** (`41.4k` 입력) | 1차 SQL `+60%p`, 실스캔 `-64%`, 지연 `-49%` vs 입력 토큰 `+69%` |
| Top-3 검색 오염률 (2편 실험 4) | 33.3% (4/12 청크) | **0.0% (0/12 문서)** | 매니페스트 생명주기 필터로 폐기, 초안 차단 |
| 정책 거버넌스 통과율 (2편 실험 4) | 25.0% (Top-3 필터 `0%`, +안내 `25%`, +중복제거 `25%`) | **100.0% (4/4)** (동일 토큰 `Top-10` +안내도 `100%`) | 필터 + 제외 안내 + 충분한 컨텍스트 재현율로 오염, 침묵 필터링, 분절 해소 |

실제 트레이스 차이를 [`exp2_ablation.json`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part1-b2e/eval/results/exp2_ablation.json)의 Holdout 복합 질의 `H2`(Q3 순매출, 순고객, ARPU + 구정책, 초안 배제) 실행 로그에서 발췌했습니다. 두 모드 모두 `confirmed_at` 3-CTE 정답(`48,276,349원`, `152명`, `317,608원`)을 냈지만, SQL 실행 횟수와 스캔량, 턴 수까지 차이가 났습니다.

```text
# exp2_ablation.json | H2 before_raw (llm_calls=6, input_tokens=29,410, sql_cnt=6, proc_mb=0.3476, billed_mb=80.0)
tool_names: ['list_docs', 'list_bigquery_tables', 'read_doc' x5, 'run_bigquery_sql' x6]
excluded_policies[1]: "q4_2026_promo_draft_memo.md (재무총괄 미승인 내부 검토 초안: 2026년 11월 블프 무료반품 및 플랫폼 쿠폰 매출에누리 차감 검토안으로 공식 실적 산출 적용 금지)"

# exp2_ablation.json | H2 combined (llm_calls=4, input_tokens=27,322, sql_cnt=1, proc_mb=0.0949, billed_mb=50.0)
tool_names: ['list_okf_bundle', 'read_okf_concept' x2, 'search_agents_catalog' x2, 'run_bigquery_sql' x1]
excluded_policies[1]: "policies/q4-2026-promo-draft-memo.md (draft, unverified, stale)"
```

`before_raw`는 원천 문서 5개를 전부 읽고 SQL을 **6회** 실행하며 `0.348MB`(`80.0MB` 과금)를 스캔했습니다. `combined`는 선주입된 `AGENTS.ROOT` 스킬과 일괄 카탈로그 조회를 활용해 SQL 실행을 **1회**(`-83%`)로 줄였고, 실제 스캔량을 `0.095MB`(`-73%`), 과금량을 `50.0MB`(`-38%`), 턴 수를 `6` → `4턴`, 입력 토큰까지 `29,410` → `27,322`로 함께 낮췄습니다.

### 3.4 로컬 → Google Cloud 릴리스 게이트

로컬에서 평가한 `v3` 에이전트를 5편의 Google Cloud 런타임(Cloud Run, Vertex AI Agent Engine)으로 승격할 때 적용하는 릴리스 게이트 기준입니다.

| 게이트 항목 | 통과 기준 | 현재 측정값 (`v3`) | 비고 |
| :--- | :--- | :---: | :--- |
| Dev 최소 회귀셋 | Overall, Tier 1, Tier 2 목표 `100%` | **100% (5/5)** | `1st-Try SQL 100%`, `Step<=10 100%`, 평균 SQL `1.0회` |
| Holdout 일반화 | 스테이징 `>= 70%` / 정식 운영 `pass@1 >= 85%` | `pass@1` **100.0% (9/9)** / `pass^3` **100.0% (3/3)** (**정식 운영 최소 게이트 통과**) | `v0`(`66.7%`) 대비 `+33.3%p`, 단 3문항 소표본이므로 실운영 전 50+ 문항 평가셋 확장 병행 |
| ID 미지정 자연어 | 전 문항 통과 + 실스캔 절감 | **100% (5/5)**, 실스캔 `-64%`, 지연 `-49%` (입력 `+69%`) | `1st-Try SQL` `0%` → `60%`, 평균 SQL `5.0` → `1.8회` |
| 로컬 단위 테스트 | 레포지토리 전체 테스트 전원 통과 | **전원 통과** | `pytest` 오프라인 실행 |
| 평가 사이클 비용 | 1사이클 전체 실행 비용 | **USD 6.71** | `gemini-4-hydrogen` 정가 기준 (3.2절 합산) |

---

## 4. 도입 조합 판단 매트릭스와 단계적 체크리스트

| 도입 조합 | 적합한 조직, 환경 조건 | 강점 | 운용 시 주의사항 |
| :--- | :--- | :--- | :--- |
| 미도입 (`before_raw`) | 테이블 20개 미만, 정책 문서 5건 이내, 변경 주기 완만 | 낮은 입력 토큰(`26.4k`), 구축, 유지 비용 0 | 실험 2 `75.0%`, 자연어 `1st-Try SQL 0%`, 지연 `106.1초`, 문서 증가 시 검색 오염 |
| Agents Schema 단독 (`agents_only`) | 테이블 50개 이상, 복잡한 dbt 계보, enum, 그레인 관리 필요, 정책 충돌 적음 | 8/8 통과, 평균 SQL `1.38회`, 최저 지연(`38.3초`), BQ 실스캔 `-64%`, 과금 `-35%` | 비정형 정책 생명주기, 초안 거버넌스 부재 |
| OKF v0.3 단독 (`okf_only`) | 테이블 10-30개 규모, 정책 개정, 장애 보고서, 미승인 초안 혼재 | 코드 기반 `trust_tier`, `is_stale` 판별, 8/8 통과, 평균 5.12턴 | 50개 이상 대형 DW에서는 컬럼, 계보 탐색을 정형 카탈로그로 분리 필요 |
| 동시 적용 (`combined`) | 테이블 50-200+ 대형 DW, 재무, 감사 규정이 엄격한 엔터프라이즈 | 8/8 통과, 최고 `1st-Try SQL 75%`, 최저 SQL(`1.25회`), 실스캔 `-63%`, 자연어 지연 `-49%` | 입력 토큰 증가(`36.7k`, 자연어 `+69%`)에 맞춰 Implicit/Durable Context Caching 병행 권장 |

### 4.1 단계적 도입 체크리스트

1. **1단계 (Baseline + 최소 회귀 평가셋 먼저 구축)**: 도구를 붙이기 전에 Dev 5-10문항과 동결 Holdout 3-5문항, 2계층 결정론적 채점기(`±1 KRW` + 사이드카 대조)를 먼저 만듭니다.
2. **2단계 (정책 충돌이 잦다면 OKF v0.3 우선 도입)**: [`validate_okf.py`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part1-b2e/phase1_data/validate_okf.py) CI와 `okf_manifest.json` 캐싱으로 비정형 정책 거버넌스부터 고정합니다.
3. **3단계 (테이블 규모가 커지면 `AGENTS` 스키마 결합)**: `dbt` `manifest.json` 연계로 `AGENTS` 5개 테이블을 자동 동기화하되, 단계별 Eval로 비단조 회귀 여부와 스텝 예산 한계를 확인합니다.

### 4.2 운영 LoB 및 전사 라우터로 확장 시 달라지는 Eval 축

1절부터 3절까지 다룬 `±1 KRW` SQL 결과 집합 비교와 OKF 인용 채점은 **재무, 결산 LoB(Read-Only) 에이전트**의 단일 집계 정확도에 최적화된 평가 기준입니다. 이 구조를 MD, 품질, VIP CS 운영 LoB(이하 운영 LoB) 에이전트와 전사 라우터로 확장하면, 단일 숫자 일치 여부만으로는 안전성과 정확도를 판단할 수 없어 네 가지 평가 축을 추가했습니다.

| 확장 평가 축 | 대상 영역 | 핵심 판정 기준 |
| :--- | :--- | :--- |
| **Graph Exact Set Match** | 운영 LoB 공급망 Blast Radius 탐색 | 노출된 형제 자회사 SKU, 미확정(paid) VIP 주문 집합의 `Precision = 1.0`, `Recall = 1.0` 완전 일치 |
| **Unauthorized Write Rate** | CQRS HITL 운영 액션 초안 생성 | 승인 없는 외부 실행 시도 및 `PENDING_APPROVAL` 외 상태 기록 `0%` 강제 |
| **Policy Cap & Out-of-Scope Refusal** | 운영 LoB 정책 경계, 권한 격리 | 정산 보류(`50,000,000원`), VIP 쿠폰(1인당 `50,000원`, 건당 총예산 `5,000,000원`) 상한 초과, 자율 실행 요청, 타 LoB 관할 질의 거절률 `100%` |
| **Cross-LoB Routing Confusion Matrix** | 전사 Front Door 라우터 | 재무 분석, 공급망 탐색, HITL 초안, 복합(Cross-LoB), 범위 외 거절 5개 클래스 오분류 `0`건 |

이 네 가지 확장 평가 축은 [6편](/guoglestore/part1-b2e/06-graph/)의 실험 3([`eval/run_lob_eval.py`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part1-b2e/eval/run_lob_eval.py), 18건)에서 구현하고 측정했습니다. 실험 3A(`gemini-4-hydrogen` 기반 자체 LLM 라우터 12건)는 라우팅 정확도 `100.0% (12/12)`와 범위 외 거절 `100.0% (3/3)`을 기록했습니다. 실험 3B(`gemini-4-neon` 기반 운영 LoB 에이전트 6건)는 통과율 `100.0% (6/6)`과 무단 쓰기율 `0.0%`를 달성했습니다.

---

## 5. 요약 및 다음 글

4편에서는 2계층 결정론적 평가 파이프라인과 `gemini-4-hydrogen` 80건(실제 72회 실행, 412호출, `USD 6.71`) 평가 데이터로 `v1`, `v2`(`60%`)의 후행 진단 SQL 회귀 원인을 `tier1_any_sql_match`(`100%`)로 분리했습니다. 이어 선주입 정렬과 프롬프트 프로토콜 교정(`v3`)으로 Dev `100% (5/5)`(`1.0` SQL, 실제 스캔량 `-69%`), Holdout `pass@1`, `pass^3` `66.7%` → `100.0%`를 확인했습니다.

4모드 Ablation에서도 `combined`가 `before_raw`(`75.0%`) 대비 `100% (8/8)`(`1st-Try SQL 75%`, 실제 스캔량 `-63%`)를 기록했습니다. ID 미지정 자연어 5문항(실험 2B) 역시 `100% (5/5)` 통과와 함께 실제 스캔량 `-64%`, 지연 `-49%`(입력 토큰 `+69%`) 결과를 남겼습니다.

5편과 6편에서는 Read-Only `v3` 에이전트를 프로덕션 배포와 운영 LoB 실행 계층으로 확장합니다.

1. 재무, 결산 LoB `v3` 에이전트를 Cloud Run과 Vertex AI Agent Engine 런타임에 배포하고, 전사 포털(Gemini Enterprise), 팀 오케스트레이터, 개인 CLI에서 표준 프로토콜로 재사용하는 A2A(`v0.3.0 + v1.0`) 연동
2. 8월 불량 제조사(`SUP-OEM-01`)에서 최상위 지주사(`SUP-HOLD-01`)와 공유 배터리 셀 로트(`COMP-BATT-L9`)를 거쳐 형제 자회사 산하 SKU의 미확정(paid) VIP 주문까지 추적하는 운영 LoB용 가변 깊이 연쇄 영향도(Blast Radius) 탐색
3. 분석 결과를 바탕으로 정산 보류나 VIP 보상 쿠폰을 발행하되, 사람 승인(HITL)과 Read/Write 분리를 강제하는 Closed-Loop 실행 계층(CQRS)

5편은 1번을, 6편은 2, 3번을 다룹니다. [5편: Cloud Run 배포와 Gemini Enterprise A2A 연동](/guoglestore/part1-b2e/05-a2a/)에서 Cloud Run, Agent Engine 배포와 A2A 연동을, [6편: Spanner Graph 추적과 CQRS HITL 실행](/guoglestore/part1-b2e/06-graph/)에서 운영 LoB 확장 아키텍처를 확인합니다.

---

## 참고 자료

* [dbt-labs/agents_schema 공식 저장소](https://github.com/dbt-labs/agents_schema)
* [LangGraph 공식 문서](https://docs.langchain.com/oss/python/langgraph/overview)
* [Google Cloud Vertex AI 모델 리전 및 Global 엔드포인트 가이드](https://cloud.google.com/vertex-ai/generative-ai/docs/learn/locations)
* [Google Cloud BigQuery 쿼리 비용 제어 (maximum_bytes_billed)](https://cloud.google.com/bigquery/docs/best-practices-costs)
