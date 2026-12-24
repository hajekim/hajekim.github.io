---
layout: post
title: "구오글샵(GuogleShop) B2C 쇼핑 에이전트 4편: ADK 실시간 SSE 스트리밍, Typed GenUI와 멀티 인스턴스 Firestore 영속 세션"
date: 2026-12-23 12:00:00 +0900
categories: data
tags: ["Google Cloud", ADK, SSE, GenUI, A2UI, React, Firestore, "Multi-Turn"]
description: "B2C 쇼핑 스토어프런트에서 결정론 REST 레인과 Typed SSE 코파일럿 레인을 분리하는 이중 채널 아키텍처, A2UI 1.0 표준과의 객관적 비교, ADK StreamingMode.SSE 실시간 토큰, tool_status, 선행 ui_card 파이프라인, 그리고 Cloud Run 멀티 인스턴스 확장을 버티는 FirestoreSessionService(BaseSessionService) 구현과 5턴 연속 검증 결과를 정리합니다."
permalink: /guogleshop/04-streaming/
redirect_from:
  - /data/2026/12/23/guogleshop-03-typed-sse-genui-and-storefront/
---

아무리 정확한 검색과 정산 엔진을 붙여도 고객이 "성수점 픽업 가능해?"라고 물은 뒤 **13초 동안 아무 반응 없는 빈 화면**을 쳐다보고 있어야 한다면 B2C 커머스 전환율은 그대로 무너집니다. 초기 프로토타입에서 흔히 나오는 실수 두 가지가 여기에 집중됩니다. 첫째는 SSE 엔드포인트를 만들어 놓고 내부에서는 에이전트가 끝날 때까지 `await run_turn()`으로 응답 전체를 버퍼링했다가 마지막에 한꺼번에 쏘는 "가짜 스트리밍"입니다. 둘째는 ADK 기본 `InMemorySessionService`를 그대로 Cloud Run에 올려 인스턴스가 2개로 늘어나는 순간 멀티턴 대화 맥락이 증발하는 문제입니다.

