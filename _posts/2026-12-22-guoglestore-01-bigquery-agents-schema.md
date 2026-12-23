---
layout: post
title: "구오글스토어 리테일 AI 에이전트 1편: 한국 리테일 정형 데이터 설계 및 관리 (BigQuery와 dbt Agents Schema)"
date: 2026-12-22 17:00:00 +0900
categories: data
tags: [BigQuery, "Google Cloud", dbt, "Agents Schema", "Data Modeling", "Korean Retail", "Context Engineering"]
description: "한국 온·오프라인 리테일 시나리오 구오글스토어(GuogleStore)를 기준으로 BigQuery 원천·마트 스키마와 dbt Agents Schema(AGENTS 5개 테이블)를 설계하고, 부가가치세법 제29조 제3·5항 및 제30조 공급가액 공식·사내 인식 시점 분리와 Local-First 테스트에서 Google Cloud 배포까지 정리했습니다."
---

기업 데이터 웨어하우스 위에 AI 분석 에이전트를 올릴 때 가장 먼저 부딪히는 벽은 LLM 성능이 아니라 **정형 데이터와 메타데이터의 설계 상태**입니다. 원천 테이블에 결제 웹훅 중복이 섞여 있거나, 부가가치세와 쿠폰 차감 규칙이 SQL 바깥의 구두 관행으로만 남아 있으면 어떤 최신 모델을 붙여도 매출 숫자가 틀어집니다.

이번 7편 시리즈에서는 한국 온·오프라인 통합 리테일 커머스 **구오글스토어**(GuogleStore)를 가상 시나리오로 삼습니다. 정형·비정형 데이터 설계부터 LangChain + LangGraph 에이전트 개발, 평가(Eval)와 프롬프트 힐클라이밍, Cloud Run·Gemini Enterprise A2A 배포, 온톨로지·그래프DB·CQRS HITL 확장, 참조 아키텍처 총정리까지 한 흐름으로 다룹니다.

