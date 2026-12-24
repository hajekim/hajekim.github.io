---
layout: post
title: "구오글스토어 B2C 쇼핑 에이전트 3편: Storefront Shell과 Typed SSE Generative UI, Customer-in-the-Loop 결제"
date: 2026-12-23 18:20:00 +0900
categories: data
tags: ["Google ADK", "Generative UI", SSE, React, FastAPI, "B2C Commerce", "Customer-in-the-Loop"]
description: "B2C 쇼핑몰에서 채팅 전용 UI 대신 Storefront Shell + 결정론 REST + Typed SSE Generative UI 이중 채널을 선택한 이유(A2UI v0.9와의 트레이드오프 포함)와 Customer-in-the-Loop 결제 구현을 정리했습니다."
permalink: /guogleshop/03-genui/
redirect_from:
  - /data/2026/12/23/guogleshop-03-typed-sse-genui-and-storefront/
---

쇼핑 에이전트를 만들 때 자주 빠지는 함정은 **모든 쇼핑 경험을 채팅창 안에 억지로 밀어 넣는 설계**입니다. 고객은 "5만원 이하 집들이 선물 추천해줘"처럼 조건이 모호한 탐색은 대화로 해결하고 싶어 하지만, 상품 수량을 `+1`로 바꾸거나 옵션을 고르고 결제 버튼을 누르는 동작까지 매번 LLM 추론 왕복을 기다리고 싶어 하지는 않습니다.

