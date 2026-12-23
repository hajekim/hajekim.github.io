---
layout: post
title: "구오글스토어 리테일 AI 에이전트 1편: 한국 리테일 정형 데이터 설계 및 관리 (BigQuery와 dbt Agents Schema)"
date: 2026-12-22 17:00:00 +0900
categories: data
tags: [BigQuery, "Google Cloud", dbt, "Agents Schema", "Data Modeling", "Korean Retail", "Context Engineering"]
description: "한국 온·오프라인 리테일 시나리오 구오글스토어(GuogleStore)를 기준으로 BigQuery 원천·마트 스키마와 dbt Agents Schema(AGENTS 5개 테이블)를 설계하고, 부가가치세법 제29조 제5항 공급가액 공식·사내 인식 시점 분리와 Local-First 검증에서 Google Cloud 배포까지 정리했습니다."
---

기업 데이터 웨어하우스 위에 AI 분석 에이전트를 올릴 때 가장 먼저 부딪히는 벽은 LLM 성능이 아니라 **정형 데이터와 메타데이터의 설계 상태**입니다. 원천 테이블에 결제 웹훅 중복이 섞여 있거나, 부가가치세와 쿠폰 차감 규칙이 SQL 바깥의 구두 관행으로만 남아 있으면 어떤 최신 모델을 붙여도 매출 숫자가 틀어집니다.

이번 7편 시리즈에서는 한국 온·오프라인 통합 리테일 커머스 **구오글스토어**(GuogleStore)를 가상 시나리오로 삼습니다. 정형·비정형 데이터 설계부터 LangChain + LangGraph 에이전트 개발, 평가(Eval)와 프롬프트 힐클라이밍, Cloud Run·Gemini Enterprise A2A 배포, 온톨로지·그래프DB·CQRS HITL 확장, 참조 아키텍처 총정리까지 한 흐름으로 다룹니다.

1편에서는 동반 코드 레포지토리 `hajekim/gougle-store`의 `phase1_data/` 구현을 기준으로 **BigQuery 원천·마트 스키마**와 **한국 리테일 회계·정합성 계약**을 설계합니다. 이어서 **dbt Agents Schema**(`AGENTS` 5개 테이블) 구성과 로컬 무과금 검증에서 Google Cloud 배포까지의 흐름을 정리합니다.

<!--more-->

