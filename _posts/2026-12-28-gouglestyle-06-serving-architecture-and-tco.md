---
layout: post
title: "[구오글스타일 RecSys 6/6] 실시간 서빙 계약, 참조 아키텍처와 TCO"
date: 2026-12-28 08:06:00 +0900
categories: data
tags: ["RecSys", "FastAPI", "Google Cloud", "Memorystore", "Firestore", "Reference Architecture", "TCO"]
description: "구오글스타일 4-Stage 패션 AI 추천 파이프라인의 FastAPI 실시간 서빙 계약(/api/recommend, /api/feedback, 비로그인 인세션 검색), Firestore Hot-SKU 쓰기 경합을 해소한 Memorystore(Redis) 분리 참조 아키텍처, 벤더 중립 블루프린트, 그리고 월 100만-1억 요청 규모별 TCO를 정리합니다."
permalink: /gouglestyle/06-architecture/
---

오프라인 노트북과 배치 스크립트에서 검증된 추천 모델이라도 온라인 서빙 계층으로 옮기는 순간 전혀 다른 운영 문제가 드러납니다. Stage 1 후보 채널이 중복 호출되어 지연이 두 배로 튀거나, 비로그인 신규 방문자(Cold-Start User)에게 인기 상품만 반복 노출되거나, 인기 상품(Hot SKU)에 클릭 피드백이 몰릴 때 문서형 DB 단일 문서 쓰기 한도에서 경합(Contention)이 발생하는 문제가 대표적입니다.

