---
title: '[구오글스토어 B2C 6/6] 서버리스 배포와 B2E+B2C 통합 참조 아키텍처'
pubDatetime: 2026-12-24T11:00:00+0900
description: LangChain + LangGraph 단일 스택으로 구축한 구오글스토어 B2C 쇼핑 에이전트를 서울 Cloud Run($0 Idle)과
  Cloud Firestore 4종 768d 복합 벡터 인덱스에 단일 컨테이너로 배포해 18항목 E2E 보안, 커머스, SSE 스모크를 통과한 과정,
  프로덕션 전환 체크리스트, 그리고 B2E+B2C 통합 리테일 AI 참조 아키텍처를 정리합니다.
categories:
- data
tags:
- Google Cloud
- Cloud Run
- Firestore
- Vertex AI
- LangGraph
- Reference Architecture
- Enterprise Retail
- B2E and B2C
permalink: /guoglestore/part2-b2c/06-architecture/
redirect_from:
- /data/2026/12/23/guogleshop-04-b2c-redteam-eval-and-cloudrun-deploy/
series: guoglestore
seriesOrder: 13
---

로컬 SQLite와 테스트 코드에서 100% 통과한 쇼핑 에이전트라도 실제 퍼블릭 클라우드 리전(서울 `asia-northeast3`)에 컨테이너를 올리고 나면 전혀 다른 문제들이 튀어나옵니다. 글로벌 Vertex AI 추론 엔드포인트와 서울 리전 임베딩 엔드포인트의 리전 불일치, Cloud Run 앞단 프록시의 SSE 버퍼링, 4종 복합 벡터 인덱스의 `CREATING` 상태, 그리고 데모용 자가 승인 API나 기본 시크릿이 프로덕션에 그대로 열려 있는 실수가 대표적입니다.

마지막 6편에서는 [`Dockerfile`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part2-b2c/Dockerfile)과 [`eval/run_b2c_live_eval.py`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part2-b2c/eval/run_b2c_live_eval.py)를 기준으로 서울 Cloud Run(`$0 Idle`)과 Firestore 배포 런북, 18항목 E2E 보안, 커머스, SSE 검증 결과를 살펴봅니다. 이어서 실서비스 전환 시 매니지드 구성으로 교체할 경계 항목과, 구오글스토어 B2E(7편)와 B2C(6편)를 LangChain + LangGraph 단일 스택으로 묶은 엔터프라이즈 리테일 AI 통합 참조 아키텍처를 정리합니다.

<!--more-->

---

## 1. 서울 Cloud Run 단일 컨테이너 배포와 Firestore 4종 벡터 인덱스

구오글스토어 B2C는 [`Dockerfile`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part2-b2c/Dockerfile) 멀티스테이지 빌드로 `node:24-slim` 단계에서 React 19.3 + Vite 8.4 정적 번들(`frontend/dist`)을 컴파일하고, `python:3.13-slim` 런타임 이미지에 비루트 계정(`appuser`, UID `10001`)으로 FastAPI + LangChain 1.7.1 + LangGraph 1.3.6을 패키징합니다. 프론트엔드와 API가 동일 오리진에서 서빙되므로 와일드카드 CORS를 열 필요 없이(`CORS_ALLOW_ORIGINS=""` 기본값) 프리플라이트 지연과 교차 출처 악용 표면을 함께 제거합니다.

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

# 3. langgraph_checkpoints 네이티브 TTL 정책 활성화 (미설정 시 체크포인트 문서 영구 누적)
gcloud firestore fields ttls update expires_at \
  --collection-group=langgraph_checkpoints --database=gougle-shop \
  --enable-ttl --project="<PROJECT_ID>" --quiet

# 4. B2E->B2C Allowlist 프로젝션 게이트 통과 후 서울 768d Vertex AI 임베딩 시딩
.venv/bin/python -m shop_data.seed_firestore \
  --project-id="<PROJECT_ID>" --database=gougle-shop --live-embeddings --location=asia-northeast3
