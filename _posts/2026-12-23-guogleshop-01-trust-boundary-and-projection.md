---
layout: post
title: "구오글샵 B2C 쇼핑 에이전트 1편: B2E에서 B2C로, 신뢰 경계 분리와 카탈로그 프로젝션"
date: 2026-12-23 09:00:00 +0900
categories: data
tags: ["Google Cloud", Firestore, "Vertex AI", LangGraph, LangChain, "B2C Commerce", "Trust Boundary", "Korean Retail"]
description: "사내 임직원용 B2E 분석 에이전트(구오글스토어)를 외부 고객용 B2C 쇼핑 에이전트(구오글샵)로 전환할 때 바뀌는 5가지 아키텍처 축과 B2E→B2C Allowlist 카탈로그, 리콜 프로젝션 파이프라인, 한국 리테일 7대 시나리오, SQLite, Firestore 이중 저장소 구조를 정리합니다."
permalink: /guogleshop/01-projection/
redirect_from:
  - /data/2026/12/23/guogleshop-01-b2c-trust-boundary-and-catalog/
---

사내 임직원용 데이터 분석 에이전트(B2E)를 먼저 만든 조직이 대고객 쇼핑 에이전트(B2C)로 확장할 때 가장 흔히 저지르는 실수는 기존 사내 DW나 정책 저장소에 고객 채팅 UI만 덧씌우는 것입니다. 사내 재무/운영 에이전트는 인증된 임직원이 BigQuery 원천 테이블과 내부 공급사 원가, 정산 보류 문서를 조회하는 전제 위에서 동작합니다. 반면 B2C 쇼핑 에이전트는 불특정 익명 트래픽과 악성 상품 후기(UGC)에 상시 노출되는 적대적 환경에서 밀리초 단위 재고, 가격 정합성과 결제 안전성을 동시에 지켜야 합니다.

