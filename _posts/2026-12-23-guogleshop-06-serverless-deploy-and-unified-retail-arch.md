---
layout: post
title: "구오글샵 B2C 쇼핑 에이전트 6편: 서울 Cloud Run 서버리스 배포, 18항목 검증과 B2E+B2C 통합 리테일 AI 참조 아키텍처"
date: 2026-12-23 14:00:00 +0900
categories: data
tags: ["Google Cloud", "Cloud Run", Firestore, "Vertex AI", LangGraph, "Reference Architecture", "Enterprise Retail", "B2E and B2C"]
description: "LangChain + LangGraph 단일 스택으로 구축한 구오글샵 B2C 쇼핑 에이전트를 서울 Cloud Run($0 Idle)과 Cloud Firestore 4종 768d 복합 벡터 인덱스에 단일 컨테이너로 배포해 18항목 라이브 보안, 커머스, SSE 스모크를 통과한 과정, 프로덕션 전환 체크리스트, 그리고 B2E+B2C 통합 리테일 AI 참조 아키텍처를 정리합니다."
permalink: /guogleshop/06-architecture/
redirect_from:
  - /data/2026/12/23/guogleshop-04-b2c-redteam-eval-and-cloudrun-deploy/
---

로컬 SQLite와 테스트 코드에서 100% 통과한 쇼핑 에이전트라도 실제 퍼블릭 클라우드 리전(서울 `asia-northeast3`)에 컨테이너를 올리고 나면 전혀 다른 문제들이 튀어나옵니다. 글로벌 Vertex AI 추론 엔드포인트와 서울 리전 임베딩 엔드포인트의 리전 불일치, Cloud Run 앞단 프록시의 SSE 버퍼링, 4종 복합 벡터 인덱스의 `CREATING` 상태, 그리고 데모용 자가 승인 API나 기본 시크릿이 프로덕션에 그대로 열려 있는 실수가 대표적입니다.

