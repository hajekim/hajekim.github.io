---
title: '[구오글스타일 RecSys 6/7] 실시간 서빙 계약, 참조 아키텍처와 TCO'
pubDatetime: 2026-12-31T08:10:00+0900
description: 구오글스타일 4-Stage 패션 AI 추천 파이프라인의 FastAPI 실시간 서빙 계약과 JSON 예시, 분산 LinUCB
  충분 통계량 병합(Memorystore Redis)과 Firestore 분리 참조 아키텍처, 멀티클라우드 매핑표, 장애 폴백 매트릭스, 그리고
  월 100만-1억 요청 규모별 TCO를 정리합니다.
categories:
- data
tags:
- RecSys
- FastAPI
- Google Cloud
- Memorystore
- Firestore
- Reference Architecture
- TCO
permalink: /gouglestyle/06-architecture/
series: gouglestyle
seriesOrder: 6
---

오프라인 노트북과 배치 스크립트에서 테스트한 추천 모델이라도 온라인 서빙 계층으로 옮기는 순간 전혀 다른 운영 문제가 드러납니다. Stage 1 후보 채널이 중복 호출되어 지연이 두 배로 튀거나, 비로그인 신규 방문자(Cold-Start User)에게 인기 상품만 반복 노출되거나, 인기 상품(Hot SKU)에 클릭 피드백이 몰릴 때 문서형 DB 단일 문서 쓰기 한도에서 경합(Contention)이 발생하는 문제가 대표적입니다.

6편에서는 [`style_api/app.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/style_api/app.py)의 **실시간 서빙 API 계약과 JSON 입출력, Stage별 지연 분해**, Hot-SKU Bandit 쓰기 병목과 분산 역행렬 병합 문제를 해소한 **Google Cloud 참조 아키텍처**, **벤더 중립 멀티클라우드 블루프린트**, **장애 폴백 및 SLI/SLO**, 그리고 **월 100만에서 1억 요청까지 규모별 TCO 매트릭스**를 정리합니다.

<!--more-->

---

## 1. FastAPI 실시간 서빙 계약과 Stage별 지연 분해

[`style_api/app.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/style_api/app.py)는 Stage 1(Multi-Channel Retrieval) → Stage 2(Calibrated LightGBM) → Stage 3(LinUCB + 3-Pass Slate)를 단일 서빙 번들(`StyleRecService`)로 묶어 네 개의 엔드포인트를 제공합니다.

| 엔드포인트 | 메서드 | 핵심 입력 | 핵심 응답 및 역할 |
| :--- | :---: | :--- | :--- |
| `/health` | `GET` | 없음 | `status`, `catalog_items`, `in_stock_items`, `features` (Cloud Run startup/liveness 프로브) |
| `/api/recommend` | `POST` | `user_id`, `month`, `top_k`, `max_per_brand`, `min_cold_start_slots`, `session_item_ids` | Top-K 추천 슬레이트, Stage별 지연(`latency_ms`), OPE용 `propensity` 및 `context_vector` |
| `/api/similar-image` | `POST` | `item_id`, `top_k` | OpenCLIP 임베딩 코사인 유사도 기반 시각 유사 재고 상품(품절 제외) |
| `/api/feedback` | `POST` | `user_id`, `item_id`, `reward`, `context_vector` | LinUCB `update()` 실행 및 갱신 전후 불확실성 보너스(`bonus_before`, `bonus_after`) 반환 |

### 1.1 단일 패스 Stage 1 융합, 비로그인 인세션 검색과 피드백 보안 경계