1편에서는 동반 코드 레포지토리 [`hajekim/gougle-store`](https://github.com/hajekim/gougle-store)의 [`phase1_data/`](https://github.com/hajekim/gougle-store/tree/main/phase1_data) 구현을 기준으로 **BigQuery 원천·마트 스키마**, **한국 리테일 회계·정합성 계약**, **dbt Agents Schema**(`AGENTS` 5개 테이블) 구성, 그리고 로컬 무과금 테스트에서 Google Cloud 배포까지의 흐름을 정리합니다.

<!--more-->

> **시리즈 구성: 구오글스토어(GuogleStore) 리테일 AI 에이전트 아키텍처 (OKF v0.3 + dbt Agents Schema 기반 공통 컨텍스트 + LoB별 특화 에이전트 + 단일 진입점)**
> 1. **1편 (현재 글 · 공통 데이터 기반)**: 한국 리테일 정형 데이터 설계 및 관리 (BigQuery와 dbt Agents Schema)
> 2. **2편 (공통 지식 기반)**: [비정형 도메인 지식 설계 및 관리 (Cloud Storage와 OKF v0.3)](/data/2026/12/22/guoglestore-02-gcs-okf-v03-knowledge/)
> 3. **3편 (재무·결산 LoB 에이전트)**: [LangChain + LangGraph 에이전트 개발 및 운용 아키텍처 (v0 Baseline 구축과 모델·스택 선택 기준)](/data/2026/12/22/guoglestore-03-langchain-langgraph-agent-v0/)
> 4. **4편 (재무·결산 LoB 평가)**: [에이전트 평가(Eval) 설계와 프롬프트 힐클라이밍(Hill-Climbing) 실전](/data/2026/12/22/guoglestore-04-agent-eval-prompt-hill-climbing/)
> 5. **5편 (전사 단일 진입점 배포)**: [Agent Runtime·Cloud Run 배포와 Gemini Enterprise A2A 연동](/data/2026/12/22/guoglestore-05-agent-runtime-cloud-run-gemini-enterprise-a2a/)
> 6. **6편 (MD·품질·VIP CS 운영 LoB 확장)**: [온톨로지·Spanner Graph Blast Radius와 CQRS HITL 실행](/data/2026/12/22/guoglestore-06-ontology-spanner-graph-cqrs-hitl/)
> 7. **7편 (참조 아키텍처 총정리)**: [범용 엔터프라이즈 AI 에이전트 참조 아키텍처와 Google Cloud 구성 총정리](/data/2026/12/22/guoglestore-07-reference-architecture-google-cloud/)
>
> **동반 코드 · 에이전트 실습 레포**: [github.com/hajekim/gougle-store](https://github.com/hajekim/gougle-store)에 코딩 에이전트용 작업 가이드([AGENTS.md](https://github.com/hajekim/gougle-store/blob/main/AGENTS.md))와 `dbt-duckdb`·62개 무과금 테스트를 함께 담았습니다. 독자의 개발 에이전트나 로컬 환경에서 바로 클론해 재현할 수 있습니다.

---

## 1. 구오글스토어 시나리오와 SSOT 책임 경계

구오글스토어 시나리오는 한국 리테일 커머스 데이터팀이 프로덕션에서 마주하는 회계·운영 마찰을 반영해 설계했습니다. 결정론적 시드(`SEED = 20260815`)로 2026년 1월부터 9월까지의 주문·주문상세·반품·공급사 데이터를 생성하므로, 로컬과 Google Cloud 환경 어디에서 실행해도 동일한 Ground Truth 집계 결과를 재현합니다.

> **규모 전제**: 여기서 다루는 8개 테이블(`guoglestore_raw` 7개 + `guoglestore_mart` 1개)은 200개 이상 테이블과 수십 개 정책 문서가 공존하는 엔터프라이즈 DW에서 핵심 마찰 구간만 추출한 축소 구성입니다. 테이블이 20개 미만이고 정책 변경이 드문 소규모 팀이라면 별도 카탈로그나 OKF 번들 없이 시스템 프롬프트만으로도 충분합니다. 이 8개 테이블 구성에서는 4편의 도입 조합 비교에서 모든 모드가 최종 정확도 `100%`에 도달했고, 메타데이터 계층의 효과는 BigQuery 실스캔량과 1차 SQL 성공률 개선에서 먼저 확인됩니다. 테이블·문서 규모와 거버넌스 요구가 커질수록 이점이 확대된다는 전제입니다.

### 1.1 재현한 4가지 한국 리테일 마찰

1. **PG 웹훅 중복 적재와 1:N 조인 팬아웃(Fan-out)**: `2026-08-15` 광복절 빅세일 피크 타임에 온라인 자사 앱(`own_app`) 결제 웹훅이 타임아웃 재전송되면서 `raw_orders`에 18개 주문, 24개 중복 행이 쌓였습니다. 중복을 제거하지 않고 `raw_order_items`와 조인하면 주문 총액과 GMV가 정확히 `4,535,000원` 과대계상됩니다.
2. **구정책 폐기와 부가세법·사내 관리회계 귀속 시점 분리**:
   * **공급가액 산출 (세법 기준)**: 2025년 구정책(`deprecated`)은 UTC 결제일·VAT 포함 실결제액을 매출로 잡았습니다. 2026년 현행 정책(`stable`, `human-reviewed`)은 자사 부담 쿠폰을 선차감한 뒤 `NUMERIC '1.1'`로 나누고 원 단위 반올림(`ROUND_HALF_AWAY_FROM_ZERO`)을 적용합니다. 부가가치세법 조항 근거와 세부 산식은 3.2절에서 다룹니다.
   * **3축 귀속 시점 (사내 관리회계 기준)**: 주문일(`ordered_at` KST) GMV, 구매확정일(`raw_order_items.confirmed_at` KST) 수익 인식(교차월 83건 포함), 환불완료일(`completed_date`) 반품 차감으로 축을 나눕니다.
   * **법정 K-IFRS 1115 경계**: 법정 재무제표 결산 시에는 월말 배송완료·인도 기준 통제 이전(문단 31·38) 컷오프 조정과 기말 반품충당부채(Refund Liability)·반품회수자산(Right-of-Return Asset, 단 결함 리콜 반품은 회수가치 `0원`·폐기 손실 처리)을 별도 추정·계상해야 함을 정책 문서에 명시했습니다. 실운영 OMS에서는 고객 현금 환불액과 플랫폼 쿠폰 정산 보전 회수액도 별도 컬럼으로 분리 관리합니다.
3. **미승인 초안 메모의 혼입**: 2026년 Q4 블랙프라이데이 무료반품 확대와 네이버 스마트스토어 플랫폼 쿠폰 회계 변경을 검토하는 내부 메모가 `status: draft` 및 `verified.at < generated.at`(`unverified`) 상태로 저장소에 공존합니다.
4. **3단계 공급망 계층과 공용 배터리 셀 연쇄 품질 이슈**:
   * 지주회사(`SUP-HOLD-01`) 산하 OEM(`SUP-OEM-01`)의 `SKU-ELEC-001`(에어버즈 프로 2)에서 8월 고위험 불량(`defective`, `claim_severity = 'high'`) 반품 16건이 발생했습니다.
   * 결함 배터리 셀 로트(`COMP-BATT-L9`)는 형제 자회사(`SUP-SUB-02`)의 `SKU-LIV-001`과 산하 OEM(`SUP-OEM-03`)의 `SKU-LIV-002`에도 탑재됩니다. 두 공용 부품 SKU의 8월(KST) 온라인 미확정(`paid`) VIP 주문 12건(VIP 고객 12명)이 노출되어 있으며, 이 관계는 6편 그래프DB(Blast Radius)에서 추적합니다.

| 2026년 8월 VAT 원 단위 처리 대안 | 사내 기준 (`ROUND_HALF_AWAY_FROM_ZERO`) 대비 차이 (`대안 - 사내 기준`) | 실무 해석 |
| :--- | :--- | :--- |
| 공급가액 직접 절사 (`TRUNC(공급대가/1.1)`, 국고금 관리법 제47조 제2항) | 인식 매출 `-88 KRW` · 반품 `-11 KRW` · 순매출 `-77 KRW` | 사내 기준이 순매출 `+77 KRW` 높음, 라인별 미배분 1원 발생 가능 |
| 한국 B2C 표준 역산 (`공급대가 - TRUNC(공급대가/11)`) | 인식 매출 `+112 KRW` · 반품 `+5 KRW` · 순매출 `+107 KRW` | 사내 기준이 순매출 `-107 KRW` 낮음, `공급가액 + 부가세 = 공급대가` 0원 일치 |

이 시나리오는 PG·오픈마켓 수수료, 정산 주기, 세금계산서·현금영수증 발행, 동일 주문 라인 내 부분 수량 반품(라인 전량 반품 가정)은 모델링하지 않습니다. 플랫폼 부담 쿠폰 미차감 기준도 구오글스토어 사내 관리회계 가정입니다. 오픈마켓 플랫폼 사업자의 중개수수료(서비스 이용료) 에누리를 다룬 대법원 `2014두298` 판례와 별개로, 입점 판매자 입장에서는 사전 약정상 상품 공급가액 직접 감액인지 플랫폼의 제3자 정산 보전금인지에 따라 매출에누리 해당 여부를 검토합니다.

### 1.2 공통 데이터 기반과 LoB별 특화 에이전트 설계 축

실제 기업 환경에서는 하나의 만능 에이전트에 재무 결산, 공급망 품질 추적, 정산 보류·쿠폰 발행까지 모두 몰아넣지 않습니다. 구오글스토어는 **전사 공통 데이터·지식 기반**(1-2편)을 먼저 구축한 뒤, 그 위에 올라가는 에이전트를 **LoB(Line of Business) 페르소나별**로 분리 설계하고 **Gemini Enterprise + A2A**를 단일 진입점(Front Door)으로 묶습니다.

| 계층 / LoB 페르소나 | 핵심 업무와 우선 가치 | 에이전트 설계·권한·평가 방향 | 시리즈 범위 |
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

## 2. 확인된 기술 스택과 채택 근거

시리즈 전체에서 사용하는 핵심 스펙과 라이브러리는 2026년 12월 기준 최신 안정 릴리스로 확인해 고정했습니다.

| 구분 | 채택 대상 및 버전 | 확인 내용 및 채택 근거 |
| :--- | :--- | :--- |
| 정형 메타데이터 규격 | `dbt-labs/agents_schema` (`v0.0.11`) | 대문자 `AGENTS` 5개 테이블 규격, BigQuery 네이티브 `JSON`·`ARRAY<STRING>` 매핑 지원 |
| 비정형 지식 규격 | [OKF v0.3](https://openknowledgeformat.com/) (`okf.md` 스펙 기준) | `okf_version: "0.3"`, `status` 생명주기, `verified.at >= generated.at` 기반 결정론적 신뢰 판별 |
| 데이터 웨어하우스 SDK | `google-cloud-bigquery==3.47.2` | 네이티브 `JSON` 적재(`load_table_from_json`), `maximum_bytes_billed` 비용 가드레일 지원 |
| 변환·카탈로그 생태계 | `dbt-core==1.12.8`, `dbt-duckdb==1.12.0`, `dbt-bigquery==1.12.5` | [`dbt_project/`](https://github.com/hajekim/gougle-store/tree/main/dbt_project) 마트 SQL 빌드(1개 모델 + 85개 데이터 테스트) 및 `target/manifest.json` 자동 파싱 (로컬은 `dbt-duckdb`, 라이브는 격리 환경 `dbt-bigquery`) |
| 스토리지·검증 런타임 | `google-cloud-storage==3.18.2`, `pydantic==2.14.4` | OKF 번들 및 `okf_manifest.json` 배포, 3편 구조화 출력 사이드카 기반 |

---

## 3. BigQuery Raw(7) 및 Mart(1) 설계와 한국 리테일 회계 계약

원천 스키마에는 한국 리테일 회계 규칙과 함께, 추후 공급망 그래프 탐색에 쓰일 3단계 공급사 계층 및 공용 부품 관계를 처음부터 포함했습니다. 원천 주문·반품 금액 컬럼(`*_krw`)과 정가(`list_price_krw`)는 **부가가치세(VAT 10%) 포함 원화 정수**(`INT64`)로 통일하고, 상품 매입원가(`raw_products.cost_krw`)만 VAT 별도 단위 매입원가 기준으로 분리했습니다. 월별 집계 타임존은 **`Asia/Seoul`**(KST)로 고정합니다.

### 3.1 `guoglestore_raw` 7개 테이블과 `guoglestore_mart` 1개 테이블

| 데이터셋 | 테이블 | 행 수 | 핵심 컬럼 및 설계 의도 |
| :--- | :--- | ---: | :--- |
| `guoglestore_raw` | `raw_stores_channels` | 6 | `channel_id`, `channel_type`(`own_app`, `naver_smartstore`, `offline_store`), `region` |
| `guoglestore_raw` | `raw_suppliers` | 12 | `supplier_id`, `parent_supplier_id`, `tier`(`holding`, `subsidiary`, `oem`), `owner_md` (3단계+형제 자회사 계층) |
| `guoglestore_raw` | `raw_products` | 12 | `sku_id`, `supplier_id`, `category_l1`(`electronics`, `living`, `beauty`), `list_price_krw`, `cost_krw`, `shared_component_id`(`COMP-BATT-L9` 공용 부품 로트) |
| `guoglestore_raw` | `raw_customers` | 188 | `customer_id`, `membership_tier`(`vip`, `gold`, `silver`), `is_internal_test` (사내 QA 8개 계정 포함) |
| `guoglestore_raw` | `raw_orders` | 925 | `order_event_id`(PK), `order_id`(정규 주문 키, 중복 제거 후 901건), `gross_order_amount_krw`, `company_coupon_krw`, `platform_coupon_krw`, `customer_paid_krw` (부분취소 전 최초 주문 헤더 기준) |
| `guoglestore_raw` | `raw_order_items` | 1,385 | `order_item_id`(PK), `order_id`, `sku_id`, `item_gross_krw`, `item_company_coupon_krw`, `item_platform_coupon_krw`, `item_status`(부분취소 표현), `confirmed_at`(구매확정 시각, `confirmed`/`returned`만 non-null) |
| `guoglestore_raw` | `raw_returns_claims` | 109 | `return_id`, `order_item_id`, `return_reason`, `refund_status`, `refund_amount_krw`(`item_gross_krw - item_company_coupon_krw`), `completed_date`, `claim_severity` |
| `guoglestore_mart` | `mart_retail_net_revenue_monthly` | 159 | `revenue_month`(KST 월초), `channel_id`, `category_l1`, `distinct_customers`(Non-additive), `gmv_krw`, `net_recognized_revenue_krw`, `completed_refund_supply_krw`, `company_coupon_krw`(VAT 포함·반품 전 구매확정월 총액) |

### 3.2 팬아웃 방지, 부가가치세법·사내 인식 시점 분리, `UNION ALL` 반품 귀속

리테일 SQL에서 가장 흔한 오류는 두 가지입니다. `raw_orders`와 `raw_order_items`를 중복 제거 없이 조인해 주문 금액이 부풀어 오르는 팬아웃(Fan-out) 오류와, 교차월 반품을 원 주문월에서 잘못 차감하는 오류입니다. 구오글스토어의 회계 계약은 네 가지 규칙으로 고정했습니다.

1. **선중복제거 후 1:N 조인**:
   * `raw_orders`는 불변(append-only) PG 웹훅 로그입니다. `raw_order_items`와 조인하기 전에 `QUALIFY ROW_NUMBER() OVER (PARTITION BY order_id ORDER BY updated_at DESC, order_event_id DESC) = 1`로 정규 주문 1건만 추립니다.
   * 주문 헤더 금액(`gross_order_amount_krw` 등)은 부분취소 전 최초 주문 기준이며 아이템 전체 안분 합계와 일치합니다. 매출·GMV 집계 시에는 반드시 `raw_order_items.item_status` 필터를 적용합니다.
2. **부가가치세법 제29조 제3·5항·제30조(공급가액)와 사내 관리회계 귀속 시점 분리**:
   * **공급가액 산출 (세법 기준)**: 자사 부담 쿠폰(`item_company_coupon_krw`) 선차감과 환입(반품) 차감은 부가가치세법 제29조 제5항 제1·2호에 따릅니다. 공급가액 역산은 제29조 제3항·제30조(불분명 시 제29조 제7항 100/110)를 기준으로 `NUMERIC '1.1'`과 사내 반올림(`ROUND_HALF_AWAY_FROM_ZERO`)을 적용합니다.
   * **귀속 시점 분리 (사내 관리회계 기준)**: 아래 3축 월 귀속은 사내 관리회계 기준이며, 법정 K-IFRS 1115 결산의 월말 배송완료 통제 이전 컷오프(문단 31·38) 및 기말 반품충당부채·반품회수자산 추정과는 구분합니다.
   * **GMV(거래액, VAT 포함, `ordered_at` KST 주문월 기준)**: `is_internal_test = FALSE`, `order_status IN ('paid', 'confirmed') AND item_status != 'canceled'` 대상의 `SUM(item_gross_krw)`로 집계합니다.
   * **구매확정월 인식 매출(공급가액, `confirmed_at` KST 기준)**: `item_status IN ('confirmed', 'returned') AND confirmed_at IS NOT NULL` 라인에 `(item_gross_krw - item_company_coupon_krw) / NUMERIC '1.1'` 반올림을 적용합니다. 플랫폼 부담 쿠폰(`item_platform_coupon_krw`)은 네이버 스마트스토어 정산 보전액으로 보아 차감하지 않습니다.
   * **반품완료월 차감 매출(공급가액, `completed_date` 월 기준)**: `refund_status = 'completed'`(`pending`·`rejected` 제외) 대상에 `refund_amount_krw / NUMERIC '1.1'` 반올림을 적용합니다. `refund_amount_krw`(`item_gross_krw - item_company_coupon_krw`)는 판매자 귀속 매출 취소액이며 `naver_smartstore` 반품 시 플랫폼 쿠폰 보전분 회수액까지 포함합니다.
3. **3-CTE `UNION ALL` 기반 월 순매출 합산**: 주문월 GMV(`ordered_at`), 구매확정월 인식 매출(`confirmed_at`), 반품완료월 차감(`completed_date`) CTE를 `(revenue_month, channel_id, category_l1)`로 각각 집계한 뒤 `UNION ALL`과 `GROUP BY`로 합산합니다. 교차월 구매확정(83건)과 교차월 반품이 공존하므로 단일 월 `GROUP BY`나 `LEFT JOIN` 차감은 월별 귀속을 깨뜨립니다.
4. **Non-additive `distinct_customers` 규칙**: 마트의 `distinct_customers`는 구매확정월(`confirmed_at` KST) CTE의 구매확정 고객 수(`COUNT(DISTINCT customer_id)`)로만 산출하고 GMV·반품 CTE에서는 `NULL`로 둡니다. 동일 고객이 같은 달에 여러 채널이나 카테고리에서 구매할 수 있으므로, 전사 순고객 수나 ARPU를 구할 때 `SUM(distinct_customers)`로 합산하지 말고 원천 테이블에서 재집계해야 합니다.

아래 그림은 GMV와 순매출 산출 경로, 그리고 `UNION ALL` 반품 귀속 흐름을 보여 줍니다.

![한국 부가가치세법 기반 GMV vs 순매출 산출 및 UNION ALL 귀속 흐름](/assets/image/posts/guoglestore/01b-korean-retail-vat-union-flow.svg)

실제 BigQuery 마트 확인에 사용하는 핵심 SQL 패턴은 아래와 같습니다.

```sql
WITH deduped_orders AS (
  SELECT *
  FROM `<PROJECT_ID>.guoglestore_raw.raw_orders`
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY order_id
    ORDER BY updated_at DESC, order_event_id DESC
  ) = 1
),
gmv_order_month_cte AS (
  SELECT
    DATE_TRUNC(DATE(o.ordered_at, 'Asia/Seoul'), MONTH) AS revenue_month,
    o.channel_id,
    p.category_l1,
    SUM(CASE WHEN o.order_status IN ('paid', 'confirmed') AND i.item_status != 'canceled'
             THEN i.item_gross_krw ELSE 0 END) AS gmv_krw,
    0 AS recognized_supply_krw,
    0 AS completed_refund_supply_krw
  FROM deduped_orders o
  INNER JOIN `<PROJECT_ID>.guoglestore_raw.raw_customers` c ON o.customer_id = c.customer_id
  INNER JOIN `<PROJECT_ID>.guoglestore_raw.raw_order_items` i ON o.order_id = i.order_id
  INNER JOIN `<PROJECT_ID>.guoglestore_raw.raw_products` p ON i.sku_id = p.sku_id
  WHERE c.is_internal_test = FALSE
  GROUP BY 1, 2, 3
),
recognized_confirm_month_cte AS (
  SELECT
    DATE_TRUNC(DATE(i.confirmed_at, 'Asia/Seoul'), MONTH) AS revenue_month,
    o.channel_id,
    p.category_l1,
    0 AS gmv_krw,
    SUM(CAST(ROUND(
      CAST((i.item_gross_krw - i.item_company_coupon_krw) AS NUMERIC) / NUMERIC '1.1',
      0, 'ROUND_HALF_AWAY_FROM_ZERO'
    ) AS INT64)) AS recognized_supply_krw,
    0 AS completed_refund_supply_krw
  FROM deduped_orders o
  INNER JOIN `<PROJECT_ID>.guoglestore_raw.raw_customers` c ON o.customer_id = c.customer_id
  INNER JOIN `<PROJECT_ID>.guoglestore_raw.raw_order_items` i ON o.order_id = i.order_id
  INNER JOIN `<PROJECT_ID>.guoglestore_raw.raw_products` p ON i.sku_id = p.sku_id
  WHERE c.is_internal_test = FALSE
    AND i.item_status IN ('confirmed', 'returned')
    AND i.confirmed_at IS NOT NULL
  GROUP BY 1, 2, 3
),
refund_month_cte AS (
  SELECT
    DATE_TRUNC(r.completed_date, MONTH) AS revenue_month,
    o.channel_id,
    p.category_l1,
    0 AS gmv_krw,
    0 AS recognized_supply_krw,
    SUM(CAST(ROUND(
      CAST(r.refund_amount_krw AS NUMERIC) / NUMERIC '1.1',
      0, 'ROUND_HALF_AWAY_FROM_ZERO'
    ) AS INT64)) AS completed_refund_supply_krw
  FROM `<PROJECT_ID>.guoglestore_raw.raw_returns_claims` r
  INNER JOIN deduped_orders o ON r.order_id = o.order_id
  INNER JOIN `<PROJECT_ID>.guoglestore_raw.raw_customers` c ON r.customer_id = c.customer_id
  INNER JOIN `<PROJECT_ID>.guoglestore_raw.raw_products` p ON r.sku_id = p.sku_id
  WHERE r.refund_status = 'completed'
    AND r.completed_date IS NOT NULL
    AND c.is_internal_test = FALSE
  GROUP BY 1, 2, 3
)
SELECT
  revenue_month,
  SUM(gmv_krw) AS gmv_krw,
  SUM(recognized_supply_krw) - SUM(completed_refund_supply_krw) AS net_recognized_revenue_krw,
  SUM(completed_refund_supply_krw) AS completed_refund_supply_krw
FROM (
  SELECT * FROM gmv_order_month_cte
  UNION ALL SELECT * FROM recognized_confirm_month_cte
  UNION ALL SELECT * FROM refund_month_cte
)
GROUP BY 1
ORDER BY 1;
```

### 3.3 채널별 도메인 불변식

합성 데이터가 현실과 어긋나지 않도록 [`phase1_data/generate_data.py`](https://github.com/hajekim/gougle-store/blob/main/phase1_data/generate_data.py)와 [`tests/test_phase1_invariants.py`](https://github.com/hajekim/gougle-store/blob/main/tests/test_phase1_invariants.py)에 채널별 도메인 불변식을 코드로 고정했습니다.

* **8월 15일 PG 웹훅 중복**: 온라인 자사 앱(`own_app`) 결제 건에서만 발생하며 `naver_smartstore` 및 오프라인 매장과는 무관합니다.
* **플랫폼 부담 쿠폰**: `platform_coupon_krw > 0`은 `naver_smartstore` 채널에서만 발생합니다.
* **오프라인 직영점 POS 제약**:
  * `offline_store`(강남·성수·판교·센텀) 주문과 반품 요청(`requested_at`)은 매장 영업시간(`10:00∼21:59 KST`) 내로 제한합니다. 현장 결제는 즉시 구매확정(`confirmed_at = ordered_at`, `updated_at = ordered_at`)으로 처리해 미확정(`paid`)·부분취소·`naverpay`·`shipping_delay` 반품을 차단합니다.
  * 오프라인 매장은 민법·소비자분쟁해결기준 적용 대상이며 실무에서는 POS 환불 전표 발행일에 매출을 취소하고 정산 시차를 분리 관리합니다. 여기서는 `completed_date` 2-9일 정산 시차로 통일해 9월 말 오프라인 `kakaopay` 단순 변심 2건(`RET-00090`·`RET-00095`)도 `pending` 상태로 남습니다.
* **타임스탬프 인과 무결성 및 PG 웹훅 시점**: `2026-08-15` PG 중복 웹훅 24행은 결제 당일(`2026-08-15` KST, `order_status = 'paid'`)에 기록되고 최종 확정 이벤트 1행만 후행 `confirmed`로 적재됩니다. 전체 주문에서 `updated_at >= MAX(item.confirmed_at)` 및 `updated_at <= 2026-09-30 22:00 KST`를 강제해 시간 역전과 컷오프 이탈을 0건으로 유지합니다.
* **리콜 출고 보류 및 환불 마감 정합성**:
  * 8월 말 미확정(`paid`) 12건은 형제 공용 부품 SKU(`SKU-LIV-001`·`SKU-LIV-002`)의 온라인 출고 보류 코호트로 한정합니다. 이 두 형제 SKU는 `day_offset >= 24` 규칙으로 리콜 기간(`2026-08-25`∼`08-31`) 온라인 출고 누출을 `0건`으로 차단했습니다.
  * 1-8월 비리콜 미처리 반품은 전자상거래법 제17조 제3항(판매자 귀책 청약철회 거절 금지)을 지켜 단순 변심(`change_of_mind`) 건만 `rejected`로 종결했습니다. 이에 따라 `pending` 반품은 8월 고위험 배터리 결함 검수 대기 5건과 9월 말 컷오프 직전 접수 4건(총 9건)으로만 남습니다.
* **UTC-KST 월 경계 주문**: `2026-08-31T16:30:00Z`(`2026-09-01 01:30 KST`) 같은 월 경계 주문 9건을 명시적으로 포함해 UTC로 집계할 경우 오차가 드러나도록 구성했습니다.

> **합성 데이터 단순화 고지 (`SEED = 20260815` 기준)**:
> * **거절·취소 비율**: 1-8월 일반 미처리 반품을 `rejected`로 종결해 비리콜 반품 전체 거절률이 약 `29.0%`(`27/93`, 단순 변심 기준 `39.7%`[`27/68`])이고 오프라인 POS 당일 취소율은 약 `7.1%`(실고객 기준)로 실제 리테일 평균보다 높습니다.
> * **구매확정 선행 반품 모델링**: 3-CTE 분리를 단순화하기 위해 모든 합성 반품(`shipping_delay` 8건 및 확정 7일 초과 `change_of_mind` 포함)을 `confirmed` 아이템에 부착했습니다. 실제 한국 이커머스(`naver_smartstore` 등)에서는 배송 지연과 단순 변심이 구매확정 이전 또는 법정 7일 청약철회 기간(전자상거래법 제17조 제1항) 내에 처리됩니다.
> * **리콜 스냅샷 및 9월 정상 판매 분리**: 8월 25-30일 온라인 미확정 VIP 12건(`ORD-2026-00886`∼`00897`)은 8월 말 장애 대응 스냅샷으로 동결했고, 9월 주문은 결함 로트 교체 후 정상 재개 트래픽으로 가정했습니다. 형제 SKU의 오프라인 8월 말 판매 2건(`ORD-2026-00648`·`00732`)은 온라인 보류 대상에서 제외했습니다. 1차 불량 SKU(`SKU-ELEC-001`)도 형제 SKU 온라인 보류 가드 바깥에 남아 있어 8월 27일 온라인 주문 1건(`ORD-2026-00703`)과 8월 말 오프라인 판매 2건(`ORD-2026-00695`·`00697`)이 포함됩니다.
> * **선환급 시차 및 불연속 ID**: 고위험 배터리 클레임 중 `RET-00104`∼`00106`(14일 지연 완료)과 `RET-00107`∼`00111`(약 40일 `pending`)은 제조사 검수 대기를 표현한 합성 값입니다. 실무에서는 전자상거래법 제18조 제2항에 따라 고객에게 3영업일 내 선환급한 뒤 제조사 구상권을 별도 정산합니다. 일반 온라인 반품의 `2-9일` `completed_date` 시차도 반품 회수 배송·입고 검수 기간을 함께 묶은 합성 값이며(`raw_returns_claims`에 `goods_returned_at` 미모델링), 컷오프 필터링으로 `RET-00087`·`RET-00089`가 제외되어 109행이 `RET-00111`로 끝납니다.
> * **채널별 결제수단 합성 규칙**: 4편 평가 문항(`H1`·`N5`)의 결제수단 교차 평가를 위해 `naver_smartstore`에 `tosspay`·`kakaopay`를 허용하고 `offline_store`에서는 `naverpay`를 제외했습니다. 실제 한국 리테일에서는 네이버 스마트스토어가 네이버페이·카드 중심으로 결제되고 오프라인 직영점에서도 네이버페이 QR 결제를 지원합니다.

---

## 4. `dbt-labs/agents_schema` 기반 대문자 `AGENTS` 5개 테이블 설계

정형 웨어하우스 메타데이터를 에이전트가 SQL로 직접 탐색할 수 있게 표준화하는 규격이 [`dbt-labs/agents_schema`](https://github.com/dbt-labs/agents_schema)입니다. 구오글스토어에서는 BigQuery에 대문자 `AGENTS` 데이터셋을 생성하고 5개 테이블을 적재합니다.

| 테이블 | 행 수 | 역할 및 핵심 필드 |
| :--- | ---: | :--- |
| `AGENTS.ROOT` | 2 | SQL 분석 스킬(`skill/guoglestore-retail-analyst`)과 카탈로그 진입점(`catalog/guoglestore-datasets`) |
| `AGENTS.SKILL_USE` | 8 | SQL 스킬과 8개 대상 테이블(`model` 1 + `source` 7) 매핑, 마트 우선순위(`priority: 1`) 기록 |
| `AGENTS.DBT_MODEL` | 8 | `source.guoglestore.guoglestore_raw.*`(7개)와 `model.guoglestore.mart_retail_net_revenue_monthly`(1개) 등록 |
| `AGENTS.DBT_COLUMN` | 65 | 8개 테이블 전체 컬럼 타입·nullable 여부·저카디널리티 enum 목록·`confirmed_at`·`shared_component_id`·Non-additive 경고 |
| `AGENTS.DBT_DEPENDENCY` | 11 | 원천 5개 → 마트 1개(`source` 계보 5건) 및 원천 간 외래키(`foreign_key` 6건) DAG 간선 |

### 4.1 실제 `dbt_project/`와 `manifest.json` 기반 `AGENTS` 자동 동기화

`hajekim/gougle-store`의 [`dbt_project/`](https://github.com/hajekim/gougle-store/tree/main/dbt_project)는 실제 `dbt-core==1.12.8` 프로젝트로 구성했습니다. [`models/sources.yml`](https://github.com/hajekim/gougle-store/blob/main/dbt_project/models/sources.yml)(원천 7개, 57개 컬럼, `not_null`/`unique`/`accepted_values` 및 6개 외래키 `relationships` 테스트)과 [`models/marts/mart_retail_net_revenue_monthly.sql`](https://github.com/hajekim/gougle-store/blob/main/dbt_project/models/marts/mart_retail_net_revenue_monthly.sql)을 `dbt build`로 실행하면 1개 마트 테이블과 85개 데이터 테스트(총 86건)를 통과하고 `target/manifest.json`이 생성됩니다. [`phase1_data/sync_agents_schema.py`](https://github.com/hajekim/gougle-store/blob/main/phase1_data/sync_agents_schema.py)는 이 `manifest.json`과 스킬 문서([`dbt_project/agents/guoglestore_retail_analyst.md`](https://github.com/hajekim/gougle-store/blob/main/dbt_project/agents/guoglestore_retail_analyst.md))를 파싱해 `AGENTS` 5개 테이블을 자동 생성합니다.

실무 관점에서 네 가지 설계 포인트를 반영했습니다.

* **이중 타깃과 방언 일치**: 로컬 무과금 테스트는 `[project.optional-dependencies] dbt-local`(`dbt-duckdb==1.12.0`)로 실행합니다. [`macros/sql_dialect.sql`](https://github.com/hajekim/gougle-store/blob/main/dbt_project/macros/sql_dialect.sql) 매크로가 BigQuery(`NUMERIC '1.1'` + `ROUND_HALF_AWAY_FROM_ZERO`)와 DuckDB(`DECIMAL`) 방언 차이를 흡수해 159행·9개월 전체 `±0 KRW` 일치를 강제합니다.
* **라이브 `dbt-bigquery` 의존성 격리**: `dbt-bigquery==1.12.5`의 하위 의존성(`google-cloud-aiplatform`)이 `google-genai<3.0.0`을 요구하므로, 메인 에이전트 환경(`google-genai==3.12.0`)과 충돌하지 않도록 `uvx --from dbt-core==1.12.8 --with dbt-bigquery==1.12.5` 격리 환경에서 실행합니다.
* **원천 7개 전량 등록**: `source.guoglestore.guoglestore_raw.*` 원천 7개를 `AGENTS.DBT_MODEL`에 빠짐없이 등록합니다. 마트 모델만 넣고 원천을 생략하면 `AGENTS.DBT_COLUMN.model_unique_id` 조인 시 고아 컬럼이 생기고 `DBT_DEPENDENCY` 계보가 끊깁니다. `meta.resource_type`에 `'source'`와 `'model'`을 명시하고 DuckDB 전용 `external_location` 키는 동기화 시 제거합니다.
* **외래키 계보와 품질 테스트의 단일화**: dbt의 기본 `depends_on`은 `source → mart` 간선 5개만 기록합니다. 원천 테이블 간 6개 외래키를 `sources.yml`의 dbt `relationships` 테스트로 선언해 두면, `dbt test`가 참조 무결성을 실제 검증하는 동시에 `sync_agents_schema.py`가 같은 선언에서 `foreign_key` 간선 6개를 자동 추출해 총 11개 DAG 간선을 유지합니다.

### 4.2 BigQuery 네이티브 `JSON` 적재 함정과 enum·스킬 작성 원칙

`phase1_data/sync_agents_schema.py`를 BigQuery에 적재하면서 가장 주의해야 하는 함정은 **`meta` 컬럼의 네이티브 `JSON` 이중 인코딩**입니다.

* **함정**: `bigquery.SchemaField("meta", "JSON")` 테이블에 `client.load_table_from_json(rows, ...)`을 호출할 때 파이썬 딕셔너리를 `json.dumps(meta)`로 변환해 넘기면 안 됩니다. 문자열 리터럴로 저장되어 `JSON_VALUE`로 `owner` 키를 조회할 때 `NULL`이 반환됩니다.
* **해결**: `load_table_from_json`에는 파이썬 `dict` 객체를 그대로 전달해야 BigQuery 네이티브 `JSON` 객체로 적재됩니다. [BigQuery JSON 데이터 작업 문서](https://cloud.google.com/bigquery/docs/json-data) 기준대로 적재한 뒤, CI 스모크 테스트에서 아래 쿼리로 8건이 모두 정상 추출되는지 확인합니다.

```sql
SELECT COUNT(*) AS valid_owners
FROM `<PROJECT_ID>.AGENTS.DBT_MODEL`
WHERE JSON_VALUE(meta, '$.owner') IS NOT NULL;
```

또한 에이전트가 SQL `WHERE` 절에서 대소문자 오류(`'VIP'`, `'Own_App'`)를 내지 않도록 `AGENTS.DBT_COLUMN.description`에 저카디널리티 enum 값을 전부 소문자로 명시했습니다. `AGENTS.ROOT`의 `skill/guoglestore-retail-analyst`에는 KST 타임존, `is_internal_test = FALSE`, `QUALIFY` 중복 제거, 마트 우선 라우팅, Non-additive 경고, 부가세법 공식을 담았습니다.

실제 `AGENTS.ROOT`에 적재되는 `skill/guoglestore-retail-analyst`(원본 7개 규칙 중 핵심 6항목 요약)는 다음과 같습니다.

```markdown
# GuogleStore Retail SQL Analyst Skill
## Mandatory Rules
1. Timezone & Attribution Axes: Always use `Asia/Seoul` (KST). GMV by `DATE_TRUNC(DATE(o.ordered_at, 'Asia/Seoul'), MONTH)`, Recognized Revenue & confirmed customers by `DATE_TRUNC(DATE(i.confirmed_at, 'Asia/Seoul'), MONTH)`, Refunds by `DATE_TRUNC(r.completed_date, MONTH)` via 3-CTE `UNION ALL`.
2. Internal QA Exclusion: Always join `raw_customers` and filter `is_internal_test = FALSE`.
3. PG Webhook Deduplication: Deduplicate `raw_orders` via `QUALIFY ROW_NUMBER() OVER (PARTITION BY order_id ORDER BY updated_at DESC, order_event_id DESC) = 1` BEFORE joining `raw_order_items`.
4. Exact VAT Supply Rounding: `CAST(ROUND(CAST((item_gross_krw - item_company_coupon_krw) AS NUMERIC) / NUMERIC '1.1', 0, 'ROUND_HALF_AWAY_FROM_ZERO') AS INT64)`.
5. Mart-First & Non-Additive Rule: Use `mart_retail_net_revenue_monthly` for monthly/channel/category_l1 GMV and Net Recognized Revenue; NEVER run `SUM(distinct_customers)` on the mart.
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

구오글스토어의 프로덕션 확장 설계에서는 **물리 SSOT 공유와 2단계 접근 제어**로 이 문제를 해결합니다. 아래 `ops_md_qa`·`ops_vip_cs` 태그·`exposures`·Authorized View 패턴은 멀티 LoB 확장 청사진이며, 현재는 [`dbt_project/models/marts/schema.yml`](https://github.com/hajekim/gougle-store/blob/main/dbt_project/models/marts/schema.yml)과 `mart_retail_net_revenue_monthly.sql`에 마트 모델의 `finance` 태그만 우선 반영했습니다.

* **메타데이터 서브셋 노출 (`dbt` `tags`/`exposures` + Authorized View)**: `dbt` 모델·소스에 LoB 태그(`finance`, `ops_md_qa`, `ops_vip_cs`)와 `exposures`를 선언해 `AGENTS.DBT_MODEL.meta`에 반영하고, `AGENTS_FINANCE.*`·`AGENTS_OPS.*` 뷰로 카탈로그 조회 범위 제한
* **실제 데이터 접근 제어 (BigQuery IAM + RLS/CLS)**: 카탈로그 뷰 필터링만으로는 직접 SQL 조회를 막을 수 없으므로, 원천·마트 테이블에 LoB별 서비스 계정 IAM 권한과 BigQuery 행 수준 액세스 정책(RLS)·컬럼 수준 보안(CLS) 병행 적용

| LoB 에이전트 | 노출 대상 `AGENTS` 서브셋 | 핵심 대상 테이블·스킬 | 제외·마스킹 범위 |
| :--- | :--- | :--- | :--- |
| **재무·결산 LoB** (3-5편) | `tags: ['finance']` 기반 Authorized View | `mart_retail_net_revenue_monthly`, `raw_orders`, `raw_order_items`, `raw_returns_claims`, `raw_stores_channels`, `raw_suppliers`(불량 반품 집계용 최소 식별자), `raw_customers`(합성 스키마는 PII 사전 제외, 실운영 시 CLS 마스킹) | 공용 부품 BOM(`shared_component_id`), 공급사 담당 MD(`owner_md`) CLS 마스킹 및 운영 쓰기 스키마 |
| **운영 LoB** (6편) | `tags: ['ops_md_qa', 'ops_vip_cs']` 기반 Authorized View | `raw_products`, `raw_suppliers`, `raw_returns_claims`, `raw_customers`(VIP 등급), `raw_orders`(미확정 주문 상태) | 월별 회계 결산 마트 및 재무 마감 전용 스킬 |

---

## 5. Local-First 무과금 테스트에서 Google Cloud 승격·배포까지

에이전트 데이터 계층을 처음부터 클라우드에서 수작업으로 맞추면 스키마 오타나 회계 산식 오류를 잡는 데 불필요한 시간과 비용이 듭니다. 구오글스토어는 **로컬 무과금 테스트 → 승격 기준 확인 → Google Cloud 배포 및 라이브 스모크 테스트**의 3단계로 운영합니다.

### 5.1 1단계: 로컬 무과금 테스트 (비용 0 KRW)

`hajekim/gougle-store` 레포지토리에서 아래 명령으로 데이터 생성, `AGENTS` JSONL 드라이런, 회계·채널·공급망 불변식 테스트를 클라우드 과금 없이 끝냅니다.

```bash
# 1. 결정론적 CSV, 원천 문서, Ground Truth 생성
.venv/bin/python phase1_data/generate_data.py --out-dir generated

# 2. dbt-duckdb 로컬 마트 빌드 + 85개 데이터 테스트 + target/manifest.json 생성
.venv/bin/dbt build --project-dir dbt_project --profiles-dir dbt_project --target duckdb

# 3. BigQuery 호출 없이 manifest.json 기반 AGENTS 5개 테이블 JSONL 드라이런
.venv/bin/python phase1_data/sync_agents_schema.py --dry-run-dir generated/agents_jsonl

# 4. 회계·채널·3단계 공급망·dbt 마트 0원 오차 정합성·AGENTS·OKF 불변식 일괄 테스트
.venv/bin/python -m pytest tests/test_phase1_invariants.py tests/test_dbt_parity.py -v
```

### 5.2 2단계: Google Cloud 승격 기준

로컬 테스트를 통과했다고 바로 클라우드에 올리는 것이 아니라, 아래 기준을 만족할 때 BigQuery 실제 환경으로 승격합니다.

| 확인 항목 | 승격 게이트 기준 |
| :--- | :--- |
| 정합성·불변식 테스트 | `pytest tests/test_phase1_invariants.py` 전 항목 통과 (헤더-아이템 안분 0원 오차, 채널 제약 100% 충족) |
| `AGENTS` 드라이런 무결성 | 5개 JSONL 생성, `DBT_MODEL` 8건(`source` 7 + `model` 1), 고아 컬럼 0건, `meta` dict 구조 확인 |
| 환경 변수·마스킹 분리 | `GOOGLE_CLOUD_PROJECT`, `GUOGLESTORE_BUCKET` 환경 변수 주입 (코드 내 프로젝트 ID 하드코딩 금지) |
| 운영 규모 판단 | 팀원·에이전트 공유 조회, BigQuery IAM Read-Only 권한 격리 및 `maximum_bytes_billed` 가드레일 필요 시 승격 |

### 5.3 3단계: BigQuery 배포 및 라이브 스모크 테스트 결과

환경 변수를 설정하고 [`phase1_data/deploy_gcp.py`](https://github.com/hajekim/gougle-store/blob/main/phase1_data/deploy_gcp.py)를 실행하면 `guoglestore_raw`(7), `guoglestore_mart`(1), `AGENTS`(5)를 일괄 적재한 뒤 라이브 스모크 테스트까지 자동으로 수행합니다. `--run-dbt` 옵션을 붙이면 마트 CSV 빠른 적재 대신 격리된 `dbt-bigquery`로 `guoglestore_mart`를 직접 빌드합니다.

```bash
export GOOGLE_CLOUD_PROJECT=<PROJECT_ID>
export GUOGLESTORE_BUCKET=<BUCKET>
.venv/bin/python phase1_data/deploy_gcp.py --run-dbt
```

라이브 BigQuery 환경에서 실행한 스모크 테스트 결과는 다음과 같습니다.

* **행 수 및 카탈로그 무결성**: 원천 7개 + 마트 1개(159행) 전량 일치, `AGENTS.DBT_COLUMN` 고아 컬럼 0건(65개 컬럼 전원 매칭), `AGENTS.DBT_DEPENDENCY` 계보 간선 11건 확인
* **네이티브 `JSON` 검증**: `AGENTS.DBT_MODEL.meta`의 `JSON_VALUE` `owner` 추출 확인 8건 전원 통과 (이중 인코딩 없음)
* **Ground Truth SQL 일치**: 2026년 1-9월 9개월 전체 BigQuery 원천 3-CTE SQL 집계, `dbt-bigquery` 마트 테이블 합계, 파이썬 `expected_ground_truth.json` 간 오차 0 KRW
* **2026년 8월 전사 기준 수치**: 전사 GMV `29,386,000원`, 순매출 `22,652,720원`(9개월 전체 교차월 구매확정 83건 중 8월 귀속 반영), 반품완료월 차감 공급가액 `2,980,911원`
* **2026년 8월 채널·장애 기준 수치**: `own_app` GMV `11,518,000원` · 순매출 `8,334,541원`, `naver_smartstore` GMV `6,042,000원` · 순매출 `4,095,455원`, 8월 15일 `own_app` PG 웹훅 중복 영향 18주문 · 24행 · `4,535,000원`

위 수치는 9개월 합성 샘플(중복 제거 후 901주문) 기준이며, 실제 리테일 기업의 GMV 규모와는 다릅니다.

---

## 6. 요약 및 다음 글

정형 데이터 계층에서 `raw`와 `mart`의 회계 계약을 명확히 세우고, `dbt-labs/agents_schema`로 스키마·그레인·계보·enum·SQL 스킬을 BigQuery `AGENTS` 데이터셋으로 표준화했습니다.

하지만 정형 카탈로그만으로는 비정형 정책의 생명주기와 신뢰 등급을 표현하기 어렵습니다. 예를 들어 "2025년 구정책은 폐기되었고 2026년 현행 정책을 써야 한다"거나 "Q4 프로모션 메모는 재무총괄 미승인 초안이므로 배제해야 한다"는 판단이 대표적입니다. 다음 [2편: 비정형 도메인 지식 설계 및 관리 (Cloud Storage와 OKF v0.3)](/data/2026/12/22/guoglestore-02-gcs-okf-v03-knowledge/)에서는 Cloud Storage 위에 OKF v0.3 번들을 구성하고, CI 검증과 `okf_manifest.json` 정적 인덱스로 비정형 도메인 지식을 관리하는 방법을 다룹니다.

---

## 참고 자료

* [dbt-labs/agents_schema 공식 저장소](https://github.com/dbt-labs/agents_schema)
* [Open Knowledge Format (OKF v0.3) 공식 사이트](https://openknowledgeformat.com/)
* [Open Knowledge Format (OKF) GitHub 저장소](https://github.com/open-knowledge-format/open-knowledge-format)
* [Google Cloud BigQuery JSON 데이터 작업 가이드](https://cloud.google.com/bigquery/docs/json-data)
* [Google Cloud BigQuery GoogleSQL 쿼리 구문 (QUALIFY 절)](https://cloud.google.com/bigquery/docs/reference/standard-sql/query-syntax)
