---
title: '[구오글스타일 RecSys 1/7] 패션 추천 데이터셋과 멀티모달 임베딩'
pubDatetime: 2026-12-29T08:00:00+0900
description: 구오글스토어(B2E)와 구오글샵(B2C)에 이은 패션 AI 추천 시스템 시리즈 1편으로, 실제 의류 12,000 SKU 기반
  4-Window 시계열 분할과 3종 누수 차단, 한국 계절 및 사이즈 오버레이 코드, 한국 패션 실무 경계, 그리고 OpenCLIP Late Fusion과
  Vertex AI Gemini Embedding 2 비교 결과를 정리합니다.
categories:
- data
tags:
- RecSys
- Multimodal
- OpenCLIP
- Vertex AI
- Fashion AI
- Out-of-Time Evaluation
- Google Cloud
permalink: /gouglestyle/01-data-multimodal/
series: gouglestyle
seriesOrder: 1
---

실제 의류 데이터로 추천 파이프라인을 돌려보면 문서 설계 단계에서 놓치기 쉬운 데이터 구조와 평가 방식의 문제가 먼저 드러납니다. 무작위(Random) 8:2 분할로 학습한 추천 모델은 미래 구매 이력과 인기 편향이 학습 셋에 스며들어 오프라인 지표가 과대평가됩니다. 반대로 실제 패션 커머스 현장에서는 매주 수백 개의 신상품(Cold-Start SKU)이 입고되고, 계절이 바뀔 때마다 여름 반팔에서 겨울 패딩으로 수요가 이동하며, 인기 상품의 주력 사이즈가 수시로 품절됩니다.

