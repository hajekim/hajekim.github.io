---
layout: post
title: "구오글샵 B2C 쇼핑 에이전트 3편: Zero-Trust 가격, 부분반품, PG 비동기 상태 머신과 Firestore 핫 SKU 경합 테스트"
date: 2026-12-23 11:00:00 +0900
categories: data
tags: ["Google Cloud", Firestore, "Zero Trust", "Payment Webhook", "State Machine", "Korean Retail", Concurrency]
description: "LLM을 결제 경로에서 완전히 분리하는 Zero-Trust 가격, 쿠폰, 부분반품, 무료배송 번들 추천 엔진과 TTL 재고 선점(RESERVED)→HMAC 서명 PG 웹훅(PAID)/자동 만료 원복 상태 머신을 구현하고, 서울 Firestore 단일 핫 SKU 동시성 경합 테스트(실험 2)와 Cloud SQL/Spanner 전환 기준을 정리합니다."
permalink: /guogleshop/03-transactions/
---

쇼핑 에이전트가 가장 큰 재무적 피해를 내는 순간은 상품 추천이 조금 어긋났을 때가 아니라 **가격 계산, 쿠폰 적용, 재고 차감, 결제 확정, 부분반품 환불**에서 1원이라도 틀리거나 중복 결제가 발생할 때입니다. LLM이 "할인 적용해서 100원에 결제했습니다"라고 답하거나, 동시에 10명이 마지막 재고 1개를 주문했는데 2건이 승인되거나, 고객이 PG 결제창을 닫아 버렸는데 선점한 재고가 영영 묶여 버리는 사고는 프롬프트 튜닝으로 막을 수 없습니다.

3편에서는 [`shop_core/pricing.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_core/pricing.py), [`shop_core/repository.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_core/repository.py), [`shop_core/auth.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_core/auth.py)를 중심으로 **Zero-Trust 가격, 쿠폰, 부분반품 정산 엔진**, 한국 리테일 객단가 상승의 핵심인 **무료배송 채우기 번들 추천(`shipping_fill_card`)**, **TTL 재고 선점(`RESERVED`) → HMAC 서명 PG 웹훅(`PAID`) 비동기 상태 머신**, 그리고 서울 Firestore 단일 핫 SKU 문서에 동시 쓰기 부하를 건 **실험 2(동시성 경합 테스트)** 결과를 해부합니다.

<!--more-->

> **시리즈 구성: 구오글샵(GuogleShop) 한국 리테일 B2C 쇼핑 에이전트 아키텍처 (6편 완결)**
> 1. **1편 (신뢰 경계와 데이터 프로젝션)**: [B2E에서 B2C로, 신뢰 경계 절단과 카탈로그 프로젝션](/guogleshop/01-projection/)
> 2. **2편 (한국어 검색과 비교 UX)**: [한국어 리테일 Hybrid RRF 검색, 상품 비교 카드와 4방식 Ablation](/guogleshop/02-search/)
> 3. **3편 (현재 글, 결제, 재고, 정산 엔진)**: Zero-Trust 가격, 부분반품, PG 비동기 상태 머신과 Firestore 핫 SKU 경합 테스트
> 4. **4편 (실시간 스트리밍과 멀티턴)**: [LangGraph 2티어 라우팅, 실시간 SSE GenUI와 멀티 인스턴스 Firestore 체크포인터](/guogleshop/04-streaming/)
> 5. **5편 (보안, 성능, 유닛 이코노믹스)**: [4중 보안 레드팀 Ablation, 2티어 모델 라우팅 최적화와 B2C 유닛 이코노믹스](/guogleshop/05-redteam-perf/)
> 6. **6편 (서버리스 배포와 통합 참조 아키텍처)**: [서울 Cloud Run 서버리스 배포, 18항목 검증과 B2E+B2C 통합 리테일 AI 참조 아키텍처](/guogleshop/06-architecture/)

---

## 1. Zero-Trust 가격, 쿠폰, `cart_hash` 정산 엔진

구오글샵의 결제 경계에는 단 하나의 예외도 없는 원칙이 적용됩니다. **LLM은 단가, 할인액, 배송비, 환불액을 직접 계산하거나 결제 API를 호출하지 않습니다.** 에이전트가 할 수 있는 최대 권한은 `add_to_my_cart()`로 장바구니를 구성하고 서버가 계산한 `checkout_confirm_card`를 화면에 띄우는 것까지입니다.

### 1.1 `cart_hash` 기반 TOCTOU 차단

고객이 장바구니 확인 카드를 보고 결제 버튼을 누르는 수 초 사이에 상품 가격이 오르거나(`price_version` 변경), 다른 쿠폰이 소진되거나, 배송지 우편번호가 제주(`63xxx`)로 바뀔 수 있습니다. [`shop_core/pricing.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_core/pricing.py)의 `compute_cart_hash()`는 채널, 우편번호, 쿠폰 코드, 그리고 정렬된 `(variant_id, quantity, unit_price_krw, price_version)` 목록 전체를 SHA-256으로 직렬화해 24자리 지문(`cart_hash`)을 발급합니다.

