---
layout: post
title: "구오글스토어 B2C 쇼핑 에이전트 2편: Pre-filter 768d 벡터 검색과 Zero-Trust 커머스 트랜잭션 엔진"
date: 2026-12-23 18:10:00 +0900
categories: data
tags: ["Google Cloud", Firestore, "Vector Search", "Zero-Trust", "Concurrency", "Korean Retail", "Transactions"]
description: "Cloud Firestore의 2,048차원 제약을 고려한 gemini-embedding-001(768d) Pre-filter 벡터 검색 설계와, LLM의 가격·쿠폰 계산을 배제한 Zero-Trust 결제 엔진(cart_hash TOCTOU 잠금, 10스레드 동시성, 부분반품 6,000원·9,000원 정산)을 정리했습니다."
permalink: /guogleshop/02-checkout/
redirect_from:
  - /data/2026/12/23/guogleshop-02-hybrid-search-and-zerotrust-checkout/
---

B2C 쇼핑 에이전트에서 가장 자주 발생하는 장애는 "그럴듯한 거짓말"과 "동시성 정합성 붕괴"입니다. LLM에게 장바구니 금액과 쿠폰 할인을 직접 암산시키면 50,000원 무료배송 경계나 제주 도서산간 추가 배송비에서 오차가 생기고, 품절 직전 상품에 여러 고객이 동시에 결제를 누르면 마이너스 재고(과판매)나 1회용 쿠폰 중복 사용이 발생합니다.