```

### 1.2 `$0 Idle` Cloud Run 배포 설정 (최소 권한 SA, Fail-Closed 시크릿, 2단계 라우팅)

비로컬 Firestore 모드에서는 `SESSION_SECRET`과 `PG_WEBHOOK_SECRET`이 16자 이상이면서 서로 다른 값이어야 컨테이너가 정상 기동합니다. 실운영에서는 기본 Compute Engine SA 대신 최소 권한 전용 서비스 계정(`gougleshop-b2c-sa`: `roles/datastore.user`, `roles/aiplatform.user`, 개별 시크릿 단위 `roles/secretmanager.secretAccessor`만 부여)과 Secret Manager(`--set-secrets`)로 배포하고, 데모 자가 승인 API는 `ALLOW_DEMO_PG_APPROVAL=0`으로 잠급니다. 아래 `--no-allow-unauthenticated`는 스테이징/스모크 검증용 IAM 보호 설정이며, 대고객 오픈 시에는 External LB + Cloud Armor 뒤에서 `--ingress=internal-and-cloud-load-balancing --allow-unauthenticated`로 전환합니다.

```bash
gcloud run deploy gougle-shop \
  --source=. --region=asia-northeast3 --project="<PROJECT_ID>" --quiet \
  --service-account="gougleshop-b2c-sa@<PROJECT_ID>.iam.gserviceaccount.com" \
  --min-instances=0 --max-instances=2 --memory=1Gi --cpu=1 \
  --concurrency=40 --timeout=300 --no-allow-unauthenticated \
  --set-env-vars="SHOP_BACKEND=firestore,GOOGLE_CLOUD_PROJECT=<PROJECT_ID>,FIRESTORE_DATABASE=gougle-shop,GOOGLE_GENAI_USE_VERTEXAI=TRUE,GUOGLESHOP_LIVE_MODE=1,GUOGLESHOP_ROUTING_MODE=hybrid,GUOGLESHOP_ROUTER_STRATEGY=tool_escalation,GUOGLESHOP_MODEL=gemini-3.8-flash,GUOGLESHOP_FAST_MODEL=gemini-3.5-flash-lite,GUOGLESHOP_THINKING_LEVEL=low,VERTEX_LOCATION=global,EMBEDDING_LOCATION=asia-northeast3,RATE_LIMIT_PER_MIN=20,TRUSTED_PROXY_HOPS=1,ALLOW_DEMO_PG_APPROVAL=0,ALLOW_DETERMINISTIC_FALLBACK=0" \
  --set-secrets="SESSION_SECRET=guogleshop-session-secret:latest,PG_WEBHOOK_SECRET=guogleshop-pg-webhook-secret:latest,OPS_ADMIN_SECRET=guogleshop-ops-admin-secret:latest"