```python
def compute_cart_hash(
    *,
    items: list[dict[str, Any]],
    channel_id: str,
    postal_code: str,
    coupon_code: str | None,
) -> str:
    canonical = {
        "channel_id": channel_id,
        "postal_code": postal_code.strip(),
        "coupon_code": coupon_code or "",
        "items": sorted(
            [
                {
                    "variant_id": str(i["variant_id"]),
                    "quantity": int(i["quantity"]),
                    "unit_price_krw": int(i["unit_price_krw"]),
                    "price_version": int(i.get("price_version", 1)),
                }
                for i in items
            ],
            key=lambda x: x["variant_id"],
        ),
    }
    raw = json.dumps(canonical, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:24]
```

고객이 UI에서 결제 버튼을 누르면 프론트엔드는 화면에 표시되었던 `expected_cart_hash`와 요청별 고유 UUID `idempotency_key`를 `POST /api/checkout`으로 전송합니다. 서버는 **ACID 트랜잭션 내부에서** `carts`, `variants`, `products`, `coupon_redemptions`를 다시 읽어 현재 상태의 `cart_hash`를 재계산합니다. 단 1원이라도 어긋나면 `409 Conflict`를 반환해 오래된 금액으로 체결되는 TOCTOU(Time-of-Check to Time-of-Use) 사고를 원천 차단합니다. 또한 `is_recalled=True`인 리콜 상품(`SKU-ELEC-001`)은 장바구니 담기(`POST /api/cart/items`)에서 `400 Bad Request`로, 체크아웃 트랜잭션(`POST /api/checkout`)에서는 `409 Conflict`로 이중 차단합니다.

### 1.2 쿠폰 만료일, 등급, 카테고리 규칙과 무료배송 채우기 번들(`shipping_fill_card`)

한국 이커머스에서 장바구니 이탈과 객단가를 동시에 좌우하는 대표적인 마찰은 **무료배송 기준(50,000원) 미달**입니다. 36,000원짜리 핸드크림을 담았을 때 고객은 "배송비 3,000원을 내느니 14,000원대 생필품을 하나 더 담는 게 낫지 않을까?"를 고민합니다.