Stage 1은 `als`, `vis`, `tt` 세 기본 채널을 정확히 1회씩만 호출해 결과를 즉시 RRF(Reciprocal Rank Fusion)로 융합하고, 동일한 채널 점수 맵을 Stage 2 피처 조립에 그대로 재사용해 중복 추출을 없앴습니다(비로그인, 무세션 방문자는 각 채널 내부의 인기 상품 폴백을 거쳐 3채널로 동작하고, `session_item_ids`가 들어오면 인세션 시각 채널이 4번째 동적 채널로 합류합니다). 로컬 PoC API는 `top_k=120/채널 → RRF Top-60`으로 동작하며, 대규모 프로덕션 카탈로그(10만+ SKU)에서는 `Top-200`으로 확장합니다.

비로그인 방문자가 `session_item_ids`를 넘기면 `_in_session_visual_retrieve()`가 방금 클릭한 상품들의 기생성 OpenCLIP 평균 벡터로 동적 채널을 만들고(`s1_vis = max(vis_map, session_map)`으로 Stage 2에 주입), 모델 아티팩트가 없는 환경(`ranker=None`)에서는 `1 / (1 + exp(-s1_fusion_score * 20.0))` 시그모이드 폴백으로 무중단 동작합니다.

```python
# style_api/app.py: Single-pass Stage 1 + In-Session Cold-Start User + OPE Propensity
als_recs = self.als.recommend(req.user_id, top_k=120)
vis_recs = self.vis.recommend(req.user_id, top_k=120)
tt_recs = self.tt.recommend(req.user_id, top_k=120)
session_recs = self._in_session_visual_retrieve(req.session_item_ids, top_k=120) if req.session_item_ids else []

fused_scores: dict[str, float] = defaultdict(float)
channels = [(als_recs, 1.0), (vis_recs, 0.9), (tt_recs, 0.85)]
if session_recs:
    channels.append((session_recs, 1.1))
for recs, weight in channels:
    for rank, (iid, _) in enumerate(recs, start=1):
        fused_scores[iid] += weight / float(60 + rank)
fused = sorted(fused_scores.items(), key=lambda kv: kv[1], reverse=True)[:60]

# ... Stage 2(CausalFeatureBuilder + CalibratedLightGBMRanker) -> Stage 3(LinUCB + 3-Pass Slate) -> cands

# PoC logging-schema softmax proxy (production OPE uses stochastic Plackett-Luce / Thompson sampling)
all_ctrs = np.array([c.calibrated_ctr + 0.1 * c.bandit_bonus for c in cands], dtype=np.float64)
exp_u = np.exp((all_ctrs - float(np.max(all_ctrs))) * 5.0) if len(all_ctrs) else np.array([])
denom = float(np.sum(exp_u)) or 1.0
prop_by_item = {c.item_id: float(exp_u[i] / denom) for i, c in enumerate(cands)}
```

여기서 두 가지 프로덕션 경계가 있습니다. 첫째, 결정론적 3-Pass 슬레이트 위의 Softmax 프록시는 로깅 스키마 확인용이며, 편향 없는 IPS/DR 추정에는 Plackett-Luce나 Thompson Sampling 같은 확률적 로깅 정책과 분모 클리핑 하한(`propensity >= 0.01`)이 필요합니다. 둘째, PoC `/api/feedback`은 클라이언트가 6차원 `context_vector`를 그대로 되돌려주어 피처 스큐를 피하지만, 프로덕션에서는 클라이언트 변조(Bandit 포이즈닝)를 막기 위해 `impression_id`만 받고 서버가 Redis(TTL 30-60분)에서 원래 `context_vector`를 직접 조회합니다.

