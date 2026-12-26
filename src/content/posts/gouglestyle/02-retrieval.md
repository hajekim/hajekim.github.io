---
title: '[구오글스타일 RecSys 2/6] 4-Channel 후보 추출과 Cold-Start 복원'
pubDatetime: 2026-12-29T08:10:00+0900
description: 패션 추천 Stage 1에서 Popularity, Implicit ALS, OpenCLIP 벡터 검색, PyTorch Two-Tower
  4개 후보 추출 채널의 구현 코드(InfoNCE, LogQ, Weighted RRF, Hard Stockout Filter), 오프라인 대비 온라인
  인세션 Cold-Start User 폴백 구조, Filtered-ANN 확장과 한국 패션 실전 과제를 분석합니다.
categories:
- data
tags:
- RecSys
- Retrieval
- Two-Tower
- Implicit ALS
- OpenCLIP
- Cold-Start
- PyTorch
permalink: /gouglestyle/02-retrieval/
series: gouglestyle
seriesOrder: 2
---

추천 시스템에서 Stage 1(후보 추출, Retrieval)의 역할은 수만 개에서 수백만 개에 달하는 전체 카탈로그 중 사용자와 관련 있을 법한 상위 수백 개(기본 `top_k=200`, 채널당 `per_channel_k=250`)를 수 ms 안에 골라내는 것입니다. Stage 1에서 탈락한 상품은 뒤따르는 정교한 LightGBM 랭커나 Decision Model이 아무리 뛰어나도 사용자 화면에 노출될 수 없습니다.