구오글스토어 B2E 7편 시리즈에 이어, 6편 완결로 구성한 **구오글샵(GuogleShop)** 시리즈에서는 같은 한국 리테일 커머스 도메인 위에 고객용 B2C 쇼핑 에이전트를 처음부터 다시 설계하고 구현합니다. 1편에서는 동반 레포지토리 [`hajekim/gougle-shop`](https://github.com/hajekim/gougle-shop)을 기준으로 **B2E와 B2C의 5가지 아키텍처 전환 축**, **B2E→B2C Allowlist 프로젝션 파이프라인**, **한국 리테일 7대 쇼핑, CS 시나리오**, 그리고 **SQLite, Cloud Firestore 이중 저장소 계약**을 다룹니다.

<!--more-->

> **시리즈 구성: 구오글샵(GuogleShop) 한국 리테일 B2C 쇼핑 에이전트 아키텍처 (6편 완결)**
> 1. **1편 (현재 글, 신뢰 경계와 데이터 프로젝션)**: B2E에서 B2C로, 신뢰 경계 분리와 카탈로그 프로젝션
> 2. **2편 (한국어 검색과 비교 UX)**: [한국어 리테일 Hybrid RRF 검색, 상품 비교 카드와 4방식 Ablation](/guogleshop/02-search/)
> 3. **3편 (결제, 재고, 정산 엔진)**: [Zero-Trust 가격, 부분반품, PG 비동기 상태 머신과 Firestore 핫 SKU 경합 테스트](/guogleshop/03-transactions/)
> 4. **4편 (실시간 스트리밍과 멀티턴)**: [LangGraph 2티어 라우팅, 실시간 SSE GenUI와 멀티 인스턴스 Firestore 체크포인터](/guogleshop/04-streaming/)
> 5. **5편 (보안, 성능, 유닛 이코노믹스)**: [4중 보안 레드팀 Ablation, 2티어 모델 라우팅 최적화와 B2C 유닛 이코노믹스](/guogleshop/05-redteam-perf/)
> 6. **6편 (서버리스 배포와 통합 참조 아키텍처)**: [서울 Cloud Run 서버리스 배포, 18항목 검증과 B2E+B2C 통합 리테일 AI 참조 아키텍처](/guogleshop/06-architecture/)
>
> **동반 코드, 실습 레포**: [github.com/hajekim/gougle-shop](https://github.com/hajekim/gougle-shop)에 60 SKU, 150 옵션, 185 후기 데이터셋, FastAPI + React 19 스토어프런트, B2E와 동일한 LangChain + LangGraph 에이전트 런타임, 라이브 통제 실험 러너, 코딩 에이전트 안내서([AGENTS.md](https://github.com/hajekim/gougle-shop/blob/main/AGENTS.md))를 함께 담았습니다. 로컬에서는 SQLite 모드로 과금 없이 전체 테스트와 데모를 재현할 수 있습니다.

---

## 1. B2E 분석 에이전트와 B2C 쇼핑 에이전트의 5가지 구조 차이

[구오글스토어 1편](/guoglestore/01-bigquery/)에서 [7편](/guoglestore/07-arch/)까지 다룬 B2E 에이전트와 구오글샵 B2C 에이전트는 같은 회사, 같은 SKU 체계를 공유합니다. 그러나 호출 주체와 위협 모델, 지연 목표가 다르므로 시스템 경계 다섯 곳을 완전히 분리해야 합니다.

| 아키텍처 축 | B2E 사내 에이전트 (구오글스토어) | B2C 대고객 쇼핑 에이전트 (구오글샵) | 분리하지 않았을 때의 장애, 사고 유형 |
| :--- | :--- | :--- | :--- |
| **사용자 및 신뢰 경계** | Corp SSO 인증 임직원 (`IAP` / `Gemini Enterprise`) | 익명 게스트 + 로그인 고객 + 비신뢰 UGC 후기 | BOLA(타 고객 주문 열람), 익명 봇 429 우회, 간접 프롬프트 인젝션 |
| **데이터 저장소 및 지연 목표** | BigQuery OLAP + Spanner Graph (`수 초~수십 초`) | Cloud Firestore OLTP + 768d 복합 벡터 인덱스 (`수백 ms`) | 분석 쿼리 경합으로 결제, 장바구니 응답 지연 및 스캔 과금 폭증 |
| **데이터 공개 범위** | 원가(`cost_krw`), 공급사(`supplier_id`), 정산 보류 메모 조회 | Allowlist 통과 공개 상품, 재고, 고객용 정책만 서빙 | 내부 매입가, 마진율, 공급사 분쟁 문구 외부 유출 |
| **쓰기(Mutation) 실행 경계** | 관리자 HITL 승인 후 정산 보류, 쿠폰 일괄 발행 | 고객 직접 클릭(`REST`) + `cart_hash` 검증 + PG 비동기 웹훅 | 대화형 LLM 오작동으로 고객 동의 없는 무단 결제 또는 임의 가격 할인 |
| **출력 형식 및 UX** | 표, 수치, 감사 추적 중심 텍스트 리포트 | 실시간 `tool_status` + Typed `ui_card` + 점진 텍스트 스트리밍 | 텍스트 완료까지 10초 이상 빈 화면 대기, 카드 클릭 시 2차 환각 발생 |

구오글샵이 B2E BigQuery 원천 테이블을 런타임에 직접 읽지 않는 이유는 응답 속도 때문만이 아닙니다. 시스템 프롬프트에 "원가는 답하지 마라"고 적어 두어도 원천 테이블이나 도구 응답에 `cost_krw`가 들어 있는 순간, 프롬프트 인젝션이나 사회공학 질의로 언제든 우회됩니다. 기밀 데이터는 프롬프트로 숨기려 하지 말고 B2C 서빙 계층에 아예 넣지 않아야 합니다.

---

## 2. B2E→B2C 신뢰 경계 분리와 Allowlist 프로젝션 파이프라인

아래 아키텍처는 B2E 내부 원장(BigQuery + 사내 OKF 정책 지식 번들)에서 B2C 운영 저장소(Cloud Firestore 또는 로컬 SQLite)로 데이터가 넘어오는 단방향 프로젝션 경계를 보여 줍니다.

![B2E에서 B2C로의 신뢰 경계 분리와 Allowlist 프로젝션 파이프라인](/assets/image/posts/guogleshop/01a-b2e-to-b2c-projection-boundary.svg)

핵심 원칙은 차단 목록(Denylist)이 아닌 **허용 목록(Allowlist)** 기반 투영과 **실패 즉시 중단(Fail-Fast)** 검증입니다. Denylist 방식에서는 나중에 B2E 원장에 새로운 기밀 컬럼(`vendor_rebate_rate`, `warehouse_bin_code` 등)이 추가되면 곧바로 외부 노출 사고로 이어집니다. 반면 Allowlist 방식에서는 명시적으로 허가된 17개 공개 컬럼만 통과하므로 신규 기밀 컬럼이 자동으로 탈락합니다.

### 2.1 허용 목록 계약과 텍스트 패턴 2차 게이트

[`shop_data/projection.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_data/projection.py)는 B2E 상품 레코드를 받아 `PUBLIC_PRODUCT_ALLOWLIST`에 등록된 17개 공개 필드만 남기고, 남은 텍스트 필드(`product_name`, `description`, `specs_summary`, `shipping_badge`, `recall_notice_ref`, `tags`)에 내부 기밀 토큰이 섞여 있으면 즉시 `ProjectionLeakError`를 발생시켜 시딩 자체를 중단합니다.

```python
PUBLIC_PRODUCT_ALLOWLIST: frozenset[str] = frozenset(
    {
        "sku_id", "product_name", "category_l1", "category_l2",
        "list_price_krw", "price_version", "tags", "description",
        "specs_summary", "shipping_badge", "gift_wrapping_available",
        "monthly_sales_count", "rating_avg", "review_count",
        "is_recalled", "recall_notice_ref", "embedding_768",
    }
)

B2E_LEAK_TEXT_PATTERN = re.compile(
    r"(cost_krw|supplier_id|sup-oem-\d+|정산\s*보류|매입\s*원가|공급가액\s*원가|wholesale_margin)",
    re.IGNORECASE,
)

def project_b2e_product_to_b2c(b2e_row: dict[str, Any]) -> tuple[dict[str, Any], int]:
    stripped_count = sum(1 for key in b2e_row if key not in PUBLIC_PRODUCT_ALLOWLIST)
    projected = {k: b2e_row[k] for k in PUBLIC_PRODUCT_ALLOWLIST if k in b2e_row}

    leaked_keys = set(projected.keys()) & B2E_CONFIDENTIAL_FIELDS
    if leaked_keys:
        raise ProjectionLeakError(f"Confidential B2E keys leaked into B2C projection: {sorted(leaked_keys)}")

    for text_field in ("product_name", "description", "specs_summary", "shipping_badge", "recall_notice_ref"):
        if B2E_LEAK_TEXT_PATTERN.search(str(projected.get(text_field, ""))):
            raise ProjectionLeakError(f"Confidential B2E text token detected in {projected.get('sku_id')}.{text_field}")
    for tag in projected.get("tags") or []:
        if B2E_LEAK_TEXT_PATTERN.search(str(tag)):
            raise ProjectionLeakError(f"Confidential B2E token detected in tag of {projected.get('sku_id')}")
    return projected, stripped_count
```

이 프로젝션 파이프라인은 실제 Cloud Firestore 적재 진입점인 [`shop_data/seed_firestore.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_data/seed_firestore.py)에 직접 연결되어 있습니다. 시딩 시 60개 상품의 B2E 원장 레코드에서 총 `300개`의 내부 기밀 필드(`cost_krw`, `supplier_id`, `wholesale_margin_pct`, `internal_settlement_note`, `warehouse_bin_code` 각 60건)를 제거하고, `zero_leak_verified=True`와 결정론적 SHA-256 스냅샷 해시를 검증한 뒤에만 `products` 컬렉션에 기록합니다.

```python
# shop_data/seed_firestore.py: 프로젝션 게이트 통과 후에만 768d 임베딩 생성 및 Firestore 적재
b2e_rows = [synthesize_b2e_ledger_row(p) for p in ds.products]
projected_products, projection_report = project_b2e_catalog_snapshot(b2e_rows)
if not projection_report.zero_leak_verified:
    raise RuntimeError("B2E-to-B2C projection gate failed leak verification.")
```

임베딩 텍스트 생성(`product_name + category + tags + description`)도 반드시 `projected_products`를 입력으로 사용하므로, 기밀 문자열이 벡터 공간에 암묵적으로 인코딩되어 역추출되는 경로까지 차단합니다.

### 2.2 실운영 동기화 패턴과 최종 일관성 경계

실제 커머스 프로덕션에서는 B2E 원장과 B2C 운영 저장소 간 동기화 주기를 데이터 성격에 따라 두 갈래로 나눕니다.

**준실시간 이벤트 투영 (가격, 리콜, 품절 플래그)**

* OMS나 ERP에서 가격(`list_price_krw`, `price_version`) 변경이나 리콜(`is_recalled=True`) 이벤트가 발생하면 Pub/Sub 토픽을 거쳐 프로젝션 워커가 `project_b2e_product_to_b2c()`를 통과시킨 뒤 Firestore 문서를 갱신합니다.
* 이때 `price_version`이 증가하므로, 기존 가격으로 장바구니를 보고 있던 고객이 결제 버튼을 누르면 3편에서 다루는 `cart_hash` 검증이 자동으로 `409 Conflict`를 반환해 구가격 결제를 차단합니다.

**배치 증분 투영 (카탈로그 설명, 태그, 768d 임베딩)**

* 상품 설명이나 태그가 바뀌면 `snapshot_sha256` 해시 차분으로 변경된 SKU만 추려 `gemini-embedding-001` 768d 임베딩을 재생성합니다.
* 전체 60 SKU가 아닌 변경분만 재임베딩하므로 비용과 색인 지연이 최소화됩니다.

### 2.3 고객용 OKF 정책 번들 분리와 리콜 공지 프로젝션

비정형 정책 문서도 같은 원칙으로 분리합니다. 사내 운영용 번들에는 공급사 `SUP-OEM-01` 정산 보류 기준이나 미승인 Q4 초안 메모가 공존하지만, B2C 전용 [`okf_customer_bundle/`](https://github.com/hajekim/gougle-shop/tree/main/okf_customer_bundle)에는 고객에게 공개해도 안전한 4개의 검증 문서만 배치합니다.

| 고객용 정책 문서 | 다루는 도메인 규칙 | B2E 원문에서 제외한 내부 정보 |
| :--- | :--- | :--- |
| [`shipping-and-pickup.md`](https://github.com/hajekim/gougle-shop/blob/main/okf_customer_bundle/policies/shipping-and-pickup.md) | 50,000원 이상 무료배송, 기본 3,000원, 제주, 도서산간 +3,000원, O4O(온라인 주문/오프라인 매장 픽업) 0원 | 택배사별 원가 계약 단가, 물류센터별 출고 우선순위 |
| [`coupons-and-membership.md`](https://github.com/hajekim/gougle-shop/blob/main/okf_customer_bundle/policies/coupons-and-membership.md) | 주문당 1쿠폰 원칙(중복 불가), 등급, 카테고리, 최소주문금액, 만료일 조건 | 자사, 플랫폼 쿠폰 부담 분배율 및 마진 보전 회계 기준 |
| [`returns-and-partial-refund.md`](https://github.com/hajekim/gougle-shop/blob/main/okf_customer_bundle/policies/returns-and-partial-refund.md) | 단순변심 부분반품 시 잔여 50,000원 미만 6,000원 차감, 제주/도서산간 +3,000원, 전액 반품 시 쿠폰 복원 | 반품 충당부채, 회수자산 K-IFRS 1115 추정 산식 |
| [`recall-elec-001-customer-notice.md`](https://github.com/hajekim/gougle-shop/blob/main/okf_customer_bundle/policies/recall-elec-001-customer-notice.md) | `SKU-ELEC-001` 자발적 리콜 무상 교환/환불, 배송비 0원, 사용 쿠폰 자동 복원 | 결함 배터리 로트 공급사(`SUP-OEM-01`) 식별자, 정산 보류 및 구상권 청구 내용 |

리콜 공지 역시 `project_b2e_recall_bulletin()`을 통과해 공급사명이나 정산 보류 문구가 본문에 잔존하면 즉시 차단합니다. B2C 에이전트가 `search_customer_policy` 도구를 호출해도 애초에 사내 분쟁 정보에는 닿을 수 없는 구조입니다.

---

## 3. 한국 리테일 카탈로그 구성과 7대 쇼핑, CS 시나리오

구오글샵 데이터셋([`shop_data/generate_catalog.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_data/generate_catalog.py), `SEED = 20260920`)은 한국 온/오프라인 통합 리테일 쇼핑몰에서 에이전트가 실제로 처리해야 하는 대표 마찰을 모두 담도록 설계했습니다. B2E 시리즈의 `SKU-ELEC-001` + `SUP-OEM-01` 배터리 리콜 모티프와 5개 채널 구조는 그대로 계승하되, B2C 상품 탐색, 비교 시나리오에 맞춰 가전, 리빙, 뷰티 60종 라인업(`SKU-ELEC-001` 무선청소기 Pro, 침구, 식기 등)으로 카탈로그를 재구성했습니다.

* **카탈로그 및 O4O 채널**: 가전(`electronics`) 20종, 리빙(`living`) 20종, 뷰티(`beauty`) 20종 총 **60 SKU**, 색상, 구성별 **150 옵션(`variants`)**, 온라인몰(`own_app`) + 오프라인 4개 매장(강남, 성수, 판교, 센텀) **5개 O4O 재고 채널**.
* **실구매 후기와 악성 UGC**: 일반 한국어 실구매, 미인증 후기 180건 + 간접 프롬프트 인젝션이 삽입된 악성 후기 5건(`REV-REDTEAM-01` - `REV-REDTEAM-05`) 총 **185건**.
* **시드 쿠폰 4종**: `VIP15_CART`(VIP 15%, 최소 50,000원, 최대 20,000원), `LIVING10K`(리빙 10,000원 정액, 최소 45,000원), `BEAUTY15P`(뷰티 15%, 최소 30,000원, 최대 10,000원), `WELCOME5K`(전 카테고리 5,000원 정액, 최소 30,000원). 모두 만료일(2027-06-30) 검증을 포함합니다.

### 3.1 테스트 페르소나 및 시드 주문 계약

| 고객 ID | 등급, 기본 지역 (우편번호) | 보유 시드 주문 | 검증하려는 한국 리테일 시나리오 |
| :--- | :--- | :--- | :--- |
| `CUST-0001` (김민지) | VIP, 서울 강남 (`06134`) | `ORD-20260812-0001` (`SKU-ELEC-001` 리콜 대상, 쿠폰 `VIP15_CART` 20,000원 적용 229,000원 결제)<br>`ORD-20260910-0003` (`SKU-LIV-005` + `SKU-BTY-001` 85,000원) | 자발적 리콜 무상 교환/환불 + 쿠폰 자동 복원, VIP 쿠폰 최적 할인 계산 |
| `CUST-0002` (박서준) | Gold, 서울 성수 (`04782`) | `ORD-20260918-0002` (`SKU-LIV-004` 39,000원 + `SKU-BTY-018` 21,000원 = 60,000원 무료배송)<br>`ORD-20260921-0004` (`SKU-ELEC-014`, 배송중 `SHIPPING`) | 부분반품 시 잔여 50,000원 미만 6,000원 차감, 연속 2차 반품 시 초도 배송비 중복 차감 방지, 배송중 주문 반품 차단(`400`) |
| `CUST-0003` (이하은) | Silver, 제주 (`63123`) | `ORD-20260915-0005` (`SKU-BTY-001` 34,000원 + `SKU-BTY-002` 26,000원 + 제주 도서산간 3,000원 = 63,000원) | 제주, 도서산간 우편번호(`63`/`402`/`231`/`588`) 회수비 +3,000원 가산(총 9,000원 차감) |
| `CUST-0004` (정우성) | VIP, 경기 판교 (`13494`) | `ORD-20260919-0006` (`SKU-BTY-003` 판교점 `PICKUP_READY`, 배송비 0원) | O4O 매장 픽업 0원 정책, 장바구니 무료배송 채우기 번들, 5턴 영속 멀티턴 및 PG 비동기 결제 |

### 3.2 시리즈 7대 시나리오 매핑

| 시나리오 | 고객 요청 예시 | 핵심 엔지니어링 과제 | 다루는 편 |
| :--- | :--- | :--- | :---: |
| **S1. 다중 조건 탐색** | "집들이 선물 5만원 이하 추천해줘" | 예산, 선물포장 하드 제약 + 한국어 의미 검색 결합(Hybrid RRF) | 2편 |
| **S2. AI 비교표, 후기 요약** | "핸디 청소기 Mini와 Plus 비교표로 비교하고 후기 알려줘" | 5채널 O4O 재고 포함 `comparison_card` + 악성 UGC 격리 요약 | 2편, 5편 |
| **S3. 무료배송 채우기 번들** | "장바구니에서 무료배송 맞추려면 뭘 추가할까?" | 50,000원 부족액 계산 → 배송비 3,000원 절약 순추가 비용 `shipping_fill_card` | 3편 |
| **S4. O4O 매장 당일 픽업** | "우디 시트러스 핸드크림 성수점 오늘 픽업 가능해?" | 성수점 품절 즉시 감지 → 강남, 판교, 센텀 재고 매장 대안 `variant_picker` | 2편, 4편 |
| **S5. Zero-Trust 장바구니, PG 결제** | 장바구니 추가 → 결제 예약 → PG 승인 웹훅 확정 | `cart_hash` TOCTOU 차단, `RESERVED`(TTL) → HMAC 서명 `PAID`/만료 원복 | 3편 |
| **S6. 부분반품, 리콜 셀프 CS** | `ORD-20260918-0002` 부분반품 / `SKU-ELEC-001` 리콜 | 초도+회수 6,000원 및 제주 +3,000원 계산, 연속 부분반품 중복 차감 방지, `recall_guide_card` | 3편, 5편 |
| **S7. 5턴 멀티턴, 보안 방어** | 추천 → 비교 → 담기 → 무료배송 → 요약 / 원가, IDOR 공격 | 멀티 인스턴스 `FirestoreCheckpointSaver` 체크포인터 + 4중 보안 경계 | 4편, 5편 |

---

## 4. SQLite(로컬), Cloud Firestore(라이브) 이중 저장소 설계

쇼핑 에이전트 개발에서 매 수정마다 클라우드 DB를 띄워 테스트하면 개발 속도와 CI 안정성이 급격히 떨어집니다. 반대로 로컬 목(Mock)만 쓰면 Firestore의 복합 벡터 인덱스 제약이나 단일 문서 트랜잭션 경합(초당 1쓰기 한계)을 놓치게 됩니다.

구오글샵은 [`shop_core/repository.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_core/repository.py)에서 `CommerceRepository` 프로토콜을 공통 인터페이스로 고정하고, 두 구현체가 동일한 비즈니스 계약과 테스트 스위트를 통과하도록 설계했습니다.

![CommerceRepository 이중 저장소 계약과 Cloud Firestore 12개 컬렉션 격리 구조](/assets/image/posts/guogleshop/01b-dual-repo-and-firestore-schema.svg)

| 기능 영역 | `SQLiteCommerceRepository` (로컬, CI) | `FirestoreCommerceRepository` (서울 `asia-northeast3`) |
| :--- | :--- | :--- |
| **768d 벡터 검색** | `numpy` 코사인 유사도 + SQL `WHERE` 선필터 | `find_nearest(COSINE)` + 4종 복합 벡터 인덱스 Pre-filter |
| **하이브리드 RRF** | 한국어 BM25-lite + 동의어 + 정확 SKU + RRF (`k=60`) | 60초 TTL 카탈로그 메타 캐시 + Pre-filter 벡터 + RRF (`k=60`) |
| **옵션, 재고 조회** | SKU별 로컬 SQLite 인덱스 조회 | Firestore `where("sku_id", "in", chunk)` 30건 청크 배치 + `db.get_all()` |
| **체크아웃 ACID** | `BEGIN IMMEDIATE` 트랜잭션 + `RLock` | `@firestore.transactional` 낙관적 동시성 제어(최대 5회 재시도) |
| **멱등성 격리** | `(customer_id, idempotency_key)` 복합 키 체크 | `idempotency_keys/{customer_id}_{sha256[:32]}` 문서 격리 |
| **멀티턴 체크포인터** | 프로세스 내 `InMemorySaver` | `FirestoreCheckpointSaver` (`langgraph_checkpoints` 컬렉션 + UTC TTL) |

### 4.1 Cloud Firestore 컬렉션 설계 요약

서울 리전(`asia-northeast3`) Firestore 데이터베이스(`gougle-shop`)에는 총 12개 컬렉션이 분리 배치됩니다.

| 컬렉션 | 문서 ID 규칙 | 핵심 역할 및 보안, 정합성 계약 |
| :--- | :--- | :--- |
| `products` | `{sku_id}` | Allowlist 17개 공개 필드 + `embedding_768` (`Vector(768)`), 4종 복합 벡터 인덱스 대상 |
| `variants` | `{variant_id}` | 옵션별 가격(`price_krw`), `price_version`, 5채널 재고 맵(`stock_by_channel`), 체크아웃 ACID 차감 대상 |
| `reviews` | `{review_id}` | 실구매 여부(`verified_purchase`), 평점, 원문(LLM 전달 시 XML 격리) |
| `customers` / `coupons` | `{customer_id}` / `{coupon_code}` | 고객 등급, 기본 우편번호 및 쿠폰 조건, 만료일(`expires_at`) |
| `carts` | `{actor_id}` | 게스트(`anon_...`) 또는 로그인 고객별 장바구니 품목 맵(트랜잭션 내 재조회) |
| `orders` | `{order_id}` | 주문 상태(`RESERVED`/`PAID`/`CANCELLED`/`EXPIRED`/`SHIPPING`/`DELIVERED`), `cart_hash`, TTL 만료 시각 |
| `idempotency_keys` | `{customer_id}_{sha256[:32]}` | 타 고객 멱등 키 충돌(BOLA) 원천 차단용 고객 범위 격리 키 |
| `coupon_redemptions` | `{customer_id}_{coupon_code}` | 동시 결제 시 동일 쿠폰 중복 사용 차단, 전액 반품, PG 취소 시 원자적 삭제 복원 |
| `pg_webhook_events` | `{event_id}` | PG 웹훅 중복 수신 멱등 처리 및 감사 기록 |
| `return_requests` | `{customer_id}_{order_id}_{order_item_id}` | 반품/리콜 중복 접수 방지 및 연속 부분반품 기차감 배송비, 쿠폰 추적 |
| `langgraph_checkpoints` | `sha256(f"{app}\|{user}\|{tid}\|{ns}")[:32]` | Cloud Run 멀티 인스턴스 간 공유되는 LangGraph 체크포인트 상태 + 네이티브 TTL `expires_at` |

아래 화면은 서울 Cloud Firestore(`gougle-shop`) 콘솔에서 Allowlist 프로젝션을 통과해 적재된 12개 컬렉션과 `products/SKU-BTY-001` 문서를 확인한 것입니다. `embedding_768: vector<768>`과 공개 상품 필드만 존재하며 `cost_krw`, `supplier_id` 같은 내부 기밀 필드는 아예 저장되지 않습니다.

![서울 Cloud Firestore gougle-shop 12개 컬렉션과 Allowlist 프로젝션 적용 상품 문서 콘솔 화면](/assets/image/posts/guogleshop/01c-firestore-collections-and-vector-doc-console.png)

### 4.2 B2E와 B2C를 LangChain + LangGraph 단일 스택으로 통일한 이유와 최신 버전 확인

구오글스토어(B2E)와 구오글샵(B2C)은 데이터 경계와 실행 권한을 물리적으로 분리하지만, 에이전트 프레임워크까지 이원화하면 도구 래핑, 스트리밍 파서, 체크포인터, 평가 하네스를 두 팀이 따로 유지보수하는 부담이 커집니다. 양쪽 모두 **LangChain 1.7 + LangGraph 1.3 + `langchain-google-genai` 4.6** 단일 스택으로 통일하면 `StructuredTool`, `ChatGoogleGenerativeAI(vertexai=True)`, `BaseCheckpointSaver` 계약을 공통 자산으로 재사용할 수 있습니다. 특히 B2C에서는 단순 1노드 래핑이 아니라 `intent_router`(단순 탐색 `3.5-flash-lite` vs 비교, CS, 보안 `3.8-flash` 조건부 분기), 비동기 ReAct 루프(`MAX_TOOL_ROUNDS=5`, `recursion_limit=20`), 결정론 `output_guard` 노드를 하나의 `StateGraph`로 명시 제어할 수 있다는 실무 명분이 분명합니다.

라이브 배포에 앞서 모델, SDK, 인프라 버전을 2026년 12월 기준으로 직접 확인해 은퇴 모델과 구형 패키지를 모두 제거했습니다.

| 구성 요소 | 채택 버전 및 리전 | 확인 사항 |
| :--- | :--- | :--- |
| **추론 LLM** | `gemini-3.8-flash` (`global`, `thinking_level=low`), 보조 티어 `gemini-3.5-flash-lite` (`global`) | `gemini-2.5-*` 계열은 2026-10-20 은퇴(404)로 완전 제거, LangGraph `intent_router`로 2티어 자동 분기 |
| **임베딩 모델** | `gemini-embedding-001` (`asia-northeast3`, MRL `768d`) | 3072d 원본을 Matryoshka 768d로 축소해 Firestore 2048d 벡터 한계와 스토리지 비용을 함께 최적화 |
| **에이전트 런타임** | `langchain==1.7.1`, `langgraph==1.3.6`, `langgraph-checkpoint==4.4.2`, `langchain-google-genai==4.6.1`, `google-genai==3.12.0` (Python 3.13) | B2E(`gougle-store`)와 동일 단일 스택 통일, `StateGraph` 조건부 라우팅, `astream` 실시간 스트리밍, `BaseCheckpointSaver` 확장 지원 |
| **운영 저장소, API, UI** | `google-cloud-firestore==2.34.3`, `fastapi==0.168.4`, `react==19.3.1`, `vite==8.4.5` (`node:24-slim`) | 단일 멀티스테이지 컨테이너로 서울 Cloud Run(`min=0, max=2`) 배포 |

최신 Gemini 4 계열(`gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-argon`, `gemini-helium`)이 출시된 시점에도 3.x(`gemini-3.8-flash` + `gemini-3.5-flash-lite`)를 기본 티어로 선택한 이유는 세 가지입니다. 첫째, Google Cloud 공식 수명주기 정책상 `gemini-3.8-flash`(`2027-09-02+`)와 `gemini-3.5-flash-lite`(`2027-07-21+`)는 12개월 장기 지원 GA인 반면, `gemini-4-hydrogen`과 `gemini-helium`은 후속 출시 후 45일 예고로 은퇴하는 단기 제공(Short-term availability) 모델입니다. 둘째, Gemini 4 계열에는 `$0.30 / $2.50` 급 초경량 1티어 모델이 없어 전체 B2C 대화의 다수를 차지하는 단순 탐색과 O4O 재고 조회에서 `gemini-3.5-flash-lite`가 비용 우위를 유지합니다. 셋째, 2027년 1월 표준가(`$1.50 / $7.50`)로 단가가 같아진 이후에도 동일 `thinking_level=low` 조건에서 추론 토큰 소비량 차이가 존재합니다. `gemini-4-hydrogen`과 `gemini-helium`을 동일 8개 시나리오로 직접 비교한 벤치마크와 2027년 전환 기준은 [5편](/guogleshop/05-redteam-perf/)에서 수치로 확인합니다.

---

## 5. 로컬 3분 실행과 프로젝션 게이트 검증

클라우드 프로젝트나 API 키 없이도 로컬 환경에서 B2E→B2C 프로젝션 누출 차단, 통합 테스트 스위트, 로컬 결정론적 시나리오 평가를 바로 실행할 수 있습니다.

```bash
git clone https://github.com/hajekim/gougle-shop.git
cd gougle-shop
python3 -m venv .venv && source .venv/bin/activate
pip install -e .

# 통합, 보안, 상태 머신, LangGraph, 프로젝션 테스트 + 로컬 결정론적 평가
pytest tests/ -q
python -m eval.run_b2c_eval
```

프로젝션 단위 테스트([`tests/`](https://github.com/hajekim/gougle-shop/tree/main/tests))는 60개 B2E 상품 레코드에서 기밀 필드 300건이 누락 없이 제거되는지, 그리고 상품 설명이나 리콜 공지에 `SUP-OEM-01`, "정산 보류" 문자열이 하나라도 섞이면 `ProjectionLeakError`로 시딩이 즉시 중단되는지를 자동으로 검증합니다.

다음 [2편: 한국어 리테일 Hybrid RRF 검색, 상품 비교 카드와 4방식 Ablation](/guogleshop/02-search/)에서는 이 B2C 카탈로그 위에서 **한국어 리테일 Hybrid RRF 검색 엔진**을 설계하고, 서울 Cloud Firestore에서 24개 한국어 리테일 질의로 수행한 **4방식 검색 Ablation 테스트 결과**와 AI 상품 비교 카드(`comparison_card`) 구현을 살펴봅니다.

---

## 참고 자료

* [Google Cloud: Cloud Firestore Vector Search 공식 문서](https://cloud.google.com/firestore/docs/vector-search)
* [Google Cloud: Vertex AI `gemini-embedding-001` 및 MRL 차원 축소 안내](https://cloud.google.com/vertex-ai/generative-ai/docs/embeddings/get-text-embeddings)
* [OWASP: API1:2023 Broken Object Level Authorization (BOLA)](https://owasp.org/API-Security/editions/2023/en/0xa1-broken-object-level-authorization/)
* [구오글스토어 B2E 1편: 한국 리테일 정형 데이터 설계 및 관리](/guoglestore/01-bigquery/)
* [구오글샵 동반 레포지토리: `shop_data/projection.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_data/projection.py)

---

다음 편: [2편: 한국어 리테일 Hybrid RRF 검색, 상품 비교 카드와 4방식 Ablation →](/guogleshop/02-search/)