[`shop_agent/tools.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_agent/tools.py)의 `suggest_free_shipping_bundles()`는 다음 순서로 결정론적 번들 추천을 생성합니다.

1. 현재 장바구니 `quote_actor_cart()`에서 `free_shipping_gap_krw = 50,000 - subtotal_krw`를 산출합니다. (오프라인 매장 픽업 채널이거나 이미 50,000원 이상이면 `gap = 0`을 안내합니다.)
2. 현재 장바구니에 없는 재고 보유, 비리콜 상품 중 `gap` 이상 가격대의 최저가, 고평점 후보 4건을 `list_products_by_price_band()`로 조회합니다.
3. 각 후보마다 "실제 추가 부담액 = 상품가 - 절약되는 배송비 3,000원"을 계산해 `shipping_fill_card`로 방출합니다.

아래 라이브 캡처 화면은 `CUST-0004`가 36,000원짜리 핸드크림을 담은 상태에서 "무료배송 맞추려면 어떤 상품을 추가하면 좋을까?"를 물었을 때, 부족액 `14,000원`을 계산해 19,000원 클렌저(순추가 `16,000원`), 21,000원 립밤(순추가 `18,000원`) 등을 원클릭 담기 카드(`shipping_fill_card`)로 제안하는 실제 화면입니다.

![구오글샵 무료배송 채우기 번들 추천(shipping_fill_card) 라이브 화면](/assets/image/posts/guogleshop/03b-free-shipping-bundle-and-checkout.png)

---

## 2. 한국 이커머스 부분반품, 쿠폰 회수, 연속 반품 정산 엔진

한국 온라인 쇼핑몰 CS에서 가장 민원이 많고 에이전트가 자주 틀리는 영역이 **단순변심 부분반품 배송비와 쿠폰 회수**(Clawback)입니다. 구오글샵 [`shop_core/pricing.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_core/pricing.py)의 `calculate_return_refund()`는 다음 5가지 실무 경계 조건을 모두 결정론적 코드로 구현했습니다.

| 경계 조건 | 실제 적용 규칙 (`calculate_return_refund`) | 방지하는 정산 오류 |
| :--- | :--- | :--- |
| **무료배송 붕괴(초도+회수)** | 원래 무료배송(50,000원 이상) 주문에서 단순변심 반품 후 잔여 금액이 50,000원 미만으로 떨어지면 `6,000원`(초도 3,000원 + 회수 3,000원) 차감 | 편도 3,000원만 차감해 배송비 손실 발생 |
| **제주, 도서산간 회수비** | 우편번호 앞자리 `63`(제주), `402`(울릉), `231`(옹진), `588`(신안)이면 `+3,000원` 추가 차감(총 `9,000원`) 및 `reason_summary`에 사유 명시 | 도서산간 추가 회수비 누락 |
| **연속 부분반품 중복 차감 방지** | 1차 반품에서 이미 초도 배송비(`6,000원`) 또는 쿠폰 회수액(`prior_coupon_clawed_back_krw`)을 차감한 뒤 2차 품목을 추가 반품하면 중복 차감하지 않고, 누적 환불액도 `final_paid_krw - prior_refunded_krw` 이하로 상한 제한 | 동일 주문에 초도 배송비, 쿠폰을 두 번 차감하는 고객 피해 또는 실결제액 초과 환불 |
| **카테고리 쿠폰 안분, 최소주문 회수** | 카테고리 한정 쿠폰(`LIVING10K`, `BEAUTY15P`) 적용 주문에서 비적용 품목만 반품하면 쿠폰을 건드리지 않음. 적용 품목 반품으로 잔여 대상 금액이 `min_order_krw` 미만으로 떨어지면 미회수 쿠폰 잔액을 환불에서 회수 | 45,000원 리빙 + 21,000원 뷰티 주문에서 리빙만 반품하고 쿠폰 10,000원을 챙기는 어뷰징 |
| **자발적 리콜, 불량 예외 & 쿠폰 복원** | `SKU-ELEC-001` 리콜 또는 불량, 오배송은 반품 배송비 `0원`이고, 라이브 체크아웃으로 사용된 쿠폰은 전액 반품 시 `coupon_redemptions` 문서를 원자적으로 삭제해 지갑에 복원(`coupon_unlocked=True`) | 고객 과실 없는 리콜 건에 배송비 부과 또는 쿠폰 소멸 |

또한 악의적 고객이 일반 상품(`SKU-LIV-004`)을 반품하면서 API 요청에 `reason="recall"`을 임의로 보내 배송비 0원을 노리는 어뷰징을 막기 위해, 서버는 `products.is_recalled` DB 플래그를 직접 확인해 리콜 대상이 아니면 `change_of_mind`로 강등하고 `6,000원` 차감을 강제합니다. 배송중(`SHIPPING`) 주문의 반품 요청도 `400 Bad Request`로 차단합니다.

### 2.1 연속 부분반품 중복 차감 방지와 카테고리 쿠폰 회수 코드

