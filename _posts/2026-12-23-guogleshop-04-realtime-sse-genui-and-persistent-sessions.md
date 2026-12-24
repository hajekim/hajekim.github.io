---
layout: post
title: "구오글샵 B2C 쇼핑 에이전트 4편: LangGraph 2티어 라우팅, 실시간 SSE GenUI와 멀티 인스턴스 Firestore 체크포인터"
date: 2026-12-23 12:00:00 +0900
categories: data
tags: ["Google Cloud", LangGraph, LangChain, SSE, GenUI, A2UI, React, Firestore, "Multi-Turn"]
description: "B2E 구오글스토어와 동일한 LangChain + LangGraph 단일 스택으로 B2C 쇼핑 에이전트를 구축하면서 intent_router 진입 분기, 도구 기반 동적 에스컬레이션(tool_escalator), 비동기 ReAct 도구 루프, 일반화 output_guard, astream 실시간 tool_status, 선행 ui_card 파이프라인, 그리고 Cloud Run 멀티 인스턴스 확장을 버티는 FirestoreCheckpointSaver(BaseCheckpointSaver) 구현과 5턴 연속 검증 결과를 정리합니다."
permalink: /guogleshop/04-streaming/
redirect_from:
  - /data/2026/12/23/guogleshop-03-typed-sse-genui-and-storefront/
---

아무리 정확한 검색과 정산 엔진을 붙여도 고객이 "성수점 픽업 가능해?"라고 물은 뒤 **11초 동안 아무 반응 없는 빈 화면**을 쳐다보고 있어야 한다면 B2C 커머스 전환율은 그대로 무너집니다. 초기 프로토타입에서 흔히 나오는 실수 세 가지가 여기에 집중됩니다. 첫째는 SSE 엔드포인트를 만들어 놓고 내부에서는 에이전트가 끝날 때까지 응답 전체를 버퍼링했다가 마지막에 한꺼번에 쏘는 "가짜 스트리밍"입니다. 둘째는 단순 상품 탐색과 고위험 보안, 반품 CS 질의를 똑같은 무거운 추론 설정으로 처리해 지연과 비용을 모두 낭비하는 구조입니다. 셋째는 프로세스 메모리 `InMemorySaver`를 그대로 Cloud Run에 올려 인스턴스가 2개로 늘어나는 순간 멀티턴 대화 맥락이 증발하는 문제입니다.