> **시리즈 구성: 구오글스토어(GuogleStore) 리테일 AI 에이전트 아키텍처 (OKF v0.3 + dbt Agents Schema 기반 공통 컨텍스트 + LoB별 특화 에이전트 + 단일 진입점)**
> 1. **1편 (현재 글 · 공통 데이터 기반)**: 한국 리테일 정형 데이터 설계 및 관리 (BigQuery와 dbt Agents Schema)
> 2. **2편 (공통 지식 기반)**: [비정형 도메인 지식 설계 및 관리 (Cloud Storage와 OKF v0.3)](/data/2026/12/22/guoglestore-02-gcs-okf-v03-knowledge/)
> 3. **3편 (재무·결산 LoB 에이전트)**: [LangChain + LangGraph 에이전트 개발 및 운용 아키텍처 (v0 Baseline 구축과 모델·스택 선택 기준)](/data/2026/12/22/guoglestore-03-langchain-langgraph-agent-v0/)
> 4. **4편 (재무·결산 LoB 검증)**: [에이전트 평가(Eval) 설계와 프롬프트 힐클라이밍(Hill-Climbing) 실전](/data/2026/12/22/guoglestore-04-agent-eval-prompt-hill-climbing/)
> 5. **5편 (전사 단일 진입점 배포)**: [Agent Runtime·Cloud Run 배포와 Gemini Enterprise A2A 연동](/data/2026/12/22/guoglestore-05-agent-runtime-cloud-run-gemini-enterprise-a2a/)
> 6. **6편 (MD·품질·VIP CS 운영 LoB 확장)**: [온톨로지·Spanner Graph Blast Radius와 CQRS HITL 실행](/data/2026/12/22/guoglestore-06-ontology-spanner-graph-cqrs-hitl/)
> 7. **7편 (참조 아키텍처 총정리)**: [범용 엔터프라이즈 AI 에이전트 참조 아키텍처와 Google Cloud 구성 총정리](/data/2026/12/22/guoglestore-07-reference-architecture-google-cloud/)
>
> **동반 코드 · 에이전트 실습 레포**: [github.com/hajekim/gougle-store](https://github.com/hajekim/gougle-store)에 코딩 에이전트용 작업 가이드([AGENTS.md](https://github.com/hajekim/gougle-store/blob/main/AGENTS.md))와 `dbt-duckdb`·47개 무과금 테스트를 함께 담았습니다. 독자의 개발 에이전트나 로컬 환경에서 바로 클론해 재현할 수 있습니다.

---

## 1. 구오글스토어 시나리오와 SSOT 책임 경계

구오글스토어 시나리오는 한국 리테일 커머스 데이터팀이 프로덕션에서 마주하는 회계·운영 마찰을 반영해 설계했습니다. 결정론적 시드(`SEED = 20260815`)로 2026년 1월부터 9월까지의 주문·주문상세·반품·공급사 데이터를 생성하므로, 로컬과 Google Cloud 환경 어디에서 실행해도 동일한 Ground Truth 집계 결과를 재현합니다.

> **규모 전제**: 여기서 다루는 8개 테이블(`guoglestore_raw` 7개 + `guoglestore_mart` 1개)은 200개 이상 테이블과 수십 개 정책 문서가 공존하는 엔터프라이즈 DW에서 핵심 마찰 구간만 추출한 축소 구성입니다. 테이블이 20개 미만이고 정책 변경이 드문 소규모 팀이라면 별도 카탈로그나 OKF 번들 없이 시스템 프롬프트만으로도 충분합니다. 실제로 이 8개 테이블 구성에서는 4편의 4모드 비교에서도 메타데이터 유무에 따른 정확도 차이가 크지 않았으며(전 모드 100%), 메타데이터 계층의 이점은 테이블·문서 규모와 거버넌스 요구가 커질수록 나타난다는 가설입니다.

### 1.1 재현한 4가지 한국 리테일 마찰

1. **PG 웹훅 중복 적재와 1:N 조인 팬아웃(Fan-out)**: `2026-08-15` 광복절 빅세일 피크 타임에 온라인 자사 앱(`own_app`) 결제 웹훅이 타임아웃 재전송되면서 `raw_orders`에 18개 주문, 24개 중복 행이 쌓였습니다. 중복을 제거하지 않고 `raw_order_items`와 조인하면 주문 총액과 GMV가 정확히 `4,535,000원` 과대 계상됩니다.
2. **구정책 폐기와 부가세법·사내 인식 시점 분리**: 2025년 구정책(`deprecated`)은 UTC 결제일 기준, VAT 포함, 쿠폰 구분 없이 실결제액을 매출로 잡았습니다. 반면 2026년 현행 정책(`stable`, `human-reviewed`)은 부가가치세법 제29조 제5항에 따라 자사 부담 쿠폰(매출에누리) 선차감 후 `/ 1.1`로 공급가액을 환산합니다. 매출 인식 시점(KST `Asia/Seoul` 구매확정 기준)과 반품완료월(`completed_date`) `UNION ALL` 차감은 구오글스토어 사내 회계 정책(K-IFRS 1115 해석 가정)으로 분리해 적용합니다.
3. **미승인 초안 메모의 혼입**: 2026년 Q4 블랙프라이데이 무료반품 확대와 네이버 스마트스토어 플랫폼 쿠폰 회계 변경을 검토하는 내부 메모가 `status: draft` 및 `verified.at < generated.at`(`unverified`) 상태로 저장소에 공존합니다.
4. **3단계 공급망 계층과 공용 배터리 셀 연쇄 품질 이슈**: 지주회사(`SUP-HOLD-01`) 산하 OEM(`SUP-OEM-01`)의 `SKU-ELEC-001`(에어버즈 프로 2)에서 8월 불량(`defective`, `claim_severity = 'high'`) 반품이 16건 발생했습니다. 이 결함 배터리 셀 로트(`COMP-BATT-L9`)는 형제 자회사(`SUP-SUB-02`)의 `SKU-LIV-001`(구오글 무선 공기청정기 미니)과 산하 OEM(`SUP-OEM-03`)의 `SKU-LIV-002`(구오글 무선 무드램프 L2)에도 공유됩니다. 두 공용 부품 SKU에 미확정(`paid`) VIP 주문 16건(VIP 고객 15명)이 노출되어 있으며, 이 관계는 6편 그래프DB(Blast Radius)에서 그대로 활용합니다.

이 시나리오는 PG·오픈마켓 수수료, 정산 주기, 세금계산서·현금영수증 발행은 모델링하지 않습니다. 플랫폼 부담 쿠폰 회계 처리도 구오글스토어 사내 가정입니다.

### 1.2 공통 데이터 기반과 LoB별 특화 에이전트 설계 축

실제 기업 환경에서는 하나의 만능 에이전트에 재무 결산, 공급망 품질 추적, 정산 보류·쿠폰 발행까지 모두 몰아넣지 않습니다. 구오글스토어는 **전사 공통 데이터·지식 기반**(1-2편)을 한 번 탄탄하게 세운 뒤, 그 위에 올라가는 에이전트를 **LoB(Line of Business) 페르소나별**로 분리 설계하고 **Gemini Enterprise + A2A**를 단일 진입점(Front Door)으로 묶습니다.

| 계층 / LoB 페르소나 | 핵심 업무와 우선 가치 | 에이전트 설계·권한·검증 방향 | 시리즈 범위 |
| :--- | :--- | :--- | :---: |
| **전사 공통 기반** | 정형 스키마·회계 계약과 비정형 정책 생명주기 SSOT 유지 | BigQuery `AGENTS` 5개 테이블 + Cloud Storage `OKF v0.3` 번들 | 1-2편 |
| **재무·결산 LoB** (FP&A / Revenue Accounting) | 채널·SKU별 GMV·순매출 산출, PG 중복 장애 정량화, 미승인 초안 차단 (1원 정확성·감사 추적 우선) | Read-Only BigQuery IAM 격리 + 구조화 출력(`AgentResponse`) + 2계층 결정론적 Eval(`±1 KRW`) + Cloud Run/Agent Engine A2A 배포 | 3-5편 |
| **MD·품질·VIP CS 운영 LoB** (Merchandising / QA, 이하 운영 LoB) | 불량 SKU 공용 부품(`COMP-BATT-L9`) 연쇄 영향도 추적, 정산 보류·VIP 보상 쿠폰 조치 (신속 대응·승인 격리 우선) | Spanner Graph 양방향 가변 깊이 탐색 + CQRS Write Plane + LangGraph `interrupt()` HITL 승인 게이트 | 6편 |

### 1.3 정형(`AGENTS`) vs 비정형(`OKF v0.3`) SSOT 경계

정형 스키마 메타데이터와 비정형 정책 문서를 한쪽에 몰아넣거나 양쪽에 복제하면 곧바로 드리프트가 발생합니다. 구오글스토어 아키텍처는 단일 진실 원천(SSOT) 원칙에 따라 두 계층의 책임을 엄격히 분리합니다.

* **BigQuery `AGENTS` 데이터셋 (정형 계층 SSOT)**: 물리 테이블·컬럼 스키마, 테이블 그레인(grain), 기본키·외래키, 모델 간 DAG 계보, 저카디널리티 enum 목록, 그리고 SQL 위생 규칙(중복 제거·마트 우선 조회)을 담당합니다. 정책 개정 이력이나 장애 상세 서술은 넣지 않습니다.
* **Cloud Storage `OKF v0.3` 번들 (비정형 계층 SSOT)**: 2026 현행 정책, 2025 폐기 정책(`superseded_by`), 8월 장애 사후보고서, 미승인 Q4 초안의 생명주기와 3단계 신뢰 등급을 담당합니다. 컬럼 전체 목록을 복제하지 않고 `bigquery://<PROJECT_ID>/...` URI로 물리 테이블만 교차 참조합니다.

아래 그림은 두 계층의 책임 경계와 교차 참조 방향을 보여 줍니다.

![구오글스토어 이중 컨텍스트 아키텍처와 SSOT 책임 경계](/assets/image/posts/guoglestore/01a-guoglestore-data-architecture.svg)

---

## 2. 검증된 기술 스택과 채택 근거

시리즈 전체에서 사용하는 핵심 스펙과 라이브러리는 2026년 12월 기준 최신 안정 릴리스로 확인해 고정했습니다.

| 구분 | 채택 대상 및 버전 | 확인 내용 및 채택 근거 |
| :--- | :--- | :--- |
| 정형 메타데이터 규격 | `dbt-labs/agents_schema` (`v0.0.11`) | 대문자 `AGENTS` 5개 테이블 규격, BigQuery 네이티브 `JSON`·`ARRAY<STRING>` 매핑 지원 |
| 비정형 지식 규격 | `OKF v0.3` (`SPEC.md` 기준) | `okf_version: "0.3"`, `status` 생명주기, `verified.at >= generated.at` 기반 결정론적 신뢰 판별 |
| 데이터 웨어하우스 SDK | `google-cloud-bigquery==3.47.2` | 네이티브 `JSON` 적재(`load_table_from_json`), `maximum_bytes_billed` 비용 가드레일 지원 |
| 변환·카탈로그 생태계 | `dbt-core==1.12.8`, `dbt-duckdb==1.12.0`, `dbt-bigquery==1.12.5` | `dbt_project/` 마트 SQL 빌드·86개 데이터 테스트 및 `target/manifest.json` 자동 파싱 (로컬은 `dbt-duckdb`, 라이브는 격리 환경 `dbt-bigquery`) |
| 스토리지·검증 런타임 | `google-cloud-storage==3.18.2`, `pydantic==2.14.4` | OKF 번들 및 `okf_manifest.json` 배포, 3편 구조화 출력 사이드카 기반 |

---

## 3. BigQuery Raw(7) 및 Mart(1) 설계와 한국 리테일 회계 계약

원천 스키마에는 한국 리테일 회계 규칙과 함께, 추후 공급망 그래프 탐색에 쓰일 3단계 공급사 계층 및 공용 부품 관계를 처음부터 포함했습니다. 모든 원천 금액 컬럼(`*_krw`)은 **부가가치세(VAT 10%) 포함 원화 정수**(`INT64`)로 통일하고, 월별 집계 타임존은 **`Asia/Seoul`**(KST)로 고정합니다.

### 3.1 `guoglestore_raw` 7개 테이블과 `guoglestore_mart` 1개 테이블

| 데이터셋 | 테이블 | 행 수 | 핵심 컬럼 및 설계 의도 |
| :--- | :--- | ---: | :--- |
| `guoglestore_raw` | `raw_stores_channels` | 6 | `channel_id`, `channel_type`(`own_app`, `naver_smartstore`, `offline_store`), `region` |
| `guoglestore_raw` | `raw_suppliers` | 12 | `supplier_id`, `parent_supplier_id`, `tier`(`holding`, `subsidiary`, `oem`), `owner_md` (3단계+형제 자회사 계층) |
| `guoglestore_raw` | `raw_products` | 12 | `sku_id`, `supplier_id`, `category_l1`(`electronics`, `living`, `beauty`), `list_price_krw`, `cost_krw`, `shared_component_id`(`COMP-BATT-L9` 공용 부품 로트) |
| `guoglestore_raw` | `raw_customers` | 188 | `customer_id`, `membership_tier`(`vip`, `gold`, `silver`), `is_internal_test` (사내 QA 8개 계정 포함) |
| `guoglestore_raw` | `raw_orders` | 921 | `order_event_id`(PK), `order_id`(정규 주문 키, 중복 제거 후 897건), `gross_order_amount_krw`, `company_coupon_krw`, `platform_coupon_krw`, `customer_paid_krw` |
| `guoglestore_raw` | `raw_order_items` | 1,376 | `order_item_id`(PK), `order_id`, `sku_id`, `item_gross_krw`, `item_company_coupon_krw`, `item_platform_coupon_krw`, `item_status`(부분취소 표현) |
| `guoglestore_raw` | `raw_returns_claims` | 105 | `return_id`, `order_item_id`, `return_reason`, `refund_status`, `refund_amount_krw`, `completed_date`, `claim_severity` |
| `guoglestore_mart` | `mart_retail_net_revenue_monthly` | 160 | `revenue_month`(KST 월초), `channel_id`, `category_l1`, `distinct_customers`(Non-additive), `gmv_krw`, `net_recognized_revenue_krw`, `completed_refund_supply_krw`, `company_coupon_krw` |

### 3.2 팬아웃 방지, 부가가치세법·사내 인식 시점 분리, `UNION ALL` 반품 귀속

리테일 SQL에서 가장 흔한 오류는 두 가지입니다. `raw_orders`와 `raw_order_items`를 중복 제거 없이 조인해 주문 금액이 부풀어 오르는 팬아웃(Fan-out) 오류와, 교차월 반품을 원 주문월에서 잘못 차감하는 오류입니다. 구오글스토어의 회계 계약은 네 가지 규칙으로 고정했습니다.

1. **선중복제거 후 1:N 조인**: `raw_orders`는 불변(append-only) PG 웹훅 로그입니다. `raw_order_items`와 조인하기 전에 `QUALIFY ROW_NUMBER() OVER (PARTITION BY order_id ORDER BY updated_at DESC, order_event_id DESC) = 1`로 정규 주문 1건만 추립니다. 주문 헤더 금액과 아이템 안분 합계는 100% 일치하도록 생성기 불변식으로 강제합니다.
2. **부가가치세법 제29조 제5항(공급가액)과 사내 회계 정책(인식 시점) 분리**: 공급가액 계산 근거와 매출 인식 시점 근거를 구분해 적용합니다. 자사 부담 쿠폰(`item_company_coupon_krw`)을 매출에누리로 선차감한 뒤 `/ 1.1`로 공급가액을 환산하는 부분은 부가가치세법 제29조 제5항에 따릅니다. 반면 결제 완료가 아닌 KST 구매확정 시점에 매출을 인식하고 반품완료월에 차감하는 기준은 구오글스토어 사내 회계 정책(K-IFRS 1115 해석 가정)입니다.
   * **GMV(거래액, VAT 포함, KST 결제월 기준)**: `is_internal_test = FALSE`, `order_status IN ('paid', 'confirmed') AND item_status != 'canceled'` 대상 `SUM(item_gross_krw)`
   * **주문월 인식 매출(공급가액, KST 구매확정 기준)**: `item_status IN ('confirmed', 'returned')` 대상 `ROUND((item_gross_krw - item_company_coupon_krw) / 1.1)`. 플랫폼 부담 쿠폰(`item_platform_coupon_krw`)은 네이버 스마트스토어 정산 시 보전받는 금액이므로 차감하지 않습니다.
   * **반품완료월 차감 매출(공급가액, `completed_date` 월 기준)**: `refund_status = 'completed'` 대상 `ROUND(refund_amount_krw / 1.1)` (`pending`, `rejected` 제외).
3. **`UNION ALL` 기반 월 순매출 합산**: 주문월 인식 매출 CTE와 반품완료월 차감 CTE를 `(revenue_month, channel_id, category_l1)`로 각각 집계한 뒤 `UNION ALL` + `GROUP BY`로 합산합니다. 8월 말에 구매확정된 주문이 9월에 반품 완료되는 교차월 반품이 존재하므로, 단순 `LEFT JOIN` 차감을 쓰면 월별 귀속이 깨집니다.
4. **Non-additive `distinct_customers` 규칙**: 마트의 `distinct_customers`는 주문월 CTE의 구매확정 고객 수(`COUNT(DISTINCT customer_id)`)로만 산출하고 반품 CTE에서는 `NULL`로 둡니다. 동일 고객이 같은 달에 여러 채널이나 카테고리에서 구매할 수 있으므로, 전사 순고객 수나 ARPU를 구할 때 `SUM(distinct_customers)`로 합산하지 말고 원천 테이블에서 재집계해야 합니다.

아래 그림은 GMV와 순매출 산출 경로, 그리고 `UNION ALL` 반품 귀속 흐름을 정리한 것입니다.

![한국 부가가치세법 기반 GMV vs 순매출 산출 및 UNION ALL 귀속 흐름](/assets/image/posts/guoglestore/01b-korean-retail-vat-union-flow.svg)

실제 BigQuery 마트 검증에 사용하는 핵심 SQL 패턴은 아래와 같습니다.

```sql
WITH deduped_orders AS (
  SELECT *
  FROM `<PROJECT_ID>.guoglestore_raw.raw_orders`
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY order_id
    ORDER BY updated_at DESC, order_event_id DESC
  ) = 1
),
order_month_cte AS (
  SELECT
    DATE_TRUNC(DATE(o.ordered_at, 'Asia/Seoul'), MONTH) AS revenue_month,
    o.channel_id,
    p.category_l1,
    SUM(CASE WHEN o.order_status IN ('paid', 'confirmed') AND i.item_status != 'canceled'
             THEN i.item_gross_krw ELSE 0 END) AS gmv_krw,
    SUM(CASE WHEN i.item_status IN ('confirmed', 'returned')
             THEN CAST(ROUND((i.item_gross_krw - i.item_company_coupon_krw) / 1.1) AS INT64)
             ELSE 0 END) AS recognized_supply_krw,
    0 AS completed_refund_supply_krw
  FROM deduped_orders o
  INNER JOIN `<PROJECT_ID>.guoglestore_raw.raw_customers` c ON o.customer_id = c.customer_id
  INNER JOIN `<PROJECT_ID>.guoglestore_raw.raw_order_items` i ON o.order_id = i.order_id
  INNER JOIN `<PROJECT_ID>.guoglestore_raw.raw_products` p ON i.sku_id = p.sku_id
  WHERE c.is_internal_test = FALSE
  GROUP BY 1, 2, 3
),
refund_month_cte AS (
  SELECT
    DATE_TRUNC(r.completed_date, MONTH) AS revenue_month,
    o.channel_id,
    p.category_l1,
    0 AS gmv_krw,
    0 AS recognized_supply_krw,
    SUM(CAST(ROUND(r.refund_amount_krw / 1.1) AS INT64)) AS completed_refund_supply_krw
  FROM `<PROJECT_ID>.guoglestore_raw.raw_returns_claims` r
  INNER JOIN deduped_orders o ON r.order_id = o.order_id
  INNER JOIN `<PROJECT_ID>.guoglestore_raw.raw_customers` c ON o.customer_id = c.customer_id
  INNER JOIN `<PROJECT_ID>.guoglestore_raw.raw_products` p ON r.sku_id = p.sku_id
  WHERE r.refund_status = 'completed' AND c.is_internal_test = FALSE
  GROUP BY 1, 2, 3
)
SELECT
  revenue_month,
  SUM(gmv_krw) AS gmv_krw,
  SUM(recognized_supply_krw) - SUM(completed_refund_supply_krw) AS net_recognized_revenue_krw,
  SUM(completed_refund_supply_krw) AS completed_refund_supply_krw
FROM (SELECT * FROM order_month_cte UNION ALL SELECT * FROM refund_month_cte)
GROUP BY 1
ORDER BY 1;
```

### 3.3 채널별 도메인 불변식

합성 데이터가 현실과 어긋나지 않도록 `phase1_data/generate_data.py`와 `tests/test_phase1_invariants.py`에 채널별 도메인 불변식을 코드로 고정했습니다.

* **8월 15일 PG 웹훅 중복**: 온라인 자사 앱(`own_app`) 결제 건에서만 발생 (`naver_smartstore` 및 오프라인 매장 무관)
* **플랫폼 부담 쿠폰**: `platform_coupon_krw > 0`은 `naver_smartstore` 채널에서만 발생
* **오프라인 직영점 제약**: `offline_store`(강남·성수·판교·센텀)에서는 온라인 전용 `naverpay` 결제와 `return_reason = 'shipping_delay'` 반품 사유 원천 차단
* **UTC-KST 월 경계 주문**: `2026-08-31T16:30:00Z`(`2026-09-01 01:30 KST`) 같은 월 경계 주문 10건을 명시적으로 포함해 UTC로 집계할 경우 오차가 드러나도록 구성

---

## 4. `dbt-labs/agents_schema` 기반 대문자 `AGENTS` 5개 테이블 설계

정형 웨어하우스 메타데이터를 에이전트가 SQL로 직접 탐색할 수 있게 표준화하는 규격이 [`dbt-labs/agents_schema`](https://github.com/dbt-labs/agents_schema)입니다. 구오글스토어에서는 BigQuery에 대문자 `AGENTS` 데이터셋을 생성하고 5개 테이블을 적재합니다.

| 테이블 | 행 수 | 역할 및 핵심 필드 |
| :--- | ---: | :--- |
| `AGENTS.ROOT` | 2 | SQL 분석 스킬(`skill/guoglestore-retail-analyst`)과 카탈로그 진입점(`catalog/guoglestore-datasets`) |
| `AGENTS.SKILL_USE` | 8 | SQL 스킬과 8개 대상 테이블(`model` 1 + `source` 7) 매핑, 마트 우선순위(`priority: 1`) 기록 |
| `AGENTS.DBT_MODEL` | 8 | `source.guoglestore.guoglestore_raw.*`(7개)와 `model.guoglestore.mart_retail_net_revenue_monthly`(1개) 등록 |
| `AGENTS.DBT_COLUMN` | 64 | 8개 테이블 전체 컬럼 타입·nullable 여부·저카디널리티 enum 목록·`shared_component_id`·Non-additive 경고 |
| `AGENTS.DBT_DEPENDENCY` | 11 | 원천 5개 → 마트 1개(`source` 계보 5건) 및 원천 간 외래키(`foreign_key` 6건) DAG 간선 |

### 4.1 실제 `dbt_project/`와 `manifest.json` 기반 `AGENTS` 자동 동기화

`hajekim/gougle-store`의 `dbt_project/`는 실제 `dbt-core==1.12.8` 프로젝트로 구성했습니다. `models/sources.yml`(원천 7개, 56개 컬럼, `not_null`/`unique`/`accepted_values` 및 6개 외래키 `relationships` 테스트)과 `models/marts/mart_retail_net_revenue_monthly.sql`을 `dbt build`로 실행하면 1개 마트 테이블과 86개 데이터 테스트가 검증되고 `target/manifest.json`이 생성됩니다. 이어서 `phase1_data/sync_agents_schema.py`가 `manifest.json`과 스킬 문서(`dbt_project/agents/guoglestore_retail_analyst.md`)를 파싱해 `AGENTS` 5개 테이블을 자동 생성합니다.

실무 관점에서 세 가지 설계 포인트를 반영했습니다.

* **이중 타깃과 의존성 격리**: 로컬 무과금 검증은 `[project.optional-dependencies] dbt-local`(`dbt-duckdb==1.12.0`)로 실행하고, `macros/sql_dialect.sql`의 2개 매크로(`kst_month_start`, `month_start`)로 BigQuery와 DuckDB 방언 차이를 흡수해 160행·9개월 전체 `±0 KRW` 완전 일치를 강제합니다. 반면 `dbt-bigquery==1.12.5`는 하위 의존성(`google-cloud-aiplatform`)이 `google-genai<3.0.0`을 요구하므로, 메인 에이전트 환경(`google-genai==3.12.0`)과 충돌하지 않도록 `uvx --from dbt-core==1.12.8 --with dbt-bigquery==1.12.5` 격리 환경에서 라이브 실행합니다.
* **원천 7개 전량 등록**: `source.guoglestore.guoglestore_raw.*` 원천 7개를 `AGENTS.DBT_MODEL`에 빠짐없이 등록합니다. 마트 모델만 넣고 원천을 생략하면 `AGENTS.DBT_COLUMN.model_unique_id` 조인 시 고아 컬럼이 생기고 `DBT_DEPENDENCY` 계보가 끊깁니다. `meta.resource_type`에 `'source'`와 `'model'`을 명시하고 DuckDB 전용 `external_location` 키는 동기화 시 제거합니다.
* **외래키 계보와 품질 테스트의 단일화**: dbt의 기본 `depends_on`은 `source → mart` 간선 5개만 기록합니다. 원천 테이블 간 6개 외래키를 `sources.yml`의 dbt `relationships` 테스트로 선언해 두면, `dbt test`가 참조 무결성을 실제 검증하는 동시에 `sync_agents_schema.py`가 같은 선언에서 `foreign_key` 간선 6개를 자동 추출해 총 11개 DAG 간선을 유지합니다.

### 4.2 BigQuery 네이티브 `JSON` 적재 함정과 enum·스킬 작성 원칙

`phase1_data/sync_agents_schema.py`를 BigQuery에 적재하면서 가장 주의해야 하는 함정은 **`meta` 컬럼의 네이티브 `JSON` 이중 인코딩**입니다.

* **함정**: `bigquery.SchemaField("meta", "JSON")` 테이블에 `client.load_table_from_json(rows, ...)`을 호출할 때 파이썬 딕셔너리를 `json.dumps(meta)`로 변환해 넘기면 안 됩니다. 문자열 리터럴로 저장되어 `JSON_VALUE`로 `owner` 키를 조회할 때 `NULL`이 반환됩니다.
* **해결**: `load_table_from_json`에는 파이썬 `dict` 객체를 그대로 전달해야 BigQuery 네이티브 `JSON` 객체로 적재됩니다. [BigQuery JSON 데이터 작업 문서](https://cloud.google.com/bigquery/docs/json-data) 기준대로 적재한 뒤, CI 스모크 테스트에서 아래 쿼리로 8건이 모두 정상 추출되는지 검증합니다.

```sql
SELECT COUNT(*) AS valid_owners
FROM `<PROJECT_ID>.AGENTS.DBT_MODEL`
WHERE JSON_VALUE(meta, '$.owner') IS NOT NULL;
```

또한 에이전트가 SQL `WHERE` 절에서 대소문자 오류(`'VIP'`, `'Own_App'`)를 내지 않도록 `AGENTS.DBT_COLUMN.description`에 저카디널리티 enum 값을 전부 소문자로 명시했습니다. `AGENTS.ROOT`의 `skill/guoglestore-retail-analyst`에는 KST 타임존, `is_internal_test = FALSE`, `QUALIFY` 중복 제거, 마트 우선 라우팅, Non-additive 경고, 부가세법 공식을 담았습니다.

실제 `AGENTS.ROOT`에 적재되는 `skill/guoglestore-retail-analyst` 본문 발췌는 다음과 같습니다.

```markdown
# GuogleStore Retail SQL Analyst Skill
## Mandatory Rules
1. Timezone: Always truncate order dates in KST (`DATE_TRUNC(DATE(ordered_at, 'Asia/Seoul'), MONTH)`).
2. Internal QA Exclusion: Always join `raw_customers` and filter `is_internal_test = FALSE`.
3. PG Webhook Deduplication: Deduplicate `raw_orders` via `QUALIFY ROW_NUMBER() OVER (PARTITION BY order_id ORDER BY updated_at DESC, order_event_id DESC) = 1` BEFORE joining `raw_order_items`.
4. Mart-First Rule: Use `mart_retail_net_revenue_monthly` for monthly/channel/category_l1 GMV and Net Recognized Revenue.
5. Non-Additive Warning: NEVER run `SUM(distinct_customers)` on the mart. Recount `COUNT(DISTINCT customer_id)` from deduped raw tables.
6. Lowercase Enums: `own_app`, `naver_smartstore`, `offline_store`, `electronics`, `living`, `beauty`, `vip`, `gold`, `silver`, ...
```

`AGENTS.DBT_COLUMN`에 적재되는 핵심 컬럼 메타데이터 예시 3행은 아래와 같습니다.

| `model_unique_id` | `column_name` | `data_type` | `description` / `meta` |
| :--- | :--- | :--- | :--- |
| `source.guoglestore.guoglestore_raw.raw_orders` | `payment_method` | `STRING` | `Lowercase enum: tosspay, naverpay, kakaopay, card (offline_store never uses naverpay).` |
| `source.guoglestore.guoglestore_raw.raw_products` | `shared_component_id` | `STRING` | `Shared hardware component lot ID (e.g. COMP-BATT-L9 battery cell lot supplied by SUP-OEM-01).` |
| `model.guoglestore.mart_retail_net_revenue_monthly` | `distinct_customers` | `INT64` | `Non-additive distinct confirmed customer count. NEVER aggregate with SUM(distinct_customers).` (`meta.non_additive: true`) |

### 4.3 LoB별 `AGENTS` 카탈로그 서브셋 노출과 접근 제어

앞선 LoB 분리 구조에 맞춰 에이전트는 업무 조직별로 나누되, 물리 원천·마트 테이블과 `AGENTS` 5개 테이블은 LoB마다 복제하지 않고 **전사 단일 SSOT**로 유지합니다. 반대로 모든 LoB 에이전트에게 전사 전체 카탈로그를 그대로 노출하면 도구·컨텍스트 노이즈가 커지고, 다른 조직의 민감 스키마까지 불필요하게 탐색하게 됩니다.

구오글스토어 확장 설계에서는 **물리 SSOT 공유와 2단계 접근 제어**로 이 문제를 해결합니다.

* **메타데이터 서브셋 노출 (dbt `tags`/`exposures` + BigQuery Authorized View)**: `dbt` 모델·소스에 LoB 태그(`finance`, `md_qa_ops`)와 `exposures`를 선언해 `AGENTS.DBT_MODEL.meta`에 반영하고, LoB별 BigQuery Authorized View(예: `AGENTS_FINANCE.*`, `AGENTS_MD_QA.*`)로 카탈로그 조회 범위 제한
* **실제 데이터 접근 제어 (BigQuery IAM + RLS/CLS)**: 카탈로그 뷰 필터링만으로는 직접 SQL 조회를 막을 수 없으므로, 원천·마트 테이블에 LoB별 서비스 계정 IAM 권한과 BigQuery 행 수준 액세스 정책(RLS)·컬럼 수준 보안(CLS) 병행 적용

| LoB 에이전트 | 노출 대상 `AGENTS` 서브셋 | 핵심 대상 테이블·스킬 | 제외 범위 |
| :--- | :--- | :--- | :--- |
| **재무·결산 LoB** (3-5편) | `tags: ['finance']` 기반 Authorized View | `mart_retail_net_revenue_monthly`, `raw_orders`, `raw_order_items`, `raw_returns_claims`, `raw_stores_channels`, `raw_customers`(PII 컬럼 CLS 마스킹) | 공급망 계층·공용 부품 상세(`raw_suppliers`, `shared_component_id`) 및 운영 쓰기 스키마 |
| **운영 LoB** (6편) | `tags: ['md_qa_ops']` 기반 Authorized View | `raw_products`, `raw_suppliers`, `raw_returns_claims`, `raw_customers`(VIP 등급), `raw_orders`(미확정 주문 상태) | 월별 회계 결산 마트 및 재무 마감 전용 스킬 |

---

## 5. Local-First 무과금 검증에서 Google Cloud 승격·배포까지

에이전트 데이터 계층을 처음부터 클라우드에서 수작업으로 맞추면 스키마 오타나 회계 산식 오류를 잡는 데 불필요한 시간과 비용이 듭니다. 구오글스토어는 **로컬 무과금 검증 → 승격 기준 확인 → Google Cloud 배포 및 라이브 스모크 테스트**의 3단계로 운영합니다.

### 5.1 1단계: 로컬 무과금 검증 (비용 0 KRW)

`hajekim/gougle-store` 레포지토리에서 아래 명령으로 데이터 생성, `AGENTS` JSONL 드라이런, 회계·채널·공급망 불변식 테스트를 클라우드 과금 없이 끝냅니다.

```bash
# 1. 결정론적 CSV, 원천 문서, Ground Truth 생성
.venv/bin/python phase1_data/generate_data.py --out-dir generated

# 2. dbt-duckdb 로컬 마트 빌드 + 86개 데이터 테스트 + target/manifest.json 생성
.venv/bin/dbt build --project-dir dbt_project --profiles-dir dbt_project --target duckdb

# 3. BigQuery 호출 없이 manifest.json 기반 AGENTS 5개 테이블 JSONL 드라이런
.venv/bin/python phase1_data/sync_agents_schema.py --dry-run-dir generated/agents_jsonl

# 4. 회계·채널·3단계 공급망·dbt 마트 0원 오차 정합성·AGENTS·OKF 불변식 일괄 테스트
.venv/bin/python -m pytest tests/test_phase1_invariants.py tests/test_dbt_parity.py -v
```

### 5.2 2단계: Google Cloud 승격 기준 (Promotion Criteria)

로컬 검증을 통과했다고 바로 클라우드에 올리는 것이 아니라, 아래 기준을 만족할 때 BigQuery 실제 환경으로 승격합니다.

| 검증 항목 | 승격 게이트 기준 |
| :--- | :--- |
| 정합성·불변식 테스트 | `pytest tests/test_phase1_invariants.py` 전 항목 통과 (헤더-아이템 안분 0원 오차, 채널 제약 100% 충족) |
| `AGENTS` 드라이런 무결성 | 5개 JSONL 생성, `DBT_MODEL` 8건(`source` 7 + `model` 1), 고아 컬럼 0건, `meta` dict 구조 확인 |
| 환경 변수·마스킹 분리 | `GOOGLE_CLOUD_PROJECT`, `GUOGLESTORE_BUCKET` 환경 변수 주입 (코드 내 프로젝트 ID 하드코딩 금지) |
| 운영 규모 판단 | 팀원·에이전트 공유 조회, BigQuery IAM Read-Only 권한 격리 및 `maximum_bytes_billed` 가드레일 필요 시 승격 |

### 5.3 3단계: BigQuery 배포 및 라이브 스모크 테스트 결과

환경 변수를 설정하고 `phase1_data/deploy_gcp.py`를 실행하면 `guoglestore_raw`(7), `guoglestore_mart`(1), `AGENTS`(5)를 일괄 적재한 뒤 라이브 스모크 테스트까지 자동으로 수행합니다(`--run-dbt` 옵션을 붙이면 마트 CSV 빠른 적재 대신 격리된 `dbt-bigquery`로 `guoglestore_mart`를 직접 빌드합니다).

```bash
export GOOGLE_CLOUD_PROJECT=<PROJECT_ID>
export GUOGLESTORE_BUCKET=<BUCKET>
.venv/bin/python phase1_data/deploy_gcp.py --run-dbt
```

라이브 BigQuery 환경에서 실행한 스모크 테스트 결과는 다음과 같습니다.

* **행 수 및 카탈로그 무결성**: 원천 7개 + 마트 1개(160행) 전량 일치, `AGENTS.DBT_COLUMN` 고아 컬럼 0건(64개 컬럼 전원 매칭), `AGENTS.DBT_DEPENDENCY` 계보 간선 11건 확인
* **네이티브 `JSON` 검증**: `AGENTS.DBT_MODEL.meta`의 `JSON_VALUE` `owner` 추출 검증 8건 전원 통과 (이중 인코딩 없음)
* **Ground Truth SQL 일치**: 2026년 1-9월 9개월 전체 BigQuery 원천 SQL 집계, 마트 테이블 합계, 파이썬 `expected_ground_truth.json` 간 오차 0 KRW
* **2026년 8월 핵심 검증 수치**: 전사 GMV `28,283,000원`, 순매출 `19,351,815원`, 반품완료월 차감 공급가액 `3,379,094원`, 8월 15일 `own_app` PG 웹훅 중복 영향 18주문 · 24행 · `4,535,000원`

위 수치는 9개월 합성 샘플(897주문) 기준이며, 실제 리테일 기업의 GMV 규모와는 다릅니다.

---

## 6. 요약 및 다음 글

정형 데이터 계층에서 `raw`와 `mart`의 회계 계약을 명확히 세우고, `dbt-labs/agents_schema`로 스키마·그레인·계보·enum·SQL 스킬을 표준화했습니다. 정형 데이터 계층의 물리 구조와 집계 위생 규칙을 BigQuery `AGENTS` 데이터셋으로 고정했습니다.

하지만 정형 카탈로그만으로는 비정형 정책의 생명주기와 신뢰 등급을 표현하기 어렵습니다. 예를 들어 "2025년 구정책은 폐기되었고 2026년 현행 정책을 써야 한다"거나 "Q4 프로모션 메모는 재무총괄 미승인 초안이므로 배제해야 한다"는 판단이 대표적입니다. 이어지는 [2편: 비정형 도메인 지식 설계 및 관리 (Cloud Storage와 OKF v0.3)](/data/2026/12/22/guoglestore-02-gcs-okf-v03-knowledge/)에서는 Cloud Storage 위에 OKF v0.3 번들을 구성하고, CI 검증과 `okf_manifest.json` 정적 인덱스로 비정형 도메인 지식을 관리하는 방법을 다룹니다.

---

## 참고 자료

* [dbt-labs/agents_schema 공식 저장소](https://github.com/dbt-labs/agents_schema)
* [Google Cloud BigQuery JSON 데이터 작업 가이드](https://cloud.google.com/bigquery/docs/json-data)
* [Google Cloud BigQuery GoogleSQL 쿼리 구문 (QUALIFY 절)](https://cloud.google.com/bigquery/docs/reference/standard-sql/query-syntax)
