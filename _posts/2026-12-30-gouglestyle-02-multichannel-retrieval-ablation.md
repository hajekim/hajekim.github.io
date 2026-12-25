---
layout: post
title: "[구오글스타일 RecSys 2/6] 4-Channel 후보 추출과 Cold-Start 복원"
date: 2026-12-30 08:00:00 +0900
categories: data
tags: ["RecSys", "Retrieval", "Two-Tower", "Implicit ALS", "OpenCLIP", "Cold-Start", "PyTorch"]
description: "패션 추천 Stage 1에서 Popularity, Implicit ALS, OpenCLIP Visual, PyTorch Two-Tower 4개 후보 추출 채널의 구현 코드(InfoNCE, Weighted RRF, Hard Stockout Filter), Cold-Start User 인세션 검색, Exact vs ANN 전환 기준, 그리고 Exp 1 벤치마크 결과를 분석합니다."
permalink: /gouglestyle/02-retrieval/
---

추천 시스템에서 Stage 1(후보 추출, Retrieval)의 역할은 수만 개에서 수백만 개에 달하는 전체 카탈로그 중 사용자와 관련 있을 법한 상위 수백 개(기본 `top_k=200`, 채널당 `per_channel_k=250`)를 수 밀리초 안에 골라내는 것입니다. Stage 1에서 탈락한 상품은 뒤따르는 정교한 LightGBM 랭커나 Decision Model이 아무리 뛰어나도 사용자 화면에 노출될 수 없습니다.