2편에서는 [구오글샵(GuogleShop)](https://github.com/hajekim/gougle-shop)에서 검색 품질과 결제 무결성을 동시에 확보하기 위해 구축한 **Pre-filter 768d 벡터 검색**과 **Zero-Trust 커머스 트랜잭션 엔진**의 설계와 테스트 결과를 정리합니다.

<!--more-->

> **시리즈 구성: 구오글샵(GuogleShop) B2C 리테일 AI 쇼핑 에이전트 (4편 완결)**
> 1. **1편 (신뢰 경계와 데이터 설계)**: [B2E에서 B2C로의 신뢰 경계 분리와 카탈로그·이중 저장소 설계](/guogleshop/01-catalog/)
> 2. **2편 (현재 글 · 검색과 결제 무결성)**: Pre-filter 768d 벡터 검색과 Zero-Trust 커머스 트랜잭션 엔진
> 3. **3편 (스토어프런트와 생성형 UI)**: [Storefront Shell과 Typed SSE Generative UI, Customer-in-the-Loop 결제](/guogleshop/03-genui/)
> 4. **4편 (레드팀 평가와 서버리스 배포)**: [B2C 적대적 레드팀 평가와 무유휴 과금 Cloud Run 배포](/guogleshop/04-redteam/)
>
> **동반 코드 레포**: [`hajekim/gougle-shop`](https://github.com/hajekim/gougle-shop)

---

## 1. Firestore Pre-filter 768d 벡터 검색 설계와 제약

"집들이 선물 5만원 이하 추천해줘" 같은 자연어 질의는 순수 키워드 매칭만으로는 의도를 놓치기 쉽고, 반대로 순수 벡터 검색만 쓰면 예산(50,000원 이하)을 넘거나 선택 매장에 품절인 상품이 상위 결과에 섞입니다.

구오글샵은 **카테고리·예산 Pre-filter + 768차원 코사인 벡터 검색(`find_nearest`) + 채널 재고 확인** 3단계로 탐색 파이프라인을 구성했습니다.

![Pre-filter 768d 벡터 검색과 Zero-Trust 결제 트랜잭션 파이프라인](/assets/image/posts/guogleshop/02a-hybrid-search-and-zerotrust-checkout.svg)

### 1.1 왜 `output_dimensionality=768`인가

Vertex AI의 `gemini-embedding-001` 모델은 기본 출력 차원이 `3,072`입니다. 반면 Cloud Firestore 벡터 인덱스의 최대 허용 차원은 `2,048`입니다. 기본값 그대로 시딩하면 인덱스 생성이나 `find_nearest` 호출 단계에서 바로 실패합니다.

[seed_firestore.py](https://github.com/hajekim/gougle-shop/blob/main/shop_data/seed_firestore.py)와 [repository.py](https://github.com/hajekim/gougle-shop/blob/main/shop_core/repository.py)는 `EmbedContentConfig(output_dimensionality=768)`을 명시해 시딩 벡터와 질의 벡터의 차원을 `768d`로 고정했습니다. 여기서 중요한 Vertex AI 리전 운영 포인트가 하나 있습니다. 추론 LLM(`gemini-3.8-flash`)은 `VERTEX_LOCATION=global` 글로벌 동적 라우팅을 쓰지만, `gemini-embedding-001`은 `global` 엔드포인트에서 `404 NOT_FOUND`를 반환하므로 리전 엔드포인트(`EMBEDDING_LOCATION=asia-northeast3`)로 분리했습니다. Cloud Run·Firestore와 같은 서울 리전에 임베딩 호출을 배치하면 대륙 간 왕복 지연도 함께 줄어듭니다. 서울 리전(`asia-northeast3`) `gougle-shop` 데이터베이스에는 필터 조합별로 4개의 복합 벡터 인덱스를 생성했습니다.

* `embedding_768` (기본 벡터 검색)
* `category_l1 (ASC) + embedding_768` (카테고리 Pre-filter)
* `list_price_krw (ASC) + embedding_768` (예산 상한 Pre-filter)
* `category_l1 (ASC) + list_price_krw (ASC) + embedding_768` (카테고리 + 예산 동시 Pre-filter)

> **검색 엔진 선택의 트레이드오프**: Firestore는 네이티브 한국어 형태소 BM25 전문 검색을 제공하지 않습니다. 60-5,000 SKU 규모의 D2C 스토어에서는 `gemini-embedding-001(768d)` Pre-filter와 카탈로그 브라우즈 분기만으로 충분한 응답 속도와 정확도를 확보할 수 있지만, 수만 개 SKU에서 정확한 모델명·성분명 키워드 매칭과 시맨틱 검색을 동시에 요구하는 대형 몰에서는 Vertex AI Search for Commerce나 Elasticsearch/AlloyDB `pgvector + pg_bigm` 조합으로 확장하는 편이 적절합니다.

---

## 2. Zero-Trust 가격·쿠폰·배송비 결정론 엔진

구오글샵의 핵심 원칙은 **LLM이 금액을 계산하지 않는다**는 점입니다. 에이전트 도구(`search_catalog`, `get_my_cart_and_quote`)는 모두 서버의 [pricing.py](https://github.com/hajekim/gougle-shop/blob/main/shop_core/pricing.py)를 호출해 확정된 숫자만 받아 텍스트로 설명합니다.

### 2.1 한국 리테일 배송비 및 비중복 쿠폰 규칙

| 규칙 항목 | 서버 구현 로직 (`shop_core/pricing.py`) |
| :--- | :--- |
| **기본 배송비** | 온라인 주문 50,000원 이상 무료(`0원`), 미만 `3,000원` |
| **도서산간 가산** | 제주 우편번호(`63xxx`) 온라인 주문 시 `+3,000원` 추가 |
| **O4O 매장 픽업** | `offline_*` 채널 선택 시 배송비·도서산간비 모두 `0원` |
| **쿠폰 적용** | 1주문 1쿠폰 비중복. 만료일(`expires_at`, KST 기준)·회원 등급·카테고리·최소주문금액을 검증해 최대 할인 쿠폰 자동 선택 |

### 2.2 `cart_hash` TOCTOU(검사 시점과 실행 시점 불일치) 잠금

고객이 결제 확인 카드에서 `89,000원`을 보고 `[결제 확정]`을 누르기 직전 백오피스에서 상품 가격이 `99,000원`으로 바뀌거나 쿠폰 조건이 달라졌는데 서버가 바뀐 가격으로 그대로 결제해 버리면 환불 분쟁으로 이어집니다.

`quote_cart()`는 내부 헬퍼 `compute_cart_hash()`를 호출해 장바구니의 `variant_id`, `quantity`, `unit_price_krw`, `price_version`, `channel_id`, `postal_code`, `coupon_code`를 정규화한 SHA-256 해시(`cart_hash`)를 발급합니다. 결제 요청(`POST /api/checkout`) 시 서버는 최신 장바구니·가격·쿠폰 기준으로 `cart_hash`를 재검증하고 트랜잭션 내부에서 옵션별 `price_krw`·`price_version` 일치 여부까지 확인합니다. 클라이언트가 보낸 `expected_cart_hash`와 다르거나 가격이 동시 변동되면 **HTTP 409 Conflict**로 결제를 중단하고 최신 견적을 다시 확인하도록 유도합니다.

```python
# shop_core/pricing.py (compute_cart_hash, quote_cart에서 호출): 품목·수량·가격 버전·배송·쿠폰 지문 고정
canonical = {
    "channel_id": channel_id,
    "postal_code": postal_code.strip(),
    "coupon_code": coupon_code or "",
    "items": sorted(
        [{"variant_id": str(i["variant_id"]), "quantity": int(i["quantity"]),
          "unit_price_krw": int(i["unit_price_krw"]), "price_version": int(i.get("price_version", 1))}
         for i in items],
        key=lambda x: x["variant_id"],
    ),
}
cart_hash = hashlib.sha256(json.dumps(canonical, sort_keys=True, separators=(",", ":")).encode()).hexdigest()[:24]
```

---

## 3. 원자적 결제 트랜잭션과 10스레드 동시성 테스트

결제 단계에서는 세 가지 사고를 동시에 막아야 합니다.

1. **중복 결제 방지 및 소유자 격리(`idempotency_key`)**: 모바일 네트워크 지연으로 고객이 결제 버튼을 두 번 눌러도 동일한 `idempotency_key`면 중복 주문을 생성하지 않고 기존 주문을 반환합니다. 이때 `idempotency_key`를 전역 키로만 조회하면 다른 고객의 시드/주문 키를 넣어 타인 주문을 탈취하는 BOLA 취약점이 생기므로, SQLite는 `UNIQUE(customer_id, idempotency_key)` 복합 범위로, Firestore는 `{customer_id}_{sha256(key)[:32]}` 네임스페이스 문서 ID와 `customer_id` 재검증으로 소유자를 격리합니다.
2. **과판매 및 동시 장바구니 변경 방지(Atomic Stock & Cart Verification)**: SQLite(`BEGIN IMMEDIATE`)와 Firestore(`@firestore.transactional`) 모두 트랜잭션 내부에서 `carts` 문서, 최신 옵션 가격·재고, 쿠폰 사용 이력을 직접 읽고 `cart_hash`를 재검증한 뒤 차감·삭제합니다. 트랜잭션 바깥에서 읽은 장바구니 스냅샷을 믿지 않으므로 동시 수정이나 쿠폰 없는 주문의 이중 체결이 차단됩니다.
3. **1회용 쿠폰 중복 사용 방지(`coupon_redemptions`)**: `{customer_id}_{coupon_code}`를 기본 키(SQLite) 또는 문서 ID(Firestore `txn.create`)로 잠궈, 같은 고객이 두 탭에서 동시에 결제해도 단 1건만 쿠폰을 소모합니다.

로컬 무과금 테스트([test_phase1_commerce.py](https://github.com/hajekim/gougle-shop/blob/main/tests/test_phase1_commerce.py), [test_api_and_redteam.py](https://github.com/hajekim/gougle-shop/blob/main/tests/test_api_and_redteam.py))에서 `SQLiteCommerceRepository`(`BEGIN IMMEDIATE` + `RLock`) 기준으로 `ThreadPoolExecutor(max_workers=10)` 동시성 스트레스 테스트와 API 계층 검증을 실행한 결과는 아래와 같습니다.

| 동시성 테스트 케이스 | 조건 | 기대 결과 | 테스트 결과 |
| :--- | :--- | :--- | :--- |
| **과판매 레이스** | `SKU-ELEC-003-WHT` 재고 `3개`에 10스레드 동시 결제 | 정확히 `3건` 성공, `7건` 재고 부족 실패 | **통과 (3성공 / 7실패, 잔여 0)** |
| **쿠폰 중복 레이스** | 동일 고객(`CUST-0004`) 10스레드 동시 `WELCOME5K` 결제 | 정확히 `1건` 성공, `9건` 차단 (트랜잭션 직렬화·장바구니 소진/쿠폰 잠금) | **통과 (1성공 / 9실패)** |
| **가격 변동 TOCTOU** | 견적 직후 `price_version` 변경 후 구 `cart_hash` 제출 | 리포지토리 `CheckoutError` / API `HTTP 409` 거부 | **통과 (409 반환)** |
| **멱등 재시도 및 BOLA 격리** | 동일 고객 동일 `idempotency_key` 2회 요청 / 타 고객이 `seed-ORD-20260812-0001` 제출 | 동일 고객은 동일 `order_id` 반환, 타 고객은 `HTTP 409` 차단(주문 미노출) | **통과** |

> **Firestore 동시 쓰기 상한과 확장 경로**: 위 10스레드 스트레스 테스트는 무과금 로컬 CI의 `SQLiteCommerceRepository`에서 수행했습니다. 라이브 Cloud Firestore는 단일 문서당 초당 약 1회 수준의 쓰기 경합 상한이 있으므로, 수천 명이 동시에 몰리는 타임세일 핫 SKU의 재고 차감은 분산 카운터(Distributed Counter), Memorystore(Redis), 또는 Cloud SQL/Spanner 재고 원장으로 분리하는 확장 경로가 필요합니다.

---

## 4. 부분반품 배송비 역전과 자발적 리콜 무상 정산

한국 이커머스 CS에서 고객 불만이 가장 큰 지점은 **부분반품 시 무료배송 조건 깨짐**과 **쿠폰 할인 정산 오차**입니다. 예를 들어 39,000원 수납박스와 21,000원 립밤을 합쳐 `60,000원` 무료배송으로 구매한 주문(`ORD-20260918-0002`)에서 39,000원 수납박스만 단순변심 반품하면, 남은 구매액이 `21,000원`(< 50,000원)이 되어 면제받았던 초도 배송비(3,000원)와 회수 배송비(3,000원)를 합쳐 `6,000원`이 차감되고 `33,000원`이 환불됩니다(21,000원 립밤만 반품해도 잔여 39,000원 < 50,000원이라 동일하게 6,000원 차감, 15,000원 환불). 제주(`63123`) 배송 주문(`ORD-20260915-0005`)이라면 도서산간 회수비 `3,000원`이 더해져 `9,000원`이 차감되며, `reason_summary`에도 제주/도서산간 회수비 항목을 명시합니다.

쿠폰 할인이 들어간 주문에서는 정가 합계(`line_total_krw`)에서 배송비만 빼면 실결제액(`final_paid_krw`)보다 더 많이 환불하는 회계 오류가 발생합니다. `calculate_return_refund()`는 전체 반품 시 실결제 상품 금액(`order_subtotal - coupon_discount_krw`)을 상한으로 잠그고, 부분 반품 시에는 잔여 금액이 쿠폰 최소주문금액(`min_order_krw`) 아래로 떨어지면 쿠폰 할인을 전액 회수하고 유지되면 품목 비율대로 안분 차감합니다.

반면 자발적 리콜 대상 상품(`SKU-ELEC-001`)이나 불량·오배송 사유는 잔여 금액과 무관하게 반품 배송비 `0원`이며 전체 반품 시 실결제액 전액 환불과 사용 쿠폰 자동 복원 대상입니다. [pricing.py](https://github.com/hajekim/gougle-shop/blob/main/shop_core/pricing.py)의 `calculate_return_refund()`와 [tools.py](https://github.com/hajekim/gougle-shop/blob/main/shop_agent/tools.py)의 `quote_my_return()`(`order_item_id`/`sku_id` 명시 지원)이 이 규칙을 결정론적으로 계산하고, 에이전트는 고객용 정책 문서([`returns-and-partial-refund.md`](https://github.com/hajekim/gougle-shop/blob/main/okf_customer_bundle/policies/returns-and-partial-refund.md), [`recall-elec-001-customer-notice.md`](https://github.com/hajekim/gougle-shop/blob/main/okf_customer_bundle/policies/recall-elec-001-customer-notice.md))를 그대로 인용해 안내합니다.

---

## 정리 및 다음 글

2편에서는 Firestore `768d` Pre-filter 벡터 검색의 차원 제약 대응과, LLM이 금액·재고·쿠폰을 임의로 다루지 못하도록 격리한 Zero-Trust 트랜잭션 엔진을 살펴봤습니다.

다음 3편에서는 이 백엔드 위에 React(Vite) 스토어프런트와 Google ADK **Typed SSE Generative UI**를 결합한 방식, 그리고 왜 B2C 쇼핑 UI에서 A2UI v0.9 대신 `결정론 REST + Typed SSE` 이중 채널을 선택했는지 실제 화면 캡처와 함께 정리합니다.

* **다음 글**: [구오글스토어 B2C 쇼핑 에이전트 3편: Storefront Shell과 Typed SSE Generative UI, Customer-in-the-Loop 결제](/guogleshop/03-genui/)