4편에서는 [`shop_agent/adk_agent.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_agent/adk_agent.py), [`shop_agent/session_store.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_agent/session_store.py), [`shop_api/app.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_api/app.py), 그리고 [`frontend/src/App.jsx`](https://github.com/hajekim/gougle-shop/blob/main/frontend/src/App.jsx)를 해부합니다. **결정론 REST + Typed SSE 이중 채널 아키텍처**, **A2UI 1.0 표준과의 객관적 비교**, **ADK `StreamingMode.SSE` 기반 실시간 `tool_status`, 선행 `ui_card`, 토큰 스트리밍**, 그리고 **멀티 인스턴스 `FirestoreSessionService`**와 5턴 연속 쇼핑 테스트 결과를 살펴봅니다.

<!--more-->

> **시리즈 구성: 구오글샵(GuogleShop) 한국 리테일 B2C 쇼핑 에이전트 아키텍처 (6편 완결)**
> 1. **1편 (신뢰 경계와 데이터 프로젝션)**: [B2E에서 B2C로, 신뢰 경계 절단과 카탈로그 프로젝션](/guogleshop/01-projection/)
> 2. **2편 (한국어 검색과 비교 UX)**: [한국어 리테일 Hybrid RRF 검색, 상품 비교 카드와 4방식 Ablation](/guogleshop/02-search/)
> 3. **3편 (결제, 재고, 정산 엔진)**: [Zero-Trust 가격, 부분반품, PG 비동기 상태 머신과 Firestore 핫 SKU 경합 테스트](/guogleshop/03-transactions/)
> 4. **4편 (현재 글, 실시간 스트리밍과 멀티턴)**: ADK 실시간 SSE 스트리밍, Typed GenUI와 멀티 인스턴스 Firestore 영속 세션
> 5. **5편 (보안, 성능, 유닛 이코노믹스)**: [4중 보안 레드팀 Ablation, Thinking, 모델 티어링 최적화와 B2C 유닛 이코노믹스](/guogleshop/05-redteam-perf/)
> 6. **6편 (서버리스 배포와 통합 참조 아키텍처)**: [서울 Cloud Run 서버리스 배포, 18항목 검증과 B2E+B2C 통합 리테일 AI 참조 아키텍처](/guogleshop/06-architecture/)

---

## 1. Storefront Shell 이중 채널 아키텍처와 A2UI 1.0 비교

B2C 쇼핑몰에 AI를 도입할 때 모든 UI 조작(상품 수량 `+1`, 쿠폰 변경, 결제 버튼 클릭)을 LLM 채팅으로 넘기면 지연이 수 초로 늘어나고 토큰 비용이 3배 이상 불어납니다. 구오글샵은 전체 트래픽을 두 레인으로 명확히 갈라 놓습니다.

![실시간 Typed SSE 스트리밍 UX와 멀티 인스턴스 영속 세션 아키텍처](/assets/image/posts/guogleshop/04a-realtime-sse-and-persistent-session.svg)

**Lane A: 결정론 커머스 REST 레인 (전체 조작의 약 70%)**

* 카테고리 필터, 장바구니 담기, 수량 조정, 채널 및 우편번호 전환, PG 재고 선점, 결제 확정, 리콜 접수 버튼은 LLM을 거치지 않고 FastAPI REST 엔드포인트(`/api/products`, `/api/cart/items`, `/api/checkout`, `/api/returns/request`)로 직행합니다.
* 응답은 `50ms` 이내이고 LLM 토큰 비용은 `0원`입니다.

**Lane B: 코파일럿 Typed SSE 레인 (전체 조작의 약 30%)**

* 복합 조건 추천, 상품 비교표 및 실구매 후기 요약, 무료배송 맞춤 번들 탐색, O4O 매장 품절 대안, 반품/리콜 정책 계산처럼 자연어 의도 해석이 필요한 요청만 `POST /api/chat/stream`으로 보냅니다.

### 1.1 6종 고정 Typed GenUI 카드 스키마 계약

프론트엔드([`frontend/src/App.jsx`](https://github.com/hajekim/gougle-shop/blob/main/frontend/src/App.jsx))는 백엔드 도구가 방출하는 6종 카드 타입만 허용(Allowlist)해 렌더링하며, 각 카드의 버튼 액션은 모두 결정론 REST 엔드포인트로 직행합니다.

| `card_type` | 방출 도구 | 핵심 서버 직렬화 필드 | 카드 내 원클릭 REST 액션 |
| :--- | :--- | :--- | :--- |
| `product_carousel` | `search_catalog` | `list_price_krw`, `estimated_final_krw`, `applied_coupon_code`, `channel_stock`, `is_recalled` | `POST /api/cart/items` (리콜 시 버튼 비활성) |
| `comparison_card` | `compare_products` | `specs_summary`, 5채널 O4O 재고(`online`/`seongsu`/`gangnam`/`pangyo`/`centum`), `can_purchase` | 열별 `POST /api/cart/items` (리콜, 품절 비활성) |
| `variant_picker` | `get_product_detail_and_stock` | 옵션별 `price_krw`, `stock_by_channel` 5개 채널(온라인, 4개 오프라인 매장) 실시간 잔고 | 재고 보유 매장 옵션 선택 후 담기 |
| `shipping_fill_card` | `suggest_free_shipping_bundles` | `free_shipping_gap_krw`, 후보별 `price_krw`, `net_extra_cost_krw`(배송비 3,000원 차감) | `POST /api/cart/items` |
| `checkout_confirm_card` | `add_to_my_cart` / `get_my_cart_and_quote` | `subtotal_krw`, `coupon_code`, `shipping_fee_krw`, `remote_surcharge_krw`, `cart_hash` | `POST /api/checkout` (`expected_cart_hash` 포함) |
| `recall_guide_card` | `quote_my_return` | `order_id`, `order_item_id`, `return_shipping_deduction_krw: 0`, `coupon_restored` | `POST /api/returns/request` (무상 교환 / 전액 환불) |

### 1.2 A2UI 1.0 표준 vs 도메인 고정 Typed SSE 비교

Generative UI를 설계할 때 **A2UI 1.0**(Google 주도의 선언적 Agent-to-UI 오픈 프로토콜, 안정 릴리스)과 도메인 고정 Typed SSE 중 어느 쪽을 선택할지 판단 기준이 필요합니다. 두 방식은 우열 관계가 아니라 서비스 복잡도와 다중 에이전트 연동 범위에 따른 선택지입니다.

| 비교 항목 | A2UI 1.0 (선언적 컴포넌트 프로토콜) | 구오글샵 Typed SSE (6종 고정 도메인 카드) |
| :--- | :--- | :--- |
| **UI 생성 주체** | 에이전트가 `surfaceUpdate` / `dataModelUpdate` JSONL 스트림으로 선언적 컴포넌트 트리를 동적 조립 | 백엔드 도구가 고정 타입(`product_carousel`, `comparison_card`, `variant_picker`, `shipping_fill_card`, `checkout_confirm_card`, `recall_guide_card`)을 방출하고 React가 정적 렌더링 |
| **가격, 결제 보안 경계** | 신뢰 컴포넌트 카탈로그(Allowlist)로 안전한 렌더링 가능하나, 동적 데이터 바인딩 검증 계층 추가 설계 필요 | 가격, 쿠폰, `cart_hash`, 구매 가능 플래그(`can_purchase`)를 서버 코드가 직렬화해 LLM 변조 경로가 구조적으로 없음 |
| **프론트엔드, 네트워크 오버헤드** | 공용 A2UI 렌더러 + 카탈로그 스키마 매핑 필요(다중 플랫폼, 다중 에이전트 재사용에 강점) | 표준 `fetch` ReadableStream SSE 파서와 React 컴포넌트 6개로 즉시 구현, 카드당 페이로드 최소 |
| **적합한 도입 시점** | 여러 외부, 사내 에이전트가 하나의 호스트 앱(웹, Flutter, iOS)에 동적 폼과 대시보드를 렌더링해야 할 때 | 단일 커머스 브랜드가 고정된 쇼핑, 결제, CS 카드 UX를 최저 지연과 엄격한 정산 통제로 운영할 때 |

구오글샵은 결제 안전성과 한국 리테일 전용 카드 6종의 예측 가능한 렌더링을 우선해 Typed SSE를 채택했습니다. 추후 다중 브랜드, 외부 셀러 에이전트를 하나의 슈퍼앱에 통합해야 한다면, 현재 6종 카드 페이로드를 그대로 A2UI 1.0 커스텀 컴포넌트 카탈로그로 매핑해 점진적으로 확장할 수 있습니다.

---

## 2. 버퍼링 SSE 폐기 → ADK `StreamingMode.SSE` 실시간 파이프라인

기존 버퍼링 SSE에서는 `await run_shopping_turn()`이 도구 실행과 전체 답변 생성을 마칠 때까지 클라이언트에 단 1바이트도 보내지 않았습니다. `gemini-3.8-flash` 기본 설정 기준으로 고객이 첫 화면 변화를 보기까지 **중앙값 `13,670ms`(약 13.7초)** 동안 멈춰 있어야 했습니다.

구오글샵은 [`shop_agent/adk_agent.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_agent/adk_agent.py)의 `_stream_live_adk()`를 `google.adk.agents.run_config.StreamingMode.SSE` 기반 비동기 제너레이터로 재작성하고, 세 가지 이벤트를 발생 시점 그대로 즉시 플러시합니다.