3편에서는 [구오글샵(GuogleShop)](https://github.com/hajekim/gougle-shop)이 선택한 **Storefront Shell + 결정론 REST + Typed SSE Generative UI 이중 채널** 아키텍처와, A2UI v0.9 대비 트레이드오프, 그리고 LLM이 절대 결제를 직접 실행할 수 없는 **Customer-in-the-Loop** 구현을 정리합니다.

<!--more-->

> **시리즈 구성: 구오글샵(GuogleShop) B2C 리테일 AI 쇼핑 에이전트 (4편 완결)**
> 1. **1편 (신뢰 경계와 데이터 설계)**: [B2E에서 B2C로의 신뢰 경계 분리와 카탈로그·이중 저장소 설계](/guogleshop/01-catalog/)
> 2. **2편 (검색과 결제 무결성)**: [Pre-filter 768d 벡터 검색과 Zero-Trust 커머스 트랜잭션 엔진](/guogleshop/02-checkout/)
> 3. **3편 (현재 글 · 스토어프런트와 생성형 UI)**: Storefront Shell과 Typed SSE Generative UI, Customer-in-the-Loop 결제
> 4. **4편 (레드팀 평가와 서버리스 배포)**: [B2C 적대적 레드팀 평가와 무유휴 과금 Cloud Run 배포](/guogleshop/04-redteam/)
>
> **동반 코드 레포**: [`hajekim/gougle-shop`](https://github.com/hajekim/gougle-shop)

---

## 1. 왜 A2UI v0.9 대신 Typed SSE + 결정론 REST를 선택했는가

Google ADK 기반 에이전트에 리치 UI를 붙일 때 먼저 검토하게 되는 선택지는 **A2UI v0.9**입니다. A2UI는 에이전트가 선언적 JSON 컴포넌트 트리를 자유롭게 생성해 동적 폼이나 사내 멀티에이전트 위젯을 조합하는 데 강점이 있습니다.

하지만 B2C 커머스 스토어프런트에 A2UI v0.9의 기본 에이전트 루프를 그대로 적용해 보면 두 가지 실무 트레이드오프가 드러납니다.

* **버튼 클릭의 LLM 라운드트립 부담**: A2UI에서도 클라이언트 로컬 DataModel 바인딩이나 별도 REST 연동으로 우회할 수 있지만, 기본 `userAction` 루프에서는 버튼 클릭이 에이전트 턴으로 되돌아가 LLM 추론을 거치게 됩니다. 장바구니 수량 변경(`+/-`), O4O 매장 전환, `[결제 확정하기]` 클릭처럼 즉각적인 상태 전이 경로는 애초에 LLM 루프 바깥의 REST로 분리하는 편이 지연과 토큰 비용 모두 유리합니다.
* **결제 스키마 고정과 신뢰 경계**: A2UI 카탈로그·렌더러 버전 결합을 관리해야 할 뿐 아니라, 결제 확인 카드나 옵션 재고 선택 카드는 필드와 금액 계산이 엄격히 고정되어야 합니다. LLM이 UI 컴포넌트 트리를 자유 조합하는 대신, 서버 도구가 검증된 정형 JSON 카드만 방출하는 구조가 커머스 결제 경계에 더 적합합니다.

구오글샵은 두 채널의 역할을 명확히 분리했습니다.

![Storefront Shell + 결정론 REST + Typed SSE Generative UI 이중 채널](/assets/image/posts/guogleshop/03a-typed-sse-genui-vs-a2ui.svg)

| 채널 구분 | 담당 액션 | 응답 경로 및 특징 |
| :--- | :--- | :--- |
| **결정론 REST 레인** | 상품 담기, 수량 `+/-`, 페르소나 로그인·장바구니 병합, `[결제 확정하기]`, `[무상 새 제품 교환]`·`[전액 환불 접수]` | FastAPI REST 직행 (LLM 추론 지연 없음), LLM 토큰 비용 `0원` |
| **대화형 Typed SSE 레인** | 예산 추천, O4O 품절 우회, 후기 비교, 장바구니 견적, 리콜 안내 | Google ADK([`adk_agent.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_agent/adk_agent.py)) 도구 실행 시 서버가 검증된 JSON UI 카드를 `event: ui_card`로 방출 |

---

## 2. `ShopToolContext` 기반 서버 주도 카드 방출

[tools.py](https://github.com/hajekim/gougle-shop/blob/main/shop_agent/tools.py)의 `ShopToolContext`는 현재 요청의 검증된 `SessionIdentity`, 선택 채널(`channel_id`), 우편번호(`postal_code`), 그리고 `ui_events` 리스트를 보유합니다.

LLM이 `search_catalog`, `get_product_detail_and_stock`, `add_to_my_cart`, `get_my_cart_and_quote`, `quote_my_return` 도구를 호출하면, **도구 내부의 결정론 서버 코드가 계산을 마친 즉시 정형 UI 카드 페이로드를 `ctx.emit_card()`로 적재**합니다. LLM은 UI JSON을 직접 타이핑하지 않으므로 스키마 깨짐이나 가격 위조가 발생하지 않습니다.

* `product_carousel`: 기본가 우선 정렬된 대표 옵션 기준 정가, 최적 쿠폰·배송비를 반영한 예상 결제액, 적용 쿠폰 배지, 원클릭 `[담기]` 버튼
* `variant_picker`: 옵션별 가격과 O4O 매장 재고 배지(예: `성수 품절` / `강남 7개 (0원 픽업)`)
* `checkout_confirm_card`: 서버 산출 `subtotal_krw`, 쿠폰 할인, 배송비, `cart_hash`, `[결제 확정하기]` 버튼
* `recall_guide_card`: 자발적 리콜 대상 상품(`is_recalled=True`)일 때만 방출되며, 대상 주문번호, 반품 배송비 `0원`, 쿠폰 자동 복원 여부와 `POST /api/returns/request`로 직행하는 `[무상 새 제품 교환]` · `[전액 환불 접수]` 버튼을 제공(접수 시 사용 쿠폰 잠금을 DB에서 실제로 해제)

```text
# POST /api/chat/stream Typed SSE 와이어 포맷 (신규 게스트 시 event: session 선행)
event: text_delta
data: {"text": "구오글 우디 시트러스 핸드크림 듀오 선물세트(SKU-BTY-003)의 O4O 재고 확인 결과입니다.\n"}

event: ui_card
data: {"card_type": "variant_picker", "payload": {"sku_id": "SKU-BTY-003", "variants": [...]}}

event: done
data: {"status": "ok", "mode": "live_adk:gemini-3.8-flash"} # 로컬 무과금 패리티 모드에서는 deterministic_local
```

또한 [adk_agent.py](https://github.com/hajekim/gougle-shop/blob/main/shop_agent/adk_agent.py)는 ADK `InMemorySessionService`를 요청마다 새로 만들지 않고 프로세스 단위 유한 용량 싱글턴(`MAX_IN_MEMORY_SESSIONS=1024`)으로 유지해 `get_session()`으로 기존 대화 이력을 이어받으며, `RunConfig(max_llm_calls=8)`으로 도구 루프 호출 상한을 고정합니다. 덕분에 "집들이 선물 5만원 이하 추천해줘"에 이어 "방금 추천해 준 첫 번째 상품을 내 장바구니에 1개 담아줘" 같은 후속 발화도 단일 인스턴스 내에서 자연스럽게 연결됩니다(멀티 인스턴스 확장 시 Firestore 영속 세션으로 전환).

아래는 실제 구오글샵 스토어프런트([`frontend/src/App.jsx`](https://github.com/hajekim/gougle-shop/blob/main/frontend/src/App.jsx))를 라이브 Vertex AI(`live_adk:gemini-3.8-flash`) 모드로 실행해 "핸드크림 성수점 오늘 픽업 가능해?"를 질의한 화면입니다. 좌측 스토어프런트 카탈로그와 우측 코파일럿의 `variant_picker` 카드가 한 화면에서 자연스럽게 이어지며, 고객 화면에는 `Typed SSE`나 `Idempotent` 같은 내부 구현 용어를 노출하지 않도록 문구를 정리했습니다.

![구오글샵 스토어프런트와 O4O 매장 픽업 Typed SSE 카드 화면](/assets/image/posts/guogleshop/03b-storefront-o4o-pickup-copilot.png)

---

## 3. Customer-in-the-Loop 결제 경계와 게스트 장바구니 병합

B2C 쇼핑 에이전트에서 **결제 실행 도구(`checkout`)는 아예 LLM 도구 목록에 등록하지 않았습니다.** 에이전트가 할 수 있는 최대 권한은 `add_to_my_cart`나 `get_my_cart_and_quote`로 장바구니를 갱신·견적하고, 서버가 계산한 `cart_hash`와 최종 결제 예정액이 담긴 `checkout_confirm_card`를 화면에 띄우는 것까지입니다.

1. 고객이 비회원(`anon_*`) 상태에서 상품을 담고 코파일럿으로 탐색합니다.
2. 상단에서 회원 계정(`CUST-0001 김민지 · VIP`)으로 전환하면 `POST /api/auth/login`([`shop_api/app.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_api/app.py))이 `merge_guest_cart()`를 트랜잭션으로 원자적 실행해 비회원 장바구니를 회원 계정으로 합칩니다(SQLite `BEGIN IMMEDIATE`, Firestore `@firestore.transactional`).
3. 코파일럿이 `checkout_confirm_card`를 렌더링하면, 고객이 카드의 `[결제 확정하기]` 버튼을 직접 클릭해 `POST /api/checkout`으로 `expected_cart_hash`와 결제 시도별 고유 UUID `idempotency_key`를 전송합니다. `idempotency_key`를 `cart_hash`에 고정하지 않고 시도별 UUID로 발급하기 때문에 동일 품목을 나중에 재구매해도 정상 주문이 생성되며, 클릭 중 중복 전송은 버튼 잠금과 서버 멱등 키로 함께 방어합니다. 비인증 세션은 `HTTP 401`, 가격·수량 변경으로 해시가 불일치하면 `HTTP 409`로 차단됩니다.

이 구조 덕분에 어떤 프롬프트 인젝션이나 환각이 발생해도 에이전트가 고객 몰래 주문을 체결할 수 없습니다.

---

## 정리 및 다음 글

3편에서는 B2C 쇼핑 경험을 해치지 않으면서도 에이전트의 강점을 살리는 `Storefront Shell + 결정론 REST + Typed SSE Generative UI` 이중 채널과 Customer-in-the-Loop 결제 경계를 살펴봤습니다.

마지막 4편에서는 퍼블릭 B2C 서비스에서 반드시 검증해야 하는 **4중 적대적 레드팀 방어**(UGC 간접 프롬프트 인젝션, BOLA/IDOR, 429/413 과금 폭탄 방어), B2C 자동화 Eval 결과, 그리고 서울 리전(`asia-northeast3`) Cloud Run + Cloud Firestore + Vertex AI 라이브 배포 및 엔터프라이즈 IAM 운영 제약을 정리합니다.

* **다음 글**: [구오글스토어 B2C 쇼핑 에이전트 4편: B2C 적대적 레드팀 평가와 무유휴 과금 Cloud Run 배포](/guogleshop/04-redteam/)