구오글스타일 Stage 1([`style_models/retrieval.py`](https://github.com/hajekim/gougle-style/blob/main/style_models/retrieval.py))은 Popularity, Implicit ALS, OpenCLIP Visual, PyTorch Two-Tower 네 채널을 독립 실행하고 품절 Hard Filter와 Weighted RRF로 후보를 합칩니다. 아래에서 각 채널 구현과 [`eval/run_exp1_retrieval.py`](https://github.com/hajekim/gougle-style/blob/main/eval/run_exp1_retrieval.py)의 Held-Out T4 2,000명 테스트 결과, 오프라인 대비 온라인 비로그인 인세션 검색 구조, 그리고 한국 패션 실전 과제와 ANN 확장 기준을 살펴봅니다.

<!--more-->

> **시리즈 구성: 구오글스타일(GougleStyle) 패션 AI 추천 시스템 아키텍처 (6편 완결)**
> 1. **1편 (데이터와 멀티모달)**: [패션 추천 데이터셋과 멀티모달 임베딩](/gouglestyle/01-data-multimodal/)
> 2. **2편 (현재 글, Stage 1 후보 추출)**: 4-Channel 후보 추출과 Cold-Start 복원
> 3. **3편 (Stage 2 랭킹과 보정)**: [컨텍스트 랭킹(LightGBM)과 확률 보정](/gouglestyle/03-ranking/)
> 4. **4편 (Stage 4 LLM 역할과 한계)**: [추천에서 LLM의 역할과 지연, 비용 한계](/gouglestyle/04-llm-role/)
> 5. **5편 (Stage 3 Decision Model과 평가)**: [Decision Model 최적화, OPE와 A/B 가드레일](/gouglestyle/05-decision-model/)
> 6. **6편 (서빙 계약과 참조 아키텍처)**: [실시간 서빙 계약, 참조 아키텍처와 TCO](/gouglestyle/06-architecture/)

---

## 1. 단일 채널 추출의 한계와 4-Channel 구조

초기 추천 시스템은 협업 필터링(ALS)이나 Two-Tower 단일 모델로 시작하는 경우가 많습니다. 그러나 의류 도메인에서는 채널마다 잘 잡는 영역과 놓치는 영역이 뚜렷하게 갈립니다.

![Stage 1 4-Channel 후보 추출 아키텍처 및 Exp 1 벤치마크 결과](/assets/image/posts/gouglestyle/02a-stage1-multichannel-retrieval.svg)

구오글스타일 Stage 1은 `T1` 기간(`269,828`건 인터랙션) 데이터로만 학습하고 동결한 네 개 채널을 각각 호출해 재고 필터(`in_stock_mask`)를 통과한 후보(`per_channel_k=250`)를 모은 뒤, Weighted RRF(Reciprocal Rank Fusion, `rrf_k=60`)로 융합합니다. Exp 1에서는 `popularity=1.0`, `implicit_als=0.9`, `visual_multimodal=0.95`, `two_tower=0.7` 가중치를 적용했습니다.

**Popularity (인기도 기준선)**
- `T1` 기간 내 누적 구매가 많은 상위 인기 상품을 `log1p(count)` 기준으로 반환합니다.
- 구현이 단순하고 전체 평균 회수율이 높지만, 개인화가 없고 신상품(Cold-Start) 회수율은 `0.00%`입니다.

**Implicit ALS (행렬 분해 협업 필터링)**
- `implicit` 라이브러리 기반 64차원 잠재 요인 모델(`c_ui = 1 + 15.0 * r_ui`, `regularization=0.08`, `iterations=20`)입니다.
- 사용자와 상품 간 공동 구매 패턴을 빠르게 포착하지만, `T1`에 인터랙션이 0건인 신상품 1,541개 열은 영벡터(zero-vector)로 남아 내적 점수가 0이므로 회수율이 `0.00%`로 떨어집니다.

**Visual Multimodal (OpenCLIP 벡터 검색)**
- 사용자가 `T1`에서 구매한 최근 10개(`hist[-10:]`) 상품의 OpenCLIP 512차원 멀티모달 임베딩(`0.65 image + 0.35 text`)을 시간 감쇠(`decay=0.85`) 가중 평균해 사용자 시각 프로필 벡터를 만들고, 전체 재고 상품 벡터와 코사인 유사도(12,000 SKU 기준 Exact 내적)를 계산합니다.
- 구매 이력이 0건인 신상품도 이미지가 등록되는 즉시 후보군에 들어옵니다.

**PyTorch Two-Tower (64d)**
- 사용자 타워(`user_id` 64d 임베딩, T1 전체 이력 평균 멀티모달 프로필 투영)와 아이템 타워(OpenCLIP 임베딩 투영, 브랜드 ID 16d 임베딩, 정규화 로그 가격)를 64차원 공유 공간에 매핑해 In-Batch InfoNCE(`temperature=0.12`, `batch_size=512`, `lr=3e-3`)로 8 에폭 학습했습니다.
- 학습 직후 전체 사용자와 아이템 64차원 벡터를 오프라인 사전 계산해 두므로, 서빙 시 신경망 forward 없이 64차원 내적 1회만 수행해 추론 속도가 `0.16 ms`로 가장 빠릅니다.

### 1.1 PyTorch Two-Tower 구현, LogQ 보정과 Hard Negative Mining

[`style_models/retrieval.py`](https://github.com/hajekim/gougle-style/blob/main/style_models/retrieval.py)의 `_TwoTowerNet`은 사용자와 아이템을 L2 정규화된 64차원 벡터로 투영해 In-Batch Negative Cross-Entropy(InfoNCE) 손실로 학습합니다.

```python
class _TwoTowerNet(nn.Module):
    def __init__(self, num_users: int, mm_dim: int, num_brands: int, emb_dim: int = 64) -> None:
        super().__init__()
        self.user_id_emb = nn.Embedding(num_users + 1, emb_dim)
        self.user_hist_proj = nn.Linear(mm_dim, emb_dim)
        self.user_mlp = nn.Sequential(nn.Linear(emb_dim * 2, emb_dim), nn.ReLU(), nn.Linear(emb_dim, emb_dim))

        self.item_mm_proj = nn.Linear(mm_dim, emb_dim)
        self.brand_emb = nn.Embedding(num_brands + 1, 16)
        self.item_mlp = nn.Sequential(nn.Linear(emb_dim + 16 + 1, emb_dim), nn.ReLU(), nn.Linear(emb_dim, emb_dim))

    def encode_user(self, uid: torch.Tensor, hist_mm: torch.Tensor) -> torch.Tensor:
        u = torch.cat([self.user_id_emb(uid), self.user_hist_proj(hist_mm)], dim=-1)
        return F.normalize(self.user_mlp(u), dim=-1)

    def encode_item(self, mm: torch.Tensor, brand_idx: torch.Tensor, price_norm: torch.Tensor) -> torch.Tensor:
        x = torch.cat([self.item_mm_proj(mm), self.brand_emb(brand_idx), price_norm.unsqueeze(-1)], dim=-1)
        return F.normalize(self.item_mlp(x), dim=-1)
```

현재 구현은 표준 InfoNCE를 사용하지만, 대규모 프로덕션 카탈로그에서는 두 가지 보정이 추가로 필요합니다. 첫째, 배치 내 인기 상품이 음성으로 반복 등장해 과도한 페널티를 받는 샘플링 편향을 막기 위해 로짓에서 `log(Q(item))`을 빼는 **LogQ 보정**(Sampling Bias Correction)과 동일 상품 False Negative 마스킹을 적용합니다. 둘째, "블랙 울 코트"와 "네이비 양말"(Easy Negative)이 아니라 "블랙 울 코트"와 "블랙 패딩"(Semi-Hard Negative)을 구분하도록 오프라인 ANN에서 뽑은 Hard Negative를 혼합합니다.

```python
# Production LogQ Sampling Bias Correction + In-Batch False Negative Masking
log_q = torch.log(item_sampling_prob[bi].clamp_min(1e-12))
corrected_logits = logits - log_q.unsqueeze(0)
same_item = (bi.unsqueeze(1) == bi.unsqueeze(0)) & ~torch.eye(len(bi), dtype=torch.bool, device=device)
corrected_logits = corrected_logits.masked_fill(same_item, -1e9)
loss = F.cross_entropy(corrected_logits, labels)
```

### 1.2 선행 품절 Hard Stockout Filter와 Weighted RRF(`k=60`) 구현

패션 추천에서 품절 상품은 점수를 깎는 수준(Soft Penalty)으로 두지 않고 후보군 진입 단계에서 100% 차단합니다. 핵심은 **RRF 융합 이후가 아니라 각 채널의 `_top_k_from_scores()` 내부에서 먼저 차단**하는 순서입니다. 융합 이후에 품절을 빼면 품절 SKU가 채널별 Top-250 슬롯을 먼저 잠식해 유효 후보 풀이 줄어들기 때문입니다. 또한 전체 정렬 `O(N log N)` 대신 `np.argpartition`으로 `O(N + k log k)` 부분 분할을 수행하고, `sc > -1e8` 가드로 품절 마스킹 항목이 절대 반환되지 않게 막습니다.

```python
def _top_k_from_scores(
    scores: np.ndarray,
    catalog: CatalogIndex,
    user_id: str,
    top_k: int,
    *,
    exclude_seen: bool,
    apply_stock_filter: bool,
) -> list[tuple[str, float]]:
    sc = scores.copy()
    if apply_stock_filter:
        sc[~catalog.in_stock_mask] = -1e9
    if exclude_seen:
        seen = catalog.user_history.get(user_id)
        if seen:
            sc[seen] = -1e9
    k = min(top_k, len(sc))
    if k <= 0:
        return []
    part = np.argpartition(sc, -k)[-k:]
    ranked = part[np.argsort(sc[part])[::-1]]
    return [(catalog.item_ids[int(idx)], float(sc[int(idx)])) for idx in ranked if sc[int(idx)] > -1e8]

# MultiChannelFusionRetriever.recommend (rrf_k=60, per_channel_k=250)
fused: dict[str, float] = defaultdict(float)
for ret, weight in self.retrievers:
    recs = ret.recommend(
        user_id,
        top_k=self.per_channel_k,
        exclude_seen=exclude_seen,
        apply_stock_filter=apply_stock_filter,
    )
    for rank, (iid, _) in enumerate(recs, start=1):
        fused[iid] += weight / float(self.rrf_k + rank)
```

`Popularity(log1p)`, `ALS(비정규화 내적)`, `Visual(코사인 [-1, 1])`, `Two-Tower(L2 정규화 내적)`는 점수 분포와 스케일이 모두 다릅니다. Weighted RRF(`sum(w / (60 + rank))`)는 별도 점수 정규화 없이도 순위 역수 합으로 안정적 융합이 가능하며, `rrf_k=60`은 단일 채널 1위 편중보다 여러 채널이 공통으로 올린 합의(Consensus) 상품을 우대합니다.

---

## 2. Exp 1 벤치마크 결과: 전체 Recall, Cold-Start 복원과 브랜드 쏠림

`T1`에서 학습한 4개 채널과 멀티채널 융합(`multi_channel_fusion`)을 미래 시점인 `Held-Out T4` 사용자 `2,000`명(재고 보유 양성 기준, Cold-Start 구매자 `1,000`명 + Warm 전용 구매자 `1,000`명 50:50 층화 샘플링, `seed=42`)에 대해 `top_k=50`으로 평가한 결과는 아래와 같습니다([`eval/results/exp1_retrieval.json`](https://github.com/hajekim/gougle-style/blob/main/eval/results/exp1_retrieval.json)).

| 추출기 (Retriever) | Recall@20 | Recall@50 | NDCG@10 | Cold Recall@50 | Cold NDCG@10 | Max Brand Share@10 | p50 / p95 지연 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `popularity` | 5.37% | 7.61% | 0.0373 | **0.00%** | 0.0000 | 19.9% | 0.26 / 0.32 ms |
| `implicit_als` | 2.93% | 4.92% | 0.0116 | **0.00%** | 0.0000 | 21.2% | 0.35 / 0.39 ms |
| `visual_multimodal` | 1.73% | 2.87% | 0.0059 | **3.35%** | **0.0072** | 26.5% | 1.15 / 1.26 ms |
| `two_tower` | 1.27% | 2.46% | 0.0042 | **3.00%** | 0.0057 | 26.0% | 0.16 / 0.20 ms |
| `multi_channel_fusion` | 4.16% | **7.69%** | 0.0152 | **2.70%** | 0.0017 | 23.6% | 1.99 / 2.20 ms |

테스트 결과는 단일 채널의 사각지대와 융합의 트레이드오프를 분명하게 보여 줍니다.

1. **희소한 의류 데이터에서 Popularity는 높은 기준선이며, Two-Tower 단독(`2.46%`)이 낮은 원인은 세 가지입니다.** 77,915명 × 269,828건(사용자당 평균 3.46건)의 희소성에서 78k `user_id_emb`가 8 에폭만에 충분히 수렴하기 어렵고, LogQ 미적용 In-Batch Negative가 인기 상품을 과도하게 억누르며, Visual 채널과 달리 최근 10개 시간 감쇠 대신 T1 전체 단순 평균 프로필을 썼기 때문입니다. 반면 인기도 억압 효과 덕분에 신상품 구간(`Cold Recall@50 3.00%`)은 상대적으로 잘 버텼습니다.
2. **Popularity와 ALS는 Cold-Start 신상품에서 `0.00%`로 떨어집니다.** 시즌 신상품 1,541개에 대해 두 채널은 후보에 한 건도 올리지 못했으나, `visual_multimodal`(`3.35%`)과 `two_tower`(`3.00%`)가 신상품 후보를 복원했습니다.
3. **Multi-Channel Fusion은 `Recall@50` 최고치(`7.69%`, ALS 단독 대비 `+56.3%`)와 `Cold Recall@50`(`2.70%`)을 함께 확보하지만, 신상품 상위 순위(`Cold NDCG@10 0.0017`)는 아직 낮습니다.** 신상품이 20-50위권 후보 풀에는 들어왔지만 Popularity, ALS 합의 상품에 밀려 1-10위 상단에는 오르지 못한 상태이며, 시각 채널 단독의 `Max Brand Share@10`(`26.5%`)처럼 동일 브랜드 쏠림도 남습니다. 이 두 숙제를 3편(Stage 2)과 5편(Stage 3)이 해결합니다.
4. **지연과 운영 관측성**: 4개 채널 순차 호출 + RRF 병합 지연은 `p50 1.99 ms`, `p95 2.20 ms`입니다. 프로덕션 Stage 1에서는 단일 Recall 외에도 **채널별 고유 기여율(Unique Contribution Rate)**, **채널 간 Jaccard 중복률**, 그리고 **Funnel Recall Ceiling**(Stage 1 Top-200 밖 상품은 후속 단계에서 복구 불가)을 함께 모니터링합니다.

---

## 3. 오프라인 대비 온라인 Cold-Start User, 한국 패션 실전 과제와 ANN 전환

### 3.1 오프라인 4채널 vs 온라인 서빙(인세션 Cold-Start User)과 3중 폴백 편향

오프라인 Exp 1(`run_exp1_retrieval.py`)과 온라인 FastAPI 서빙([`style_api/app.py`](https://github.com/hajekim/gougle-style/blob/main/style_api/app.py))은 채널 구성이 다릅니다. 온라인 서빙은 명시적 `popularity` 채널을 빼고 `als(1.0)`, `vis(0.9)`, `tt(0.85)` 3개 기본 채널(`top_k=120` → RRF `Top-60`)로 구성하며, 비로그인 신규 방문자가 최근 클릭 상품(`session_item_ids`, 1-10개)을 보내면 `_in_session_visual_retrieve()`가 4번째 동적 채널(`weight=1.1`)로 합류합니다.

```python
# style_api/app.py: Anonymous / Cold-Start User in-session visual retrieval
def _in_session_visual_retrieve(self, session_item_ids: list[str], top_k: int = 120) -> list[tuple[str, float]]:
    idxs = [self.catalog.item_to_idx[iid] for iid in session_item_ids if iid in self.catalog.item_to_idx]
    if not idxs:
        return []
    uvec = self.catalog.embeddings[idxs].mean(axis=0)
    uvec = uvec / max(float(np.linalg.norm(uvec)), 1e-8)
    scores = (self.catalog.embeddings @ uvec).astype(np.float32, copy=True)
    scores[~self.catalog.in_stock_mask] = -1e9
    for i in idxs:
        scores[i] = -1e9
    k = min(top_k, len(scores))
    part = np.argpartition(scores, -k)[-k:]
    ranked = part[np.argsort(scores[part])[::-1]]
    return [(self.catalog.item_ids[int(i)], float(scores[int(i)])) for i in ranked if scores[int(i)] > -1e8]
```

여기서 실제 코드의 미묘한 운영 함정이 하나 드러납니다. `T1` 이력이 없는 Cold-Start User가 들어오면 `als`, `vis`, `tt` 3개 기본 채널이 내부적으로 **모두 `PopularityRetriever`로 폴백**되므로, RRF 안에서 Popularity가 사실상 `1.0 + 0.9 + 0.85 = 2.75`의 가중치를 차지해 `session_recs(1.1)`보다 두 배 이상 강해집니다. 프로덕션에서는 `is_cold_start_user` 분기 시 중복 폴백을 제거해 `popularity` 1회(`0.6`) + `session_recs`(`1.5`) 조합으로 전환해야 인세션 클릭 반응성이 즉시 살아납니다.

### 3.2 한국 패션 커머스의 Stage 1 실전 과제 네 가지

1. **옵션, 사이즈 단위 품절("황금 사이즈 깨짐")**: 현재 `in_stock_global`은 SKU 전체 품절만 차단하지만, 무신사나 29CM 현장에서는 남성 L/XL이나 여성 S/M 등 주력 사이즈만 빠진 상품이 흔합니다. 프로덕션에서는 로그인 사용자의 선호 사이즈가 등록된 경우 `size_in_stock_mask` 프리필터를 Stage 1에 적용하고, 미등록 사용자는 Stage 2/3의 `core_size_ratio` 패널티로 처리하는 2단계 방어를 씁니다.
2. **시즌 드롭과 급상승 트렌드**: SS/FW 드롭, 무진장 블랙프라이데이, 인플루언서 착장 바이럴은 정적 T1 누적 인기도로 잡을 수 없습니다. 프로덕션 Stage 1에는 `1시간 / 6시간 / 24시간` 슬라이딩 윈도우 기반 **실시간 Trending 채널**과 **세션 공출현 그래프(Swing, Item2Vec, SASRec)** 채널을 함께 둡니다.
3. **다중 스타일 취향(Centroid Collapse)**: 한 사용자가 미니멀 출근룩과 스트릿 주말룩을 동시에 소비하면 단일 평균 벡터(`mean(axis=0)`)가 두 스타일의 중간점으로 뭉개집니다. 대형 패션 몰은 **Multi-Interest User Tower** (MIND, ComiRec)로 사용자당 `K=3-4`개 관심 벡터를 뽑아 각각 검색한 뒤 병합합니다.
4. **실시간 재고 CDC와 병렬 Fan-out 서빙**: 인기 드롭 품절 시 배치 인덱스 갱신을 기다리면 품절 노출 장애가 발생하므로, 주문 DB CDC(Pub/Sub, Kafka)로 Redis 비트셋이나 Vector Search 2.0 스트리밍 메타데이터를 5초 이내에 갱신합니다. 또한 4개 채널을 비동기 병렬 Fan-out(`asyncio`, gRPC)으로 호출해 전체 지연을 `max(channel_p99) + merge`로 줄이고, 특정 채널이 `15 ms` 타임아웃을 넘기면 응답이 도착한 채널만으로 RRF를 완성하는 Graceful Degradation을 적용합니다.

### 3.3 Exact 행렬곱에서 근사 최근접 탐색(ANN)으로 넘어가는 시점

현재 `style_models/retrieval.py`는 12,000 SKU × 512차원(약 24.6 MB) 규모이므로 NumPy Exact 행렬곱(`embeddings @ uvec`)으로 `1.15 ms`에 전수 탐색을 끝냅니다. 카탈로그 규모에 따라 검색 엔진 선택 기준이 달라집니다.

| 카탈로그 규모 | 권장 검색 엔진 | 메모리 / 지연 특성 | 트레이드오프 및 Filtered-ANN 주의점 |
| :--- | :--- | :--- | :--- |
| **1만 - 10만 SKU** | NumPy Exact / FAISS Flat (`IndexFlatIP`) | 512d 기준 `20-200 MB`, `1-8 ms` | Recall 손실 `0%`, 별도 벡터 DB 운영비 없음 |
| **10만 - 100만 SKU** | FAISS HNSW / IVF-PQ 또는 Vector Search 2.0 | `5-15 ms` (근사 탐색) | `efSearch` 튜닝에 따라 Exact 대비 Recall `1-3%p` 트레이드오프 |
| **100만 SKU 이상** | Vertex AI Vector Search 2.0 / ScaNN 분산 샤딩 | 수평 확장, 비트맵 프리필터링 필수 | 포스트필터링 시 후보 고갈 위험, 반대로 HNSW 프리필터 선택도 `< 5%` 구간에서는 그래프 단절로 지연 급증 → Exact/IVF 하이브리드 폴백 필요 |

---

## 4. Stage 1 RRF 점수의 한계와 Stage 2의 역할

Exp 1에서 `multi_channel_fusion`은 `Recall@50 7.69%`로 가장 넓은 후보를 건져 올렸지만, 상위 10개 정밀 순위를 재는 `NDCG@10`은 `0.0152`로 단순 `popularity`(`0.0373`)의 절반에도 미치지 못합니다.

1. **RRF 점수는 순위 역수 합입니다.** `sum(weight / (60 + rank))`는 채널 간 스케일 차이를 없애 후보를 합치는 데는 효과적이지만, 원본 코사인 유사도 크기 정보가 사라지고 실제 클릭 확률 `P(click|u, i, ctx)`로 보정되지 않습니다.
2. **현재 시점 문맥과 개인 선호 제약이 빠져 있습니다.** Stage 1은 1월 겨울과 8월 여름을 구분하지 않고, 사용자의 평소 구매 가격대나 브랜드 친화도, 주력 사이즈 가용 비율도 반영하지 못합니다.

다음 3편에서는 Stage 1이 건져 올린 후보군에 시점 누수를 차단한 19개 피처를 결합해 LightGBM으로 랭킹을 수행합니다. 이어서 Isotonic 확률 보정의 수학적 메커니즘과 Gain `0.0%` 피처 진단, Multi-Task 확장, 그리고 Training-Serving Skew 대응까지 Stage 2 전체 설계를 다룹니다.