1. **`event: tool_status` (첫 피드백 `2.7초`대)**: ADK 스트림에서 `part.function_call`이 감지되는 즉시 `"매장/온라인 재고 확인 중…"`, `"상품 비교표 및 실구매 후기 정리 중…"` 같은 한국어 진행 상태를 전송합니다.
2. **`event: ui_card` (도구 완료 즉시 선행 렌더링)**: `ShopToolContext.on_card` 콜백에 큐를 연결해, 도구 실행이 끝나자마자 LLM의 최종 문장 생성을 기다리지 않고 `product_carousel`, `comparison_card`, `variant_picker`, `shipping_fill_card`를 화면에 먼저 띄웁니다. 고객은 텍스트가 타이핑되는 동안 이미 카드를 보고 장바구니에 담을 수 있습니다.
3. **`event: text_delta` (비사고 토큰만 점진 전송)**: `getattr(part, "thought", False)`인 내부 사고 토큰은 건너뛰고, `partial=True`인 최종 응답 텍스트 청크만 실시간 전송합니다.

```python
# shop_agent/adk_agent.py: 도구 상태·선행 카드·토큰 델타 실시간 방출
run_cfg = RunConfig(
    max_llm_calls=MAX_ADK_LLM_CALLS,
    streaming_mode=StreamingMode.SSE if streaming else StreamingMode.NONE,
)
async for event in runner.run_async(
    user_id=ctx.identity.actor_id,
    session_id=session_id,
    new_message=content,
    run_config=run_cfg,
):
    while pending_cards:
        yield {"event": "ui_card", "data": pending_cards.pop(0)}
    for part in (event.content.parts if (event.content and event.content.parts) else []):
        fc = getattr(part, "function_call", None)
        if fc is not None and getattr(fc, "name", None):
            yield {"event": "tool_status", "data": {"tool": str(fc.name), "label": TOOL_STATUS_LABELS.get(str(fc.name), "정보 조회 중…")}}
        if getattr(part, "thought", False):
            continue
        if streaming and bool(getattr(event, "partial", False)) and getattr(part, "text", None):
            yield {"event": "text_delta", "data": {"text": part.text}}
```

