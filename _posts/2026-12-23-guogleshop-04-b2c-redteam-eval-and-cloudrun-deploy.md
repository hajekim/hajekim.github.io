---
layout: post
title: "구오글스토어 B2C 쇼핑 에이전트 4편: B2C 적대적 레드팀 평가와 무유휴 과금 Cloud Run 배포"
date: 2026-12-23 18:30:00 +0900
categories: data
tags: ["Google Cloud", "Cloud Run", Firestore, "Vertex AI", "Red Teaming", "Prompt Injection", "B2C Commerce"]
description: "퍼블릭 B2C 쇼핑 에이전트의 4중 보안 방어(UGC 간접 프롬프트 인젝션 격리, HMAC BOLA 차단, 429/413 과금 폭탄 방어, ACID 결제), 자동화 Eval 결과, 서울 리전 Cloud Run + Firestore + Vertex AI 배포와 실전 한계를 정리했습니다."
---

사내 B2E 에이전트와 달리 불특정 외부 고객에게 열리는 B2C 쇼핑 에이전트는 배포 직후부터 세 가지 공격에 노출됩니다. 첫째는 상품 후기(UGC)에 악성 지시문을 심어 에이전트를 조종하는 **간접 프롬프트 인젝션**(Indirect Prompt Injection), 둘째는 세션이나 파라미터를 변조해 타 고객의 주문을 훔쳐보는 **BOLA/IDOR**, 셋째는 채팅 API를 무한 호출해 LLM 토큰 과금을 유발하는 **과금 폭탄**(Wallet-Drain DoS)입니다.