```json
// POST /api/recommend 응답 예시 (비로그인 인세션 방문자)
{
  "user_id": "GUEST-NEW-001",
  "is_cold_start_user": true,
  "used_in_session_visual": true,
  "month": 1,
  "seoul_temp_c": -1.9,
  "latency_ms": {"stage1_retrieval": 1.94, "stage2_scoring": 2.41, "stage3_decision": 0.42, "total": 4.77},
  "items": [
    {
      "rank": 1, "item_id": "ITEM-0024", "brand": "Brand_0", "garment_season": "winter",
      "calibrated_ctr": 0.6142, "season_fit": 1.0, "bandit_bonus": 0.3412,
      "propensity": 0.03182, "is_cold_start": false,
      "context_vector": [0.6142, 0.0, 1.0, 0.8421, 0.0, 1.0]
    }
  ]
}

// POST /api/feedback 응답 예시 (클릭 보상 1.0 반영 후 불확실성 보너스 감소)
{
  "status": "updated", "user_id": "GUEST-NEW-001", "item_id": "ITEM-0024",
  "bandit_updates": 1, "bonus_before": 0.34120, "bonus_after": 0.25841
}
```

### 1.2 온라인 지연 예산 분해 (Warm ML 경로 `p95 < 50 ms`)

아래 표는 프로덕션 운영 목표 구간이며, 참조 아키텍처 SVG 카드 하단의 Stage별 상한(`Stage 1 < 20 ms`, `Stage 2 < 15 ms`, `Stage 3 < 10 ms`)은 슬레이트 SLA 상한선(Ceiling)입니다.

| 서빙 구간 | 목표 지연 예산 | 주요 연산 및 병목 제어 |
| :--- | :---: | :--- |
| **네트워크 + 세션, 프로필 조회** | `5-12 ms` | Memorystore(Redis) 파이프라인 단일 왕복으로 최근 클릭 벡터 및 Bandit 통계량 로드 |
| **Stage 1: Multi-Channel Retrieval** | `2-15 ms` | 1만-10만 SKU는 인메모리 FAISS(`약 2 ms`), 100만+ SKU는 Vector Search 2.0 병렬 호출 |
| **Stage 2: LightGBM + Isotonic** | `1-10 ms` | CPU 벡터화 배치 추론(Exp 2 기준 순수 스코어링 `0.01 ms`, 피처 조립 포함 `< 10 ms`) |
| **Stage 3: LinUCB + 3-Pass Slate** | `1-5 ms` | 6차원 행렬곱 + 1회 정렬 + 3-Pass 필터링 + Propensity 계산 |
| **Stage 4: LLM (기본 피드 제외)** | `0 ms` (홈 피드) | 코디 질의, PDP 10% 경로만 분기(`p95 1.66-4.32초`, `p50 1.32-2.91초`) 또는 비동기 1줄 사유 |

---

## 2. Google Cloud 참조 아키텍처와 분산 Bandit 상태 분리

앞선 1편부터 5편까지의 오프라인 멀티모달 임베딩, 4-Stage 온라인 추천 파이프라인, 그리고 [구오글샵 B2C 쇼핑 에이전트](/guogleshop/06-architecture/) 연동을 Google Cloud 서비스에 매핑한 참조 아키텍처입니다. 1편(Exp 5)에서 확인한 `gemini-embedding-2`(실험 당시 `-preview`)의 단건 인코딩 지연(`659.3 ms`) 때문에 온라인에서는 이미지를 새로 인코딩하지 않고, 신상품 등록 시 오프라인 1회 인코딩한 벡터를 저장해 인세션 평균(`_in_session_visual_retrieve`)으로 재사용합니다.

![Google Cloud 패션 AI 추천 및 Decision Model 참조 아키텍처](/assets/image/posts/gouglestyle/06a-gcp-fashion-recsys-reference-arch.svg)

로컬 PoC에서 프로덕션 멀티 인스턴스로 옮길 때 가장 먼저 분리할 영역은 **온라인 상태 저장소**입니다. 한국 패션 커머스(무신사, 에이블리, 지그재그형)는 저녁 21-23시, 시즌오프, 라이브커머스 앱 푸시 직후 1-5분간 평균 대비 **10-30배 피크 트래픽**(예: 월 1,000만 몰에서 순간 `40-100+ QPS`)이 몰립니다. 이때 인기 상품(Hot SKU)에 클릭이 집중되면 Cloud Firestore 단일 문서 쓰기 한도(초당 1회 권장)에서 즉시 경합이 발생합니다.