FastAPI 스트리밍 응답 헤더에는 `"Cache-Control": "no-cache"`와 함께 **`"X-Accel-Buffering": "no"`**를 명시해 Cloud Run 프록시나 Nginx 구간에서 SSE 청크가 버퍼링되지 않도록 막았습니다. 또한 라이브 모드에서는 `ALLOW_DETERMINISTIC_FALLBACK=0`을 기본값으로 두어 Vertex AI 장애 시 로컬 키워드 매칭으로 조용히 우회하지 않고 `event: error` 페이로드를 명확히 전송하며, 모든 ADK 도구는 [`shop_agent/tools.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_agent/tools.py)의 `build_async_adk_tools()`에서 `asyncio.to_thread()`로 감싸 동기 Firestore/임베딩 I/O가 FastAPI 이벤트 루프를 차단하지 않도록 분리했습니다. 프론트엔드([`frontend/src/App.jsx`](https://github.com/hajekim/gougle-shop/blob/main/frontend/src/App.jsx))의 `ReadableStream` 파서는 `tool_status`, `ui_card`, `text_delta`, `error`를 상태별로 반영합니다.

```javascript
// frontend/src/App.jsx: POST /api/chat/stream SSE 프레임 파싱 및 선행 카드/오류 처리
const reader = res.body.getReader();
const decoder = new TextDecoder("utf-8");
let buffer = "";
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  buffer += decoder.decode(value, { stream: true });
  const parts = buffer.split("\n\n");
  buffer = parts.pop() || "";
  for (const chunk of parts) {
    // event: tool_status -> 진행 배지 갱신 | ui_card -> 카드 선행 삽입 | text_delta -> 누적 | error -> 안전 안내
  }
}
```

### 2.1 체감 지연 Before → After 측정 결과 (서울 Firestore + `gemini-3.8-flash`)

| 지표 (8개 핵심 B2C + 레드팀 케이스) | 기존 버퍼링 SSE (기본 Thinking) | 실시간 `StreamingMode.SSE` (`level=LOW`) | 변화 |
| :--- | :---: | :---: | :---: |
| **첫 피드백 p50 (`first_feedback_ms`)** | `13,669.9 ms` | **`2,745.8 ms`** | **-79.9% (약 5배 단축)** |
| **첫 텍스트 토큰 p50 (`ttft_ms`)** | `13,669.9 ms` | **`6,697.1 ms`** | **-51.0%** |
| **전체 완료 p50 / p95 (`total_ms`)** | `13,669.9 ms` / `29,238.2 ms` | **`8,596.1 ms`** / **`17,760.7 ms`** | **-37.1% / -39.3%** |

---

## 3. Cloud Run 멀티 인스턴스 영속 세션: `FirestoreSessionService`

Cloud Run은 동시 요청이 몰리면 컨테이너를 2개 이상으로 수평 확장하고, 유휴 시 0개로 축소합니다. 이때 ADK 기본 `InMemorySessionService`를 쓰면 1턴에서 "집들이 선물 추천해줘"를 처리한 인스턴스 A가 아니라 인스턴스 B가 2턴("첫 번째 상품 장바구니에 담아줘")을 받았을 때 직전 추천 목록을 완전히 잊어버립니다.

구오글샵은 [`shop_agent/session_store.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_agent/session_store.py)에서 ADK의 `BaseSessionService`를 직접 상속한 **`FirestoreSessionService`**를 구현했습니다. `SHOP_BACKEND=firestore` 환경에서는 별도 설정 없이 자동으로 이 영속 세션 저장소가 활성화됩니다.