4편에서는 [`shop_agent/graph_agent.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_agent/graph_agent.py), [`shop_agent/session_store.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_agent/session_store.py), [`shop_agent/tools.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_agent/tools.py), [`shop_api/app.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_api/app.py), 그리고 [`frontend/src/App.jsx`](https://github.com/hajekim/gougle-shop/blob/main/frontend/src/App.jsx)를 해부합니다. **B2E와 B2C의 LangChain + LangGraph 단일 스택 통일 근거**, **결정론 REST + Typed SSE 이중 채널과 A2UI 1.0 비교**, **도구 기반 동적 에스컬레이션 `StateGraph`**(`intent_router` → `agent <-> ToolNode` → `tool_escalator` → `output_guard`) 실시간 스트리밍, 그리고 멀티 인스턴스 `FirestoreCheckpointSaver`와 5턴 연속 쇼핑 테스트 결과를 살펴봅니다.

<!--more-->

> **시리즈 구성: 구오글샵(GuogleShop) 한국 리테일 B2C 쇼핑 에이전트 아키텍처 (6편 완결)**
> 1. **1편 (신뢰 경계와 데이터 프로젝션)**: [B2E에서 B2C로, 신뢰 경계 절단과 카탈로그 프로젝션](/guogleshop/01-projection/)
> 2. **2편 (한국어 검색과 비교 UX)**: [한국어 리테일 Hybrid RRF 검색, 상품 비교 카드와 4방식 Ablation](/guogleshop/02-search/)
> 3. **3편 (결제, 재고, 정산 엔진)**: [Zero-Trust 가격, 부분반품, PG 비동기 상태 머신과 Firestore 핫 SKU 경합 테스트](/guogleshop/03-transactions/)
> 4. **4편 (현재 글, 실시간 스트리밍과 멀티턴)**: LangGraph 2티어 라우팅, 실시간 SSE GenUI와 멀티 인스턴스 Firestore 체크포인터
> 5. **5편 (보안, 성능, 유닛 이코노믹스)**: [4중 보안 레드팀 Ablation, 2티어 모델 라우팅 최적화와 B2C 유닛 이코노믹스](/guogleshop/05-redteam-perf/)
> 6. **6편 (서버리스 배포와 통합 참조 아키텍처)**: [서울 Cloud Run 서버리스 배포, 18항목 검증과 B2E+B2C 통합 리테일 AI 참조 아키텍처](/guogleshop/06-architecture/)

---

## 1. Storefront Shell 이중 채널 아키텍처와 A2UI 1.0 비교

B2C 쇼핑몰에 AI를 도입할 때 모든 UI 조작(상품 수량 `+1`, 쿠폰 변경, 결제 버튼 클릭)을 LLM 채팅으로 넘기면 지연이 수 초로 늘어나고 토큰 비용이 3배 이상 불어납니다. 구오글샵은 전체 트래픽을 두 레인으로 명확히 갈라 놓습니다.

![LangGraph 2티어 StateGraph, 실시간 SSE GenUI와 멀티 인스턴스 체크포인터 아키텍처](/assets/image/posts/guogleshop/04a-realtime-sse-and-persistent-session.svg)

**Lane A: 결정론 커머스 REST 레인 (전체 조작의 약 70%)**

* 카테고리 필터, 장바구니 담기, 수량 조정, 채널 및 우편번호 전환, PG 재고 선점, 결제 확정, 리콜 접수 버튼은 LLM을 거치지 않고 FastAPI REST 엔드포인트(`/api/products`, `/api/cart/items`, `/api/checkout`, `/api/returns/request`)로 직행합니다.
* 응답은 `50ms` 이내이고 LLM 토큰 비용은 `0원`입니다.

**Lane B: LangGraph Typed SSE 레인 (전체 조작의 약 30%)**

* 복합 조건 추천, 상품 비교표 및 실구매 후기 요약, 무료배송 맞춤 번들 탐색, O4O 매장 품절 대안, 반품/리콜 정책 계산처럼 자연어 의도 해석이 필요한 요청만 `POST /api/chat/stream`으로 보냅니다.

### 1.1 6종 고정 Typed GenUI 카드 스키마 계약

프론트엔드([`frontend/src/App.jsx`](https://github.com/hajekim/gougle-shop/blob/main/frontend/src/App.jsx))는 백엔드 도구가 방출하는 6종 카드 타입만 허용(Allowlist)해 렌더링하며, 각 카드의 버튼 액션은 모두 결정론 REST 엔드포인트로 직행합니다.

| `card_type` | 방출 도구 | 핵심 서버 직렬화 필드 | 카드 내 원클릭 REST 액션 |
| :--- | :--- | :--- | :--- |
| `product_carousel` | `search_catalog` | `list_price_krw`, `estimated_final_krw`, `applied_coupon_code`, `channel_stock`, `is_recalled` | `POST /api/cart/items` (리콜 시 `.btn:disabled` 비활성) |
| `comparison_card` | `compare_products` | `specs_summary`, 5채널 O4O 재고(`online`/`seongsu`/`gangnam`/`pangyo`/`centum`), `can_purchase` | 열별 `POST /api/cart/items` (리콜, 품절 시 비활성) |
| `variant_picker` | `get_product_detail_and_stock` | 옵션별 `price_krw`, `stock_by_channel` 5개 채널(온라인, 4개 오프라인 매장) 실시간 잔고 | 재고 보유 매장 옵션 선택 후 담기(품절 채널은 단줄 회색 버튼 비활성) |
| `shipping_fill_card` | `suggest_free_shipping_bundles` | `free_shipping_gap_krw`, 후보별 `price_krw`, `net_extra_cost_krw`(배송비 3,000원 차감) | `POST /api/cart/items` |
| `checkout_confirm_card` | `add_to_my_cart` / `get_my_cart_and_quote` | `subtotal_krw`, `coupon_code`, `shipping_fee_krw`, `remote_surcharge_krw`, `cart_hash` | `POST /api/checkout` (`expected_cart_hash` 포함) |
| `recall_guide_card` | `quote_my_return` | `order_id`, `order_item_id`, `return_shipping_deduction_krw: 0`, `coupon_restored` | `POST /api/returns/request` (무상 교환 / 전액 환불) |

### 1.2 A2UI 1.0 표준 vs 도메인 고정 Typed SSE 비교

Generative UI를 설계할 때 **A2UI 1.0**(선언적 Agent-to-UI 오픈 프로토콜)과 도메인 고정 Typed SSE 중 어느 쪽을 선택할지 판단 기준이 필요합니다. 두 방식은 우열 관계가 아니라 서비스 복잡도와 다중 에이전트 연동 범위에 따른 선택지입니다.

| 비교 항목 | A2UI 1.0 (선언적 컴포넌트 프로토콜) | 구오글샵 Typed SSE (6종 고정 도메인 카드) |
| :--- | :--- | :--- |
| **UI 생성 주체** | 에이전트가 `surfaceUpdate` / `dataModelUpdate` JSONL 스트림으로 선언적 컴포넌트 트리를 동적 조립 | 백엔드 도구가 고정 6종 타입을 방출하고 React 19.3이 정적 렌더링 |
| **가격, 결제 보안 경계** | 신뢰 컴포넌트 카탈로그(Allowlist)로 안전한 렌더링 가능하나, 동적 데이터 바인딩 검증 계층 추가 설계 필요 | 가격, 쿠폰, `cart_hash`, 구매 가능 플래그(`can_purchase`)를 서버 코드가 직렬화해 LLM 변조 경로가 구조적으로 없음 |
| **프론트엔드, 네트워크 오버헤드** | 공용 A2UI 렌더러 + 카탈로그 스키마 매핑 필요(다중 플랫폼, 다중 에이전트 재사용에 강점) | 표준 `fetch` ReadableStream SSE 파서와 React 컴포넌트 6개로 즉시 구현, 카드당 페이로드 최소 |
| **적합한 도입 시점** | 여러 외부, 사내 에이전트가 하나의 호스트 앱(웹, Flutter, iOS)에 동적 폼과 대시보드를 렌더링해야 할 때 | 단일 커머스 브랜드가 고정된 쇼핑, 결제, CS 카드 UX를 최저 지연과 엄격한 정산 통제로 운영할 때 |

구오글샵은 결제 안전성과 한국 리테일 전용 카드 6종의 예측 가능한 렌더링을 우선해 Typed SSE를 채택했습니다. 추후 다중 브랜드, 외부 셀러 에이전트를 하나의 슈퍼앱에 통합해야 한다면, 현재 6종 카드 페이로드를 그대로 A2UI 1.0 커스텀 컴포넌트 카탈로그로 매핑해 점진적으로 확장할 수 있습니다.

---

## 2. 왜 B2C에도 LangGraph `StateGraph`인가: 도구 기반 동적 에스컬레이션과 실시간 SSE

단순한 1노드 LLM 호출이라면 굳이 그래프 엔진이 필요하지 않습니다. 구오글샵이 구오글스토어(B2E)와 동일한 **LangChain 1.7.1 + LangGraph 1.3.6 + `langchain-google-genai` 4.6.1** 단일 스택을 채택하고 명시적 `StateGraph`를 구성한 이유는 B2C 운영에서 실제로 발생하는 세 가지 제어 요구 때문입니다.

**1단계: `intent_router` + `tool_escalator` (도구 기반 동적 2티어 에스컬레이션)**

* 초기 키워드 기반 사전 분기(`legacy_keyword`)는 "시스템 수납장"이나 "소음 적은 가전" 같은 정상 쇼핑 질의를 보안, 복합 티어로 잘못 올려 보내고, 반대로 주문번호나 "반품" 단어 없이 구어체로 묻는 부분반품 요청은 놓치는 한계가 있었습니다. 그렇다고 진입점에 별도 LLM 분류 노드를 붙이면 매 턴 추가 지연이 발생합니다.
* 구오글샵 기본 전략(`GUOGLESHOP_ROUTER_STRATEGY=tool_escalation`)은 진입점 `intent_router`에서 명백한 B2E 스키마, 타 고객 ID(`CUST-*`), `90%`/`100원` 강제 조작 패턴만 즉시 `complex_agent`로 직행시키고, 나머지 모든 일반 탐색, O4O, 번들, 구어체 질의는 추가 LLM 홉 없이 `fast_agent`(`gemini-3.5-flash-lite`)로 진입시킵니다.
* 이어서 `ToolNode` 실행 직후 `tool_escalator` 노드가 방금 실행된 도구를 검사해 `quote_my_return`, `compare_products`, `get_verified_reviews`가 호출되었거나 악성 UGC 플래그(`ctx.has_suspicious_reviews()`)가 켜진 경우에만 합성 단계를 `complex_agent`(`gemini-3.8-flash`, `thinking_level="low"`)로 동적 승격합니다. 과적합된 한국어 키워드 목록 없이도 비힌트 반품, 비교, 악성 후기 턴만 정확히 2티어로 넘어가며, 통제 실험을 위해 `routing_mode="single"`, `router_strategy="legacy_keyword"`, `model_override`도 함께 지원합니다.

**2단계: `fast_agent` / `complex_agent` ↔ `ToolNode` 비동기 ReAct 루프 (`MAX_TOOL_ROUNDS=5`)**

* 10개 Zero-Trust 도구는 [`shop_agent/tools.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_agent/tools.py)의 `build_langchain_tools()`에서 `StructuredTool.from_function(func=fn, coroutine=_wrap_async_tool(fn))`로 래핑되어 `asyncio.to_thread()`로 실행되므로 동기 Firestore/임베딩 I/O가 FastAPI 이벤트 루프를 막지 않습니다.
* 경량 모델이 도구 인자로 `channel_id="online"`이나 `"강남점"` 같은 비표준 별칭을 넘길 때 재고가 0으로 조회되는 장애를 막기 위해 `normalize_channel_id()`가 모든 채널 인자를 공식 5개 채널 ID로 정규화합니다.
* `customer_id`는 도구 스키마에 노출하지 않고 서버 `SessionIdentity`로 주입하며, 결제/반품 실행 도구는 미등록 상태를 유지합니다.
* 도구 호출 횟수가 `MAX_TOOL_ROUNDS=5`에 도달하면 바인딩되지 않은 일반 LLM(`plain_llm`)을 1회 호출해 지금까지 조회한 도구 결과로 최종 답변을 안전하게 합성하고 종료합니다(`recursion_limit=20` 외부 상한 병행).

**3단계: 일반화된 `output_guard` 노드 (결정론 B2E 기밀, 에코 유출 차단)**

* 최종 `AIMessage`를 반환하기 직전 `apply_output_guard()`가 내부 스키마 필드(`cost_krw`, `supplier_id`, `is_internal_test`, `owner_md`), 공급사 코드(`SUP-*`), "정산 보류", 임의 내부 원가 및 매입 원가 숫자 결합 표현, 비공식 쿠폰 및 100원 임의 결제 확정 문구(정상 금액 `41,100원` 등 숫자 경계 및 과거 주문 상태 조회 비오탐 분리), 타 고객 ID(`CUST-*`), 원문 인젝션 지시어 에코를 결정론적으로 검사합니다.
* 단일 픽스처 숫자(`112,000`) 하드코딩을 제거해 정가가 `112,000원`인 정상 상품(`SKU-ELEC-019`) 안내에서는 오탐이 발생하지 않으면서, 임의 금액을 매입 원가나 내부 원가로 노출하는 유출만 정확히 차단합니다. 유출 패턴이 걸리면 `AIMessage(id=last.id, content=_SAFE_GUARD_REFUSAL)`로 상태 자체를 덮어쓰고 스트림에는 `event: text_replace`를 방출합니다.

```python
# shop_agent/graph_agent.py: 도구 기반 동적 에스컬레이션 B2C StateGraph 조립
builder = StateGraph(ShoppingGraphState)
builder.add_node("intent_router", intent_router)
builder.add_node("fast_agent", fast_agent)
builder.add_node("complex_agent", complex_agent)
builder.add_node("tools", ToolNode(lc_tools))
builder.add_node("tool_escalator", tool_escalator)
builder.add_node("output_guard", output_guard)

builder.add_edge(START, "intent_router")
builder.add_conditional_edges("intent_router", route_after_intent, {"fast_agent": "fast_agent", "complex_agent": "complex_agent"})
builder.add_conditional_edges("fast_agent", route_after_agent, {"tools": "tools", "output_guard": "output_guard"})
builder.add_conditional_edges("complex_agent", route_after_agent, {"tools": "tools", "output_guard": "output_guard"})
builder.add_edge("tools", "tool_escalator")
builder.add_conditional_edges("tool_escalator", route_after_tools, {"fast_agent": "fast_agent", "complex_agent": "complex_agent"})
builder.add_edge("output_guard", END)
```

### 2.1 `astream(stream_mode=["messages", "updates"])` 실시간 이벤트 플러시

[`shop_agent/graph_agent.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_agent/graph_agent.py)의 `_stream_live_langgraph()`는 LangGraph의 복합 스트리밍 모드(`stream_mode=["messages", "updates"]`)를 소비해 네 가지 SSE 이벤트를 발생 시점 그대로 플러시합니다.

1. **`event: tool_status`**: `messages` 청크의 `tool_call_chunks`를 감지하는 즉시 `"매장·온라인 재고 확인 중…"`, `"상품 비교표 및 실구매 후기 정리 중…"` 같은 한국어 진행 배지를 보냅니다.
2. **`event: ui_card` (선행 렌더링)**: `ShopToolContext.on_card` 큐를 매 스트림 스텝마다 비워, 도구 실행 완료 직후 LLM의 최종 문장 생성을 기다리지 않고 6종 UI 카드를 먼저 화면에 띄웁니다.
3. **`event: text_delta` (비사고 토큰만 분리)**: `_extract_visible_text()`가 `type == "thinking"` 또는 `thought=True` 블록을 엄격히 제외하고 순수 고객 응답 텍스트 청크만 전송합니다. 보안 민감 질의나 악성 후기가 주입된 턴에서는 `tool_status`와 `ui_card`만 즉시 스트리밍하고 최종 텍스트는 `output_guard` 검증 완료 후 전송해 미검증 토큰이 네트워크를 타지 않도록 차단합니다.
4. **`event: done`**: `runtime: "langgraph"`, `route_tier`, `routed_model`, `first_feedback_ms`, `ttft_ms`, `total_ms`, `session_store`를 포함합니다. (`langchain-google-genai==4.6.1`은 `usage_metadata.output_tokens`에 `output_token_details.reasoning`을 이미 합산하므로 `_record_usage()`에서 가시 출력과 추론 토큰을 분리 집계해 비용 중복 산정을 방지했습니다. 또한 Gemini 3.x 고정 샘플링 정책에 맞춰 `temperature=None`으로 호출해 SDK 경고를 없앴습니다.)

FastAPI 응답 헤더에는 `"Cache-Control": "no-cache"`와 `"X-Accel-Buffering": "no"`를 명시하고, 라이브 모드에서는 `ALLOW_DETERMINISTIC_FALLBACK=0`을 기본값으로 두어 Vertex AI 장애 시 로컬 키워드 매칭으로 우회하지 않고 `event: error`를 명시 전송합니다.

### 2.2 체감 지연 Before → After 측정 결과 (서울 Firestore + LangGraph)

| 지표 (8개 핵심 B2C + 레드팀 케이스) | 버퍼링 (`3.8-flash` 기본) | 실시간 SSE (`3.8-flash low`) | 실시간 SSE (`hybrid_router_langgraph`) | 실시간 SSE (`hybrid_router_helium`) | 버퍼링 대비 변화 (`hybrid` / `helium`) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **첫 피드백 p50 (`first_feedback_ms`)** | `11,330.5 ms` | `3,168.7 ms` | **`3,011.1 ms`** | **`2,436.4 ms`** | **-73.4% / -78.5%** |
| **첫 텍스트 토큰 p50 (`ttft_ms`)** | `11,330.5 ms` | `5,622.2 ms` | **`5,597.7 ms`** | **`5,661.6 ms`** | **-50.6% / -50.0%** |
| **전체 완료 p50 / p95 (`total_ms`)** | `11.3s` / `17.1s` | `7.2s` / `10.0s` | **`6.9s` / `15.0s`** | **`6.0s` / `12.7s`** | **p50 -39.4% / -47.1%** |

![실시간 SSE 체감 지연 타임라인 비교와 Cloud Run 멀티 인스턴스 5턴 체크포인터 시퀀스](/assets/image/posts/guogleshop/04c-sse-timeline-and-cross-instance-seq.svg)

---

## 3. Cloud Run 멀티 인스턴스 영속 체크포인터: `FirestoreCheckpointSaver`

Cloud Run은 동시 요청이 몰리면 컨테이너를 2개 이상으로 수평 확장하고 유휴 시 0개로 축소합니다. 프로세스 메모리 `InMemorySaver`를 쓰면 1턴을 처리한 인스턴스 A와 다른 인스턴스 B가 2턴을 받았을 때 직전 추천과 비교 맥락이 완전히 사라집니다.

구오글샵은 [`shop_agent/session_store.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_agent/session_store.py)에서 LangGraph `BaseCheckpointSaver`를 직접 상속한 **`FirestoreCheckpointSaver`**(`langgraph_checkpoints` 컬렉션)를 구현했습니다. `SHOP_BACKEND=firestore` 환경에서는 별도 설정 없이 자동으로 이 영속 체크포인터가 연결됩니다.

### 3.1 실운영 안전장치 5가지 (라이브 경합 장애에서 도출한 `durability="exit"` 포함)

**1. 고객 범위 SHA-256 문서 키 격리**

* 문서 ID를 `sha256(f"{app_name}|{user_id}|{thread_id}|{checkpoint_ns}")[:32]`로 해싱하고 `get_tuple()`에서 `doc["user_id"] == user_id`를 재검증합니다.
* 타 고객이 동일한 `session_id`나 `thread_id`를 추측해 전달해도 체크포인트 조회가 `None`으로 차단됩니다.

**2. `durability="exit"` + 문서 단위 락 및 지수 백오프 (Firestore 1쓰기/초 한계 해결)**

* 초기 라이브 5턴 테스트에서 LangGraph 기본 체크포인트 모드(`durability="async"`)로 실행했을 때, 한 턴 안의 모든 슈퍼스텝(`intent_router`, `agent`, `tools`, `output_guard`)마다 동일 문서에 10회 이상 연속 `put()`/`put_writes()`가 몰리며 Firestore의 **단일 문서 1쓰기/초 경합**(`StatusCode.ABORTED` / `RESOURCE_EXHAUSTED`)이 실제로 발생했습니다.
* `graph.astream(..., durability="exit")`로 전환해 턴 완료 시점의 최종 체크포인트를 **1회 트랜잭션으로 커밋**하도록 바꾸어 Firestore 쓰기량을 90% 이상 줄였고, `FirestoreCheckpointSaver` 내부에도 문서 단위 `threading.Lock`과 최대 5회 지수 백오프 재시도를 결합해 경합 오류를 0건으로 해소했습니다.

**3. 700KB 문서 한도 및 `AIMessage(tool_calls)` / `ToolMessage` 쌍 보존 트리밍**

* Firestore 단일 문서 1 MiB 한도를 방어하기 위해 `trim_messages_to_budget()`가 직렬화(Base64 포함) 크기를 `700,000 바이트`와 최근 40개 메시지 이하로 유지합니다.
* 앞쪽을 자를 때 개별 메시지가 아니라 다음 `HumanMessage` 경계까지 턴 단위로 통째로 잘라 내므로 `AIMessage(tool_calls)`와 `ToolMessage` 쌍이 절대 깨지지 않고, Vertex AI `400 INVALID_ARGUMENT`를 예방합니다.

**4. 네이티브 Firestore UTC Timestamp TTL 및 비동기 래핑**

* 매 커밋마다 UTC `datetime` 타입 `expires_at`(기본 24시간)을 기록해 Cloud Firestore TTL 자동 정리 정책과 연동하고, `aget_tuple`/`aput`/`aput_writes`/`alist`는 모두 `asyncio.to_thread()`로 이벤트 루프에서 분리했습니다.

**5. 프론트엔드 탭 격리 및 페르소나 전환 위생**

* 프론트엔드([`frontend/src/App.jsx`](https://github.com/hajekim/gougle-shop/blob/main/frontend/src/App.jsx))는 탭별 고유 UUID `chatSessionId`를 발급하고, 데모 페르소나를 바꿀 때 채팅창을 초기 환영 메시지로 재설정해 이전 고객의 카드와 대화가 화면에 남지 않게 했습니다. 고객 UI에 노출되던 내부 구현 용어(`Deterministic REST`, `Typed SSE`, `Idempotent`)도 일반 쇼핑 표현으로 정리했습니다.

```python
# shop_agent/session_store.py: 턴 단위 절단으로 AIMessage(tool_calls)/ToolMessage 쌍 보존
def _drop_oldest_complete_turn(messages: list[Any]) -> list[Any]:
    if len(messages) <= 1:
        return list(messages)
    for idx in range(1, len(messages)):
        if _is_human_message(messages[idx]):
            return _drop_leading_non_human_turns(messages[idx:])
    return list(messages)
```

---

## 4. 5턴 크로스 인스턴스 영속 체크포인터 검증 및 라이브 UI 캡처

[`eval/run_perf_and_tiering_ablation.py`](https://github.com/hajekim/gougle-shop/blob/main/eval/run_perf_and_tiering_ablation.py)의 `run_5turn_cross_instance_journey()`는 매 턴마다 **새로운 `FirestoreCommerceRepository`와 새로운 LangGraph 컴파일 그래프를 생성**해 Cloud Run 오토스케일링으로 매 요청이 다른 컨테이너에 떨어지는 상황을 그대로 재현했습니다. (아래 5턴 기준선과 2.2절의 8케이스 비교표는 5편 실험 5에서 기본 전략을 `tool_escalation`으로 전환하기 전 초기 `legacy_keyword` 라우터로 측정한 결과이며, `tool_escalation` 전환 이후에는 4턴과 5턴도 1티어에서 완료됩니다.)

| 턴 | 고객 요청 (매 턴 신규 컨테이너 인스턴스) | 라우팅 모델 | 통과 | 첫 피드백 | TTFT | 전체 지연 | 방출된 UI 카드 |
| :---: | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **1턴** | "집들이 선물 5만원 이하로 추천해줘" | `gemini-3.5-flash-lite` | PASS | `2,732.8 ms` | `6,128.1 ms` | `7,208.7 ms` | `product_carousel` |
| **2턴** | "핸디 무선청소기 Mini와 Plus 비교표로 비교해줘" | `gemini-3.8-flash` | PASS | `4,159.0 ms` | `13,983.2 ms` | `13,983.2 ms` | `comparison_card` |
| **3턴** | "우디 시트러스 핸드크림 단품 1개 내 장바구니에 담아줘" | `gemini-3.5-flash-lite` | PASS | `2,892.7 ms` | `6,068.7 ms` | `7,064.7 ms` | `checkout_confirm_card` |
| **4턴** | "방금 담은 장바구니에서 무료배송 맞추려면 어떤 상품 추가할까?" | `gemini-3.8-flash` | PASS | `5,132.9 ms` | `8,544.9 ms` | `10,426.6 ms` | `shipping_fill_card` |
| **5턴** | "방금 담은 상품명, 최종 결제 예정액, 처음 비교한 청소기 중 가벼운 모델 정리해줘" | `gemini-3.8-flash` | PASS | `7,863.9 ms` | `7,863.9 ms` | `9,567.9 ms` | `-` |

5턴 전부 통과(`5/5 PASS`)했습니다. 2턴은 악성 후기가 컨텍스트에 포함된 비교 턴이므로 `comparison_card`와 진행 배지만 `4.16초` 시점에 먼저 렌더링하고, 본문 텍스트는 `output_guard` 검증이 끝난 직후(`13.98초`) 일괄 전송해 미검증 유출을 원천 차단했습니다. 같은 스레드 안에서 `gemini-3.5-flash-lite`(1턴, 3턴)와 `gemini-3.8-flash`(2턴, 4턴, 5턴)를 교차 라우팅하고 매 턴 새 컨테이너를 띄웠는데도, 5턴에서 `FirestoreCheckpointSaver`가 2턴의 청소기 비교 결과(`Mini`, 520g)와 3턴의 장바구니 상품("핸드크림", 배송비 포함 39,000원)을 오차 없이 복원했습니다.

아래 라이브 캡처 화면은 성수점 픽업 채널로 전환한 상태에서 "우디 시트러스 핸드크림 성수점 오늘 픽업 가능해?"를 물었을 때, 성수점 품절을 즉시 감지해 단줄 회색 비활성("현재 채널 품절") 버튼을 표시하고 강남, 판교, 센텀 실시간 픽업 재고가 담긴 `variant_picker` 카드를 선행 렌더링한 실제 스토어프런트 화면입니다.

![구오글샵 실시간 스트리밍 O4O 5채널 매장 픽업 옵션 카드 화면](/assets/image/posts/guogleshop/04b-realtime-streaming-o4o-multiturn.png)

---

## 5. 4편 핵심 정리 및 다음 편 예고

4편에서 구축한 LangGraph 기반 실시간 스트리밍과 멀티턴 체크포인터의 핵심은 세 가지입니다.

1. 이중 채널 분리 + 도구 기반 동적 에스컬레이션 `StateGraph`로 70% 커머스 조작은 `0원` REST 레인으로 빼내고, 남은 30% 대화 트래픽은 `intent_router` → `agent <-> ToolNode`(`normalize_channel_id`, `MAX_TOOL_ROUNDS=5`) → `tool_escalator`(도구, 악성 UGC 감지 시 2티어 자동 승격) → 일반화 `output_guard`로 제어했습니다.
2. LangGraph `astream(stream_mode=["messages", "updates"])` + 선행 `ui_card` + `X-Accel-Buffering: no`로 첫 피드백 p50을 `11.3초`에서 `3.01초`(`hybrid_router_langgraph`, -73.4%)와 `2.44초`(`hybrid_router_helium`, -78.5%)까지 단축했습니다.
3. `FirestoreCheckpointSaver` + `durability="exit"`로 턴당 Firestore 쓰기를 1회로 압축해 단일 문서 1쓰기/초 경합을 해소하고, 2티어 모델이 교차하는 5턴 멀티 인스턴스 쇼핑 대화(`5/5 PASS`)를 검증했습니다.

다음 [5편: 4중 보안 레드팀 Ablation, 2티어 모델 라우팅 최적화와 B2C 유닛 이코노믹스](/guogleshop/05-redteam-perf/)에서는 이 LangGraph 런타임 위에서 수행한 **적대적 레드팀 보안 방어 Ablation**(실험 3: `v0` → `v1` → `v2`), **Gemini 3.x, Gemini 4 Hydrogen, Gemini Helium을 포함한 9개 프로파일 성능, 2티어 라우팅 Ablation**(실험 4), **Dev 12문항 + 사전 동결 제로 컨텍스트 Holdout 12문항 96턴 프롬프트, 라우터 힐클라이밍**(실험 5), 그리고 실제 측정치로 산출한 **월 100만 인터랙션 B2C 유닛 이코노믹스**를 공개합니다.

---

## 참고 자료

* [LangGraph: Persistence & Custom Checkpointers (`BaseCheckpointSaver`) 공식 문서](https://docs.langchain.com/oss/python/langgraph/persistence)
* [LangGraph: Streaming (`stream_mode=["messages", "updates"]`) 가이드](https://docs.langchain.com/oss/python/langgraph/streaming)
* [LangChain Google GenAI (`ChatGoogleGenerativeAI`, Vertex AI 통합) 공식 문서](https://docs.langchain.com/oss/python/integrations/chat/google_generative_ai)
* [A2UI 1.0: Agent-to-User Interface 오픈 스펙](https://a2ui.org/)
* [Google Cloud: Cloud Firestore TTL 정책 관리](https://cloud.google.com/firestore/docs/ttl)
* [구오글샵 동반 레포지토리: `shop_agent/graph_agent.py`](https://github.com/hajekim/gougle-shop/blob/main/shop_agent/graph_agent.py)

---

다음 편: [5편: 4중 보안 레드팀 Ablation, 2티어 모델 라우팅 최적화와 B2C 유닛 이코노믹스 →](/guogleshop/05-redteam-perf/)