또한 분산 Cloud Run 인스턴스 간에는 두 인스턴스의 LinUCB 역행렬($A^{-1}$)을 선형 병합할 수 없습니다($(A + \Delta_1 + \Delta_2)^{-1} \neq A^{-1} + \dots$). 따라서 각 계층의 역할을 아래처럼 분리합니다.

**오프라인 학습 및 멀티모달 계층**
- 의류 원본 이미지와 카탈로그 스냅샷은 **Cloud Storage**에 보관하고, 신상품 등록 시 **Vertex AI**의 `gemini-embedding-2`(768d)와 **Gemini Batch LLM**(`gemini-3.5-flash-lite`)으로 벡터와 스타일, 기온대 태그를 1회 생성합니다.
- **BigQuery**는 Point-in-Time 시계열 피처 마트, Propensity 기반 OPE(IPS/DR) 정책 평가, 4-Window 리포트를 담당합니다.
- BigQuery ML의 `MATRIX_FACTORIZATION`은 On-Demand 과금에서 지원되지 않고 Enterprise 이상 슬롯 예약 환경에서만 동작하므로, 소규모 서버리스 환경에서는 Cloud Run 배치에서 `implicit` ALS나 LightGBM을 직접 학습하는 편이 비용 효율적입니다.

**온라인 실시간 서빙 계층 (Warm ML 경로 `p95 < 50 ms`)**
- Stage 1은 1만-10만 SKU 규모에서는 **Cloud Run** 인메모리 FAISS로 돌리고, 10만-100만 SKU 이상으로 확장할 때 사용량 기반 과금인 **Vertex AI Vector Search 2.0**으로 전환합니다.
- Stage 2(LightGBM + Isotonic)와 Stage 3(LinUCB/Thompson + 3-Pass Slate)는 Cloud Run CPU 컨테이너에서 합산 15 ms 미만으로 처리합니다.

**Memorystore (Redis)**
- 고빈도 쓰기가 발생하는 Bandit 충분 통계량($A = I + \sum x x^\top$, $b = \sum r x$)과 비로그인 최근 클릭 세션 벡터를 Direct VPC Egress(별도 VPC Connector VM 비용 없음)로 서브밀리초(`< 2 ms`) 갱신합니다.
- 각 Cloud Run 인스턴스가 피드백 증분($\Delta A = x x^\top$, $\Delta b = r x$)을 개별 `HINCRBYFLOAT`로 나누어 쓰면 동시 `HGETALL` 읽기 시 비대칭 행렬이 섞이는 Torn Read가 발생할 수 있습니다. 프로덕션에서는 Redis Lua 스크립트나 `MULTI/EXEC`로 대칭 행렬의 상삼각 21개 원소와 `b` 6개 원소를 원자적으로 갱신, 스냅샷 조회하고, 서빙 컨테이너는 6차원 행렬 $A$의 역행렬 $A^{-1}$을 `< 0.01 ms` 만에 재계산합니다. 또한 5편의 Discounted LinUCB($\gamma=0.98$)를 적용할 때는 단일 누적 Hash 대신 일/시간 단위 버킷 Hash에 증분을 쌓고 조회 시 지수 감쇠 가중 합산으로 $A_t, b_t$를 복원합니다.

**Cloud Firestore 및 Stage 4 선택적 LLM**
- **Cloud Firestore**는 읽기 비중이 높은 SKU 실시간 품절 플래그, 주력 사이즈(`M/L`) 가용 비율, 마진 티어, 그리고 Redis Bandit 통계량의 비동기 영속 스냅샷을 보관하며, 타임세일 품절 이벤트는 OMS/WMS → Pub/Sub → Firestore로 5초 이내에 반영해 이중 차단합니다.
- **Vertex AI Gemini** (Stage 4)는 홈 피드 직렬 경로에서 격리하고 대화형 코디 질의나 PDP 한정 Top-20 리랭킹과 비동기 1줄 사유만 분기하며, `(item_id, month, style_segment)` 키로 Redis에 24시간 캐싱해 호출 비용을 70-85% 절감합니다.