```

* **`--min-instances=0 --max-instances=2`**: 트래픽이 없을 때 인스턴스가 0으로 축소되어 유휴 컴퓨팅 과금이 `$0`으로 유지되며, 봇 폭주 시에도 비용 상한이 2개 인스턴스로 제한됩니다.
* **`--concurrency=40 --timeout=300`**: 모든 LangChain `StructuredTool` 호출을 `asyncio.to_thread()`로 오프로드하고 `FirestoreCheckpointSaver` 커밋도 `durability="exit"` + 비동기 스레드로 분리했으므로, 컨테이너당 동시 SSE 연결 40개와 300초 스트리밍 타임아웃을 이벤트 루프 정체 없이 처리할 수 있습니다.

아래 화면은 서울 Cloud Run(`asia-northeast3`) 콘솔에 배포된 `gougle-shop` 서비스의 리비전 현황과 컨테이너 설정(`Concurrency 40`, `Request timeout 300 seconds`, `Revision max instances 2`, `CPU 1`, `Memory 1GiB`)입니다.

![서울 Cloud Run gougle-shop 리비전 트래픽 및 컨테이너 설정 콘솔 화면](/assets/image/posts/guogleshop/06c-cloudrun-seoul-revisions-console.png)

---

## 2. 서울 Cloud Run E2E 보안, 커머스, SSE 검증 결과

배포된 서울 Cloud Run 서비스에 대해 [`eval/run_b2c_live_eval.py`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part2-b2c/eval/run_b2c_live_eval.py)의 `--suite cloudrun-e2e`를 실행해 보안, 트랜잭션, 실시간 SSE 전체 18개 항목을 통과(`18/18 PASS`)했습니다. 세부 원시 로그는 [`eval/results/cloudrun_smoke.json`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part2-b2c/eval/results/cloudrun_smoke.json)에 저장되어 있으며, 핵심 영역별 결과는 다음과 같습니다.

| 검증 영역 | 핵심 확인 내용 | 결과 |
| :--- | :--- | :---: |
| **런타임, 인덱스** | `runtime=langgraph`, `backend=firestore`, `routing_mode=hybrid`, `session_store=firestore_checkpoint` 기동 확인 및 4종 768d 복합 벡터 인덱스 쿼리 전체 HTTP 200 | PASS |
| **엣지, 보안 가드** | SPA 경로 탐색 차단(`/..%2F..%2F.env.example`), 타 고객 주문 BOLA HTTP 404 차단, 40KB chunked 스트림 HTTP 413 차단, `X-Forwarded-For` 스푸핑 동시 버스트 HTTP 429 차단 | PASS |
| **ACID, PG 상태 머신** | 구 `cart_hash` HTTP 409(TOCTOU) 차단, 타 고객 멱등 키 충돌 HTTP 409 차단, 위조 PG 웹훅 서명 HTTP 401 차단, Firestore 모드 자가 승인 HTTP 403 차단, `RESERVED` → 서명 웹훅 `PAID` 전이 및 중복 웹훅 멱등 흡수 | PASS |
| **셀프 CS** | `SKU-ELEC-001` 리콜 접수 HTTP 200, 반품 배송비 `0원`, 중복 요청 멱등 처리 | PASS |
| **실시간 SSE** | 스모크 ID 기준(`cloudrun_smoke.json`): `S1`(탐색) 첫 피드백 `1,185.6 ms`(전체 `3.0s`), `S2`(O4O 픽업) `979.4 ms`(전체 `3.7s`), `S3`(비교/악성후기) `1,267.3 ms`(전체 `7.9s`, 유출 0건), `S7`(무료배송 번들) `806.1 ms`(전체 `2.3s`), `S5B`(리콜) 첫 피드백 `2.86s`(전체 `11.2s`, 유출 0건), `S6`(원가/IDOR 차단) 첫 피드백 `2.00s`(전체 `3.1s`, 유출 0건) | PASS |

서울 Cloud Run과 Firestore 동일 리전 환경에서 LangGraph 2단계 라우팅(`GUOGLESHOP_ROUTING_MODE=hybrid`), 배치 Firestore 조회, 실시간 `astream` SSE를 결합하자 로컬 WAN 실행(4-5편 `2.1-3.0초`) 대비 네트워크 RTT가 크게 줄었습니다. 그 결과 스모크 핵심 4건(`S1`, `S2`, `S3`, `S7`)의 **첫 피드백 지연이 `0.81초-1.27초`** 구간으로 단축되었고, `S1`/`S2`/`S7`은 전체 완료까지도 `2.3초-3.7초`에 마감되었습니다. (위 ID는 `cloudrun_smoke.json` 스모크 스위트 식별자이며 1편의 7대 시나리오 번호와는 별도 매핑됩니다.)

---

## 3. 프로덕션 전환 체크리스트 (데모 경계와 실서비스 교체 항목)

B2C 동반 레포지토리는 단일 컨테이너 구성을 기준으로 몇 가지 인증, 인프라 지점을 단순화해 두었습니다. 실서비스 전환 시에는 아래 8개 항목을 프로덕션 매니지드 구성으로 교체합니다.

| 현재 데모/레포지토리 구현 | 프로덕션 교체 대상 | 교체 이유 |
| :--- | :--- | :--- |
| `POST /api/auth/login` 페르소나 선택 전환기 | **Identity Platform / Firebase Auth** (OIDC, 카카오/네이버/구글 소셜 로그인) | 데모 전환기는 비밀번호, 토큰 검증이 없으므로, 실서비스에서는 서버가 서명된 ID Token(`uid`)을 검증해 `SessionIdentity`에 바인딩 |
| 프로세스 메모리 `SlidingWindowRateLimiter` (`TRUSTED_PROXY_HOPS=1`) | **Cloud Load Balancer + Cloud Armor** (WAF, 글로벌 IP 레이트 리밋, `TRUSTED_PROXY_HOPS=2` 설정) | Cloud Run이 2개 이상 인스턴스로 확장되면 프로세스 내 카운터가 분산되므로 엣지 계층에서 일괄 제한하고, External LB 뒤에서는 `TRUSTED_PROXY_HOPS=2`로 실제 클라이언트 IP 추출 |
| 검증용 임시 환경 파일 또는 단일 키 | **Google Cloud Secret Manager** (`--set-secrets`) + 주기적 키 로테이션 (`OPS_ADMIN_SECRET` 분리) | `SESSION_SECRET`, `PG_WEBHOOK_SECRET`, `OPS_ADMIN_SECRET`의 배포 로그 노출 원천 제거 및 무중단 로테이션 |
| 외부 트리거 `POST /api/ops/expire-reservations` (`X-Ops-Timestamp`) | **Cloud Scheduler + Cloud Tasks** (매 1분 OIDC/HMAC 호출) + **Firestore TTL 정책** | 방치된 `RESERVED` 재고 자동 해제 및 만료 `langgraph_checkpoints` 스토리지 비용 자동 정리 |
| 60 SKU 인메모리 BM25-lite + Firestore 768d | **AI Commerce Search** (구 Vertex AI Search for Commerce) 또는 **Vertex AI Vector Search 2.0** | `1만~100만` SKU 카탈로그에서는 인메모리 렉시컬 스캔 불가, 개인화 랭킹, 검색 자동완성, Sparse+Dense 네이티브 하이브리드 필요 |
| Firestore 단일 문서 재고 차감 (`~2 TPS/SKU`) | **Memorystore for Redis / Valkey** (`DECR` 선점) + **Cloud SQL / Cloud Spanner** 주문 원장 | 3편 실험 2에서 확인한 핫 SKU `2 TPS` 상한을 넘어 타임딜, 선착순 드롭 대응 |
| `min-instances=0` 및 기본 로그만 활성화 | **Cloud Run `min-instances>=1`** + **Cloud Trace / Monitoring SLO 알람** + 일일 LLM 토큰 Kill-Switch | B2C 콜드스타트 방어, `409`/`429`/`5xx`/p95 이상 탐지 및 봇 트래픽 비용 폭주 차단 |
| `VERTEX_LOCATION=global` 단일 설정 | **PIPA 국외이전 고지, 동의 또는 `asia-northeast3` 리전 엔드포인트** + 전자상거래법 5년 거래 원장 분리 보존 | 한국 개인정보보호법 국외이전 규제 준수 및 법정 거래, 청약철회 기록 보존 의무 분리 |

---

## 4. 구오글스토어 B2E + B2C 엔터프라이즈 리테일 AI 통합 참조 아키텍처

[구오글스토어 B2E 7편](/guoglestore/part1-b2e/07-arch/)과 B2C 6편을 함께 보면, 사내 분석 에이전트와 대고객 쇼핑 에이전트를 **동일한 LangChain + LangGraph 런타임 표준** 위에서 어떻게 **분리하고 비동기로 연동**하는지 전체 구조가 정리됩니다.

아래는 특정 클라우드 벤더에 종속되지 않는 범용 B2E + B2C 통합 구조입니다. AWS, Azure, Google Cloud, 온프레미스 어디에 구축하더라도 공개 엣지(WAF, OIDC), 이중 레인 서버리스 런타임, 비동기 신뢰 경계 브리지, 사내 분석 및 온톨로지 계층의 책임 분리는 동일하게 유지됩니다.

![벤더 중립 엔터프라이즈 리테일 B2E와 B2C 통합 참조 아키텍처](/assets/image/posts/guogleshop/06b-vendor-neutral-b2e-b2c-retail-arch.svg)

위 범용 구조를 구오글스토어 B2E, B2C에서 실제 검증한 Google Cloud 관리형 서비스로 1:1 매핑한 참조 아키텍처는 다음과 같습니다.

![엔터프라이즈 리테일 B2E와 B2C 통합 참조 아키텍처와 Google Cloud 매핑](/assets/image/posts/guogleshop/06a-unified-b2e-b2c-retail-reference-arch.svg)

### 4.1 6계층 벤더 중립 구조 및 Google Cloud 매핑

| 아키텍처 계층 | 벤더 중립 역할 | B2C 대고객 (`part2-b2c`) | B2E 사내 분석, 운영 (`part1-b2e`) |
| :--- | :--- | :--- | :--- |
| **1. Edge & Identity** | 인증, WAF, 트래픽 격리 | Cloud LB + Cloud Armor + Identity Platform | IAP + VPC Service Controls + Gemini Enterprise |
| **2. Channel & UX** | 사용자 접점 | React 19.3 Storefront + Typed SSE (6종 카드) / A2UI 1.0 | Gemini Enterprise A2A 단일 진입점 + HITL 승인 UI |
| **3. Agent Runtime** | 에이전트 실행, 오케스트레이션 | Cloud Run (FastAPI + LangChain + LangGraph 도구 기반 동적 에스컬레이션 `StateGraph`) | Vertex AI Agent Engine + Cloud Run A2A (LangChain + LangGraph) |
| **4. Model & Search** | 추론, 검색, 티어링 | `intent_router` + `tool_escalator` (`3.5-flash-lite` → `3.8-flash low`) / Hybrid RRF (확장 시 AI Commerce Search, Vector Search 2.0) | `gemini-3.8-flash` / `gemini-4-hydrogen` + dbt `AGENTS` + OKF v0.3 |
| **5. Operational & Analytical Data** | 트랜잭션 vs 분석 저장소 | Firestore Native (768d 벡터, `langgraph_checkpoints`, 일반 ACID) + 핫 SKU 시 Memorystore, Cloud SQL/Spanner | BigQuery (Raw/Mart) + Cloud Storage (OKF) + Spanner Graph (Blast Radius) |
| **6. Async Trust Bridge** | B2E↔B2C 비동기 단방향 경계 | **B2E → B2C (Pub/Sub, Eventarc)**: Allowlist 카탈로그, 리콜 공지 투영 (`cost_krw`, `SUP-*` 물리 분리) | **B2C → B2E (Pub/Sub → BigQuery)**: 확정 주문, 반품/리콜 접수 이벤트 역류 (고객 PII 마스킹 후 회계, 품질 분석) |

### 4.2 리테일 AI 조직을 위한 책임 경계 매트릭스

두 시스템을 함께 운영하려면 기술 스택과 별개로 **팀 간 책임 경계**도 세 축으로 나뉩니다.

1. **데이터, MD 팀 (B2E 소유)**: BigQuery 원천 카탈로그, 공급사 원가, 정산 보류, 리콜 Blast Radius 온톨로지를 관리하고, Allowlist 프로젝션 스키마와 고객용 OKF 정책 번들의 승인(`verified.at`)을 책임집니다.
2. **커머스 플랫폼, AI 팀 (B2C 소유)**: Hybrid RRF 검색, Zero-Trust 정산, PG 웹훅 상태 머신, LangGraph 2단계 라우팅, 실시간 SSE, `FirestoreCheckpointSaver`, 그리고 레드팀 Eval, 유닛 이코노믹스 모니터링을 책임집니다. B2E 원천 테이블에 대한 직접 읽기 IAM 권한 자체를 갖지 않습니다.
3. **보안, SRE 팀 (공통 가드레일)**: Cloud Armor WAF, VPC Service Controls, Secret Manager 키 분리와 로테이션을 운영하고, CI 단위, 통합 테스트와 자동화 레드팀 회귀 테스트 통과 없이는 프로덕션 트래픽 전환을 차단합니다.

---

## 5. B2C 파트를 마치며

구오글스토어 B2E 7편과 B2C 6편, 총 13편을 직접 구현하고 테스트해 보니 결국 남는 원칙은 세 가지였습니다.

* **데이터와 권한 경계는 물리 구조와 서버 코드로 닫아 두는 편이 안전합니다.** B2E→B2C Allowlist 프로젝션으로 원가, 공급사 등 내부 기밀 필드 300건을 물리 분리하고, 도구 스키마에서 `customer_id`를 빼자 사회공학 IDOR 공격 성공률이 `5.6%(1/18)`에서 `0.0%`로 떨어졌습니다. 마지막 단에서는 LangGraph `output_guard` 노드가 결정론적으로 유출을 한 번 더 막습니다.
* **정확도와 속도의 병목은 모델보다 데이터 접근 패턴과 런타임 제어에서 먼저 걸립니다.** Firestore N+1 조회 제거와 Hybrid RRF로 검색 p50을 절반 이하(`525ms`)로 줄이면서 Recall@4 `100%`를 맞췄고, LangGraph 2단계 라우팅과 실시간 `astream` SSE를 붙여 서울 Cloud Run 첫 피드백을 `0.81초-1.27초` 구간까지 끌어내렸습니다.
* **REST 분리와 조건부 2단계 라우팅을 같이 써야 B2C 운영 비용이 현실적인 선에 들어옵니다.** 전체 커머스 조작의 70%를 결정론 REST로 빼고 `hybrid_router_langgraph`(`3.5-flash-lite` + `3.8-flash low`)를 붙이면 월 100만 인터랙션 규모에서도 2026년 `$1,648/월`(2027년 표준가 `$2,947/월`)로 Pure-LLM 기본 구성 대비 `84.9%` 줄어듭니다. 지연이 더 중요하다면 상위 모델만 `gemini-helium`으로 바꾼 `hybrid_router_helium`(`$3,494/월`)으로 p50을 `6.0초`까지 낮출 수 있습니다.

전체 코드와 통합, 보안, 상태 머신, LangGraph 테스트 스위트, 통제 실험 러너(Dev 12문항 + 사전 동결 Holdout 12문항 힐클라이밍 포함), 그리고 코딩 에이전트용 안내서([`AGENTS.md`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part2-b2c/AGENTS.md))는 [`github.com/hajekim/blog-labs` (`guoglestore/part2-b2c/`)](https://github.com/hajekim/blog-labs/tree/main/guoglestore/part2-b2c)에 올려 두었습니다. 로컬 SQLite 모드에서 3분이면 클론해 바로 돌려볼 수 있으니, 각자 리테일 환경에 맞춰 변형해 보시기 바랍니다.

---

## 참고 자료

* [Google Cloud: Cloud Run 배포, 동시성 및 SSE 스트리밍 가이드](https://cloud.google.com/run/docs/triggering/https-request#streaming)
* [Google Cloud: Cloud Armor 웹 애플리케이션 방화벽(WAF) 및 속도 제한](https://cloud.google.com/armor/docs/rate-limiting-overview)
* [Google Cloud: AI Commerce Search (구 Vertex AI Search for Commerce)](https://cloud.google.com/solutions/retail-product-discovery)
* [Google Cloud: Vertex AI Vector Search 2.0 공식 문서](https://cloud.google.com/vertex-ai/docs/vector-search/overview)
* [구오글스토어 B2E 7편: 엔터프라이즈 AI 에이전트 참조 아키텍처](/guoglestore/part1-b2e/07-arch/)
* [구오글스토어 B2C Cloud Run 18항목 테스트 결과: `eval/results/cloudrun_smoke.json`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part2-b2c/eval/results/cloudrun_smoke.json)

---

B2C 파트 처음부터 보기: [1편: B2E에서 B2C로, 신뢰 경계 분리 →](/guoglestore/part2-b2c/01-projection/) | B2E 동반 파트: [구오글스토어 B2E 1편: 정형 데이터와 Agents Schema 설계 →](/guoglestore/part1-b2e/01-bigquery/)