마지막 6편에서는 [`style_api/app.py`](https://github.com/hajekim/gougle-style/blob/main/style_api/app.py)의 **실시간 서빙 API 계약과 Stage별 지연 분해**, Hot-SKU Bandit 쓰기 병목을 해소한 **Google Cloud 참조 아키텍처**, **벤더 중립 4-Stage 블루프린트**, 그리고 **월 100만에서 1억 요청까지 규모별 TCO 매트릭스**로 구오글스타일 시리즈를 마무리합니다.

<!--more-->

> **시리즈 구성: 구오글스타일(GougleStyle) 패션 AI 추천 시스템 아키텍처 (6편 완결)**
> 1. **1편 (데이터와 멀티모달)**: [패션 추천 데이터셋과 멀티모달 임베딩](/gouglestyle/01-data-multimodal/)
> 2. **2편 (Stage 1 후보 추출)**: [4-Channel 후보 추출과 Cold-Start 복원](/gouglestyle/02-retrieval/)
> 3. **3편 (Stage 2 랭킹과 보정)**: [컨텍스트 랭킹(LightGBM)과 확률 보정](/gouglestyle/03-ranking/)
> 4. **4편 (Stage 4 LLM 역할과 한계)**: [추천에서 LLM의 역할과 지연, 비용 한계](/gouglestyle/04-llm-role/)
> 5. **5편 (Stage 3 Decision Model과 평가)**: [Decision Model 최적화, OPE와 A/B 가드레일](/gouglestyle/05-decision-model/)
> 6. **6편 (현재 글, 서빙 계약과 참조 아키텍처)**: 실시간 서빙 계약, 참조 아키텍처와 TCO

---

## 1. FastAPI 실시간 서빙 계약과 Stage별 지연 분해

[`style_api/app.py`](https://github.com/hajekim/gougle-style/blob/main/style_api/app.py)는 Stage 1(Multi-Channel Retrieval) → Stage 2(Calibrated LightGBM) → Stage 3(LinUCB + 3-Pass Slate)를 단일 서빙 번들(`StyleRecService`)로 묶어 세 개의 엔드포인트를 제공합니다.

| 엔드포인트 | 메서드 | 핵심 입력 | 핵심 응답 및 역할 |
| :--- | :---: | :--- | :--- |
| `/api/recommend` | `POST` | `user_id`, `month`, `top_k`, `max_per_brand`, `min_cold_start_slots`, `session_item_ids` | Top-K 추천 슬레이트, Stage별 지연(`latency_ms`), OPE용 `propensity` 및 `context_vector` |
| `/api/similar-image` | `POST` | `item_id`, `top_k` | OpenCLIP 임베딩 코사인 유사도 기반 시각 유사 재고 상품(품절 제외) |
| `/api/feedback` | `POST` | `user_id`, `item_id`, `reward`, `context_vector` | LinUCB `update()` 실행 및 갱신 전후 불확실성 보너스(`bonus_before`, `bonus_after`) 반환 |

### 1.1 단일 패스 Stage 1 융합, 비로그인 인세션 검색, Propensity 로깅

초기 구현에서는 `als`/`vis`/`tt`를 각각 호출해 피처 맵을 만든 뒤 `MultiChannelFusionRetriever.recommend()`를 다시 호출하는 중복 연산이 있었으나, 리팩토링을 통해 각 채널을 정확히 1회만 실행하고 결과를 즉시 RRF 융합하도록 정리했습니다. 또한 비로그인 방문자가 `session_item_ids`를 넘기면 `_in_session_visual_retrieve()`가 방금 클릭한 상품들의 OpenCLIP 평균 벡터로 동적 채널을 즉시 생성합니다.

```python
# style_api/app.py — Single-pass Stage 1 + In-Session Cold-Start User + OPE Propensity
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

# PoC logging-schema softmax proxy (production OPE uses stochastic Plackett-Luce / Thompson sampling)
all_ctrs = np.array([c.calibrated_ctr + 0.1 * c.bandit_bonus for c in cands], dtype=np.float64)
exp_u = np.exp((all_ctrs - float(np.max(all_ctrs))) * 5.0) if len(all_ctrs) else np.array([])
denom = float(np.sum(exp_u)) or 1.0
prop_by_item = {c.item_id: float(exp_u[i] / denom) for i, c in enumerate(cands)}
```

### 1.2 온라인 지연 예산 분해 (Warm ML 경로 `p95 < 50ms`)

| 서빙 구간 | 목표 지연 예산 | 주요 연산 및 병목 제어 |
| :--- | :---: | :--- |
| **네트워크 + 세션, 프로필 조회** | `5 - 12 ms` | Memorystore(Redis) 파이프라인 단일 왕복으로 최근 클릭 벡터 및 Bandit 파라미터 로드 |
| **Stage 1: Multi-Channel Retrieval** | `2 - 15 ms` | 1만-10만 SKU는 인메모리 FAISS(`~2ms`), 100만+ SKU는 Vector Search 2.0 병렬 호출 |
| **Stage 2: LightGBM + Isotonic** | `1 - 10 ms` | CPU 벡터화 배치 추론(Exp 2 기준 순수 스코어링 `0.01 ms`, 피처 조립 포함 `< 10ms`) |
| **Stage 3: LinUCB + 3-Pass Slate** | `1 - 5 ms` | 6차원 행렬곱 + 1회 정렬 + 3-Pass 필터링 + Propensity 계산 |
| **Stage 4: LLM (기본 피드 제외)** | `0 ms` (홈 피드) | 코디 질의, PDP 10% 경로만 분기(`1.3 - 2.9초`) 또는 비동기 1줄 사유 스트리밍 |

---

## 2. Google Cloud 참조 아키텍처: 왜 Bandit 상태를 Firestore에서 분리하는가

앞선 1편부터 5편까지의 오프라인 멀티모달 임베딩, 4-Stage 온라인 추천 파이프라인, 그리고 [구오글샵 B2C 쇼핑 에이전트](/guogleshop/06-architecture/) 연동을 Google Cloud 서비스에 매핑한 참조 아키텍처입니다.

![Google Cloud 패션 AI 추천 및 Decision Model 참조 아키텍처](/assets/image/posts/gouglestyle/06a-gcp-fashion-recsys-reference-arch.svg)

프로덕션 설계에서 가장 중요한 수정 지점은 **온라인 상태 저장소의 이원화**입니다. 로컬 단일 프로세스(`StyleRecService`)에서는 `self.bandit`을 메모리에 두고 `/api/feedback`으로 바로 갱신하지만, Cloud Run 멀티 인스턴스 환경에서는 공유 상태 저장소가 필요합니다.

이때 Bandit 역행렬($A^{-1}, b$)이나 비로그인 세션 벡터를 **Cloud Firestore** 단일 문서에 직접 쓰면, 인기 상품(Hot SKU)이나 타임세일에 클릭이 몰리는 순간 Firestore 단일 문서 쓰기 한도(초당 1회 권장)에서 즉시 경합(Contention)과 지연 스파이크가 발생합니다. 따라서 역할을 아래처럼 물리 분리합니다.

**오프라인 학습 및 멀티모달 계층**
- 의류 원본 이미지와 카탈로그 스냅샷은 **Cloud Storage**에 보관하고, 신상품 등록 시 **Vertex AI `gemini-embedding-2-preview`**(768d)와 **Gemini Batch LLM**(`3.5-flash-lite`)으로 벡터와 스타일, 기온대 태그를 1회 생성합니다.
- **BigQuery**는 Point-in-Time 시계열 피처 마트, Propensity 기반 OPE(IPS/DR) 정책 검증, 4-Window 평가 리포트를 담당합니다.
- BigQuery ML의 `MATRIX_FACTORIZATION`은 On-Demand 과금에서 지원되지 않고 Enterprise 이상 슬롯 예약 환경에서만 동작하므로, 소규모 서버리스 환경에서는 Cloud Run 배치에서 `implicit` ALS나 LightGBM을 직접 학습하는 편이 비용 효율적입니다.

**온라인 실시간 서빙 계층 (Warm ML 경로 `p95 < 50ms`)**
- Stage 1은 1만-10만 SKU 규모에서는 **Cloud Run** 인메모리 FAISS로 유휴 비용 없이 돌리고, 10만-100만 SKU 이상으로 확장할 때 사용량 기반 과금인 **Vertex AI Vector Search 2.0**으로 전환합니다.
- Stage 2(LightGBM + Isotonic)와 Stage 3(LinUCB/Thompson + 3-Pass Slate)는 Cloud Run CPU 컨테이너에서 합산 15ms 미만으로 처리합니다.

**이원화된 온라인 상태 저장소 및 Stage 4 선택적 LLM**
- **Memorystore (Redis)**: 고빈도 쓰기가 발생하는 Bandit 파라미터($A^{-1}, b$)와 비로그인 최근 클릭 세션 벡터를 서브밀리초(`< 2ms`)로 갱신하며, 멀티 인스턴스 간 동시성은 1-5초 단위 미니배치 병합으로 일관성을 맞춥니다.
- **Cloud Firestore**: 읽기 비중이 높은 SKU 실시간 품절 플래그, 사이즈 가용 비율, 마진 티어, 그리고 Redis Bandit 상태의 비동기 영속 스냅샷을 보관하며 구오글샵 B2C 카탈로그 저장소와 공유합니다.
- **Vertex AI Gemini (Stage 4)**: 홈 피드 직렬 경로에서 완전히 격리하고, 구오글샵 대화형 코디 질의나 상세페이지(PDP) 한정 Top-20 리랭킹과 비동기 1줄 추천 사유 생성만 분기합니다.

---

## 3. 벤더 중립 4-Stage 블루프린트와 규모별 TCO 매트릭스

특정 클라우드 벤더에 종속되지 않고 AWS, Azure, 온프레미스 Kubernetes 어디서나 동일한 역할 분리 원칙으로 구현할 수 있는 표준 블루프린트입니다.

![벤더 중립 4-Stage 패션 AI 추천 및 Decision Model 블루프린트](/assets/image/posts/gouglestyle/06b-vendor-neutral-fashion-recsys-arch.svg)

### 3.1 월 100만 요청(평균 0.38 QPS) 기준 4종 아키텍처 TCO (Exp 5)

[`eval/run_exp5_cloud_tco.py`](https://github.com/hajekim/gougle-style/blob/main/eval/run_exp5_cloud_tco.py)에서 월 **1,000,000건 추천 요청** 기준 네 가지 아키텍처의 지연, 유휴 비용 바닥(Idle Floor), 월 추정 비용을 비교한 결과입니다.

| 아키텍처 구성 | 서빙 p95 | 유휴 비용 (Idle Floor) | 월 추정 비용 (1M req) | 적합한 운영 규모 |
| :--- | :---: | :---: | :---: | :--- |
| **Serverless Hybrid** (Cloud Run + 인메모리/Firestore + LightGBM + 경량 비동기 10% LLM) | 35-65 ms | **$0** | **$92 / 월** | 1만-10만 SKU, 트래픽 변동이 큰 패션 커머스 |
| **Managed Vector + ML** (Cloud Run + Vector Search 2.0 + LightGBM + 경량 비동기 10% LLM) | 45-85 ms | **$0** | **$165 / 월** | 10만-100만+ SKU, 사용량 기반 ANN 확장 필요 환경 |
| **Full Enterprise Managed** (Classic Vector Search + Feature Store + BQML Slots) | 30-60 ms | $420 | **$680 / 월** | 수백만 SKU, 24/7 상시 고QPS 대형 이커머스 |
| **Pure-LLM Online Rerank** (홈 피드 100% Gemini 3.5-flash-lite 호출) | 1,300-1,700 ms | $0 | **$1,150 / 월** | 비권장 (고의도 코디, 에이전트 트리거 경로로만 제한) |

표의 Serverless Hybrid(`$92 / 월`)는 짧은 출력 토큰을 쓰는 경량 비동기 1줄 사유 생성 10% 기준이며, Exp 3의 전체 Top-20 리랭킹(`$98.56 / 월`, 10% 트래픽)을 결합하면 월 총액은 약 `$130-$150 / 월` 수준입니다.

### 3.2 트래픽 성장 단계별(1M → 10M → 100M req/월) 인프라 전환 가이드

월 100만 요청은 초기 중소형 패션 몰 기준입니다. 트래픽이 10배, 100배로 성장할 때 비용 구조와 필수 컴포넌트가 어떻게 바뀌는지 정리했습니다.

| 월 추천 요청 수 (평균 QPS) | 권장 아키텍처 단계 | Bandit, 세션 상태 저장소 | 10% Top-20 리랭킹 단독 비용 (`3.5-flash-lite`) | 인프라 전환 핵심 포인트 |
| :--- | :--- | :--- | :---: | :--- |
| **100만 req/월 (`0.38 QPS`)** | Serverless Hybrid (비동기 사유 `~$92/월`, Top-20 리랭킹 포함 `~$130-$150/월`) | Cloud Run 인메모리 + Firestore 스냅샷 | `~$99` | 유휴 비용 `$0` 유지, 인메모리 FAISS로 충분 |
| **1,000만 req/월 (`3.8 QPS`)** | Managed Vector + Redis (10% 리랭킹 `~$1,100-$1,500/월`, 5% 축소 시 `~$600-$900/월`) | **Memorystore (Redis)** 필수 도입 | `~$986` | Hot SKU 쓰기 경합 해소, Vector Search 2.0 도입, LLM 트리거 비율 5% 조정 검토 |
| **1억 req/월 (`38.6 QPS`)** | Dedicated Serving + Feature Store | Redis Cluster + Kafka/PubSub 비동기 집계 | `~$9,856` (10% 유지 시) | 전용 VM 고정비(`$420+`) 정당화, LLM은 PDP 코디 1-2% 또는 캐시 히트율 상향 필수 |

---

## 4. 시리즈를 마치며: 세 가지 모델이 함께 일하는 방식

6편의 실험과 아키텍처 검증이 보여 주는 결론은 ML 모델, Decision Model, LLM의 역할을 명확히 분리해 조합하는 구조가 정확도, 비즈니스 목표, 지연, 비용을 동시에 지킨다는 점입니다.

- **멀티모달 + 기존 ML 모델 (OpenCLIP/Gemini Embedding 2, ALS, Two-Tower, LightGBM)**: 수만 개 카탈로그에서 2ms 만에 후보를 추리고, 과거 행동과 계절, 사이즈 문맥을 결합해 보정된 클릭 확률(`ECE 0.00877`)을 예측합니다.
- **Decision Model (LinUCB/Thompson Sampling + 3-Pass Slate + OPE)**: 보정된 확률 위에 마진, 계절, 브랜드 다양성, 신상품 탐색(`0% → 19.5%`), 주력 사이즈 결품 패널티를 결합하고 Propensity 로깅과 A/B 가드레일로 안전하게 정책을 개선합니다.
- **LLM (Vertex AI Gemini)**: 온라인 홈 피드 직렬 경로에서 빠져, 1만 SKU당 `$2.18`의 오프라인 신상품 태깅, 고의도 코디 보완재 리랭킹(`Season-Fit@10 0.8506-0.8996`), 비동기 1줄 추천 사유 생성에 집중합니다.

전체 파이프라인 코드와 5개 실험 재현 스크립트, FastAPI 서빙 테스트는 [`hajekim/gougle-style`](https://github.com/hajekim/gougle-style) 레포지토리에 공개되어 있으며, 로컬 환경에서 과금 없이 바로 테스트해 볼 수 있습니다.