### 2.1 장애 격리(Graceful Degradation), SLI/SLO와 카나리 배포

| 장애 구간 | 감지 조건 | 즉시 폴백 동작 |
| :--- | :--- | :--- |
| **Stage 4 LLM** | 타임아웃(`> 2.0-2.5초`, 사유 분리 시 `> 1.5초`) 또는 `429` 쿼터 초과 | Circuit Open, Stage 3 확정 슬레이트 그대로 반환(추천 사유만 생략) |
| **Memorystore (Redis)** | 연결 타임아웃(`> 5 ms`) 또는 장애 | `bandit_bonus = 0.0`, `session_recs = []` 폴백 후 Stage 2+3 무중단 응답 |
| **Cloud Firestore** | 읽기 타임아웃(`> 20 ms`) 또는 오류 | 컨테이너 인메모리 재고/마진 스냅샷(TTL 1-5분)으로 Fail-Open 서빙하되, 체크아웃 결제는 원자적 재고 검증으로 Fail-Closed 차단 |
| **Stage 2 LightGBM** | 아티팩트 로드 실패(`ranker=None`) | `style_api/app.py` 내장 `s1_fusion_score` 시그모이드 폴백 |
| **Vector Search 2.0** | 엔드포인트 오류 또는 지연 스파이크 | 컨테이너 로컬 캐시 인기/시각 유사 인덱스 폴백 |

운영 환경에서는 Warm ML `p95 < 50 ms`, `p99 < 100 ms`, 온라인 ECE 드리프트(`> 0.02` 알람), 품절 유출률 `0%`, 빈 슬레이트율 `< 0.1%`, LLM 일일 토큰 소진율 알람을 핵심 SLI/SLO로 둡니다. 모델 배포 시에는 GCS 버전 아티팩트(`embeddings`, `lgbm.pkl`, `isotonic.pkl`)를 Cloud Run 리비전 카나리(`5% → 25% → 100%`)와 5편의 OPE/A/B 가드레일을 통과시켜 무중단 승격합니다.

---

## 3. 벤더 중립 멀티클라우드 블루프린트와 규모별 TCO 매트릭스

특정 클라우드 벤더에 종속되지 않고 AWS, Azure, 온프레미스 Kubernetes 어디서나 동일한 역할 분리 원칙으로 구현할 수 있는 표준 블루프린트입니다.

![벤더 중립 4-Stage 패션 AI 추천 및 Decision Model 블루프린트](/assets/image/posts/gouglestyle/06b-vendor-neutral-fashion-recsys-arch.svg)

| 아키텍처 역할 | Google Cloud | AWS | Azure | On-Premises / K8s |
| :--- | :--- | :--- | :--- | :--- |
| **오프라인 원천 저장소 / DW** | Cloud Storage + BigQuery | S3 + Athena / Redshift | ADLS Gen2 + Fabric / Synapse | MinIO + ClickHouse / Iceberg |
| **Stage 1 벡터 검색 (10만+ SKU)** | Vertex AI Vector Search 2.0 | OpenSearch Serverless | Azure AI Search | Qdrant / Milvus / FAISS |
| **Stage 1-3 실시간 서빙 런타임** | Cloud Run (CPU) | ECS Fargate / EKS | Azure Container Apps | Kubernetes HPA + FastAPI |
| **고빈도 핫 상태 (Bandit, 세션)** | Memorystore (Redis/Valkey) | ElastiCache (Valkey/Redis) | Azure Managed Redis | Redis Cluster / Valkey |
| **카탈로그, 실시간 재고 저장소** | Cloud Firestore | DynamoDB | Cosmos DB | PostgreSQL / ScyllaDB |
| **Stage 4 선택적 LLM / 배치 태깅** | Vertex AI Gemini | Amazon Bedrock | Microsoft Foundry | vLLM (자체 GPU 서빙) |