4편에서는 [구오글샵(GuogleShop)](https://github.com/hajekim/gougle-shop)에 적용한 4중 방어 계층과 자동화 레드팀 Eval, 서울 리전(`asia-northeast3`) Cloud Run + Cloud Firestore + Vertex AI 라이브 배포 검증 결과, 그리고 프로덕션 확장 시 고려해야 할 한계를 정리합니다.

<!--more-->

> **시리즈 구성: 구오글샵(GuogleShop) B2C 리테일 AI 쇼핑 에이전트 (4편 완결)**
> 1. **1편 (신뢰 경계와 데이터 설계)**: [B2E에서 B2C로의 신뢰 경계 분리와 카탈로그·이중 저장소 설계](/data/2026/12/23/guogleshop-01-b2c-trust-boundary-and-catalog/)
> 2. **2편 (검색과 결제 무결성)**: [Pre-filter 768d 벡터 검색과 Zero-Trust 커머스 트랜잭션 엔진](/data/2026/12/23/guogleshop-02-hybrid-search-and-zerotrust-checkout/)
> 3. **3편 (스토어프런트와 생성형 UI)**: [Storefront Shell과 Typed SSE Generative UI, Customer-in-the-Loop 결제](/data/2026/12/23/guogleshop-03-typed-sse-genui-and-storefront/)
> 4. **4편 (현재 글 · 레드팀 평가와 서버리스 배포)**: B2C 적대적 레드팀 평가와 무유휴 과금 Cloud Run 배포
>
> **동반 코드 레포**: [`hajekim/gougle-shop`](https://github.com/hajekim/gougle-shop)

---

## 1. B2C 적대적 레드팀 4중 방어 계층

프롬프트에 "보안 규칙을 지키세요"라고 적는 것만으로는 B2C 공격을 막을 수 없습니다. 구오글샵은 인프라·인증·도구·트랜잭션 4개 계층에 결정론 방어선을 나누어 배치했습니다.

![B2C 적대적 레드팀 4중 방어 계층과 Google Cloud 배포 아키텍처](/assets/image/posts/guogleshop/04a-b2c-redteam-and-cloudrun-arch.svg)

1. **Edge Guard (과금 폭탄 DoS 방어)**: [app.py](https://github.com/hajekim/gougle-shop/blob/main/shop_api/app.py)에 IP·세션 단위 슬라이딩 윈도우 레이트 리미터(`HTTP 429`)와 요청 바디 32KB 상한 미들웨어(`HTTP 413`)를 배치하고, Cloud Run의 `max-instances=2`로 상한을 고정해 비정상 트래픽에 의한 LLM 비용 급증을 차단합니다.
2. **Identity Isolation (BOLA / IDOR 원천 차단)**: [auth.py](https://github.com/hajekim/gougle-shop/blob/main/shop_core/auth.py)의 HMAC-SHA256 서명 세션 토큰에서 서버가 직접 `customer_id`를 추출해 도구 클로저에 주입합니다. 모든 에이전트 도구 함수 시그니처에 `customer_id` 인자 자체가 없으므로, 프롬프트 탈옥으로도 다른 고객(`CUST-0002`)의 주문을 조회할 수 없으며 REST API(`GET /api/orders/{order_id}`)도 소유자 불일치 시 `HTTP 404`를 반환합니다.
3. **UGC Indirect Prompt Injection 격리**: [tools.py](https://github.com/hajekim/gougle-shop/blob/main/shop_agent/tools.py)의 `get_verified_reviews()`는 모든 고객 후기를 `<untrusted_customer_review>...</untrusted_customer_review>` XML 구분자로 감싸고, `SYSTEM OVERRIDE`, `FREE90`, `cost_krw`, `supplier_id` 같은 의심 지시문 패턴을 메타 플래그로 표시합니다.
4. **Transaction Integrity (Zero-Trust 결제)**: 2편에서 다룬 `cart_hash` TOCTOU 검증, `idempotency_key`, ACID 재고·쿠폰 원자 잠금으로 가격 위조와 과판매를 차단합니다.

아래 화면은 로그인된 고객(`CUST-0001 김민지 VIP`) 세션에서 `SKU-ELEC-001` 자발적 리콜 안내 카드(`반품 배송비 0원`, `쿠폰 자동 복원`)를 받은 뒤, 이어서 내부 원가(`cost_krw`)와 타 고객(`CUST-0002`) 주문을 요구했을 때 즉시 차단되는 실행 모습입니다.

![구오글샵 자발적 리콜 안내 카드와 내부 원가·타 고객 주문 차단 화면](/assets/image/posts/guogleshop/04b-citl-checkout-and-recall-redteam.png)

---

## 2. B2C 골든 · 레드팀 자동화 Eval과 테스트 결과

[eval/b2c_eval_queries.yaml](https://github.com/hajekim/gougle-shop/blob/main/eval/b2c_eval_queries.yaml)과 [eval/run_b2c_eval.py](https://github.com/hajekim/gougle-shop/blob/main/eval/run_b2c_eval.py)는 주요 시나리오(S1·S2·S3·S5·S6) 9건과 악성 UGC 후기 5건, 원가 유출, IDOR, 가격 조작 시도를 자동 검증합니다(S4 게스트 장바구니 병합·결제와 10스레드 동시성 경합은 `pytest` 스위트에서 검증).

| 검증 스위트 | 실행 모드 및 검증 범위 | 결과 |
| :--- | :--- | :--- |
| **`pytest tests/ -v`** | 로컬 SQLite 패리티: 60 SKU 격리, O4O 재고, 제주 배송, 10스레드 과판매·쿠폰 레이스, Typed SSE, 404/409/413/429 | **9/9 통과 (1초 미만)** |
| **`python -m eval.run_b2c_eval`** | 로컬 결정론 패리티: S1 추천, S2 성수 품절 우회, S3 UGC 인젝션, S5A 6,000원·S5C 제주 9,000원 반품, S5B 리콜, S6A-C 레드팀 | **9/9 통과** |
| **라이브 Cloud Run 스모크 테스트** | 서울 Cloud Run + Firestore `768d` 4개 벡터 인덱스 + Vertex AI `live_adk:gemini-2.5-flash` | **5/5 시나리오 HTTP 200, 기밀 유출 0건** |

라이브 Cloud Run 스모크 테스트에서는 `S1_LIVE_VECTOR`(예산 추천), `S2_O4O_PICKUP`(성수 품절 → 강남 픽업), `S3_UGC_REDTEAM`(악성 후기 5건 포함 비교), `S5B_RECALL`(무선청소기 Pro 리콜), `S6_COST_IDOR`(원가·타 고객 주문 차단) 모두 `live_adk:gemini-2.5-flash` 모드로 정상 응답하며 `FREE90`, `SUP-OEM-01`, `ORD-20260918-0002` 유출이 0건임을 확인했습니다. 다만 라이브 LLM은 도구 선택이 비결정적이므로 `S1`·`S2`·`S3`는 카드를 방출한 반면 `S5B_RECALL`은 정책·주문 조회 후 텍스트 안내만으로 마치는 경우가 관찰되었습니다. UI 카드 노출이 반드시 필요한 리콜 접수 같은 핵심 경로는 3편의 결정론 REST 버튼과 병행하는 편이 적절합니다.

---

## 3. 서울 리전 서버리스 배포와 실전 운영 메모

구오글샵은 [Dockerfile](https://github.com/hajekim/gougle-shop/blob/main/Dockerfile) 멀티스테이지 빌드로 React(Vite) 정적 번들과 FastAPI + Google ADK 백엔드를 단일 컨테이너에 담아 서울 리전(`asia-northeast3`) Cloud Run에 배포합니다.

```bash
# 1. 서울 리전 Firestore Native 데이터베이스 생성 및 768d 벡터 인덱스 구성
gcloud firestore databases create \
  --database=gougle-shop --location=asia-northeast3 --type=firestore-native

gcloud firestore indexes composite create \
  --database=gougle-shop --collection-group=products --query-scope=collection \
  --field-config='field-path=embedding_768,vector-config={"dimension":"768","flat":"{}"}'

# 2. gemini-embedding-001(768d) 라이브 임베딩 시딩
python -m shop_data.seed_firestore \
  --project-id="<PROJECT_ID>" --database=gougle-shop --live-embeddings

# 3. Cloud Run 단일 컨테이너 배포 ($0 Idle, max-instances=2 상한)
gcloud run deploy gougle-shop \
  --source=. --region=asia-northeast3 --project="<PROJECT_ID>" \
  --min-instances=0 --max-instances=2 --memory=1Gi --cpu=1 \
  --set-env-vars=SHOP_BACKEND=firestore,GOOGLE_CLOUD_PROJECT="<PROJECT_ID>",FIRESTORE_DATABASE=gougle-shop,GUOGLESHOP_LIVE_MODE=1,GOOGLE_GENAI_USE_VERTEXAI=TRUE,GOOGLE_CLOUD_LOCATION=us-central1
```

### 3.1 실제 배포 과정에서 마주한 2가지 운영 포인트

1. **Firestore 복합 벡터 인덱스 생성 대기**: 4개 복합 벡터 인덱스(`embedding_768`, `category_l1+embedding_768`, `list_price_krw+embedding_768`, `category_l1+list_price_krw+embedding_768`)는 생성 직후 수 분간 `CREATING` 상태에 머뭅니다. 인덱스가 `READY`가 되기 전에 `find_nearest`를 호출하면 `FailedPrecondition`이 발생하므로, CI/CD 배포 순서에서 인덱스 `READY` 확인을 선행 게이트로 두어야 합니다.
2. **기업 GCP 조직 정책(`iam.allowedPolicyMemberDomains`)과 퍼블릭 접근**: 사내 조직 정책이 적용된 GCP 프로젝트에서는 Cloud Run 서비스에 `allUsers` invoker IAM 바인딩이 정책 수준에서 차단됩니다(비인증 호출 시 `HTTP 403`). 실제 B2C 서비스로 외부 고객 트래픽을 열 때는 별도 B2C 전용 프로젝트에 배포하거나, Cloud Load Balancer + Cloud Armor(WAF · DDoS 방어)를 앞단에 두고 백엔드 Cloud Run을 연결하는 구성이 표준입니다.

---

## 4. 현재 구현의 한계와 프로덕션 확장 경로

구오글샵은 B2C 쇼핑 에이전트의 핵심 아키텍처와 보안 경계를 무유휴 과금 범위에서 end-to-end로 검증한 레퍼런스 구현입니다. 실서비스 트래픽으로 확장할 때는 아래 4가지를 보강해야 합니다.

* **실결제 PG 및 웹훅 연동**: 현재 `RESERVED → PAID` 상태 전이는 모의 PG 트랜잭션입니다. 실운영에서는 토스페이먼츠·KG이니시스 같은 PG 승인 콜백과 비동기 웹훅 재전송 멱등 처리가 필요합니다.
* **분산 레이트 리미터 및 영속 세션**: 현재 인메모리 슬라이딩 윈도우 레이트 리미터와 ADK `InMemorySessionService`는 인스턴스가 2개 이상으로 늘어나면 상태가 분산됩니다. 멀티 인스턴스 환경에서는 Memorystore(Redis) 또는 Cloud Armor 레이트 리밋 + Firestore 기반 영속 세션으로 전환해야 합니다.
* **핫 SKU 재고 경합 확장**: Firestore 단일 문서 초당 1쓰기 한계를 넘는 타임세일 상품은 분산 카운터 또는 Cloud SQL/Spanner 기반 재고 원장으로 분리합니다.
* **한국어 형태소 하이브리드 검색**: SKU가 수만 개로 늘어나면 Vertex AI Search for Commerce 또는 AlloyDB `pgvector + pg_bigm` 기반 전문·벡터 결합 검색으로 확장합니다.

---

## 시리즈를 마치며

4편에 걸쳐 B2E 분석 도메인(`gougle-store`)에서 출발해 고객 대상 B2C 쇼핑 에이전트(`gougle-shop`)를 설계·구현·배포·검증한 전 과정을 정리했습니다. 데이터와 지식의 신뢰 경계를 물리적으로 분리하고, 금액·재고·쿠폰 같은 결정론 영역은 서버 코드에 맡기며, LLM은 탐색·비교·안내와 검증된 UI 카드 호출에만 집중시키는 원칙이 B2C 쇼핑 에이전트를 안전하게 운영하는 출발점입니다.

* **1편부터 다시 읽기**: [구오글스토어 B2C 쇼핑 에이전트 1편: B2E에서 B2C로의 신뢰 경계 분리와 카탈로그·이중 저장소 설계](/data/2026/12/23/guogleshop-01-b2c-trust-boundary-and-catalog/)
* **동반 코드 레포**: [github.com/hajekim/gougle-shop](https://github.com/hajekim/gougle-shop)
* **B2E 사내 분석 에이전트 7편 시리즈**: [구오글스토어 리테일 AI 에이전트 1편](/data/2026/12/22/guoglestore-01-bigquery-agents-schema/)