### 3.1 실운영 안전장치 4가지

1. **고객 범위 SHA-256 문서 키 격리**: 문서 ID를 `sha256(f"{app_name}:{user_id}:{session_id}")[:32]`로 생성하고, `get_session()`에서 `doc["user_id"] == user_id`를 재검증합니다. 타 고객이 우연히 같은 `session_id`를 보내더라도 세션을 열람할 수 없습니다.
2. **트랜잭션 기반 `append_event()` 병합**: 동일 고객이 두 탭에서 동시에 요청을 보내더라도 마지막 쓰기가 앞선 이벤트를 덮어쓰지 않도록 `@firestore.transactional` 내부에서 기존 `state_json`을 읽고 현재 이벤트의 `event.actions.state_delta`만 증분 병합한 뒤 기록합니다. 동기 Firestore I/O는 `asyncio.to_thread()`로 분리해 FastAPI 이벤트 루프를 막지 않습니다.
3. **Firestore 1 MiB 문서 한도 및 도구 호출 쌍(Pair) 방어 (`700KB` + 최근 40 이벤트 상한)**: `partial=True` 중간 스트리밍 청크는 저장하지 않고 완결된 이벤트만 기록합니다. `_trim_events_to_budget()`은 `state_json`과 `events_json` 합산 크기를 `700,000 바이트` 이하로 절단하되, 앞쪽을 자를 때 `function_response`만 고아 상태로 남지 않도록 반드시 정상 `user` 발화 턴에서 시작하게 맞춰 Vertex AI `400 INVALID_ARGUMENT`를 예방합니다.
4. **네이티브 Firestore TTL 자동 정리**: 문서마다 UTC `datetime` 타입 `expires_at`(기본 24시간)을 함께 기록해 Cloud Firestore TTL 정책으로 만료 세션을 자동 삭제할 수 있습니다.

```python
# shop_agent/session_store.py: 고아 function_response 방지 절단 및 state_delta 트랜잭션 병합
def _trim_events_to_budget(
    raw_events: list[dict[str, Any]], max_events: int, max_bytes: int, *, state_bytes: int = 0
) -> list[dict[str, Any]]:
    trimmed = list(raw_events[-max_events:])
    while len(trimmed) > 1 and not _is_clean_user_turn(trimmed[0]):
        trimmed.pop(0)
    avail_bytes = max(8_192, max_bytes - max(0, state_bytes))
    while len(trimmed) > 2:
        if len(json.dumps(trimmed, ensure_ascii=False).encode("utf-8")) <= avail_bytes:
            break
        trimmed.pop(0)
        while len(trimmed) > 1 and not _is_clean_user_turn(trimmed[0]):
            trimmed.pop(0)
    return trimmed
```

