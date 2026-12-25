---
layout: post
title: "[구오글스타일 RecSys 1/6] 패션 추천 데이터셋과 멀티모달 임베딩"
date: 2026-12-28 08:01:00 +0900
categories: data
tags: ["RecSys", "Multimodal", "OpenCLIP", "Vertex AI", "Fashion AI", "Out-of-Time Evaluation", "Google Cloud"]
description: "구오글스토어(B2E)와 구오글샵(B2C)에 이은 패션 AI 추천 시스템 시리즈 1편으로, 실제 의류 12,000 SKU 기반 4-Window 시계열 분할, 한국 계절 및 사이즈 오버레이 구현 코드, 원천 데이터셋의 현실적 한계, 그리고 로컬 OpenCLIP과 Vertex AI Gemini Embedding 2 비교 결과를 정리합니다."
permalink: /gouglestyle/01-data-multimodal/
---

실제 의류 데이터로 추천 파이프라인을 돌려보면 문서 설계 단계에서 놓치기 쉬운 데이터 구조와 평가 방식의 문제가 먼저 드러납니다. 무작위(Random) 8:2 분할로 학습한 추천 모델은 미래 구매 이력과 인기 편향이 학습 셋에 스며들어 오프라인 지표가 과대평가됩니다. 반대로 실제 패션 커머스 현장에서는 매주 수백 개의 신상품(Cold-Start SKU)이 입고되고, 계절이 바뀔 때마다 여름 반팔에서 겨울 패딩으로 수요가 이동하며, 인기 상품의 주력 사이즈가 수시로 품절됩니다.