### 3.1 월 100만 요청(평균 0.38 QPS) 기준 4종 아키텍처 TCO (Exp 5)

[`eval/run_exp5_cloud_tco.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/eval/run_exp5_cloud_tco.py)는 **10만 SKU, 월 1만 신규 SKU, 월 100만 추천 요청** 가정 하에 네 가지 아키텍처의 Warm p95 지연, 유휴 비용 바닥(Idle Floor), 월 추정 비용을 비교합니다(원화 참고치 `1 USD = 1,400 KRW` 기준).

| 아키텍처 구성 | 서빙 p95 (Warm) | 유휴 비용 (Idle Floor) | 월 추정 비용 (1M req) | 적합한 운영 규모 |
| :--- | :---: | :---: | :---: | :--- |
| **Serverless Hybrid** (Cloud Run + 인메모리/Firestore + LightGBM + 경량 비동기 10% LLM) | `35-65 ms` | `$0` | `$92 / 월` (약 13만 원) | 1만-10만 SKU, 트래픽 변동이 큰 패션 커머스 |
| **Managed Vector + ML** (Cloud Run + Vector Search 2.0 + LightGBM + 경량 비동기 10% LLM) | `45-85 ms` | `$0` | `$165 / 월` (약 23만 원) | 10만-100만+ SKU, 사용량 기반 ANN 확장 필요 환경 |
| **Full Enterprise Managed** (Classic Vector Search + Feature Store + BQML Slots) | `30-60 ms` | `$420` | `$680 / 월` (약 95만 원) | 수백만 SKU, 24/7 상시 고QPS 대형 이커머스 |
| **Pure-LLM Online Rerank** (홈 피드 100% `gemini-3.5-flash-lite` 호출) | `1,300-1,700 ms` | `$0` | `$1,150 / 월` (약 161만 원) | 비권장 (고의도 코디, 에이전트 트리거 경로로만 제한) |

표의 `Serverless Hybrid`(`$92 / 월`)는 기본 인프라(Cloud Run 컴퓨트, Firestore 읽기/쓰기, GCS/BigQuery 약 `$40-$50`)에 짧은 출력 토큰을 쓰는 경량 비동기 1줄 사유 생성 10%(약 `$42-$52`)를 합산한 추정치입니다. 경량 1줄 사유 대신 Exp 3의 전체 Top-20 리랭킹(`$98.56 / 월`, 10% 트래픽)으로 대체하면 기본 인프라(`$40-$50`) + Top-20 리랭킹(`$98.56`)으로 월 총액은 약 `$138-$150 / 월`(약 19-21만 원) 수준입니다. 한편 `Pure-LLM`(`$1,150 / 월`)은 100% Top-20 리랭킹 토큰(`$985.59`)에 1.3-1.7초 장시간 요청 점유로 증가하는 Cloud Run 인스턴스 컴퓨트 및 스토리지 비용(`~$164`)을 더한 값입니다.

> **운영 주의 (`Idle Floor $0`과 콜드스타트 트레이드오프)**: `Serverless Hybrid`의 유휴 비용 `$0`은 Cloud Run `min-instances=0` 기준입니다. 10만 SKU 임베딩(768d float32 기준 약 307 MB)과 FAISS 인덱스를 메모리에 적재하는 컨테이너는 콜드스타트 시 2-8초 지연이 발생하므로, 실제 프로덕션에서 `p95 < 65 ms` SLA를 지키려면 `min-instances=1`(1 vCPU / 2 GiB 기준 월 약 `$30-$45` 고정비 추가)을 설정합니다.

### 3.2 트래픽 성장 단계별(1M → 10M → 100M req/월) 인프라 전환 가이드

| 월 추천 요청 수 (평균 QPS) | 권장 아키텍처 단계 | Bandit, 세션 상태 저장소 | 10% Top-20 리랭킹 단독 비용 (`3.5-flash-lite`) | 주요 전환 사항 |
| :--- | :--- | :--- | :---: | :--- |
| **100만 req/월 (`0.38 QPS`)** | Serverless Hybrid (비동기 사유 `~$92/월`, Top-20 리랭킹 대체 `~$138-$150/월`) | Cloud Run 인메모리 + Firestore 스냅샷 | `~$99` (약 14만 원) | `min-instances=1` 선택 적용, 인메모리 FAISS로 충분 |
| **1,000만 req/월 (`3.8 QPS`, 피크 `40-100 QPS`)** | Managed Vector + Redis (10% 리랭킹 `~$1,100-$1,500/월`, 5% 축소 시 `~$600-$900/월`) | **Memorystore (Redis)** 필수 도입 (Basic 1GB `~$35/월`, HA `~$70/월`) | `~$986` (약 138만 원) | Hot SKU 쓰기 경합 해소, Vector Search 2.0 도입, PDP 캐싱 및 트리거 5% 축소 |
| **1억 req/월 (`38.0 QPS`, 피크 `400+ QPS`)** | Dedicated Serving + Feature Store | Redis Cluster + Pub/Sub 비동기 집계 | `~$9,856` (약 1,380만 원, 10% 유지 시) | 전용 VM 고정비(`$420+`) 정당화, `gemini-3.8-flash` 2027년 2배 단가 인상 회피, LLM은 1-2% 또는 캐시 히트율 상향 필수 |

---

## 4. 4-Stage 통합 정리와 다음 단계

1편부터 6편까지의 실험 결과를 종합하면 ML 모델, Decision Model, LLM의 역할을 분리해 조합할 때 정확도, 비즈니스 목표, 지연, 비용을 함께 맞출 수 있습니다.

- **멀티모달 + 후보 추출, 랭킹 ML 모델 (OpenCLIP/Gemini Embedding 2, ALS, Two-Tower, LightGBM)**: 수만 개 카탈로그에서 2 ms 만에 후보를 추리고, 과거 행동과 계절, 사이즈 문맥을 결합해 보정된 클릭 확률(`ECE 0.00877`)을 예측합니다.
- **Decision Model (LinUCB/Thompson Sampling + 3-Pass Slate + OPE)**: 보정된 확률 위에 마진, 계절, 브랜드 다양성, 신상품 탐색(`0% → 19.5%`), 주력 사이즈 결품 패널티를 결합하고 Propensity 로깅과 A/B 가드레일로 안전하게 정책을 개선합니다.
- **LLM (Vertex AI Gemini)**: 온라인 홈 피드 직렬 경로에서 빠져, 1만 SKU당 `$2.18`(Batch API `$1.09`)의 오프라인 신상품 태깅, 고의도 코디 보완재 리랭킹(`Season-Fit@10 0.8506-0.8996`), 비동기 1줄 추천 사유 생성에 집중합니다.

전체 파이프라인 코드와 5개 실험 재현 스크립트, FastAPI 서빙 테스트는 [`blog-labs/gougle-style`](https://github.com/hajekim/blog-labs/tree/main/gougle-style) 레포지토리에 공개되어 있으며, 로컬 환경에서 과금 없이 바로 테스트해 볼 수 있습니다. 이어지는 마지막 [7편: B2E, B2C, 추천 모델을 하나로 잇는 3-Plane 통합 아키텍처](/gougle-retail-ai/unified-architecture/)에서는 이 추천 엔진을 B2E(구오글스토어) 및 B2C(구오글샵) 에이전트와 하나의 3-Plane 신뢰 경계와 CDC 계약으로 통합하는 전체 아키텍처를 정리합니다.
