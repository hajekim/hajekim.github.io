---
title: '[구오글스토어 통합] B2E, B2C, 추천 모델을 하나로 잇는 3-Plane 통합 아키텍처'
pubDatetime: 2027-01-01T08:00:00+0900
description: 구오글스토어의 B2E 엔터프라이즈 에이전트, B2C 쇼핑 에이전트, 4-Stage 패션 추천 엔진(RecSys)을
  하나의 3-Plane 아키텍처로 통합할 때 필요한 4대 신뢰 경계, 크로스 플레인 계약, 장애 격리, PIPA 거버넌스, 13개 클라우드 서비스
  매핑과 월간 TCO를 정리합니다.
categories:
- data
tags:
- Retail AI
- B2E
- B2C
- RecSys
- AI Agent
- Reference Architecture
- Google Cloud
- Trust Boundary
- Terraform
permalink: /guoglestore/part4-unified/unified-architecture/
series: guoglestore
seriesOrder: 20
---

가상의 한국 리테일 기업 구오글스토어를 무대로 세 개 영역의 AI 시스템을 연재했습니다. 사내 재무, 운영 에이전트([구오글스토어 B2E 1-7편](https://haje.dev/guoglestore/part1-b2e/01-bigquery/)), 고객 대상 쇼핑 에이전트([구오글스토어 B2C 1-6편](https://haje.dev/guoglestore/part2-b2c/01-projection/)), 멀티스테이지 패션 AI 추천 엔진([구오글스토어 추천 1-6편](https://haje.dev/guoglestore/part3-recsys/01-data-multimodal/))에 이 3-Plane 통합 아키텍처까지 총 20편입니다.

세 시스템을 하나의 리테일 조직 안에서 함께 운영하면, 개별 파트에서는 따로 떼어 다루었던 **플레인 간 경계와 데이터 계약**이 전면에 드러납니다. 사내 원가와 공급사 정산 정보는 고객 쇼핑몰로 한 글자도 넘어가지 않아야 하고, 마진을 반영하는 추천 엔진은 내부 점수를 계산하되 응답 직전에는 마진 필드를 완전히 걷어내야 합니다. 운영팀이 리콜을 발동하면 B2C 결제 차단과 추천 후보 제거가 수 초 안에 동시에 일어나야 합니다.

<!--more-->

이 글에서는 경계 계약(`contracts/`)과 단일 매니페스트, 최소 권한 Terraform만 모은 통합 허브 레포([`blog-labs/guoglestore/part4-unified`](https://github.com/hajekim/blog-labs/tree/main/guoglestore/part4-unified))를 기준으로 세 시스템을 하나의 3-Plane 구조로 묶는 설계와 측정 수치를 정리합니다.

---

## 1. 단일 멀티에이전트 대신 3-Plane으로 나눈 이유

B2E 분석, B2C 쇼핑 상담, 상품 추천을 하나의 멀티에이전트 허브에 묶으면 운영 경계가 무너집니다. 세 워크로드는 **요구 지연 시간, 신뢰 경계, 과금 구조**가 서로 다릅니다.

| 구분 | Plane 1: B2E (`part1-b2e`) | Plane 2: B2C (`part2-b2c`) | Plane 3: RecSys (`part3-recsys`) |
| :--- | :--- | :--- | :--- |
| **주요 사용자** | 사내 재무, MD, CS 운영 담당자 | 외부 일반 쇼핑몰 고객 | 앱 홈 피드, 상품 상세(PDP), B2C 쇼핑 에이전트 |
| **목표 지연** | 수 초 (복합 SQL, 그래프 탐색, HITL) | 첫 피드백 `1초` 내외 (SSE 스트리밍) | 서버리스 하이브리드 `p95 35-65 ms` (Stage 1 `2.20 ms`) |
| **핵심 데이터** | BigQuery 원장/마트, 내부 OKF, Spanner Graph | 17개 공개 필드 프로젝션 Firestore, 고객 OKF | 4-Window 학습 DW, 멀티모달 벡터, Redis 핫 상태 |
| **AI / ML 조합** | `gemini-3.8-flash`, `4-neon`, `4-hydrogen` | `3.5-flash-lite` → `3.8-flash` 2단계 라우팅(경량→상위) | OpenCLIP, ALS, Two-Tower, LightGBM, LinUCB, 비동기 LLM |
| **실패 시 피해** | 내부 결산 오류, 무단 ERP 실행 | 원가/공급사 유출, BOLA, 가격 위변조 | 품절/리콜 상품 노출, 브랜드 쏠림, LLM 비용 폭증 |

세 영역을 물리적 런타임과 IAM 서비스 계정 단위로 분리하되, 데이터와 이벤트는 **명시적 계약과 CDC 이벤트 버스**로 연결하는 3-Plane 구조가 운영 안정성과 비용 균형을 맞추기 적절한 편입니다.

### 1.1 벤더 중립 3-Plane 통합 참조 아키텍처

![벤더 중립 3-Plane 리테일 AI 통합 참조 아키텍처](/assets/image/posts/gougle-retail-ai/01-vendor-neutral-unified-retail-ai-arch.svg)

왼쪽의 **공유 데이터, 신뢰 경계 및 이벤트 패브릭**이 세 플레인의 공통 기반입니다. 분석용 데이터 웨어하우스와 시맨틱 카탈로그, 내부/고객 분리형 OKF v0.3 지식 저장소, 그리고 **TB-2 프로젝션 게이트와 CDC 이벤트 버스**가 중앙 3개 플레인(B2E, B2C, RecSys)과 단방향 계약으로 맞물립니다.

---

## 2. Google Cloud 3-Plane 매핑과 4대 신뢰 경계

벤더 중립 블루프린트를 Google Cloud 환경으로 구현하면 **13개 서비스, 5개 최소 권한 IAM 서비스 계정, 4개 하드 신뢰 경계**로 매핑됩니다.

![Google Cloud 3-Plane 리테일 AI 통합 참조 아키텍처](/assets/image/posts/gougle-retail-ai/02-google-cloud-unified-retail-ai-arch.svg)

### 2.1 네 가지 하드 신뢰 경계 (`TB-1` - `TB-4`)

프롬프트 지시문은 공격이나 모델 오판 앞에서 언제든 무너질 수 있으므로, 네 경계는 모두 애플리케이션 코드와 클라우드 IAM 수준에서 강제합니다.

| 경계 | 구간 | 차단 대상 리스크 | 코드 및 IAM 강제 수단 |
| :---: | :--- | :--- | :--- |
| **TB-1** | B2E 재무 vs 운영 제안 vs 실행기 | LoB 간 월권 조회, 프롬프트 인젝션 기반 무단 ERP 쓰기 | `guoglestore-finance-sa`, `guoglestore-ops-sa`, 비-LLM `guoglestore-ops-exec-sa` 3분리 + Spanner 컬럼 단위 FGAC + RS256/IAP Maker-Checker SoD |
| **TB-2** | B2E 원장 → B2C 카탈로그 | `cost_krw`, `supplier_id`, `wholesale_margin_pct`, 정산 보류 메모의 B2C 유출 | 17개 필드 `PUBLIC_PRODUCT_ALLOWLIST` + 재귀 텍스트 스캔 fail-fast `TrustBoundaryViolationError` (`contracts/schemas.py`) |
| **TB-3** | RecSys 엔진 → B2C 에이전트/UI | 마진 기반 최적화에 쓰인 `margin_rate`, `cost_krw` 노출 및 리콜/품절 SKU 추천 | 사설 IAM 경계 내부에서만 마진 점수 계산 + 응답 직전 `sanitize_recsys_slate()` 필드 제거 및 `is_recalled`/`!in_stock` 차단 |
| **TB-4** | B2C 고객 엣지 → 커머스 백엔드 | 타인 주문 조회(BOLA), 가격/쿠폰 위변조, 악성 리뷰 인젝션, 가짜 PG 웹훅 | 서버 측 `customer_id` 주입, 고객 스코프 `idempotency_key`, SHA-256 `cart_hash`, HMAC-SHA256 PG 검증, `<untrusted_customer_review>` 태그 격리 |

### 2.2 5개 최소 권한 IAM 서비스 계정 분리

통합 Terraform 블루프린트([`infra/terraform/main.tf`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part4-unified/infra/terraform/main.tf))는 5개 서비스 계정(Plane 1은 레거시 접두사 `guoglestore-*` 유지), 데이터셋, 격리 버킷, 시크릿 단위 IAM, 순서 보장 Pub/Sub 구독을 생성해 크로스 플레인 권한을 원천 배제합니다. 각 앱의 Cloud Run 배포, Spanner FGAC DDL, Memorystore, Vector Search 리소스는 독립 배포 주기를 유지하기 위해 개별 플레인 레포가 소유합니다.

- `guoglestore-finance-sa`: BigQuery `guoglestore_mart`/`AGENTS` 데이터 뷰어 + `jobUser` + Vertex AI + B2E OKF 버킷 읽기 전용 (Spanner, Firestore, ERP 접근 불가).
- `guoglestore-ops-sa`: B2E OKF 읽기 전용 + Vertex AI + Spanner FGAC `guoglestore_ops_proposer` (그래프 조회 및 `ActionProposals` 제한적 INSERT).
- `guoglestore-ops-exec-sa`: LLM 호출 권한이 없는 전용 실행기로, Spanner FGAC `guoglestore_ops_executor` 상태/리스 갱신, `catalog_cdc` 토픽 발행, Direct VPC Egress를 통한 사내 `https://` ERP 호출 전담.
- `gougleshop-b2c-sa`: `gougle-shop` DB로 조건부 제한된 Firestore `datastore.user`, 개별 시크릿(`gougleshop-session-secret`, `gougleshop-pg-webhook-secret`) 단위 `secretAccessor`, B2C 고객용 OKF 버킷, `catalog_cdc` 구독, Vertex AI 권한, 사설 RecSys Cloud Run 호출용 `roles/run.invoker`(플레인 레포 소유) 보유 (BigQuery, Spanner, B2E 버킷 및 B2E 시크릿 접근 불가).
- `gouglestyle-recsys-sa`: RecSys 아티팩트 버킷, `catalog_cdc` 구독, `recsys_telemetry` 발행, Vertex AI 권한 보유 (Spanner, B2C 결제/주문 쓰기 불가).

---

## 3. 세 플레인을 잇는 3가지 크로스 플레인 계약과 CDC 정합성

세 시스템이 실제로 하나의 리테일 플랫폼처럼 동작하려면 플레인 사이를 오가는 데이터 구조와 이벤트 순서가 코드 수준에서 검증되어야 합니다. 통합 허브 레포의 [`contracts/schemas.py`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part4-unified/contracts/schemas.py)는 세 가지 계약을 실행 가능한 Python 검증기로 정의합니다.

### 3.1 흐름 A: B2E 원장 → B2C 공개 카탈로그 프로젝션 (`TB-2`)

B2E 원장 테이블에서 B2C Firestore로 상품이 동기화될 때 블랙리스트가 아닌 **17개 화이트리스트**만 통과시킵니다. 문자열 필드뿐 아니라 `tags` 리스트(`["SUP-OEM-01", "매입 원가"]`)나 중첩 딕셔너리 안에 내부 토큰이 섞여 들어가도 재귀 검사(`_contains_b2e_leak`)가 동기화 단계에서 즉시 차단합니다.

```python
# contracts/schemas.py: TB-2 B2E -> B2C 17-field allowlist & recursive fail-fast leak guard
def _contains_b2e_leak(value: Any) -> bool:
    if isinstance(value, str):
        return bool(B2E_LEAK_TEXT_PATTERN.search(value))
    if isinstance(value, (list, tuple, set)):
        return any(_contains_b2e_leak(item) for item in value)
    if isinstance(value, dict):
        return any(_contains_b2e_leak(k) or _contains_b2e_leak(v) for k, v in value.items())
    return False


def project_b2e_to_b2c(ledger_row: dict[str, Any]) -> dict[str, Any]:
    missing = [k for k in ("sku_id", "product_name", "list_price_krw") if k not in ledger_row]
    if missing:
        raise TrustBoundaryViolationError(f"Missing required public catalog fields: {missing}")

    projected = {k: v for k, v in ledger_row.items() if k in PUBLIC_PRODUCT_ALLOWLIST}
    leaked_keys = set(projected.keys()) & B2E_CONFIDENTIAL_FIELDS
    if leaked_keys:
        raise TrustBoundaryViolationError(f"Confidential keys survived projection: {sorted(leaked_keys)}")

    for key, value in projected.items():
        if _contains_b2e_leak(value):
            raise TrustBoundaryViolationError(
                f"Confidential B2E token detected in public field '{key}' for sku_id={projected['sku_id']}"
            )
    return projected
```

### 3.2 흐름 B: B2C 쇼핑 에이전트 ↔ 패션 추천 엔진 (`TB-3`)

B2C(`part2-b2c`)의 쇼핑 에이전트가 고객의 최근 클릭 상품(`session_item_ids`)과 현재 월(`month`)을 담아 RecSys(`part3-recsys`)의 사설 `POST /api/recommend` 엔드포인트를 IAM 인증으로 호출합니다.

RecSys의 Stage 3 슬레이트 최적화기는 수익성을 높이기 위해 내부적으로 `margin_rate`를 사용하지만, 응답이 B2C 플레인으로 넘어가기 직전 `sanitize_recsys_slate()`가 TB-2와 동일한 **화이트리스트(`PUBLIC_RECSYS_ITEM_ALLOWLIST`)** 기반 투영으로 공개 허용 필드만 남기고 `margin_rate`, `margin_pct`, `net_margin_krw`, `cost_krw`, `supplier_id` 등 내부 필드를 원천 차단합니다. 동시에 리콜, 재고 필드가 누락되면 차단하는 **Fail-Closed** 검증(`is_recalled` 기본 `True`, `in_stock` 기본 `False`)과 중첩 텍스트 내 B2E 토큰 검사를 적용하므로 쇼핑 에이전트 LLM 컨텍스트에는 원가나 마진 정보가 들어가지 않습니다.

```python
# contracts/schemas.py: TB-3 RecSys -> B2C allowlist projection + fail-closed recall/stockout guard
PUBLIC_RECSYS_ITEM_ALLOWLIST = frozenset({
    "rank", "item_id", "title", "brand", "category", "garment_season",
    "list_price_krw", "image_url", "reason", "propensity", "is_cold_start",
})

def sanitize_recsys_slate(raw_candidates: list[dict[str, Any]], *, top_k: int = 10) -> list[dict[str, Any]]:
    public_slate: list[dict[str, Any]] = []
    for item in raw_candidates:
        # Fail-Closed: 리콜/재고 필드가 누락되거나 비정상이면 차단
        if item.get("is_recalled", True) or not item.get("in_stock", False):
            continue
        cleaned = {k: v for k, v in item.items() if k in PUBLIC_RECSYS_ITEM_ALLOWLIST}
        for key, value in cleaned.items():
            if _contains_b2e_leak(value):
                raise TrustBoundaryViolationError(f"Confidential B2E token leaked in RecSys field '{key}'")
        public_slate.append(cleaned)
        if len(public_slate) >= top_k:
            break
    return public_slate
```

### 3.3 흐름 C: B2E 리콜/품절 CDC 순서 보장, 멱등성과 1-5초 Split-Brain 방어

운영팀이 Spanner Property Graph로 불량 부품 영향 범위를 파악해 리콜을 승인하면 `RecallSyncEvent`가 Pub/Sub(`gougle-catalog-cdc`)으로 발행됩니다. 분산 메시징 환경에서는 단순 발행만으로 충분하지 않으며 세 가지 경합 조건을 함께 막아야 합니다.

```python
# contracts/schemas.py: Per-SKU monotonic CDC event contract
@dataclass(frozen=True)
class RecallSyncEvent:
    event_id: str
    sku_id: str
    event_type: str          # RECALL_ACTIVATED | STOCKOUT_UPDATED | RESTOCKED
    is_recalled: bool
    in_stock: bool
    event_version: int       # monotonic per sku_id (>= 1)
    occurred_at_ms: int
    recall_notice_ref: str | None = None

    @property
    def ordering_key(self) -> str:
        return self.sku_id
```

1. **순서 역전 및 중복 전달 방지**: Pub/Sub 구독에 `enable_message_ordering = true`와 `ordering_key = sku_id`를 지정하고, 소비자는 `incoming.event_version > stored.event_version` 조건부 쓰기로 지연 도착한 과거 `RESTOCKED` 이벤트가 최신 `RECALL_ACTIVATED`를 덮어쓰지 못하게 막습니다. 단일 `sku_id`의 Head-of-Line Blocking을 막기 위해 5회 실패 메시지는 Dead-Letter Topic(`gougle-catalog-cdc-dlq`)으로 격리한 뒤 주기적 스냅샷 재조정으로 복구합니다.
2. **1-5초 Split-Brain 이중 방어**: 한국 리테일 타임세일이나 라이브커머스 급증 구간에서 RecSys Redis 마스크 갱신이 1-5초 지연되어 품절/리콜 SKU가 추천 응답에 섞일 수 있습니다. B2C는 RecSys가 반환한 `item_id`를 Firestore `products` 문서로 하이드레이션해 1차 필터링하고, 최종 주문 예약 트랜잭션에서 `is_recalled`와 재고를 원자적으로 재확인해 리콜 결제를 `0%`로 차단합니다.
3. **텔레메트리 환류**: B2C 주문, 클릭 로그와 RecSys의 OPE propensity 로그가 `gougle-recsys-telemetry` 토픽을 거쳐 BigQuery로 적재되며, B2E 재무 마트와 T+1 추천 모델 재학습으로 이어집니다.

---

## 4. 13개 클라우드 서비스 매핑과 플레인별 측정 성능, 비용 요약

### 4.1 13개 서비스 매핑 (Google Cloud ↔ 벤더 중립 ↔ 로컬 `$0` 대체)

| # | 영역 | Google Cloud 서비스 | 플레인 | 벤더 중립 대안 | 로컬 무과금(`$0`) 대체 |
| :-: | :--- | :--- | :--- | :--- | :--- |
| 1 | 분석 DW 및 시맨틱 카탈로그 | **BigQuery** (+ dbt `AGENTS`) | B2E, RecSys | Snowflake / ClickHouse + dbt | `dbt-duckdb` + 로컬 Parquet/JSONL |
| 2 | 오브젝트 및 지식 저장소 | **Cloud Storage** (3-버킷 분리) | B2E, B2C, RecSys | S3 / MinIO | 로컬 `okf_bundle/`, `okf_customer_bundle/`, `data/` |
| 3 | B2C 문서 및 벡터 DB | **Cloud Firestore Native** (4x `768d`) | B2C | MongoDB Atlas / pgvector | SQLite + 인메모리 코사인 RRF |
| 4 | 공급망 그래프 및 CQRS OLTP | **Cloud Spanner Enterprise** | B2E | Neo4j + CockroachDB | `networkx` + 스레드 안전 SQLite |
| 5 | 대규모 ANN 인덱스 | **Vertex AI Vector Search 2.0** | RecSys | Milvus / Qdrant / OpenSearch | NumPy/FAISS 인메모리 (`12K` SKU `24.6 MB`) |
| 6 | 서브-2ms 핫 상태 | **Memorystore for Redis** | RecSys, B2C | Self-managed Redis / Valkey | 인프로세스 LinUCB `A`/`b` 및 세션 딕셔너리 |
| 7 | 크로스 플레인 이벤트 버스 | **Pub/Sub** (+ Ordering & DLQ) | B2E, B2C, RecSys | Apache Kafka / Redpanda | 로컬 `RecallSyncEvent` 픽스처 |
| 8 | LLM 및 멀티모달 임베딩 | **Vertex AI** (Gemini + Embeddings) | B2E, B2C, RecSys | Managed LLM API + OpenCLIP | 결정론 Mock LLM + 로컬 OpenCLIP ViT-B-32 |
| 9 | 서버리스 API 런타임 | **Cloud Run** | B2E, B2C, RecSys | Knative / AWS Fargate / K8s | 로컬 `uvicorn` (`:8080`, `:8081`, `:8082`) |
| 10 | 매니지드 에이전트 런타임 | **Vertex AI Agent Engine** | B2E | Self-hosted A2A 런타임 | 로컬 A2A ASGI 서버 |
| 11 | 전사 에이전트 프런트 도어 | **Gemini Enterprise** | B2E | 사내 Slack/Teams + A2A 라우터 | 로컬 A2A JSON-RPC 클라이언트 |
| 12 | 시크릿 관리 | **Secret Manager** (시크릿 단위 IAM) | B2E, B2C, RecSys | HashiCorp Vault / AWS SM | 로컬 `.env` (커밋 금지) |
| 13 | 신원, 접근 제어 및 엣지 WAF | **Cloud IAM & Cloud Armor** | B2E, B2C, RecSys | OIDC IdP + Envoy/Cloudflare WAF | 로컬 RS256/HS256 JWT + `429`/`413` 미들웨어 |

### 4.2 플레인별 측정 성능 및 유닛 이코노믹스

세 파트에서 실제로 실행해 JSON 결과로 남긴 핵심 지연과 비용 수치입니다.

| 플레인 | 대표 워크로드 | 측정 지연 및 품질 | 측정 비용 및 유닛 이코노믹스 | 근거 레포 |
| :--- | :--- | :--- | :--- | :--- |
| **B2E** | 재무 분석 `v3` + 운영 HITL | 재무 Dev `100% (5/5)`, 스캔 바이트 `-83%`, 운영 무단 쓰기 `0.0%` | 72회 실제 LLM 평가 `$7.72`, 운영 18문항 `$0.444` | [`part1-b2e`](https://github.com/hajekim/blog-labs/tree/main/guoglestore/part1-b2e) |
| **B2C** | 2단계 라우팅 SSE 쇼핑 에이전트 `v2` | 서울 Cloud Run 첫 응답(TTFB) `0.81-1.27초`(탐색/비교), `2.00-2.86초`(리콜/보안), Dev `12/12`, Holdout `10/12 (83.3%)`, 18항목 `18/18 PASS` | Dev `$5.12/1K`턴, Holdout `$6.70/1K`턴(`-55.2%`), 유휴 `$0` | [`part2-b2c`](https://github.com/hajekim/blog-labs/tree/main/guoglestore/part2-b2c) |
| **RecSys** | 4-Stage 패션 추천 (월 1M req) | Stage 1 `p95 2.20 ms`, 서버리스 하이브리드 `p95 35-65 ms`, NDCG@10 `0.3270`, Test ECE `0.0088` (`1.71배` 개선), 계절 `+0.276` | 서버리스 하이브리드 `$92/월` (`$0` 유휴) vs Pure-LLM `$1,150/월` (`-92%`) | [`part3-recsys`](https://github.com/hajekim/blog-labs/tree/main/guoglestore/part3-recsys) |

*(참고: B2E 재무 `v3`의 `-83%` 바이트 절감과 `$7.72`는 `part1-b2e` 랩의 `gemini-3.8-flash` 실제 LLM 평가 기준이며, B2E 4편과 7편의 `gemini-4-hydrogen` 동결 재측정에서는 `-69%` 바이트 절감, 72회 실행 `$6.71`, Holdout `100%`를 기록했습니다. B2C의 전체 턴 완료 시간은 `2.30-11.15초`입니다.)*

---

## 5. 운영 복원력, 신원 연합, PIPA 거버넌스와 분산 추적

세 플레인을 실서비스에 연결하면 개별 플레인 테스트에서는 나타나지 않는 운영 경계 문제가 생깁니다.

### 5.1 크로스 플레인 Circuit Breaker 및 폴백 매트릭스

한 플레인의 지연이나 장애가 다른 플레인으로 전파되지 않도록 모든 동기 경계에 타임아웃과 fail-open/fail-closed 규칙을 분리 적용합니다.

| 장애 시나리오 | 영향 구간 | 차단 및 폴백 정책 | 사용자 및 시스템 영향 |
| :--- | :--- | :--- | :--- |
| **RecSys `/api/recommend` 타임아웃 (`> 150 ms`) 또는 5xx** | B2C → RecSys | **Fail-Open**: 3회 연속 실패 시 30초 서킷 오픈, B2C 자체 Firestore Hybrid RRF + 인기 상품 폴백 | B2C SSE 첫 피드백 `1초`대 유지, 쇼핑 대화 중단 없음 |
| **타임세일/라이브커머스 10-30배 급증으로 Pub/Sub CDC 지연 (`> 30초`)** | B2E → B2C / RecSys | **이중 방어**: RecSys 추천 후 B2C Firestore 하이드레이션 + 결제 예약 트랜잭션 원자적 재고/리콜 검증 | 추천 피드 일부 품절 노출은 있어도 초과 판매 및 리콜 결제 `0%` |
| **Memorystore Redis 일시 장애** | RecSys Stage 3 | **Graceful Degradation**: LinUCB 보너스 `0` 고정, LightGBM 보정 CTR + 슬레이트 다양성 규칙만 실행 | 탐색 보너스만 일시 중단, 추천 응답 `< 50 ms` 유지 |
| **Vertex AI `429` 쿼터 초과** | B2C / RecSys Stage 4 | B2C는 백오프 재시도 후 결정론 안내 반환, RecSys 비동기 LLM 사유 생성은 큐 재시도(피드 미차단) | 홈 피드 TTFB 영향 `0 ms` |
| **B2E ERP 웹훅 `ReadTimeout` / 5xx** | B2E Ops Executor | **Fail-Closed**: 60초 실행 리스 유지 + `POST /actions/{id}/reconcile` 수동 대사 전까지 자동 재실행 금지 | 중복 쿠폰 발급 및 이중 정산 보류 차단 |

### 5.2 신원 연합과 게스트 → 회원 단방향 병합

- **B2E**: Google Workspace SSO + Cloud IAP(ES256 JWKS) + RS256 승인자 JWT로 제안자와 승인자를 분리합니다.
- **B2C ↔ RecSys 게스트 탐색**: 외부 고객은 Identity Platform(카카오, 네이버, Apple OAuth) 로그인 전까지 서버가 발급한 불투명 게스트 ID(`GUEST-*`)로 탐색합니다.
- **로그인 전환 단방향 병합**: 로그인 시 Redis에 쌓인 비로그인 최근 클릭 벡터(`session_item_ids`)만 신규 회원 프로필로 단방향 병합하고, 게스트 토큰에는 기존 회원의 `FirestoreCheckpointSaver` 대화 이력을 노출하지 않아 세션 고정과 BOLA를 차단합니다.

### 5.3 한국 개인정보보호법(PIPA)과 텔레메트리 가명화, 국외이전, 파기 경계

**가명화 및 추가정보 분리보관 (PIPA 제28조의4)**

- B2C 주문과 클릭 로그를 BigQuery로 환류할 때는 Pub/Sub 적재 경계에서 원시 회원 ID와 이름, 전화번호, 주소를 제거하고 사용자별 솔트(또는 별도 KMS 키 기반 Crypto-Shredding)로 가명화한 `user_pseudo_id`만 저장합니다.
- 재식별에 쓰이는 매핑 테이블과 솔트는 분석 DW와 물리적으로 분리된 저장소 및 별도 IAM 권한으로 통제하며, 회원 탈퇴 시 Firestore 체크포인트, Redis 세션 벡터, 매핑 솔트를 즉시 파기합니다(법정 보관 의무인 전자상거래법 계약, 대금결제 기록 5년 원장과 분리).

**리전 고정 및 자동화된 결정 대응 (PIPA 제28조의8, 제37조의2)**

- **국외이전 통제(제28조의8)**: 아래 6절의 배포 테스트는 테스트용 합성 데이터로 B2E Spanner를 `us-central1`에 띄웠으나, 실제 한국 고객 PII를 다루는 프로덕션에서는 B2E, B2C, RecSys 전체를 서울 리전(`asia-northeast3`)에 고정하거나 국외이전 고지 및 동의를 선행해야 합니다.
- **자동화된 결정 대응(제37조의2)**: 채팅 원문 로그는 마스킹 없이 분석 DW에 적재하지 않으며, 개인화 추천과 AI 에이전트 결정에 대해 고객이 거부하거나 설명을 요구할 수 있도록 비개인화 인기순 폴백 옵션과 추천 사유 로깅을 제공합니다.

### 5.4 분산 추적(`traceparent`)과 크로스 플레인 SLO

W3C `traceparent` 및 Google Cloud `X-Cloud-Trace-Context` 헤더를 `Cloud Armor → B2C Cloud Run → RecSys Cloud Run → Memorystore/Firestore`까지 전파하고, B2E 리콜 승인 시에는 `Spanner ActionProposals.proposal_id`를 `RecallSyncEvent.event_id`에 연결해 Cloud Logging에서 단일 트레이스로 추적합니다. 핵심 크로스 플레인 SLO 기준은 리콜 전파 `p99 < 5초`, B2C → RecSys 사설 RPC `p95 < 80 ms`, 리콜 상품 결제 완료 `0%`입니다.

---

## 6. Google Cloud 3-Plane 클라우드 배포 및 동작 확인

세 플레인 전체와 Cloud Spanner Enterprise, Memorystore for Redis를 실제 Google Cloud 프로젝트에 동시 배포하고 IAM 인증 기반으로 API 호출까지 확인했습니다. 모든 Cloud Run 서비스는 `--no-allow-unauthenticated`를 적용해 비인증 외부 접근을 차단했습니다.

### 6.1 Cloud Run 3-Plane 통합 서비스 현황

서울(`asia-northeast3`)의 `gougle-shop`(B2C), `gougle-style`(RecSys)과 `us-central1`의 `guoglestore-finance-a2a`, `guoglestore-ops-a2a`(B2E)가 모두 정상 가동 상태(`Require authentication`)로 올라와 있습니다.

![Google Cloud Run 3-Plane 배포된 서비스 현황](/assets/image/posts/gougle-retail-ai/03-live-cloudrun-3planes.png)

### 6.2 Plane 1 (B2E): Cloud Spanner Enterprise Property Graph & ISO GQL

`us-central1`에 Cloud Spanner Enterprise(`guoglestore-graph`, `100 PU`)와 `guoglestore` 데이터베이스를 생성해 9개 테이블(`Suppliers` 12건, `Orders` 901건, `OrderItems` 1,385건, `ReturnsClaims` 109건 등)과 Property Graph DDL을 적재했습니다. 실제 ISO GQL Blast Radius 쿼리로 불량 부품(`COMP-BATT-L9`)과 연결된 형제 SKU(`SKU-LIV-001`, `SKU-LIV-002`) 및 영향 VIP 고객 12명(12건)을 즉시 추적했고, `guoglestore-finance-a2a`와 `guoglestore-ops-a2a` A2A Agent Card 응답도 함께 확인했습니다.

![Cloud Spanner Enterprise guoglestore-graph 인스턴스 및 guoglestore DB](/assets/image/posts/gougle-retail-ai/04-live-spanner-enterprise.png)

### 6.3 Plane 3 (RecSys): 서울 Memorystore Redis + Cloud Run 3-Stage 코어 API (Stage 1-3)

서울(`asia-northeast3`)에 Memorystore for Redis(`gouglestyle-bandit-redis`, Basic `1 GB`, Redis `7.2`)를 구성하고, `gougle-style` Cloud Run을 Direct VPC Egress(`--vpc-egress=private-ranges-only`)로 연결했습니다. `/health` 응답에서 `redis_live: true`를 확인했고, `POST /api/feedback` 호출 시 인프로세스 LinUCB 보너스 갱신(`0.54603 → 0.29466`)과 Direct VPC Egress를 통한 Redis `b` 벡터, 업데이트 카운터 쓰기(`gouglestyle:bandit:b`, `redis_persisted: true`)가 정상 동작했습니다. 테스트 비용 절감을 위해 Basic 단일 노드와 `AUTH`/`In-transit Encryption`/`CMEK` 비활성화 개발 티어로 띄웠으며, 멀티 레플리카 프로덕션에서는 Standard HA, AUTH, TLS, 전용 VPC 구성에 더해 공분산 행렬 `A`와 `b` 벡터를 모두 영속화하고 재적재합니다.

![서울 Memorystore for Redis gouglestyle-bandit-redis 인스턴스 구성](/assets/image/posts/gougle-retail-ai/05-live-memorystore-redis.png)

IAM 프록시(`gcloud run services proxy`, `127.0.0.1:8082` → 서울 Cloud Run)로 `POST /api/recommend`를 호출했습니다(`CUST-0001`, 11월 서울 기온 `7.2°C`, 최근 클릭 2건 `session_item_ids`). 웜 상태에서 Stage 1(`2.66 ms`), Stage 2(`2.14 ms`), Stage 3(`1.39 ms`) 합계 `6.19 ms`로 Top-5 슬레이트를 반환했습니다. 응답 헤더에는 `server: Google Frontend`와 `x-cloud-trace-context`가 포함되며, TB-3 계약대로 반환 항목(`items[0]` 포함)에서 `margin_rate`와 `cost_krw`가 제거되고 `tb3_margin_stripped: true`가 기록됩니다.

배포 컨테이너 [`style_api/server.py`](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part3-recsys/style_api/server.py)는 Cloud Run 콜드스타트와 배포 비용을 줄이기 위해 240개 합성 SKU, 80명 사용자, 64차원 결정론 임베딩 픽스처와 `ranker=None` 시그모이드 폴백, Stage 4 LLM 분리 구성으로 서빙했습니다. 전체 12,000 SKU + OpenCLIP 512d + 보정 LightGBM 프로덕션 기준 지연은 4.2절의 `p95 35-65 ms`입니다.

![서울 Cloud Run gougle-style /api/recommend 200 응답 및 6.19 ms 지연](/assets/image/posts/gougle-retail-ai/06-live-gouglestyle-api.png)

### 6.4 Plane 2 (B2C): 서울 Cloud Run + Firestore Native 쇼핑 에이전트 UI

서울 Cloud Run(`gougle-shop`, 리비전 `gougle-shop-00013-z78`)과 서울 Firestore Native(`gougle-shop` DB)에서 동작하는 B2C 쇼핑몰 UI입니다. `/api/health`에서 `langgraph`, `hybrid_rrf`, `sse_realtime`, `firestore_checkpoint` 상태를 확인했고, IAM 프록시를 통해 실시간 카탈로그, O4O 매장 선택, AI 쇼핑 어시스턴트 인터페이스가 정상 렌더링되었습니다.

![서울 Cloud Run gougle-shop B2C 쇼핑 에이전트 UI](/assets/image/posts/gougle-retail-ai/07-live-gougleshop-ui.png)

---

## 7. 단계별 도입 로드맵, 월간 TCO와 통합 허브 레포 실행

세 플레인을 첫날부터 한꺼번에 띄울 필요는 없습니다. 통합 허브 레포의 [`infra/terraform/`](https://github.com/hajekim/blog-labs/tree/main/guoglestore/part4-unified/infra/terraform)은 플래그(`enable_b2e_finance`, `enable_b2e_ops_spanner`, `enable_b2c_shop`, `enable_recsys`)로 4단계 점진 도입을 지원합니다. 아래 월간 비용은 **중견 한국 리테일 파일럿 기준(월 B2C 상담 10만 턴, RecSys 100만 요청, B2E 일일 분석)** 추정치이며 환율은 `1,400원/USD` 기준입니다.

| 단계 | 활성화 범위 및 인프라 구성 | 월간 고정(유휴) 하한 | 예상 월간 총 TCO | 비고 |
| :--- | :--- | :---: | :---: | :--- |
| **Tier 0: 로컬 테스트** | 통합 계약 + 3개 레포 로컬 테스트 (`DuckDB`, `SQLite`, `OpenCLIP`) | `$0` | `$0` (`0원`) | 로컬 테스트 **97건** (B2E 63 + B2C 21 + RecSys 4 + 통합 계약 9) |
| **Tier 1: 서버리스 B2C + RecSys** | `enable_b2c_shop`, `enable_recsys` (Cloud Run `min-instances=0`, Firestore, Serverless Hybrid RecSys) | `$0` | `$604-$762` (`85-107만원`) | B2C 10만 턴 `$512-$670` + RecSys `$92/월` |
| **Tier 2: + B2E 재무 & 상시 웜** | Tier 1 + `enable_b2e_finance` + Cloud Run `min-instances=1` + Memorystore Redis 기본형 | `$70-$115` | `$720-$950` (`101-133만원`) | 콜드스타트 제거 + Redis 핫 상태 + BigQuery 스캔 |
| **Tier 3: 전사 3-Plane 엔터프라이즈** | 4개 플래그 전체 + Cloud Spanner Enterprise 100 PU (서울) + Vector Search 2.0 | `$170-$245` | `$950-$1,350` (`133-189만원`) | Spanner 100 PU (`~$100-$130/월`, 컴퓨트 `~$89.8` + 스토리지, 백업 포함) + 공급망 그래프 및 HITL 포함. 인프라 및 토큰 기준(Gemini Enterprise 사용자당 시트 라이선스 별도) |

로컬 환경에서는 `hajekim/blog-labs`를 클론해 4개 디렉터리(`guoglestore/part1-b2e`, `part2-b2c`, `part3-recsys`, `part4-unified`)의 경계 계약과 오프라인 테스트를 바로 실행할 수 있습니다.

```bash
git clone https://github.com/hajekim/blog-labs.git
cd blog-labs/guoglestore/part4-unified

# 1. 통합 매니페스트 및 TB-2/TB-3/리콜 경계 계약 검증 (형제 랩 정합 포함)
uv run python -m contracts.verify_platform --check-siblings
uv run pytest -v

# 2. 3개 동반 랩(part1-b2e, part2-b2c, part3-recsys) 상태 확인
uv run python -m scripts.bootstrap_workspace status
```

---

## 8. 20편 전체 시리즈 읽기 지도

### Plane 1: 구오글스토어 B2E (7편, [`blog-labs/guoglestore/part1-b2e`](https://github.com/hajekim/blog-labs/tree/main/guoglestore/part1-b2e))
1. [[구오글스토어 B2E 1/7] 정형 데이터와 Agents Schema 설계](https://haje.dev/guoglestore/part1-b2e/01-bigquery/)
2. [[구오글스토어 B2E 2/7] 비정형 지식과 OKF v0.3 거버넌스](https://haje.dev/guoglestore/part1-b2e/02-okf/)
3. [[구오글스토어 B2E 3/7] LangGraph 기반 분석 에이전트 구현](https://haje.dev/guoglestore/part1-b2e/03-agent/)
4. [[구오글스토어 B2E 4/7] Holdout 격리 평가와 프롬프트 힐클라이밍](https://haje.dev/guoglestore/part1-b2e/04-eval/)
5. [[구오글스토어 B2E 5/7] Cloud Run 배포와 Gemini Enterprise A2A 연동](https://haje.dev/guoglestore/part1-b2e/05-a2a/)
6. [[구오글스토어 B2E 6/7] Spanner Graph 추적과 CQRS HITL 실행](https://haje.dev/guoglestore/part1-b2e/06-graph/)
7. [[구오글스토어 B2E 7/7] 엔터프라이즈 AI 에이전트 참조 아키텍처](https://haje.dev/guoglestore/part1-b2e/07-arch/)

### Plane 2: 구오글스토어 B2C (6편, [`blog-labs/guoglestore/part2-b2c`](https://github.com/hajekim/blog-labs/tree/main/guoglestore/part2-b2c))
1. [[구오글스토어 B2C 1/6] B2E에서 B2C로, 신뢰 경계 분리](https://haje.dev/guoglestore/part2-b2c/01-projection/)
2. [[구오글스토어 B2C 2/6] 한국어 하이브리드 RRF 검색과 비교 UX](https://haje.dev/guoglestore/part2-b2c/02-search/)
3. [[구오글스토어 B2C 3/6] Zero-Trust 정산과 PG 비동기 상태 머신](https://haje.dev/guoglestore/part2-b2c/03-transactions/)
4. [[구오글스토어 B2C 4/6] 실시간 SSE 스트리밍과 멀티턴 체크포인터](https://haje.dev/guoglestore/part2-b2c/04-streaming/)
5. [[구오글스토어 B2C 5/6] 4중 보안 검증, 힐클라이밍과 유닛 이코노믹스](https://haje.dev/guoglestore/part2-b2c/05-redteam-perf/)
6. [[구오글스토어 B2C 6/6] 서버리스 배포와 B2E+B2C 통합 참조 아키텍처](https://haje.dev/guoglestore/part2-b2c/06-architecture/)

### Plane 3: 구오글스토어 추천 (RecSys 6편, [`blog-labs/guoglestore/part3-recsys`](https://github.com/hajekim/blog-labs/tree/main/guoglestore/part3-recsys))
1. [[구오글스토어 추천 1/6] 패션 추천 데이터셋과 멀티모달 임베딩](https://haje.dev/guoglestore/part3-recsys/01-data-multimodal/)
2. [[구오글스토어 추천 2/6] 4-Channel 후보 추출과 Cold-Start 복원](https://haje.dev/guoglestore/part3-recsys/02-retrieval/)
3. [[구오글스토어 추천 3/6] 컨텍스트 랭킹(LightGBM)과 확률 보정](https://haje.dev/guoglestore/part3-recsys/03-ranking/)
4. [[구오글스토어 추천 4/6] 추천에서 LLM의 역할과 지연, 비용 한계](https://haje.dev/guoglestore/part3-recsys/04-llm-role/)
5. [[구오글스토어 추천 5/6] Decision Model 최적화, OPE와 A/B 가드레일](https://haje.dev/guoglestore/part3-recsys/05-decision-model/)
6. [[구오글스토어 추천 6/6] 실시간 서빙 계약, 참조 아키텍처와 TCO](https://haje.dev/guoglestore/part3-recsys/06-architecture/)

### Part 4: 3-Plane 통합 아키텍처 ([`blog-labs/guoglestore/part4-unified`](https://github.com/hajekim/blog-labs/tree/main/guoglestore/part4-unified))
- [[구오글스토어 통합] B2E, B2C, 추천 모델을 하나로 잇는 3-Plane 통합 아키텍처](https://haje.dev/guoglestore/part4-unified/unified-architecture/) (현재 글)

---

### 참고 자료
- **통합 허브 랩 (아키텍처, 경계 계약, Terraform)**: [github.com/hajekim/blog-labs (`guoglestore/part4-unified/`)](https://github.com/hajekim/blog-labs/tree/main/guoglestore/part4-unified)
- **신뢰 경계 및 IAM 매트릭스**: [trust-boundaries-and-iam.md](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part4-unified/docs/architecture/trust-boundaries-and-iam.md)
- **크로스 플레인 연동 계약**: [cross-plane-integration.md](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part4-unified/docs/architecture/cross-plane-integration.md)
- **13개 서비스 매핑 및 TCO**: [service-mapping-and-tco.md](https://github.com/hajekim/blog-labs/blob/main/guoglestore/part4-unified/docs/architecture/service-mapping-and-tco.md)
- **RecSys 원천 패션 데이터셋**: [Hugging Face `McAuley-Lab/Amazon-Reviews-2023` (`Clothing_Shoes_and_Jewelry`)](https://huggingface.co/datasets/McAuley-Lab/Amazon-Reviews-2023)