구오글스토어(B2E 7편)와 구오글샵(B2C 6편)에 이어 6편 완결로 구성한 **구오글스타일(GougleStyle)** 시리즈에서는 같은 리테일 도메인 위에 패션 의류 AI 추천 시스템을 구축하고 테스트합니다. 동반 레포지토리 [`hajekim/gougle-style`](https://github.com/hajekim/gougle-style)을 기준으로 기존 ML 모델(ALS, Two-Tower, LightGBM), Decision Model(Contextual Bandit, 다목적 슬레이트 최적화), 멀티모달 및 LLM 모델, 그리고 실시간 서빙 아키텍처의 역할을 나누어 실험으로 확인합니다. 1편에서는 **4-Window 시계열 분할 데이터셋 설계**, **한국 패션 도메인 제약 오버레이 코드**, **공개 데이터셋과 한국 패션 실무 간 경계 분석**, 그리고 **로컬 OpenCLIP과 Vertex AI Gemini Embedding 2의 이미지 임베딩 비교 결과**를 다룹니다.

<!--more-->

> **시리즈 구성: 구오글스타일(GougleStyle) 패션 AI 추천 시스템 아키텍처 (6편 완결)**
> 1. **1편 (현재 글, 데이터와 멀티모달)**: 패션 추천 데이터셋과 멀티모달 임베딩
> 2. **2편 (Stage 1 후보 추출)**: [4-Channel 후보 추출과 Cold-Start 복원](/gouglestyle/02-retrieval/)
> 3. **3편 (Stage 2 랭킹과 보정)**: [컨텍스트 랭킹(LightGBM)과 확률 보정](/gouglestyle/03-ranking/)
> 4. **4편 (Stage 4 LLM 역할과 한계)**: [추천에서 LLM의 역할과 지연, 비용 한계](/gouglestyle/04-llm-role/)
> 5. **5편 (Stage 3 Decision Model과 평가)**: [Decision Model 최적화, OPE와 A/B 가드레일](/gouglestyle/05-decision-model/)
> 6. **6편 (서빙 계약과 참조 아키텍처)**: [실시간 서빙 계약, 참조 아키텍처와 TCO](/gouglestyle/06-architecture/)
>
> **동반 코드, 실습 레포**: [github.com/hajekim/gougle-style](https://github.com/hajekim/gougle-style)에 4-Window 데이터 빌더, OpenCLIP 임베딩 파이프라인, 4-Channel Retrieval, 보정 LightGBM 랭커, LinUCB 및 Thompson Sampling 의사결정 시뮬레이터, FastAPI 서빙 코드, 5개 통제 실험 스크립트(`eval/run_exp1..5_*.py`)를 담았습니다. 클라우드 과금 없이 로컬 환경에서 단위 테스트와 오프라인 실험을 재현할 수 있습니다.

---

## 1. 패션 의류 추천의 네 가지 제약과 4-Stage 파이프라인

전자제품이나 생필품 추천은 스펙 비교와 재구매 주기가 핵심이지만, 의류 추천에는 네 가지 고유한 제약이 동시에 작용합니다.

| 패션 도메인 제약 | 현장에서 발생하는 문제 | 파이프라인 반영 위치 |
| :--- | :--- | :--- |
| **시각적 유사성 (Visual Taste)** | 텍스트 제목만으로는 핏, 소재, 실루엣, 컬러 톤을 구분하기 어려움 | 오프라인 멀티모달 이미지 임베딩 + Stage 1 Visual ANN |
| **뚜렷한 계절성 (Seasonality)** | 1월 영하 날씨에 여름 린넨 셔츠를 노출하면 클릭률과 신뢰도가 동시 하락 | 서울 월별 기온표 기반 `season_fit` 피처 + Stage 2/3 반영 |
| **짧은 수명과 신상품 비중 (Cold-Start)** | 매 시즌 신상품은 클릭, 구매 이력이 0건이라 협업 필터링에서 배제됨 | Visual/Two-Tower 후보 복원 + Stage 3 Bandit 탐색 쿼터 |
| **브랜드, 마진, 품절 제약 (Business Constraints)** | 클릭 확률(CTR) 1위 상품만 나열하면 한 브랜드 도배, 저마진 편중, 품절 노출 발생 | Stage 1 품절 Hard Filter + Stage 3 다목적 슬레이트 최적화 |

이 네 가지 문제를 단일 모델 하나로 풀려고 하면 모델이 무거워지거나 목표가 충돌합니다. 구오글스타일 파이프라인은 역할을 네 단계로 분리합니다.

1. **Stage 1 (Multi-Channel Retrieval + Hard Filter)**: 전체 카탈로그에서 p50 기준 2ms 이내에 후보 200-300개를 추리고 품절 SKU를 즉시 제거합니다.
2. **Stage 2 (Calibrated LightGBM Ranker)**: 후보 200-300개에 계절 적합도, 브랜드 및 가격 친화도, 사이즈 가용 비율, 시각 유사도 피처를 결합해 보정된 클릭 확률 `P(click)`을 예측합니다.
3. **Stage 3 (Decision Model)**: 보정된 `P(click)`을 입력받아 Contextual Bandit(LinUCB, Thompson Sampling)과 3-Pass 슬레이트 최적화로 마진, 계절성, 브랜드 다양성, 신상품 탐색을 균형 있게 배치해 Top-10을 확정합니다.
4. **Stage 4 (Offline & Triggered LLM)**: LLM은 온라인 홈 피드 직렬 경로에서 빼고, 오프라인 신상품 속성 태깅과 고의도 코디 질의, 비동기 1줄 추천 사유 생성에만 배치합니다.

---

## 2. 4-Window 시계열 분할과 시점 누수 차단 설계

다단계(Multi-Stage) 추천 시스템에서는 Stage 1 추출기, Stage 2 랭커, 확률 보정기(Calibrator), 최종 평가가 서로 다른 시점의 데이터 창(Window)을 써야 시점 누수(Data Leakage)가 생기지 않습니다. Stage 1 모델과 Stage 2 랭커를 같은 기간의 데이터로 학습하면, 랭커는 이미 정답을 외운 Stage 1 점수에 과적합해 새로운 기간의 테스트에서 성능이 크게 떨어집니다.

![4-Window 시계열 분할과 패션 멀티모달 임베딩 파이프라인](/assets/image/posts/gouglestyle/01a-fashion-recsys-4window-multimodal.svg)

구오글스타일은 공개 벤치마크인 `McAuley-Lab/Amazon-Reviews-2023 (Clothing_Shoes_and_Jewelry, 5-core timestamp)` 원천에서 실제 의류 상품 `12,000` SKU(`4,557`개 브랜드)와 `98,376`명 사용자의 인터랙션 `459,908`건을 추출해 아래 네 구간으로 분할했습니다.

| 시계열 창 (Window) | 기간 | 인터랙션 수 (제거 후) | 타임스탬프 분위 (제거 전) | 파이프라인 용도 |
| :--- | :--- | :---: | :---: | :--- |
| **T1 (Base History)** | `2019-01-01` - `2022-04-05` | 269,828 | 60% | Stage 1 추출기(ALS, Visual, Two-Tower) 학습 후 동결 |
| **T2 (Ranker Train)** | `2022-04-05` - `2022-08-27` | 67,241 | 15% | Stage 2 LightGBM 랭커 학습 (T1 기준 인과 피처만 사용) |
| **T3 (Calibration)** | `2022-08-27` - `2022-11-25` | 44,945 | 10% | Isotonic 확률 보정 피팅 및 Early Stopping 검증 |
| **T4 (Held-Out Test)** | `2022-11-25` - `2023-09-08` | 77,894 | 15% | 전체 최종 오프라인 평가 및 Bandit 시뮬레이션 |

`60/15/10/15%`는 Cold-Start 신상품 이력 `59,385`건을 `T1-T3`에서 삭제하기 전 타임스탬프 분위 기준이며, 삭제 후 최종 비중은 `58.7% / 14.6% / 9.8% / 16.9%`입니다.

### 2.1 Cold-Start 신상품 격리

실제 패션 몰의 신상품 입고 환경을 재현하기 위해 `T4` 구간에 등장하는 상품 중 SHA-256 결정론 해시(`_is_cold_start_item`)로 15%를 타깃 샘플링해 전체 12,000 SKU의 약 12.8%에 해당하는 `1,541`개 상품을 Cold-Start 신상품으로 지정했습니다. [`style_data/dataset_builder.py`](https://github.com/hajekim/gougle-style/blob/main/style_data/dataset_builder.py)는 이 1,541개 상품이 `T1`, `T2`, `T3` 구간에 남긴 과거 인터랙션 `59,385`건을 전부 삭제한 뒤 `T4` 평가 구간에만 처음 등장시킵니다. 협업 필터링(ALS)이나 인기도 모델은 이 1,541개 상품에 대해 학습 이력이 0건인 조건에서 평가받습니다.

### 2.2 한국 패션 도메인 제약 오버레이 구현

공개 리뷰 데이터셋에는 한국 기온 기반 계절 적합도, 사이즈별 재고, 상품 마진율 컬럼이 없습니다. [`style_data/overlays.py`](https://github.com/hajekim/gougle-style/blob/main/style_data/overlays.py)는 실제 상품 제목, 카테고리, 가격대와 `item_id` SHA-256 해시를 조합해 재현 가능한(Deterministic) 세 가지 도메인 오버레이를 산출합니다.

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

    core_in_stock = sum(1 for sz in ("M", "L") if sizes[sz] > 0) / 2.0
    total_size_ratio = sum(1 for sz in ("S", "M", "L", "XL") if sizes[sz] > 0) / 4.0

    u_margin = _deterministic_unit(item_id, "margin")
    base_margin = 0.30 if price_usd < 30.0 else (0.42 if price_usd < 80.0 else 0.48)
    margin_rate = round(min(0.65, max(0.20, base_margin + (u_margin - 0.5) * 0.22)), 4)
    return {
        "garment_season": season,
        "in_stock_global": in_stock_global,
        "core_size_ratio": core_in_stock,
        "size_availability_ratio": total_size_ratio,
        "margin_rate": margin_rate,
    }
```

- **서울 월별 기온 기반 계절 적합도(`season_fit`)**: 1월 평균 `-1.9°C`부터 8월 평균 `25.9°C`까지 서울 월별 기온표(`SEOUL_MONTHLY_TEMP_C`)와 정규식으로 추론한 계절별 적정 기온대(`SEASON_TEMP_RANGES`)를 대조해 `0.05`에서 `1.0` 사이의 점수를 산출합니다.
- **품절 및 사이즈 가용 비율**: `12,000` SKU 중 `11,407`개를 재고 보유, `593`개(약 4.9%)를 완전 품절로 설정하고, 주력 사이즈(M, L)에 더 높은 결품 확률(18% vs S/XL 10%)을 부여해 `core_size_ratio`와 `size_availability_ratio`를 계산합니다.
- **가격대 기반 마진율(`margin_rate`)**: `$30` 미만 기본 `0.30`, `$30-$80` 구간 `0.42`, `$80` 이상 `0.48`에 결정론 편차(`±0.11`)를 더해 `0.20`에서 `0.59`(클램핑 `[0.20, 0.65]`) 범위의 마진율을 부여합니다.

---

## 3. 공개 데이터셋의 한계와 한국 패션 커머스 실무 경계

공개 벤치마크 위에 오버레이를 얹은 PoC 데이터셋과 실제 한국 패션 플랫폼(무신사, 29CM, 지그재그, 에이블리 등)의 운영 로그 사이에는 분명한 구조적 차이가 있습니다. 이 경계를 먼저 짚고 넘어가야 이후 실험 수치를 과대해석하지 않습니다.

| 실무 영역 | 구오글스타일 PoC 구현 범위 | 한국 패션 커머스 프로덕션 확장 과제 |
| :--- | :--- | :--- |
| **타임스탬프 시차** | Amazon 리뷰 작성 시점(실제 구매보다 1-4주 지연) | 주문 결제 및 클릭 실시간 이벤트 로그(계절성 노이즈 제거) |
| **카탈로그 구성** | 미국 달러 기반 의류, 신발, 주얼리 혼재 + 정규식 계절 추론 | 한국 체형, 원화 가격대, MD 검수 시즌 코드(26SS/26FW) |
| **사이즈, 핏과 반품률** | M/L 주력 사이즈 보유율(`core_size_ratio`) 패널티 | 고객 키, 몸무게, 선호 핏(오버핏/슬림핏) 매칭 및 예상 반품률(15-30%) 차감 |
| **추천 관계 유형** | 유사 상품(Substitute) 중심 추천 + LLM 코디 텍스트 | 상의, 하의, 아우터 조합(Complementary/Outfit) 그래프 및 스냅, 룩북 연계 |
| **트렌드 및 프로모션** | 정적 가격 기반 개인화 | 시즌오프 할인 탄력성, 1시간 단위 급상승 랭킹, 쿠폰 실구매가, 광고(CPC)+오가닉 블렌딩 |

특히 Amazon 리뷰 타임스탬프는 고객이 옷을 구매하고 배송받아 입어 본 뒤 1-4주 뒤에 남긴 시점이므로, 환절기 경계(예: 2월 말 구매 → 3월 중순 리뷰)에서 계절 라벨 노이즈가 섞입니다. 프로덕션 환경에서는 리뷰 시점이 아닌 장바구니 담기와 결제 완료 이벤트를 학습 타깃으로 사용합니다.

---

## 4. 멀티모달 이미지 임베딩: 로컬 OpenCLIP vs Vertex AI Gemini Embedding 2

패션 추천에서 이미지 임베딩은 신상품(Cold-Start)을 메타데이터와 함께 개인화 복원하는 핵심 신호입니다. 사용자가 최근에 본 코트나 니트 이미지의 평균 벡터로 유사한 실루엣과 컬러의 신상품을 찾아냅니다.

[`style_data/multimodal.py`](https://github.com/hajekim/gougle-style/blob/main/style_data/multimodal.py)는 먼저 12,000 SKU 중 유효한 실제 의류 JPEG 썸네일이 존재하는 `11,952`건(커버리지 `99.6%`)을 로컬 Apple Silicon MPS 환경에서 `openclip:ViT-B-32/laion2b_s34b_b79k`(512차원)로 전수 인코딩했습니다. 전체 11,952장 인코딩에는 `96.81초`(상품당 평균 `8.1ms`, p50 `4.8ms`)가 소요되었습니다.

여기에 클라우드 관리형 최신 멀티모달 임베딩 모델과의 품질, 지연 차이를 확인하기 위해 [`eval/run_exp5_cloud_tco.py`](https://github.com/hajekim/gougle-style/blob/main/eval/run_exp5_cloud_tco.py)로 검증된 실제 의류 JPEG 60장을 샘플링해 Vertex AI `gemini-embedding-2-preview`(768차원, 이미지+텍스트 동시 입력)와 동일 조건에서 최근접 이웃(k-NN, Top-5) 정확도를 비교했습니다.

| 임베딩 엔진 | 벡터 차원 | 동일 카테고리 P@5 | 동일 계절 P@5 | 동일 브랜드 P@5 | 상품당 인코딩 p50 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `openclip:ViT-B-32` (로컬 MPS) | 512 | **52.3%** | **42.3%** | 1.0% | **4.8 ms** |
| `vertex:gemini-embedding-2-preview` | 768 | **54.7%** (+2.4%p) | **47.0%** (+4.7%p) | 1.3% | 659.3 ms |

두 모델의 운영 배치 기준은 다음과 같이 갈립니다.

1. **의미, 계절 표현력은 Vertex AI `gemini-embedding-2-preview`가 앞섭니다.** 동일 카테고리 P@5는 `+2.4%p`, 의류에서 중요한 동일 계절 P@5는 `42.3%`에서 `47.0%`로 `+4.7%p` 높게 나왔습니다. 이미지 픽셀 패턴과 상품 텍스트(소재, 계절 키워드)를 단일 768차원 공간에 통합 인코딩한 결과입니다. 다만 60건 라이브 샘플은 상품당 지연과 방향성 확인용 소규모 프로브이므로, 소수점 단위 정확도 격차는 전체 카탈로그 배치 평가에서 추가 확인이 필요합니다.
2. **인코딩 지연(`659.3ms`)은 오프라인 등록 배치로 흡수합니다.** 상품 이미지 임베딩은 홈 피드 요청 시점이 아니라 신상품 카탈로그 등록 시 1회 생성해 벡터 인덱스에 적재하는 자산입니다. 로컬 개발이나 수십만 SKU 대량 백필 단계에서는 `4.8ms` 속도의 OpenCLIP을 GPU/MPS에서 돌리는 편이 비용과 처리량 측면에서 유리합니다.

다음 2편에서는 여기서 구축한 4-Window 데이터셋과 11,952장 실제 의류 이미지 임베딩을 바탕으로 Stage 1 4-Channel 후보 추출기(Popularity, Implicit ALS, Visual Multimodal, PyTorch Two-Tower)의 코드 구현, Cold-Start Item 및 Cold-Start User(비로그인 인세션) 복원 전략, 그리고 Exp 1 벤치마크 결과를 분석합니다.