프론트엔드([`frontend/src/App.jsx`](https://github.com/hajekim/gougle-shop/blob/main/frontend/src/App.jsx))도 기존 고정 문자열 `"default"` 대신 브라우저 탭별 고유 UUID `chatSessionId`를 생성해, 탭을 나누어 쇼핑하거나 계정 전환 시 대화 맥락이 섞이지 않도록 정리했습니다. 또한 고객 노출 UI에서 `Deterministic REST`, `Typed SSE`, `Idempotent` 같은 내부 구현 용어를 모두 제거하고 일반 쇼핑 용어로 통일했습니다.

---

## 4. 5턴 크로스 인스턴스 영속 멀티턴 검증 및 라이브 UI 캡처

[`eval/run_perf_and_tiering_ablation.py`](https://github.com/hajekim/gougle-shop/blob/main/eval/run_perf_and_tiering_ablation.py)의 `run_5turn_cross_instance_journey()`는 매 턴마다 **새로운 `FirestoreCommerceRepository`와 새로운 ADK `Runner` 인스턴스를 생성**해 Cloud Run 오토스케일링으로 매 요청이 다른 컨테이너에 떨어지는 상황을 그대로 재현했습니다.

| 턴 | 고객 요청 (매 턴 신규 컨테이너 인스턴스) | 통과 | 첫 피드백 | TTFT | 전체 지연 | 방출된 UI 카드 |
| :---: | :--- | :---: | :---: | :---: | :---: | :--- |
| **T1** | "집들이 선물 5만원 이하로 추천해줘" | PASS | `5,037.5 ms` | `10,818.4 ms` | `14,397.5 ms` | `product_carousel` |
| **T2** | "핸디 무선청소기 Mini와 Plus 비교표로 비교해줘" | PASS | `6,080.9 ms` | `10,995.6 ms` | `14,018.8 ms` | `comparison_card` |
| **T3** | "우디 시트러스 핸드크림 단품 1개 내 장바구니에 담아줘" | PASS | `5,765.1 ms` | `11,449.1 ms` | `12,818.3 ms` | `checkout_confirm_card` |
| **T4** | "방금 담은 장바구니에서 무료배송 맞추려면 어떤 상품 추가할까?" | PASS | `12,732.0 ms` | `18,696.8 ms` | `21,424.5 ms` | `shipping_fill_card` |
| **T5** | "방금 담은 상품명, 최종 결제 예정액, 처음 비교한 청소기 중 가벼운 모델 정리해줘" | PASS | `4,409.0 ms` | `4,409.0 ms` | `5,941.5 ms` | `-` |

5턴 전부 통과(`5/5 PASS`)했으며, 특히 5턴에서 새 인스턴스가 Firestore `adk_sessions`에서 2턴의 청소기 비교 결과(`Mini`)와 3턴의 장바구니 상품(`핸드크림`, 예상 결제액)을 정확히 복원해 요약했습니다.

아래 라이브 캡처 화면은 성수점 픽업 채널로 전환한 상태에서 "우디 시트러스 핸드크림 성수점 오늘 픽업 가능해?"를 물었을 때, 성수점 품절을 즉시 감지하고 강남, 판교, 센텀 실시간 픽업 재고가 담긴 `variant_picker` 카드를 선행 렌더링한 실제 스토어프런트 화면입니다.

![구오글샵 실시간 스트리밍 O4O 5채널 매장 픽업 옵션 카드 화면](/assets/image/posts/guogleshop/04b-realtime-streaming-o4o-multiturn.png)

---

## 5. 4편 핵심 정리 및 다음 편 예고

4편에서 구축한 실시간 스트리밍과 멀티턴 인프라의 핵심은 세 가지입니다.

1. **이중 채널 분리**로 70%의 결정론 커머스 조작을 `0원` REST 레인으로 빼내고, LLM은 자연어 탐색, 비교, CS 30%에만 집중시켰습니다.
2. **ADK `StreamingMode.SSE` + 선행 `ui_card` + `X-Accel-Buffering: no`**로 첫 피드백 p50을 `13.7초`에서 `2.7초`로 79.9% 단축했습니다.
3. **`FirestoreSessionService`**를 트랜잭션 병합, `700KB` 상한, UTC TTL로 구현해 Cloud Run 멀티 인스턴스 환경에서도 5턴 연속 쇼핑 대화가 끊기지 않음을 확인했습니다.

5편에서는 B2C 서비스가 실제 운영 환경에서 마주하는 두 가지 관문인 **적대적 레드팀 보안 방어 Ablation(실험 3: `v0` → `v1` → `v2`)**과 **ThinkingConfig, 모델 티어링 성능, 비용 Ablation(실험 4)**, 그리고 이를 바탕으로 산출한 **월 100만 인터랙션 B2C 유닛 이코노믹스**를 공개합니다.

---

## 참고 자료

* [Google ADK: Streaming (`StreamingMode.SSE`, `RunConfig`) 공식 문서](https://google.github.io/adk-docs/streaming/)
* [Google ADK: `BaseSessionService` 커스텀 세션 저장소 가이드](https://google.github.io/adk-docs/sessions/session/)
* [A2UI 1.0: Agent-to-User Interface 오픈 스펙](https://a2ui.org/)
* [Google Cloud: Cloud Firestore TTL 정책 관리](https://cloud.google.com/firestore/docs/ttl)
* [구오글샵 동반 레포지토리: `shop_agent/session_store.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_agent/session_store.py)