2편에서는 [`style_models/retrieval.py`](https://github.com/hajekim/gougle-style/blob/main/style_models/retrieval.py)에 구현한 네 가지 독립 추출 채널(Popularity, Implicit ALS, OpenCLIP Visual Multimodal, PyTorch Two-Tower)과 가중치 RRF 융합, 품절 Hard Filter 코드를 살펴보고, [`eval/run_exp1_retrieval.py`](https://github.com/hajekim/gougle-style/blob/main/eval/run_exp1_retrieval.py)의 Held-Out T4 2,000명 테스트 결과와 Cold-Start User(비로그인 인세션) 및 ANN 확장 기준을 정리합니다.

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
- `T1` 기간 내 누적 구매가 많은 상위 인기 상품을 반환합니다.
- 구현이 단순하고 전체 평균 회수율이 높지만, 개인화가 없고 신상품(Cold-Start) 회수율은 0%입니다.

**Implicit ALS (행렬 분해 협업 필터링)**
- `implicit` 라이브러리 기반 64차원 잠재 요인 모델(`confidence=15.0`, `regularization=0.08`, `iterations=20`)입니다.
- 사용자와 상품 간 공동 구매 패턴을 빠르게 포착하지만, `T1`에 인터랙션이 없는 신상품 1,541개는 잠재 벡터가 없어 회수율이 0%로 떨어집니다.

**Visual Multimodal (OpenCLIP ANN)**
- 사용자가 `T1`에서 구매한 최근 10개(`hist[-10:]`) 상품의 OpenCLIP 512차원 이미지+텍스트 임베딩을 시간 감쇠(`decay=0.85`) 가중 평균해 사용자 시각 프로필 벡터를 만들고, 전체 재고 상품 벡터와 코사인 유사도를 계산합니다.
- 구매 이력이 0건인 신상품도 이미지가 등록되는 즉시 후보군에 들어옵니다.

**PyTorch Two-Tower (64d)**
- 사용자 타워(`user_id` 64d 임베딩, T1 평균 멀티모달 프로필 투영)와 아이템 타워(OpenCLIP 임베딩 투영, 브랜드 ID 16d 임베딩, 정규화 로그 가격)를 64차원 공유 공간에 매핑해 In-Batch InfoNCE(`temperature=0.12`, `batch_size=512`, `lr=3e-3`)로 8 에폭 학습했습니다.
- 학습 직후 전체 사용자와 아이템 64차원 벡터를 오프라인 사전 계산해 두므로, 서빙 시 신경망 forward 없이 64차원 내적 1회만 수행해 추론 속도가 `0.16ms`로 가장 빠릅니다.

### 1.1 PyTorch Two-Tower 구현과 LogQ 인기 편향 보정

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

In-Batch Negative 방식은 미니배치 안의 다른 양성 샘플을 음성(Negative)으로 재사용하므로 학습이 빠르지만, 노출 빈도가 높은 인기 상품이 음성으로도 자주 등장해 과도하게 페널티를 받는 샘플링 편향이 생깁니다. 구오글스타일 PoC는 표준 InfoNCE로 단순화했으며, 프로덕션 대규모 카탈로그에서는 로짓에서 `log(Q(item))`을 빼는 **LogQ 보정**(Sampling Bias Correction)이나 Mixed Negative Sampling(배치 내 음성 + 균등 랜덤 음성)을 추가해 인기 상품과 롱테일 상품 간 균형을 맞춥니다.

### 1.2 품절 상품 Hard Stockout Filter와 Weighted RRF 구현

패션 추천에서 품절 상품은 점수를 약간 깎는(Soft Penalty) 대상이 아니라 후보군 진입 자체를 막는 하드 제약입니다. `CatalogIndex`는 재고 보유 마스크(`in_stock_mask`)를 유지하고, 각 채널의 점수 계산 직후 `_top_k_from_scores()`가 품절 SKU 593개와 이미 본 상품에 `-1e9`를 마스킹해 후보군에서 100% 배제합니다.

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
    return [(catalog.item_ids[i], float(sc[i])) for i in ranked if sc[i] > -1e8]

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

---

## 2. Exp 1 벤치마크 결과: 전체 Recall vs Cold-Start 복원력

`T1`에서 학습한 4개 채널과 멀티채널 융합(`multi_channel_fusion`)을 미래 시점인 `Held-Out T4` 사용자 `2,000`명(재고 보유 양성 기준, Cold-Start 구매자 `1,000`명 층화 포함)에 대해 `top_k=50`으로 평가한 결과는 아래와 같습니다.

| 추출기 (Retriever) | Recall@20 | Recall@50 | NDCG@10 | MRR@20 | Cold Recall@20 | Cold Recall@50 | Unique Brands@10 | p50 지연 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `popularity` | 5.37% | 7.61% | 0.0373 | 0.0515 | **0.00%** | **0.00%** | 9.01 | 0.26 ms |
| `implicit_als` | 2.93% | 4.92% | 0.0116 | 0.0133 | **0.00%** | **0.00%** | 8.57 | 0.35 ms |
| `visual_multimodal` | 1.73% | 2.87% | 0.0059 | 0.0078 | **2.35%** | **3.35%** | 7.99 | 1.15 ms |
| `two_tower` | 1.27% | 2.46% | 0.0042 | 0.0055 | **2.10%** | **3.00%** | 8.00 | 0.16 ms |
| `multi_channel_fusion` | 4.16% | **7.69%** | 0.0152 | 0.0175 | **1.25%** | **2.70%** | 8.33 | 1.99 ms |

Exp 1 결과에서 네 가지 특징이 확인됩니다.

1. **희소한 실제 의류 데이터에서는 Popularity가 높은 기준선을 형성합니다.** 12,000개 상품에 98,000명 사용자가 흩어진 롱테일 환경에서 단일 `implicit_als`(`Recall@50 4.92%`)나 `two_tower`(`2.46%`)는 단순 `popularity`(`7.61%`)의 전체 Recall을 혼자 넘기 어렵습니다. 오프라인 벤치마크에서 Popularity 기준선을 빼고 모델을 보고하면 착시가 생깁니다.
2. **그러나 Popularity와 ALS는 Cold-Start 신상품에서 0.00%로 떨어집니다.** 시즌 신상품 1,541개에 대해 `popularity`와 `implicit_als`는 후보에 한 건도 올리지 못했습니다. 반면 이미지 기반 `visual_multimodal`은 `Cold Recall@20 2.35%`, `Cold Recall@50 3.35%`를 기록했고, `two_tower` 역시 `Cold Recall@50 3.00%`로 신상품을 안정적으로 끌어올렸습니다.
3. **Multi-Channel Fusion은 전체 `Recall@50` 최고치(`7.69%`)와 신상품 복원(`Cold Recall@50 2.70%`)을 동시에 달성합니다.** 표에서 `multi_channel_fusion`은 상위 순위(`Recall@20 4.16%`, `NDCG@10 0.0152`)에서는 `popularity`보다 낮고, Cold-Start 단독 회수율(`2.70%`)은 `visual_multimodal`(`3.35%`)보다 소폭 낮습니다. Stage 1은 Stage 2에 넘길 넓은 후보 풀(`@50-@200`)에 기존 인기 상품과 신상품을 고르게 담는 구간이므로, `implicit_als` 단독 대비 `Recall@50`을 `+56.3%` 높이면서 신상품 사각지대를 해소한 융합 전략이 유리합니다.
4. **4개 채널을 순차 호출하고 RRF 융합과 품절 필터링까지 끝내는 p50 지연은 `1.99ms`입니다.** 각 채널 p50 합(`0.26 + 0.35 + 1.15 + 0.16 = 1.92ms`)에 병합 오버헤드 약 `0.07ms`가 더해진 수치로, 12,000 SKU 규모에서는 단일 프로세스 인메모리 연산만으로 온라인 서빙 지연 예산(50ms)의 4% 미만만 사용합니다.

---

## 3. 실무 확장: Cold-Start User(인세션)와 Exact vs ANN 전환 기준

오프라인 실험은 과거 구매 이력이 있는 사용자와 신상품(Cold-Start Item) 중심으로 평가하지만, 실제 패션 앱 트래픽의 상당수는 비로그인 방문자나 첫 구매 전 신규 회원(Cold-Start User)입니다.

### 3.1 비로그인, 신규 사용자를 위한 인세션(In-Session) 시각 검색

`T1` 학습 이력이 없는 사용자가 들어오면 ALS와 Two-Tower의 사용자 ID 임베딩은 기본값이나 Popularity로 폴백됩니다. 이를 보완하기 위해 [`style_api/app.py`](https://github.com/hajekim/gougle-style/blob/main/style_api/app.py)의 `_in_session_visual_retrieve()`는 사용자가 방금 클릭한 1-10개 상품(`session_item_ids`)의 OpenCLIP 임베딩을 즉석 평균 내어 4번째 동적 채널(가중치 `1.1`)로 RRF에 합류시킵니다. 로그인하지 않은 방문자도 겨울 코트 두 벌만 클릭하면 다음 새로고침부터 즉시 유사 실루엣의 재고 상품이 후보군에 반영됩니다.

### 3.2 NumPy Exact 행렬곱에서 근사 최근접 탐색(ANN)으로 넘어가는 시점

현재 `style_models/retrieval.py`는 12,000 SKU × 512차원(`~24 MB`) 규모이므로 NumPy Exact 행렬곱(`embeddings @ uvec`)으로 `1.15ms`에 전수 탐색을 끝냅니다. 카탈로그 규모별 전환 기준은 다음과 같습니다.

| 카탈로그 규모 | 권장 검색 엔진 | 메모리 / 지연 특성 | 트레이드오프 |
| :--- | :--- | :--- | :--- |
| **1만 - 10만 SKU** | NumPy Exact / FAISS Flat (`IndexFlatIP`) | 512d 기준 `20-200 MB`, `1-8 ms` | Recall 손실 0%, 별도 벡터 DB 운영비 없음 |
| **10만 - 100만 SKU** | FAISS HNSW / IVF-PQ 또는 Vector Search 2.0 | `5-15 ms` (근사 탐색) | `efSearch` 튜닝에 따라 Exact 대비 Recall 1-3%p 트레이드오프 |
| **100만 SKU 이상** | Vertex AI Vector Search 2.0 / ScaNN 분산 샤딩 | 수평 확장, 품절 메타데이터 프리필터링 필수 | 포스트필터링 시 품절 비율만큼 후보 고갈 위험 → 프리필터 인덱스 구성 |

---

## 4. Stage 1 점수를 Stage 2 랭커에 그대로 넘기면 안 되는 이유

Exp 1에서 `multi_channel_fusion`은 `Recall@50 7.69%`로 가장 넓은 후보를 건져 올렸지만, 상위 10개 정밀 순위를 재는 `NDCG@10`은 `0.0152`로 단순 `popularity`(`0.0373`)의 절반에도 미치지 못합니다. 원인은 두 가지입니다.

1. **RRF 점수는 순위 역수 합입니다.** `sum(weight / (60 + rank))`는 채널 간 스케일 차이를 없애 후보를 합치는 데는 효과적이지만, 원본 코사인 유사도 크기 정보가 사라지고 실제 클릭 확률 `P(click|u, i, ctx)`로 보정되지 않습니다.
2. **현재 시점 문맥과 개인 선호 제약이 빠져 있습니다.** Stage 1은 1월 겨울과 8월 여름을 구분하지 않고, 사용자의 평소 구매 가격대나 브랜드 친화도, 주력 사이즈 가용 비율도 반영하지 못합니다.

다음 3편에서는 Stage 1이 건져 올린 후보군에 시점 누수를 차단한 19개 피처를 결합해 LightGBM으로 랭킹을 수행하고, Isotonic 확률 보정과 Multi-Task 확장, Training-Serving Skew 대응을 포함한 Stage 2 설계를 다룹니다.