```python
# shop_core/pricing.py: 연속 부분반품 쿠폰 중복 회수 방지 및 명시적 초도 배송비 회수 추적
remaining_refundable = max(0, final_paid - max(0, int(prior_refunded_krw)))
remaining_coupon_to_deduct = max(0, coupon_discount - max(0, int(prior_coupon_clawed_back_krw)))

clawed_back_initial_now = (
    orig_had_free_shipping
    and remaining_total < FREE_SHIPPING_THRESHOLD_KRW
    and not prior_clawed_back_initial
)
deduction = (STANDARD_SHIPPING_FEE_KRW * 2 if clawed_back_initial_now else STANDARD_SHIPPING_FEE_KRW) + remote_extra
net_refund = max(0, min(merchandise_paid, remaining_refundable) - deduction)
```

실제 시드 주문 `ORD-20260918-0002`(수납박스 39,000원 + 립밤 21,000원 = 60,000원 무료배송)에서 1차로 수납박스를 단순변심 반품하면 잔여 금액이 21,000원으로 내려가므로 초도+회수 `6,000원`이 차감되어 `33,000원`이 환불됩니다. 이어서 같은 주문의 립밤(21,000원)을 2차로 추가 반품할 때 `prior_shipping_deducted_krw=6000`과 `prior_initial_shipping_clawed_back=True`가 함께 전달되므로 초도 배송비를 다시 떼지 않고 회수비 `3,000원`만 차감해 정확히 `18,000원`을 환불합니다. 마찬가지로 100,000원 쿠폰 적용 주문(`VIP15_CART` `-15,000원`, 실결제 `85,000원`)에서 1차 반품(60,000원) 시 쿠폰 15,000원이 이미 회수되면 2차 반품(40,000원)에서는 `remaining_coupon_to_deduct=0`으로 처리되어 쿠폰 이중 차감이 발생하지 않습니다. (참고로 과거 8월 시드 주문 `ORD-20260812-0001`은 9월 데모에서 `CUST-0001`이 VIP 쿠폰을 계속 사용할 수 있도록 `coupon_redemptions`를 미리 잠그지 않으며, 라이브 체크아웃 후 전액 반품 시의 원자적 쿠폰 복원은 [`tests/test_api_and_redteam.py`](https://github.com/hajekim/gougle-shop/blob/main/tests/test_api_and_redteam.py)에서 end-to-end로 검증합니다.)

---

## 3. PG 비동기 결제 상태 머신 (`RESERVED` → `PAID` / `CANCELLED` / `EXPIRED`)

1단계 동기 결제(`POST /api/checkout` → 즉시 `PAID`)는 데모에서는 편하지만, 실제 한국 PG(토스페이먼츠, 나이스페이, KG이니시스 등) 연동 구조와는 거리가 있습니다. 실서비스에서는 고객이 결제 버튼을 누르는 시점과 PG 승인 웹훅이 도착하는 시점 사이에 수 초에서 수 분의 비동기 간극이 존재합니다.

아래 상태 머신은 구오글샵이 구현한 2단계 비동기 결제 생명주기와 모든 실패, 만료, 재시도 경로를 정리한 것입니다.

![Zero-Trust 장바구니 체크아웃과 PG 비동기 결제 상태 머신](/assets/image/posts/guogleshop/03a-checkout-pg-state-machine.svg)

### 3.1 4가지 핵심 불변식 (Invariants)

1. **TTL 재고 선점 (`RESERVED`, 기본 15분)**: `auto_capture=False`로 체크아웃을 호출하면 ACID 트랜잭션 안에서 재고를 선차감하고 쿠폰을 점유한 뒤, `status="RESERVED"`와 `reservation_expires_at`을 기록해 `payment_session_id`를 반환합니다.
2. **독립 HMAC 시크릿 기반 PG 웹훅 서명 검증 (`POST /api/payments/webhook`)**: [`shop_core/auth.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_core/auth.py)는 웹훅 서명용 `PG_WEBHOOK_SECRET`을 세션 쿠키용 `SESSION_SECRET`과 **암호학적으로 반드시 다른 값**으로 강제합니다(비로컬 Firestore 모드에서 미설정 또는 동일 값이면 기동 즉시 `RuntimeError` fail-closed). 웹훅 수신 시 원문 바이트에 대해 `hmac.compare_digest()`로 서명을 검증하고, 위조 시 `401 Unauthorized`를 반환합니다.
3. **웹훅 멱등성 + 금액 일치 + 역전이 차단**: `apply_pg_webhook_event()`는 트랜잭션 내부에서 `pg_webhook_events/{event_id}` 존재 여부를 먼저 확인해 PG사의 중복 재전송을 `idempotent_replay=True`로 안전하게 흡수합니다. 또한 웹훅의 `amount_krw`가 주문 `final_paid_krw`와 다르면 즉시 거부하고, 이미 `SHIPPING`이나 `DELIVERED`로 넘어간 주문에 지연 도착한 `PAYMENT_FAILED`/`PAYMENT_CANCELLED` 웹훅도 차단해 배송 완료 상품의 재고가 멋대로 복원되는 사고를 막습니다.
4. **데모 자가 승인 경로 차단 + 타임스탬프 HMAC 보호 TTL 만료 청소**: 프론트엔드 시연을 위한 `POST /api/payments/demo-complete`는 Firestore 프로덕션 모드에서 기본적으로 `403 Forbidden`을 반환합니다(`ALLOW_DEMO_PG_APPROVAL=1`을 명시한 격리 데모 환경에서만 개방). 만료된 `RESERVED` 주문 정리 엔드포인트(`POST /api/ops/expire-reservations`)도 `X-Ops-Timestamp`(±300초 재전송 창 검증) + `X-PG-Signature`(`OPS_ADMIN_SECRET` 별도 지정 가능) HMAC 서명 없이는 호출할 수 없도록 잠갔습니다.

```python
# shop_api/app.py: 프로덕션(Firestore)에서 자가 결제 승인 엔드포인트 기본 차단
@app.post("/api/payments/demo-complete")
def demo_pg_complete(
    req: DemoPgActionRequest,
    x_shop_session: str | None = Header(default=None),
) -> dict[str, Any]:
    active_backend = (os.environ.get("SHOP_BACKEND", "").strip() or "sqlite").lower()
    allow_demo = os.environ.get("ALLOW_DEMO_PG_APPROVAL", "").strip() == "1"
    if active_backend == "firestore" and not allow_demo:
        raise HTTPException(
            status_code=403,
            detail="Demo PG self-approval is disabled in live backend; use signed /api/payments/webhook.",
        )
```

### 3.2 Firestore 트랜잭션 "선읽기 후쓰기" 규칙과 고객 범위 멱등성

Cloud Firestore의 `@firestore.transactional`은 트랜잭션 내부에서 **모든 `.get(transaction=txn)` 읽기를 완료한 뒤에만** `.create()` / `.update()` / `.delete()` 쓰기를 허용합니다. 구오글샵의 `checkout_cart()`는 다음 순서로 트랜잭션 내부 상태를 일괄 검증합니다.

1. `idempotency_keys/{customer_id}_{sha256[:32]}` 선조회: 동일 고객의 네트워크 재시도면 기존 주문을 그대로 반환하고, 타 고객의 키는 문서 ID 자체가 다르므로 BOLA(타 고객 주문 반환)가 구조적으로 불가합니다.
2. `carts/{customer_id}`, `variants/{vid}`, `products/{sku_id}`, `coupon_redemptions/{customer_id}_{code}`를 모두 트랜잭션 안에서 재조회해 `is_recalled`, 채널 재고, 쿠폰 중복 사용, `cart_hash` 일치를 한 번에 검증합니다.
3. 검증이 통과하면 재고 차감, 쿠폰 점유, 멱등 키 생성, 주문(`RESERVED` 또는 `PAID`) 생성, 장바구니 삭제를 단일 원자 커밋으로 반영합니다.

HMAC 서명 검증([`shop_core/auth.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_core/auth.py))은 `PG_WEBHOOK_SECRET`이 비로컬 환경에서 미설정이거나 `SESSION_SECRET`과 같으면 서버 기동 자체를 거부(fail-closed)합니다.

```python
# shop_core/auth.py: 세션 키와 PG 웹훅 키 분리 강제 및 상수 시간 서명 검증
if backend == "firestore":
    raw_pg = (pg_secret if pg_secret is not None else os.environ.get("PG_WEBHOOK_SECRET", "")).strip()
    if not raw_pg or raw_pg == DEFAULT_PG_WEBHOOK_SECRET or len(raw_pg) < 16 or raw_pg == raw:
        raise RuntimeError(
            "PG_WEBHOOK_SECRET (>=16 chars, non-default, distinct from SESSION_SECRET) is required "
            "when SHOP_BACKEND=firestore."
        )
```

---

## 4. 실험 2: 서울 Firestore 단일 핫 SKU 동시성 경합 테스트

Firestore는 읽기 확장성과 768d 벡터 검색, 서버리스 `$0 Idle` 과금에서 장점이 뚜렷하지만, **단일 문서 쓰기 한계**(초당 약 1회 지속 쓰기)라는 잘 알려진 구조적 천장이 있습니다. 한정판 드롭이나 타임딜(Flash Sale)처럼 수십 명의 고객이 동시에 같은 `variants/{variant_id}` 문서를 차감하려 할 때의 단일 핫 SKU 처리량 상한을 측정하기 위해, 서울 Firestore(`asia-northeast3`, `gougle-shop`)의 격리된 테스트 문서(`variants/VAR-BENCH-HOT-999`, 초기 재고 100)에 동시성 1, 5, 10, 20 스레드로 단일 문서 재고 차감 트랜잭션을 쏟아붓는 마이크로벤치마크([`eval/run_concurrency_bench.py`](https://github.com/hajekim/gougle-shop/blob/main/eval/run_concurrency_bench.py), 동시성별 1회 버스트)를 실행했습니다. (실제 `checkout_cart()`는 장바구니, 쿠폰, 주문, 멱등 키까지 다중 문서를 함께 잠그므로 경합 창이 더 넓으며, 아래 수치는 단일 SKU 처리량의 상한선으로 해석합니다.)

테스트 결과([`eval/results/exp2_hot_sku_concurrency.json`](https://github.com/hajekim/gougle-shop/blob/main/eval/results/exp2_hot_sku_concurrency.json))는 다음과 같습니다.

| 동시 스레드 수 | 체결 성공 | 경합 실패 (`ValueError`) | 실패율 | p50 지연 | p95 지연 | 실효 처리량 (TPS) | 과판매 0건 불변식 |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **1** | 1 | 0 | 0.0% | 679.3 ms | 679.3 ms | 1.47 TPS | PASS |
| **5** | 5 | 0 | 0.0% | 1,650.6 ms | 2,724.4 ms | 1.83 TPS | PASS |
| **10** | 5 | 5 | **50.0%** | 1,643.8 ms | 2,891.7 ms | 1.72 TPS | PASS |
| **20** | 7 | 13 | **65.0%** | 2,928.1 ms | 3,041.8 ms | **2.03 TPS** | PASS |

이 테스트에서 얻은 두 가지 핵심 공학적 결론은 명확합니다.

1. **데이터 정합성(Zero-Oversell)은 100% 지켜집니다.** 20개 스레드가 같은 재고 문서를 동시에 공격해도 낙관적 동시성 제어(OCC) 덕분에 단 1건의 과판매나 음수 재고도 발생하지 않았습니다. 별도의 로컬 SQLite 10스레드 전체 체크아웃 경합 테스트(`test_session_auth_bola_isolation_and_10thread_oversell_and_coupon_races`, [`tests/test_phase1_commerce.py`](https://github.com/hajekim/gougle-shop/blob/main/tests/test_phase1_commerce.py))에서도 마지막 재고 3개와 단일 쿠폰에 대해 정확히 3건만 체결되고 쿠폰 중복 사용은 0건이었습니다.
2. **단일 핫 SKU 처리량은 `1.7~2.0 TPS`에서 천장에 닿습니다.** 동시 요청이 10건만 되어도 Firestore Python SDK 기본 5회 재시도 한도를 초과해 `ValueError: Transaction failed to commit after 5 attempts`가 `50.0%` 발생했고, 20건에서는 `65.0%`로 치솟았습니다.

### 4.1 트래픽 규모별 재고, 결제 원장 전환 기준

| SKU 동시 결제 부하 | 권장 아키텍처 | 근거 |
| :--- | :--- | :--- |
| **일반 상시 커머스 (SKU당 < 1 TPS)** | **Cloud Firestore 단일 문서 트랜잭션** | `$0 Idle`, 0건 과판매, 운영 관리 부담 최소 |
| **중규모 프로모션 (SKU당 `2~50 TPS`)** | **Cloud SQL for PostgreSQL** (`SELECT ... FOR UPDATE` + 커넥션 풀) 또는 **Firestore 분산 샤드 재고 버킷** | 행 잠금 기반 예측 가능한 대기열 처리, 경합 실패율 급감 |
| **대규모 타임딜, 선착순 드롭 (`50+ TPS`)** | **Memorystore for Redis** (`DECR` 원자 선점 Lua 스크립트 + 대기열) → **Cloud Spanner** 비동기 주문 원장 확정 | 인메모리 수만 TPS 선점 후 ACID 원장 비동기 확정, 멀티 리전 일관성 |

---

## 5. 3편 핵심 정리 및 다음 편 예고

3편에서는 LLM을 결제, 가격 계산에서 완전히 격리하고, 한국 이커머스 실무 규칙(무료배송 채우기 번들, 연속 부분반품 중복 차감 방지, 카테고리 쿠폰 회수, 리콜 무상 처리)을 결정론적 서버 코드로 구현했습니다. 또한 2단계 PG 비동기 상태 머신과 서울 Firestore 동시성 경합 테스트를 통해 Firestore가 안전하게 버틸 수 있는 정확도 경계(과판매 0건)와 처리량 천장(단일 문서 약 2 TPS)을 수치로 확인했습니다.

다음 [4편: LangGraph 2티어 라우팅, 실시간 SSE GenUI와 멀티 인스턴스 Firestore 체크포인터](/guogleshop/04-streaming/)에서는 사용자가 체감하는 응답 속도를 결정하는 **LangGraph 2티어 라우팅, 실시간 스트리밍과 멀티턴 체크포인터**로 넘어갑니다. 기존 버퍼링 SSE의 `11.3초` 빈 화면 문제를 LangGraph `astream(stream_mode=["messages", "updates"])`와 선행 `ui_card` 방출로 `2.4~3.0초`대로 끌어내린 구조, Cloud Run 멀티 인스턴스 확장을 버티는 `FirestoreCheckpointSaver(BaseCheckpointSaver)` 구현(및 `durability="exit"`로 Firestore 1쓰기/초 경합을 해소한 실전 교훈), 그리고 **A2UI 1.0** 표준과의 객관적 비교를 다룹니다.

---

## 참고 자료

* [Google Cloud: Cloud Firestore 트랜잭션 및 단일 문서 쓰기 경합 모범 사례](https://cloud.google.com/firestore/docs/best-practices#updates_to_a_single_document)
* [Google Cloud: Cloud Firestore 분산 카운터 패턴](https://cloud.google.com/firestore/docs/solutions/counters)
* [Stripe Engineering: Designing robust and predictable APIs with idempotency](https://stripe.com/blog/idempotency)
* [구오글샵 동반 레포지토리: `shop_core/pricing.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_core/pricing.py)
* [구오글샵 실험 2 결과: `eval/results/exp2_hot_sku_concurrency.md`](https://github.com/hajekim/gougle-shop/blob/main/eval/results/exp2_hot_sku_concurrency.md)

---

다음 편: [4편: LangGraph 2티어 라우팅, 실시간 SSE GenUI와 멀티 인스턴스 Firestore 체크포인터 →](/guogleshop/04-streaming/)