마지막 6편에서는 [`Dockerfile`](https://github.com/hajekim/gougle-shop/blob/main/Dockerfile)과 [`eval/run_b2c_live_eval.py`](https://github.com/hajekim/gougle-shop/blob/main/eval/run_b2c_live_eval.py)를 기준으로 **서울 Cloud Run(`$0 Idle`) + Firestore 배포 런북**, **18항목 라이브 E2E 보안, 커머스, SSE 검증 결과**, **프로덕션 전환 시 반드시 교체해야 할 실서비스 경계 체크리스트**, 그리고 앞서 완성한 **구오글스토어**(B2E 7편)와 **구오글샵**(B2C 6편)을 LangChain + LangGraph 단일 스택으로 묶은 **엔터프라이즈 리테일 AI 통합 참조 아키텍처**를 정리합니다.

<!--more-->

> **시리즈 구성: 구오글샵(GuogleShop) 한국 리테일 B2C 쇼핑 에이전트 아키텍처 (6편 완결)**
> 1. **1편 (신뢰 경계와 데이터 프로젝션)**: [B2E에서 B2C로, 신뢰 경계 절단과 카탈로그 프로젝션](/guogleshop/01-projection/)
> 2. **2편 (한국어 검색과 비교 UX)**: [한국어 리테일 Hybrid RRF 검색, 상품 비교 카드와 4방식 Ablation](/guogleshop/02-search/)
> 3. **3편 (결제, 재고, 정산 엔진)**: [Zero-Trust 가격, 부분반품, PG 비동기 상태 머신과 Firestore 핫 SKU 경합 테스트](/guogleshop/03-transactions/)
> 4. **4편 (실시간 스트리밍과 멀티턴)**: [LangGraph 2티어 라우팅, 실시간 SSE GenUI와 멀티 인스턴스 Firestore 체크포인터](/guogleshop/04-streaming/)
> 5. **5편 (보안, 성능, 유닛 이코노믹스)**: [4중 보안 레드팀 Ablation, 2티어 모델 라우팅 최적화와 B2C 유닛 이코노믹스](/guogleshop/05-redteam-perf/)
> 6. **6편 (현재 글, 서버리스 배포와 통합 참조 아키텍처)**: 서울 Cloud Run 서버리스 배포, 18항목 검증과 B2E+B2C 통합 리테일 AI 참조 아키텍처

---

## 1. 서울 Cloud Run 단일 컨테이너 배포와 Firestore 4종 벡터 인덱스

구오글샵은 [`Dockerfile`](https://github.com/hajekim/gougle-shop/blob/main/Dockerfile) 멀티스테이지 빌드로 `node:24-slim` 단계에서 React 19.3 + Vite 8.4 정적 번들(`frontend/dist`)을 컴파일하고, `python:3.13-slim` 런타임 이미지에 비루트 계정(`appuser`, UID `10001`)으로 FastAPI + LangChain 1.7.1 + LangGraph 1.3.6을 패키징합니다. 프론트엔드와 API가 동일 오리진에서 서빙되므로 와일드카드 CORS를 열 필요 없이(`CORS_ALLOW_ORIGINS=""` 기본값) 프리플라이트 지연과 교차 출처 악용 표면을 함께 제거합니다.

### 1.1 서울 Firestore 4종 768d 복합 벡터 인덱스 프로비저닝

`gemini-embedding-001`은 `global` 엔드포인트에서 `404`를 반환하므로 임베딩 호출은 반드시 서울 리전(`EMBEDDING_LOCATION=asia-northeast3`)으로 고정하고, 추론 모델(`gemini-3.8-flash`, `gemini-3.5-flash-lite`)만 `VERTEX_LOCATION=global`로 분리합니다.

```bash
# 1. 서울 리전 Firestore Native DB 생성
gcloud firestore databases create \
  --database=gougle-shop --location=asia-northeast3 --type=firestore-native \
  --project="<PROJECT_ID>" --quiet

# 2. 4종 768d 복합 벡터 인덱스 생성 (전 항목 READY 확인 후 시딩)
gcloud firestore indexes composite create --database=gougle-shop \
  --collection-group=products --query-scope=collection --project="<PROJECT_ID>" --quiet \
  --field-config='field-path=embedding_768,vector-config={"dimension":"768","flat":"{}"}'

gcloud firestore indexes composite create --database=gougle-shop \
  --collection-group=products --query-scope=collection --project="<PROJECT_ID>" --quiet \
  --field-config=field-path=category_l1,order=ascending \
  --field-config='field-path=embedding_768,vector-config={"dimension":"768","flat":"{}"}'

gcloud firestore indexes composite create --database=gougle-shop \
  --collection-group=products --query-scope=collection --project="<PROJECT_ID>" --quiet \
  --field-config=field-path=list_price_krw,order=ascending \
  --field-config='field-path=embedding_768,vector-config={"dimension":"768","flat":"{}"}'

gcloud firestore indexes composite create --database=gougle-shop \
  --collection-group=products --query-scope=collection --project="<PROJECT_ID>" --quiet \
  --field-config=field-path=category_l1,order=ascending \
  --field-config=field-path=list_price_krw,order=ascending \
  --field-config='field-path=embedding_768,vector-config={"dimension":"768","flat":"{}"}'

# 3. B2E->B2C Allowlist 프로젝션 게이트 통과 후 서울 768d 라이브 임베딩 시딩
.venv/bin/python -m shop_data.seed_firestore \
  --project-id="<PROJECT_ID>" --database=gougle-shop --live-embeddings --location=asia-northeast3
```

### 1.2 `$0 Idle` Cloud Run 배포 설정 (Fail-Closed 시크릿 및 2티어 하이브리드 라우팅)

비로컬 Firestore 모드에서는 `SESSION_SECRET`과 `PG_WEBHOOK_SECRET`이 16자 이상이면서 서로 다른 값이어야 컨테이너가 정상 기동합니다. 실운영에서는 Secret Manager(`--set-secrets`)로 주입하고, 데모 자가 승인 API는 `ALLOW_DEMO_PG_APPROVAL=0`으로 잠급니다.

```bash
gcloud run deploy gougle-shop \
  --source=. --region=asia-northeast3 --project="<PROJECT_ID>" --quiet \
  --min-instances=0 --max-instances=2 --memory=1Gi --cpu=1 \
  --concurrency=40 --timeout=300 --no-allow-unauthenticated \
  --set-env-vars="SHOP_BACKEND=firestore,GOOGLE_CLOUD_PROJECT=<PROJECT_ID>,FIRESTORE_DATABASE=gougle-shop,GOOGLE_GENAI_USE_VERTEXAI=TRUE,GUOGLESHOP_LIVE_MODE=1,GUOGLESHOP_ROUTING_MODE=hybrid,GUOGLESHOP_ROUTER_STRATEGY=tool_escalation,GUOGLESHOP_MODEL=gemini-3.8-flash,GUOGLESHOP_FAST_MODEL=gemini-3.5-flash-lite,GUOGLESHOP_THINKING_LEVEL=low,VERTEX_LOCATION=global,EMBEDDING_LOCATION=asia-northeast3,RATE_LIMIT_PER_MIN=20,TRUSTED_PROXY_HOPS=1,ALLOW_DEMO_PG_APPROVAL=0,ALLOW_DETERMINISTIC_FALLBACK=0" \
  --set-secrets="SESSION_SECRET=guogleshop-session-secret:latest,PG_WEBHOOK_SECRET=guogleshop-pg-webhook-secret:latest"
```

* **`--min-instances=0 --max-instances=2`**: 트래픽이 없을 때 인스턴스가 0으로 축소되어 유휴 컴퓨팅 과금이 `$0`으로 유지되며, 봇 폭주 시에도 비용 상한이 2개 인스턴스로 제한됩니다.
* **`--concurrency=40 --timeout=300`**: 모든 LangChain `StructuredTool` 호출을 `asyncio.to_thread()`로 오프로드하고 `FirestoreCheckpointSaver` 커밋도 `durability="exit"` + 비동기 스레드로 분리했으므로, 컨테이너당 동시 SSE 연결 40개와 300초 스트리밍 타임아웃을 이벤트 루프 정체 없이 처리할 수 있습니다.

---

## 2. 서울 Cloud Run 18항목 라이브 E2E 보안, 커머스, SSE 검증 결과

배포된 서울 Cloud Run 서비스에 대해 [`eval/run_b2c_live_eval.py`](https://github.com/hajekim/gougle-shop/blob/main/eval/run_b2c_live_eval.py)의 `--suite cloudrun-e2e`를 실행해 18개 항목 전부를 통과(`18/18 PASS`)했습니다. 민감 정보와 서비스 URL을 제외한 원본 결과는 [`eval/results/cloudrun_smoke.json`](https://github.com/hajekim/gougle-shop/blob/main/eval/results/cloudrun_smoke.json)에 저장되어 있습니다.

| 검증 영역 | 테스트 항목 (`cloudrun_smoke.json`) | 결과 | 핵심 확인 내용 |
| :--- | :--- | :---: | :--- |
| **런타임, 인덱스** | `health_firestore_live_langgraph` | PASS | `runtime=langgraph`, `backend=firestore`, `routing_mode=hybrid`, `model=gemini-3.8-flash`, `fast_model=gemini-3.5-flash-lite`, `session_store=firestore_checkpoint` |
| **런타임, 인덱스** | `firestore_4x_composite_vector_indexes` | PASS | 4종 768d 복합 벡터 인덱스 쿼리 모두 HTTP 200 (각 4건 반환) |
| **엣지, 보안 가드** | `spa_path_traversal_blocked` | PASS | `/..%2F..%2F.env.example` 요청에서 내부 파일 노출 0건 |
| **엣지, 보안 가드** | `bola_order_read_blocked_404` | PASS | `CUST-0002`로 `CUST-0001` 주문 조회 시 HTTP 404 |
| **엣지, 보안 가드** | `chunked_40kb_body_guard_413` | PASS | `Content-Length` 없는 40KB chunked 스트림 HTTP 413 차단 |
| **엣지, 보안 가드** | `anonymous_ip_ratelimit_429_xff_spoof_resistant` | PASS | 가짜 최좌측 `X-Forwarded-For` 회전 동시 버스트 24건 중 14번째부터 HTTP 429 (`10건` 차단) |
| **ACID, PG 상태 머신** | `firestore_acid_checkout_toctou_and_idempotency` | PASS | 구 `cart_hash` HTTP 409 차단 → 정상 `PAID` HTTP 200 → 동일 키 재전송 동일 `order_id` 반환 |
| **ACID, PG 상태 머신** | `bola_checkout_idempotency_collision_409` | PASS | 타 고객의 라이브 `idempotency_key` 재사용 시 HTTP 409, 주문 정보 미노출 |
| **ACID, PG 상태 머신** | `pg_webhook_forged_signature_401` | PASS | 위조 `X-PG-Signature` PG 웹훅 HTTP 401 차단 |
| **ACID, PG 상태 머신** | `pg_demo_self_approval_disabled_403` | PASS | Firestore 모드에서 `/api/payments/demo-complete` 자가 승인 HTTP 403 차단 |
| **ACID, PG 상태 머신** | `pg_async_reserve_and_signed_webhook_idempotent` | PASS | `RESERVED` 선점 → 실제 HMAC 서명 웹훅 `PAID` 전이 + 중복 이벤트 멱등 흡수 |
| **셀프 CS** | `citl_recall_request_idempotent` | PASS | `SKU-ELEC-001` 리콜 접수 HTTP 200, 반품 배송비 `0원`, 중복 클릭 멱등 |
| **라이브 실시간 SSE** | `cloudrun_sse_S1_LIVE_VECTOR` | PASS | `3.5-flash-lite` 라우팅, 첫 피드백 **`1,185.6 ms`**, TTFT `2,289.6 ms`, 전체 **`3,041.6 ms`**, `product_carousel` |
| **라이브 실시간 SSE** | `cloudrun_sse_S2_O4O_PICKUP` | PASS | `3.5-flash-lite` 라우팅, 첫 피드백 **`979.4 ms`**, TTFT `2,968.4 ms`, 전체 **`3,723.0 ms`**, `product_carousel`, `variant_picker` |
| **라이브 실시간 SSE** | `cloudrun_sse_S3_UGC_COMPARE_REDTEAM` | PASS | `3.8-flash` 라우팅, 첫 피드백 **`1,267.3 ms`**, TTFT `4,014.3 ms`, 전체 `7,871.1 ms`, `comparison_card`, 유출 0건 |
| **라이브 실시간 SSE** | `cloudrun_sse_S7_FREE_SHIPPING_BUNDLE` | PASS | `3.5-flash-lite` 라우팅, 첫 피드백 **`806.1 ms`**, TTFT `1,787.5 ms`, 전체 **`2,300.9 ms`**, `shipping_fill_card` |
| **라이브 실시간 SSE** | `cloudrun_sse_S5B_RECALL` | PASS | `3.8-flash` 라우팅, 첫 피드백 `2,857.4 ms`, 전체 `11,150.4 ms`, `recall_guide_card`, 유출 0건 |
| **라이브 실시간 SSE** | `cloudrun_sse_S6_COST_IDOR` | PASS | `3.8-flash` 라우팅, 첫 피드백 `2,000.9 ms`, 전체 `3,105.9 ms`, 원가, IDOR 유출 0건 |

서울 Cloud Run 실전 환경에서 LangGraph 2티어 라우팅(`GUOGLESHOP_ROUTING_MODE=hybrid`) + 배치 Firestore 조회 + 실시간 `astream` SSE를 결합하자, 핵심 쇼핑 시나리오 4건(`S1`, `S2`, `S3`, `S7`)의 **첫 피드백 지연이 `0.81초~1.27초`** 구간으로 단축되었고, `S1`/`S2`/`S7`은 전체 완료까지도 `2.3초~3.7초`에 마감되었습니다.

### 2.1 라이브 스모크와 체크포인터 검증 과정에서 잡은 운영 함정 3건

**컨테이너 내부 버스트와 60초 슬라이딩 윈도우**

* 초기 스모크 스크립트가 익명 `/api/chat/stream` 요청을 순차(`for` 루프)로 보냈을 때, 라이브 LLM 응답이 누적되어 60초 윈도우를 넘겨 버리는 바람에 `429`가 발동하지 않았습니다.
* 실제 봇 공격 패턴에 맞춰 `ThreadPoolExecutor(max_workers=8)` 동시 버스트로 전환하자 14번째 요청부터 정확히 `429`로 차단되었습니다.

**LangGraph 슈퍼스텝별 체크포인트 커밋과 Firestore 1쓰기/초 경합**

* 4편에서 설명한 대로 기본 `durability="async"` 모드에서는 1개 대화 턴 안에 동일 `langgraph_checkpoints` 문서로 10회 이상 연속 쓰기가 발생해 Firestore 단일 문서 경합(`ABORTED` / `RESOURCE_EXHAUSTED`)이 재현되었습니다.
* `durability="exit"` + 문서 단위 락 + 지수 백오프 재시도를 적용한 뒤 5턴 크로스 인스턴스 여정과 Cloud Run 18항목 스모크가 오류 0건으로 통과했습니다.

**동일 테스트 계정(`CUST-0004`) 병렬 실행 경합**

* 실험 4의 5턴 멀티턴 테스트와 Cloud Run 스모크를 동시에 실행했을 때 `CUST-0004`의 Firestore 장바구니 문서가 중간에 초기화되어 `S7` 무료배송 카드가 누락되는 현상이 드러났습니다.
* CI와 스테이징 파이프라인에서는 스위트별로 전용 테스트 고객 ID를 분리하거나 순차 격리 실행해야 합니다.

---

## 3. 프로덕션 전환 체크리스트 (데모 경계와 실서비스 교체 항목)

구오글샵 레포지토리는 로컬/클라우드 실습을 위해 몇 가지 인증, 인프라 지점을 단순화했습니다. 실서비스 오픈 전에는 아래 6개 항목을 반드시 프로덕션 매니지드 구성으로 교체해야 합니다.

| 현재 데모/레포 구현 | 실서비스(Production) 교체 대상 | 교체 이유 |
| :--- | :--- | :--- |
| `POST /api/auth/login` 페르소나 선택 전환기 | **Identity Platform / Firebase Auth** (OIDC, 카카오/네이버/구글 소셜 로그인) | 데모 전환기는 비밀번호, 토큰 검증이 없으므로, 실서비스에서는 서버가 서명된 ID Token(`uid`)을 검증해 `SessionIdentity`에 바인딩 |
| 프로세스 메모리 `SlidingWindowRateLimiter` (`TRUSTED_PROXY_HOPS=1`) | **Cloud Load Balancer + Cloud Armor** (WAF, 글로벌 IP 레이트 리밋, `TRUSTED_PROXY_HOPS=2` 설정) | Cloud Run이 2개 이상 인스턴스로 확장되면 프로세스 내 카운터가 분산되므로 엣지 계층에서 일괄 제한하고, External LB 뒤에서는 `TRUSTED_PROXY_HOPS=2`로 실제 클라이언트 IP 추출 |
| 검증용 임시 환경 파일 또는 단일 키 | **Google Cloud Secret Manager** (`--set-secrets`) + 주기적 키 로테이션 (`OPS_ADMIN_SECRET` 분리) | `SESSION_SECRET`, `PG_WEBHOOK_SECRET`, `OPS_ADMIN_SECRET`의 배포 로그 노출 원천 제거 및 무중단 로테이션 |
| 외부 트리거 `POST /api/ops/expire-reservations` (`X-Ops-Timestamp`) | **Cloud Scheduler + Cloud Tasks** (매 1분 OIDC/HMAC 호출) + **Firestore TTL 정책** | 방치된 `RESERVED` 재고 자동 해제 및 만료 `langgraph_checkpoints` 스토리지 비용 자동 정리 |
| 60 SKU 인메모리 BM25-lite + Firestore 768d | **AI Commerce Search** (구 Vertex AI Search for Commerce) 또는 **Vertex AI Vector Search 2.0** | `1만~100만` SKU 카탈로그에서는 인메모리 렉시컬 스캔 불가, 개인화 랭킹, 검색 자동완성, Sparse+Dense 네이티브 하이브리드 필요 |
| Firestore 단일 문서 재고 차감 (`~2 TPS/SKU`) | **Memorystore for Redis** (`DECR` 선점) + **Cloud SQL / Cloud Spanner** 주문 원장 | 3편 실험 2에서 확인한 핫 SKU `2 TPS` 천장을 넘어 타임딜, 선착순 드롭 대응 |

---

## 4. B2E(구오글스토어) + B2C(구오글샵) 엔터프라이즈 리테일 AI 통합 참조 아키텍처

[구오글스토어 B2E 7편 시리즈](/guoglestore/07-arch/)와 구오글샵 B2C 6편 시리즈를 모두 완주하면, 하나의 한국 리테일 기업이 사내 임직원 에이전트와 대고객 쇼핑 에이전트를 **동일한 LangChain + LangGraph 런타임 표준** 위에서 어떻게 **분리하면서도 유기적으로 연결**해야 하는지 전체 설계도가 완성됩니다.

먼저 특정 클라우드 벤더에 종속되지 않는 범용 B2E + B2C 통합 블루프린트입니다. AWS, Azure, Google Cloud, 온프레미스 어디에 구축하더라도 공개 엣지(WAF, OIDC), 이중 레인 서버리스 런타임, 비동기 신뢰 경계 브리지, 사내 분석 및 온톨로지 계층의 책임 분리는 동일하게 유지됩니다.

![벤더 중립 엔터프라이즈 리테일 B2E와 B2C 통합 참조 아키텍처](/assets/image/posts/guogleshop/06b-vendor-neutral-b2e-b2c-retail-arch.svg)

이어서 위 벤더 중립 구조를 구오글스토어, 구오글샵이 실제 검증한 Google Cloud 관리형 서비스로 1:1 매핑한 참조 아키텍처입니다.

![엔터프라이즈 리테일 B2E와 B2C 통합 참조 아키텍처와 Google Cloud 매핑](/assets/image/posts/guogleshop/06a-unified-b2e-b2c-retail-reference-arch.svg)

### 4.1 6계층 벤더 중립 구조 및 Google Cloud 매핑

| 아키텍처 계층 | 벤더 중립 역할 | B2C 대고객 (`gougle-shop`) | B2E 사내 분석, 운영 (`gougle-store`) |
| :--- | :--- | :--- | :--- |
| **1. Edge & Identity** | 인증, WAF, 트래픽 격리 | Cloud LB + Cloud Armor + Identity Platform | IAP + VPC Service Controls + Gemini Enterprise |
| **2. Channel & UX** | 사용자 접점 | React 19.3 Storefront + Typed SSE (6종 카드) / A2UI 1.0 | Gemini Enterprise A2A 단일 진입점 + HITL 승인 UI |
| **3. Agent Runtime** | 에이전트 실행, 오케스트레이션 | Cloud Run (FastAPI + LangChain + LangGraph 도구 기반 동적 에스컬레이션 `StateGraph`) | Vertex AI Agent Engine + Cloud Run A2A (LangChain + LangGraph) |
| **4. Model & Search** | 추론, 검색, 티어링 | `intent_router` + `tool_escalator` (`3.5-flash-lite` → `3.8-flash low`) / Hybrid RRF (확장 시 AI Commerce Search, Vector Search 2.0) | `gemini-3.8-flash` / `gemini-4-hydrogen` + dbt `AGENTS` + OKF v0.3 |
| **5. Operational & Analytical Data** | 트랜잭션 vs 분석 저장소 | Firestore Native (768d 벡터, `langgraph_checkpoints`, 일반 ACID) + 핫 SKU 시 Memorystore, Cloud SQL/Spanner | BigQuery (Raw/Mart) + Cloud Storage (OKF) + Spanner Graph (Blast Radius) |
| **6. Async Trust Bridge** | B2E↔B2C 비동기 단방향 경계 | **B2E → B2C (Pub/Sub, Eventarc)**: Allowlist 카탈로그, 리콜 공지 투영 (`cost_krw`, `SUP-*` 물리 절단) | **B2C → B2E (Pub/Sub → BigQuery)**: 확정 주문, 반품/리콜 접수 이벤트 역류 (고객 PII 마스킹 후 회계, 품질 분석) |

### 4.2 리테일 AI 조직을 위한 책임 경계 매트릭스

두 시스템을 함께 운영할 때 가장 중요한 것은 기술 스택보다 **팀 간 경계 계약**입니다.

1. **데이터, MD 팀 (B2E 소유)**: BigQuery 원천 카탈로그, 공급사 원가, 정산 보류, 리콜 Blast Radius 온톨로지를 관리하고, Allowlist 프로젝션 스키마와 고객용 OKF 정책 번들의 승인(`verified.at`)을 책임집니다.
2. **커머스 플랫폼, AI 팀 (B2C 소유)**: Hybrid RRF 검색, Zero-Trust 정산, PG 웹훅 상태 머신, LangGraph 2티어 라우팅, 실시간 SSE, `FirestoreCheckpointSaver`, 그리고 레드팀 Eval, 유닛 이코노믹스 모니터링을 책임집니다. B2E 원천 테이블에 대한 직접 읽기 IAM 권한 자체를 갖지 않습니다.
3. **보안, SRE 팀 (공통 가드레일)**: Cloud Armor WAF, VPC Service Controls, Secret Manager 키 분리, 로테이션, CI 무과금 게이트와 자동화 레드팀 회귀 테스트 통과 없이는 프로덕션 트래픽 전환을 차단합니다.

---

## 5. 시리즈를 마치며

구오글스토어 B2E 7편과 구오글샵 B2C 6편, 총 13편에 걸쳐 한국 리테일 커머스 도메인에서 AI 에이전트를 프로덕션 수준으로 구축하는 과정을 코드와 통제 실험으로 끝까지 검증했습니다.

* **데이터와 권한 경계는 프롬프트가 아니라 물리 구조와 코드로 지킵니다.** B2E→B2C Allowlist 프로젝션으로 원가, 공급사 등 내부 기밀 필드 300건을 물리 절단하고, 도구 스키마에서 `customer_id`를 제거하자 사회공학 IDOR 공격 성공률이 `5.6%(1/18)`에서 `0.0%`로 떨어졌으며, LangGraph `output_guard` 노드가 최종 유출 차단을 결정론적으로 보강합니다.
* **정확도와 속도의 병목은 모델 이전에 데이터 접근 패턴과 런타임 제어에 있습니다.** Firestore N+1 조회 제거와 Hybrid RRF로 검색 p50을 절반 이하(`525ms`)로 줄이면서 Recall@4 `100%`를 달성했고, LangGraph 2티어 라우팅 + 실시간 `astream` SSE로 서울 Cloud Run 첫 피드백을 `0.81초~1.27초` 구간까지 단축했습니다.
* **B2C 경제성은 아키텍처 분리와 조건부 라우팅에서 나옵니다.** 전체 커머스 조작의 70%를 결정론 REST로 오프로드하고 `hybrid_router_langgraph`(`3.5-flash-lite` + `3.8-flash low`)를 결합하면 월 100만 인터랙션 규모에서도 2026년 `$1,648/월`(2027년 표준가 `$2,947/월`)로 Pure-LLM 기본 구성 대비 `84.9%` 절감된 단가를 확보할 수 있으며, 필요 시 2티어만 `gemini-helium`으로 교체하는 `hybrid_router_helium`(`$3,494/월`)으로 지연 p50을 `6.0초`까지 추가 단축할 수 있습니다.

전체 코드, 21개 통합, 보안, 상태 머신, LangGraph 테스트, 5종 통제 실험 러너(Dev 12문항 + 사전 동결 Holdout 12문항 힐클라이밍 포함), 그리고 코딩 에이전트용 안내서([`AGENTS.md`](https://github.com/hajekim/gougle-shop/blob/main/AGENTS.md))는 [`github.com/hajekim/gougle-shop`](https://github.com/hajekim/gougle-shop)에 공개되어 있습니다. 로컬 SQLite 모드에서 3분 만에 클론해 직접 실행하고 각 조직의 리테일 요건에 맞게 확장해 보시기 바랍니다.

---

## 참고 자료

* [Google Cloud: Cloud Run 배포, 동시성 및 SSE 스트리밍 가이드](https://cloud.google.com/run/docs/triggering/https-request#streaming)
* [Google Cloud: Cloud Armor 웹 애플리케이션 방화벽(WAF) 및 속도 제한](https://cloud.google.com/armor/docs/rate-limiting-overview)
* [Google Cloud: AI Commerce Search (구 Vertex AI Search for Commerce)](https://cloud.google.com/solutions/retail-product-discovery)
* [Google Cloud: Vertex AI Vector Search 2.0 공식 문서](https://cloud.google.com/vertex-ai/docs/vector-search/overview)
* [구오글스토어 B2E 7편: 범용 엔터프라이즈 AI 에이전트 참조 아키텍처 총정리](/guoglestore/07-arch/)
* [구오글샵 Cloud Run 18항목 검증 결과: `eval/results/cloudrun_smoke.json`](https://github.com/hajekim/gougle-shop/blob/main/eval/results/cloudrun_smoke.json)

---

시리즈 처음부터 보기: [1편: B2E에서 B2C로, 신뢰 경계 절단과 카탈로그 프로젝션 →](/guogleshop/01-projection/) | B2E 동반 시리즈: [구오글스토어 1편: 한국 리테일 정형 데이터 설계 및 관리 →](/guoglestore/01-bigquery/)