구오글스토어(B2E 7편)와 구오글샵(B2C 6편)에 이어 **구오글스타일(GougleStyle)** 시리즈에서는 같은 리테일 도메인 위에 패션 의류 AI 추천 시스템을 구축하고 테스트합니다. 동반 레포지토리 [`blog-labs/gougle-style`](https://github.com/hajekim/blog-labs/tree/main/gougle-style)을 기준으로 ML 모델(ALS, Two-Tower, LightGBM), Decision Model(Contextual Bandit, 다목적 슬레이트 최적화), 멀티모달 및 LLM 모델, 그리고 실시간 서빙 아키텍처의 역할을 나누어 실험으로 확인합니다. 1편에서는 **4-Window 시계열 분할과 3종 누수 차단**, **한국 패션 도메인 제약 오버레이 구현**, **공개 데이터셋과 한국 패션 실무 간 경계**, 그리고 **OpenCLIP Late Fusion과 Vertex AI Gemini Embedding 2 비교 결과**를 다룹니다.

<!--more-->

---

## 1. 패션 의류 추천의 네 가지 제약과 4-Stage 파이프라인

전자제품이나 생필품 추천은 스펙 비교와 재구매 주기가 핵심이지만, 의류 추천에는 네 가지 고유한 제약이 동시에 작용합니다.

| 패션 도메인 제약 | 현장에서 발생하는 문제 | 파이프라인 반영 위치 |
| :--- | :--- | :--- |
| **시각적 유사성 (Visual Taste)** | 텍스트 제목만으로는 핏, 소재, 실루엣, 컬러 톤 구분 불가 | 오프라인 멀티모달 임베딩 + Stage 1 Visual 벡터 검색 |
| **뚜렷한 계절성 (Seasonality)** | 1월 영하 날씨에 여름 린넨 셔츠 노출 시 클릭률, 신뢰도 동시 하락 | 서울 월별 기온표 기반 `season_fit` 피처 + Stage 2/3 반영 |
| **짧은 수명과 신상품 비중 (Cold-Start)** | 매 시즌 신상품은 클릭, 구매 이력이 0건이라 협업 필터링 후보에서 제외 | Visual/Two-Tower 후보 복원 + Stage 3 Bandit 탐색 쿼터 |
| **브랜드, 마진, 품절 제약 (Business Constraints)** | 클릭 확률(CTR) 1위 상품만 나열하면 한 브랜드 도배, 저마진 편중, 품절 노출 발생 | Stage 1 품절 Hard Filter + Stage 3 다목적 슬레이트 최적화 |

이 네 가지 문제를 단일 모델 하나로 풀려고 하면 모델이 무거워지거나 목표가 충돌합니다. 구오글스타일 파이프라인은 역할을 네 단계로 분리합니다.

1. **Stage 1 (Multi-Channel Retrieval + Hard Filter)**: 전체 카탈로그에서 로컬 인메모리 기준 수 ms 이내에 후보 200-300개를 추리고 품절 SKU를 즉시 제거합니다.
2. **Stage 2 (Calibrated LightGBM Ranker)**: 후보 200-300개에 계절 적합도, 브랜드 및 가격 친화도, 사이즈 가용 비율, 시각 유사도 피처를 결합해 보정된 클릭 확률 `P(click)`을 예측합니다.
3. **Stage 3 (Decision Model)**: 보정된 `P(click)`을 입력받아 Contextual Bandit(LinUCB, Thompson Sampling)과 3-Pass 슬레이트 최적화로 마진, 계절성, 브랜드 다양성, 신상품 탐색을 균형 있게 배치해 Top-10을 확정합니다.
4. **Stage 4 (Offline & Triggered LLM)**: LLM은 온라인 홈 피드 직렬 경로에서 빼고, 오프라인 신상품 속성 태깅과 고의도 코디 질의, 비동기 1줄 추천 사유 생성에만 배치합니다.

---

## 2. 4-Window 시계열 분할과 3종 시점 누수 차단 설계

다단계(Multi-Stage) 추천 시스템에서는 세 가지 시점 누수(Data Leakage)를 모두 막아야 오프라인 평가가 온라인 지표와 어긋나지 않습니다.

- **미래 시점 누수 (Temporal Leakage)**: 무작위 8:2 분할 시 미래 트렌드와 인기 편향이 학습 셋에 그대로 유입되는 문제입니다.
- **캐스케이드 스태킹 누수 (Cascade Overfitting)**: Stage 1(ALS, Two-Tower)과 Stage 2(LightGBM)를 같은 `T1` 기간으로 학습하면, 랭커가 이미 정답을 암기한 Stage 1 점수 피처에만 과적합합니다.
- **확률 보정 과적합 (Calibration Leakage)**: Isotonic Regression을 랭커 학습 셋(`T2`)에 피팅하면 과신(Overconfident) 확률이 나오므로, 별도 검증 창(`T3`)을 분리해야 외표본 ECE를 정확히 맞출 수 있습니다.

![4-Window 시계열 분할과 패션 멀티모달 임베딩 파이프라인](/assets/image/posts/gouglestyle/01a-fashion-recsys-4window-multimodal.svg)

구오글스타일은 Hugging Face에 공개된 벤치마크 데이터셋인 [McAuley-Lab/Amazon-Reviews-2023](https://huggingface.co/datasets/McAuley-Lab/Amazon-Reviews-2023) (`Clothing_Shoes_and_Jewelry`, 5-core timestamp) 원천에서 실제 의류 상품 `12,000` SKU(`4,557`개 브랜드)와 `98,376`명 사용자의 인터랙션 `459,908`건을 추출해 아래 네 구간으로 분할했습니다.

| 시계열 창 (Window) | 기간 | 인터랙션 수 (제거 후) | 고유 사용자 / 상품 수 | 타임스탬프 분위 (제거 전) | 파이프라인 용도 |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **T1 (Base History)** | `2019-01-01` - `2022-04-05` | 269,828 | 77,915 / 9,222 | 60% | Stage 1 추출기(ALS, Visual, Two-Tower) 학습 후 동결 |
| **T2 (Ranker Train)** | `2022-04-05` - `2022-08-27` | 67,241 | 37,487 / 8,253 | 15% | Stage 2 LightGBM 랭커 학습 (T1 기준 인과 피처만 사용) |
| **T3 (Calibration)** | `2022-08-27` - `2022-11-25` | 44,945 | 25,703 / 7,993 | 10% | Isotonic 확률 보정 피팅 및 Early Stopping 검증 |
| **T4 (Held-Out Test)** | `2022-11-25` - `2023-09-08` | 77,894 | 35,810 / 10,200 | 15% | 전체 최종 오프라인 평가 및 Bandit 시뮬레이션 |

`60/15/10/15%`는 Cold-Start 신상품 이력 `59,385`건을 `T1-T3`에서 삭제하기 전 타임스탬프 분위 기준이며, 삭제 후 최종 비중은 `58.7% / 14.6% / 9.8% / 16.9%`입니다.

### 2.1 스트리밍 수집, 반복 k-core 프루닝과 Cold-Start 신상품 격리

[`style_data/dataset_builder.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/style_data/dataset_builder.py)는 17 GB 원천 메타데이터 JSONL을 통째로 내려받지 않고 `requests.get(..., stream=True)`로 유효한 상품명과 이미지 URL(`large` → `hi_res` → `thumb` 우선순위)을 가진 상위 `80,000` SKU만 스트리밍 수집합니다. 이어서 5-core 타임스탬프 CSV에서 `rating >= 3.0`, `2019-01-01 UTC` 이후 이력만 남기고 `(user_id, item_id)` 첫 인터랙션 기준으로 중복을 제거합니다. 그다음 3-pass 반복 k-core 프루닝(`min_item_interactions=5`, `min_user_interactions=4`)으로 빈도 상위 `12,000` SKU를 확정합니다. 이 프루닝과 상위 SKU 선별은 시계열 분할 전 전체 기간(`T1-T4`) 기준으로 수행되므로 경미한 Transductive 생존 편향이 남으며, 3절의 경계 조건과 함께 해석합니다.

신상품 입고 환경을 재현하기 위해 `T4` 구간에 등장하는 `10,200` SKU 중 SHA-256 결정론 해시(`_is_cold_start_item`)로 15%를 타깃 샘플링해 전체 12,000 SKU의 약 12.8%(T4 등장 상품 기준 15.1%)에 해당하는 `1,541`개 상품을 Cold-Start 신상품으로 지정했습니다. 이 1,541개 상품이 `T1`, `T2`, `T3` 구간에 남긴 과거 인터랙션 `59,385`건을 전부 삭제한 뒤 `T4` 평가 구간에만 처음 등장시킵니다.

```python
# style_data/dataset_builder.py: 4-Window quantile split + strict Cold-Start stripping
q60, q75, q85 = np.quantile(df["timestamp_ms"].to_numpy(), [0.60, 0.75, 0.85])
df["window"] = np.where(
    df["timestamp_ms"] <= q60,
    "T1",
    np.where(df["timestamp_ms"] <= q75, "T2", np.where(df["timestamp_ms"] <= q85, "T3", "T4")),
)
t4_items = set(df.loc[df["window"] == "T4", "item_id"].unique())
cold_items = {iid for iid in t4_items if _is_cold_start_item(iid, ratio=cold_start_ratio)}

# Strip ALL historical rows of Cold-Start SKUs from T1-T3 (59,385 rows removed)
df = df[~((df["window"].isin(["T1", "T2", "T3"])) & (df["item_id"].isin(cold_items)))].copy()
```

### 2.2 한국 패션 도메인 제약 오버레이 구현

공개 리뷰 데이터셋에는 한국 기온 기반 계절 적합도, 사이즈별 재고, 상품 마진율 컬럼이 없습니다. [`style_data/overlays.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/style_data/overlays.py)는 실제 상품 제목, 카테고리, 가격대(결측 시 기본값 `$39.99`)와 `item_id` SHA-256 해시를 조합해 재현 가능한(Deterministic) 세 가지 도메인 오버레이를 산출합니다.

```python
def compute_season_fit_score(garment_season: str, month: int) -> float:
    """Compute [0.0, 1.0] seasonal fit score given Seoul's monthly temperature."""
    temp_c = SEOUL_MONTHLY_TEMP_C.get(int(month), 15.0)
    low, high = SEASON_TEMP_RANGES.get(garment_season, (-10.0, 35.0))
    if low <= temp_c <= high:
        return 1.0
    dist = (low - temp_c) if temp_c < low else (temp_c - high)
    return round(max(0.05, 1.0 - dist / 18.0), 4)


def build_item_business_overlay(item_id: str, title: str, category: str, price_usd: float) -> dict[str, object]:
    season = infer_garment_season(title, category)
    in_stock_global = _deterministic_unit(item_id, "global_stock") >= 0.05

    sizes = {}
    for sz in ("S", "M", "L", "XL"):
        if not in_stock_global:
            sizes[sz] = 0
        else:
            u_sz = _deterministic_unit(f"{item_id}:{sz}", "size_stock")
            stockout_p = 0.18 if sz in ("M", "L") else 0.10
            sizes[sz] = 0 if u_sz < stockout_p else int(1 + u_sz * 25)

    in_stock_global = in_stock_global and any(v > 0 for v in sizes.values())
    core_in_stock = sum(1 for sz in ("M", "L") if sizes[sz] > 0) / 2.0
    total_size_ratio = sum(1 for sz in ("S", "M", "L", "XL") if sizes[sz] > 0) / 4.0

    u_margin = _deterministic_unit(item_id, "margin")
    base_margin = 0.30 if price_usd < 30.0 else (0.42 if price_usd < 80.0 else 0.48)
    margin_rate = round(min(0.65, max(0.20, base_margin + (u_margin - 0.5) * 0.22)), 4)
    return {
        "garment_season": season,
        "in_stock_global": in_stock_global,
        "core_size_ratio": round(core_in_stock, 3),
        "size_availability_ratio": round(total_size_ratio, 3),
        "margin_rate": margin_rate,
    }
```

- **서울 월별 기온 기반 계절 적합도** (`season_fit`): 1월 평균 `-1.9°C`부터 8월 평균 `25.9°C`까지 서울 월별 기온표(`SEOUL_MONTHLY_TEMP_C`)와 정규식으로 추론한 계절별 적정 기온대(`SEASON_TEMP_RANGES`)를 대조합니다. 예를 들어 1월 서울(`-1.9°C`)에 겨울 의류(`[-10.0, 9.0]`)는 `1.0`, 여름 의류(`[19.0, 35.0]`)는 이탈 거리 `20.9°C`가 선형 감쇠(`1.0 - dist / 18.0`)되어 하한 `0.05`로 클램핑됩니다. 정규식은 `winter → summer → spring_fall → all_season` 순서로 매칭되므로 간절기 트렌치코트나 기모 후드가 겨울로 쏠리는 경계 오분류가 남으며, 4편의 오프라인 LLM 속성 태깅으로 이를 보완합니다.
- **품절 및 사이즈 가용 비율**: `12,000` SKU 중 `11,407`개를 재고 보유 상태로, `593`개(약 4.9%)를 완전 품절로 설정하고, 주력 사이즈(M, L)에 더 높은 결품 확률(18% vs S/XL 10%)을 부여해 `core_size_ratio`와 `size_availability_ratio`를 계산합니다.
- **가격대 기반 마진율** (`margin_rate`): `$30` 미만 기본 `0.30`, `$30-$80` 구간 `0.42`, `$80` 이상 `0.48`에 결정론 편차(`±0.11`)를 더해 `0.20`에서 `0.59`(클램핑 `[0.20, 0.65]`) 범위의 마진율을 부여합니다.

---

## 3. 공개 데이터셋의 한계와 한국 패션 커머스 실무 경계

공개 벤치마크 위에 오버레이를 얹은 PoC 데이터셋과 실제 한국 패션 커머스 플랫폼의 운영 로그 사이에는 구조적 차이가 있습니다. 이후 실험 수치도 이 전제 안에서 해석하는 편이 맞습니다.

| 실무 영역 | 구오글스타일 PoC 구현 범위 | 한국 패션 커머스 프로덕션 확장 과제 |
| :--- | :--- | :--- |
| **타임스탬프 시차** | Amazon 리뷰 작성 시점(실제 구매보다 1-4주 지연) | 주문 결제 및 클릭 실시간 이벤트 로그(계절성 노이즈 제거) |
| **계절 선행 구매와 일교차** | 서울 월평균 기온(`SEOUL_MONTHLY_TEMP_C`) 단일 매핑 | 환절기 2-4주 선행 구매(8월 말 FW 오픈), 봄/가을 10-15°C 일교차 레이어링 수요 |
| **사이즈 체계와 반품률** | `S/M/L/XL` 일괄 적용 + M/L 보유율(`core_size_ratio`) | 여성 FREE/44-66, 스니커즈 5 mm 단위(`260-275 mm`), 잡화 무사이즈 분기 및 예상 반품률(15-30%) 차감 |
| **추천 관계 유형** | 유사 상품(Substitute) 중심 추천 + LLM 코디 텍스트 | 상의, 하의, 아우터 조합(Complementary/Outfit) 그래프 및 스냅, 룩북 연계 |
| **퍼널 시그널과 프로모션** | `rating >= 3.0` 단일 암묵적 양성 라벨 | 노출 → 클릭 → 체류/스와이프 → 찜 → 장바구니 → 미반품 구매확정 다중 퍼널, 시즌오프/광고(CPC) 블렌딩 |

특히 한국 패션 플랫폼에서는 8월 말부터 겨울 패딩과 FW 아우터 검색이 급증하는 **2-4주 선행 구매(Pre-season)** 패턴이 뚜렷합니다. 프로덕션 환경에서는 정적 월평균 기온표만 쓰지 않고 최근 7일 검색 및 클릭의 계절 급상승 비율을 함께 투입하며, 리뷰 시점이 아닌 장바구니 담기와 결제 완료 이벤트를 학습 타깃으로 사용합니다.

---

## 4. 멀티모달 임베딩: OpenCLIP Late Fusion vs Vertex AI Gemini Embedding 2

패션 추천에서 멀티모달 임베딩은 신상품(Cold-Start)을 메타데이터와 함께 개인화 복원하는 핵심 신호입니다. 사용자가 최근에 본 코트나 니트 이미지의 평균 벡터로 유사한 실루엣과 컬러의 신상품을 찾아냅니다.

[`style_data/multimodal.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/style_data/multimodal.py)는 16-스레드 `ThreadPoolExecutor`로 의류 썸네일을 `224x224` JPEG(quality 85, `> 256 B` 유효성 확인)로 캐싱해 `12,000` SKU 중 `11,952`건(커버리지 `99.6%`)을 확보했습니다. 로컬 OpenCLIP(`ViT-B-32/laion2b_s34b_b79k`, 512차원)도 이미지 단독이 아니라 상품 텍스트(`brand`, `title`, `category`, `garment_season`) 벡터와 이미지 벡터를 각각 L2 정규화한 뒤 `0.65 * img + 0.35 * text` **가중합**(Late Fusion)으로 결합하며, 이미지가 누락된 48건(`0.4%`)은 텍스트 벡터로 자동 폴백합니다.

```python
# style_data/multimodal.py: OpenCLIP Late Fusion (0.65 image + 0.35 text) vs Vertex Native Multimodal
fused = np.where(
    has_img[:, None],
    image_weight * img_embs + (1.0 - image_weight) * text_embs,  # 0.65 : 0.35
    text_embs,
).astype(np.float32)
fused = fused / np.clip(np.linalg.norm(fused, axis=1, keepdims=True), 1e-8, None)

# Vertex AI Gemini Embedding 2 (GA: gemini-embedding-2; 실험 시점은 -preview 호출)
# output_dimensionality=768(MRL 절단) 사용 시 반환 벡터는 클라이언트 측 L2 정규화 필요
contents = [types.Part.from_bytes(data=img_path.read_bytes(), mime_type="image/jpeg"), text_part]
resp = client.models.embed_content(
    model="gemini-embedding-2",
    contents=contents,
    config=types.EmbedContentConfig(output_dimensionality=768),
)
vec = np.asarray(resp.embeddings[0].values, dtype=np.float32)
vec = vec / max(float(np.linalg.norm(vec)), 1e-8)
```

Apple Silicon MPS(`batch_size=128`)에서 11,952장 전수 인코딩에는 `96.81초`(상품당 상각 평균 `8.1 ms`, 단일 배치 p50 `4.8 ms`)가 걸렸습니다. 여기에 [`eval/run_exp5_cloud_tco.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/eval/run_exp5_cloud_tco.py)로 정상 로드되는 실제 의류 JPEG 60장(시드 42 고정)을 샘플링해, 코사인 최근접 이웃(k-NN, Top-5, 자기 자신 `-1e9` 마스킹) 정확도를 Vertex AI Gemini Embedding 2(768차원)와 비교했습니다([`eval/results/exp5_cloud_tco.md`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/eval/results/exp5_cloud_tco.md)). 실험 시점에는 `gemini-embedding-2-preview` 단건 순차 RPC를 사용했으며, 2026년 4월 GA 출시와 11월 `-preview` deprecated 이후 프로덕션에서는 `gemini-embedding-2`를 사용합니다.

| 임베딩 엔진 | 결합 방식 및 차원 | 동일 카테고리 P@5 | 동일 계절 P@5 | 동일 브랜드 P@5 | 상품당 인코딩 지연 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `openclip:ViT-B-32` (로컬 MPS) | Late Fusion (`0.65:0.35`), 512d | **52.3%** | **42.3%** | 1.0% | **p50 4.8 ms** (`batch=128`) |
| `vertex:gemini-embedding-2` (`-preview` 측정) | Native Unified Multimodal, 768d | **54.7%** (+2.4%p) | **47.0%** (+4.7%p) | 1.3% | p50 659.3 ms (`p95 793.9 ms`, 단건 RPC) |

두 모델은 역할과 배치 시점이 다릅니다.

1. **의미, 계절 표현력**: Native Unified Multimodal인 `gemini-embedding-2`가 앞섭니다. 동일 카테고리 P@5는 `+2.4%p`, 의류에서 중요한 동일 계절 P@5는 `42.3%`에서 `47.0%`로 `+4.7%p` 높게 나왔습니다. 한편 두 모델 모두 `동일 브랜드 P@5`가 `1.0-1.3%`로 낮은 이유는 `12,000` SKU에 `4,557`개 브랜드(브랜드당 평균 `2.63` SKU)가 넓게 분산되어 60개 샘플 내 동일 브랜드 쌍 자체가 희소하기 때문입니다. 또한 60건 API 호출 샘플은 상품당 지연과 방향성 확인용 소규모 프로브이므로 소수점 단위 정확도 격차는 전체 카탈로그 배치 평가에서 추가 확인이 필요합니다.
2. **인코딩 지연(`659.3 ms`)과 오프라인 배치 구조**: Vertex AI의 `659.3 ms`(`p95 793.9 ms`)는 `us-central1` 왕복 네트워크 RTT가 포함된 단건 순차 RPC 기준이며, 프로덕션 신상품 등록 큐에서는 동시성 16-32 비동기 워커로 병렬 처리합니다. 초기 수십만 SKU 대량 백필은 로컬 GPU의 OpenCLIP이나 패션 도메인 파인튜닝 모델(FashionCLIP, Marqo-FashionSigLIP)로 처리하고, 일 단위 신상품 등록(예: 월 1만 SKU)은 Vertex AI `gemini-embedding-2`로 인코딩하는 하이브리드 패턴이 비용과 품질 균형에 맞습니다.
3. **벡터 메모리 풋프린트와 정규화**: MRL 절단(`output_dimensionality=768`)을 쓴 경우 클라이언트 측 L2 정규화를 거친 `float32` 임베딩은 `12,000 × 512` 기준 약 `24.6 MB`, 10만 SKU × 768차원 기준 약 `307 MB`로 단일 컨테이너 메모리에 올라가며, Stage 1에서 내적(Inner Product) 1회만으로 코사인 유사도를 계산합니다.

### 4.1 데이터 파이프라인 산출물 계약과 로컬 재현

| 산출물 경로 | 형태 및 규모 | 용도 |
| :--- | :--- | :--- |
| `data/processed/items.parquet` | `12,000`행 (오버레이 포함) | 카탈로그 메타, 재고, 사이즈, 마진 원장 |
| `data/processed/interactions_t1..t4.parquet` | `459,908`행 (4-Window) | Stage 1-3 시점 누수 차단 학습 및 평가 |
| `data/embeddings/openclip_vit_b32.npy` | `(12000, 512)` `float32` (`24.6 MB`) | Stage 1 Visual 검색 및 Two-Tower 입력 |
| `deterministic_mock_embeddings` (`64d`) | SHA-256 결정론 벡터 | 네트워크 없는 CI 단위 테스트 (`pytest`) |

```bash
# 로컬 재현 (클라우드 과금 없이 T1-T4 데이터셋 + OpenCLIP 임베딩 생성)
python3 -m style_data.dataset_builder
python3 -m eval.run_exp1_retrieval   # OpenCLIP 11,952장 자동 인코딩 및 Stage 1 벤치마크
```

다음 2편에서는 여기서 구축한 4-Window 데이터셋과 11,952장 실제 의류 멀티모달 임베딩을 바탕으로 Stage 1 4-Channel 후보 추출기(Popularity, Implicit ALS, OpenCLIP Visual, PyTorch Two-Tower)의 코드 구현, Cold-Start Item 및 Cold-Start User(비로그인 인세션) 복원 전략, 그리고 후보 추출 벤치마크(Exp 1) 결과를 분석합니다.

---

### 참고 자료
- **원천 패션 데이터셋**: [Hugging Face `McAuley-Lab/Amazon-Reviews-2023` (`Clothing_Shoes_and_Jewelry`, 5-core timestamp)](https://huggingface.co/datasets/McAuley-Lab/Amazon-Reviews-2023)
- **데이터 파이프라인 코드**: [`style_data/dataset_builder.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/style_data/dataset_builder.py), [`style_data/overlays.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/style_data/overlays.py)
