---
title: '[구오글스타일 RecSys 3/7] 컨텍스트 랭킹(LightGBM)과 확률 보정'
pubDatetime: 2026-12-30T08:00:00+0900
description: 패션 추천 Stage 2에서 시점 누수를 차단한 19개 컨텍스트 피처 코드, LightGBM과 Isotonic 확률 보정(ECE
  0.77451(Stage 1) → 0.01499(비보정) → 0.00877(보정)), Gain 0.0% 피처 진단과 Negative Sampling
  Prior Shift 복원, 그리고 Multi-Task(ESMM)와 Calibration Drift 대응을 정리합니다.
categories:
- data
tags:
- RecSys
- LightGBM
- Probability Calibration
- Isotonic Regression
- Feature Engineering
- ECE
permalink: /gouglestyle/03-ranking/
series: gouglestyle
seriesOrder: 3
---

Stage 1이 2 ms 안에 추려낸 후보군에는 사용자가 실제로 클릭할 만한 상품도 있지만, 지금 계절과 맞지 않는 아우터나 평소 구매 가격대를 크게 벗어나는 상품도 함께 섞여 있습니다. Stage 2(Ranking)는 이 후보군을 현재 시점 문맥에 맞게 줄 세우고, Stage 3 Decision Model이 기대 마진(`P(click) × margin_rate`)을 계산할 수 있도록 **실제 클릭 확률로 보정된 점수**를 출력합니다.

3편에서는 [`style_models/features.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/style_models/features.py)의 인과 피처 생성 코드와 [`style_models/ranker.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/style_models/ranker.py)의 LightGBM + Isotonic 확률 보정 구현을 살펴봅니다. 이어서 [`eval/run_exp2_ranking.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/eval/run_exp2_ranking.py)에서 발견해 바로잡은 두 가지 평가 함정, Gain `0.0%` 피처 4종 진단, Prior Shift 보정, 그리고 프로덕션 Multi-Task(ESMM)와 Calibration Drift 대응을 정리합니다.

<!--more-->

---

## 1. 시점 누수를 차단한 19개 패션 컨텍스트 피처와 랭커 구현

랭킹 모델의 성능은 모델 알고리즘보다 어떤 피처를 시점 누수 없이 넣었는지에 좌우됩니다. `T2` 학습 프레임(`47,302`행)은 오직 `T1` 과거 이력으로만, `T3` 보정 프레임(`25,227`행)은 `T1+T2` 이력으로만, `T4` 최종 평가 프레임(`36,752`행)은 `T1+T2+T3` 이력으로만 피처를 집계합니다.

| 피처 그룹 | 적용 모델 | 주요 피처명 | 반영하는 패션 도메인 신호 |
| :--- | :---: | :--- | :--- |
| **Stage 1 채널 점수** | Basic + Context | `s1_als_score`, `s1_vis_score`, `s1_tt_score`, `s1_fusion_score` | ALS, Visual, Two-Tower 연속 점수 및 3채널 선형 통합 점수(`0.40/0.35/0.25`) |
| **상품 기본 속성** | Basic + Context | `item_pop_log`, `item_avg_rating`, `item_rating_num_log`, `item_price_log` | 직전 시점 누적 인기도, 평점, 리뷰 수, 로그 가격 |
| **계절, 기온 문맥** | Context 전용 | `season_fit`, `seoul_temp_c`, `llm_temp_band_fit` | 서울 월별 평균 기온, 상품 계절 적합도, 적정 기온대 일치도 |
| **재고, 신상품, 스타일** | Context 전용 | `is_cold_start`, `core_size_ratio`, `size_availability_ratio`, `llm_style_match` | 신상품 여부, 주력 및 전체 사이즈 가용 비율, 스타일 태그 일치도 |
| **사용자 개인화 친화도** | Context 전용 | `brand_affinity`, `category_affinity`, `price_ratio_to_user`, `visual_sim_recent` | 선호 브랜드, 선호 카테고리, 평소 구매가 대비 비율, 최근 8개 구매 상품 OpenCLIP 코사인 유사도 |

`CausalFeatureBuilder`는 생성자에 전달된 `history_df`만 읽어 사용자별 브랜드 카운트, 카테고리 분포, 평균 구매가(콜드 유저 기본값 `$40.0`, `price_ratio_to_user = clip(i_price / max(u_price, 5.0), 0.1, 5.0)`), 최근 8개 구매 상품의 L2-정규화 평균 임베딩을 사전 집계합니다. Exp 2에서 `llm_tags_map`을 전달하지 않을 때는 `features.py`의 키워드 스타일 추출과 계절별 기온대(`max(0.05, 1.0 - dist / 18.0)`) 폴백이 동작합니다.

메타데이터 경계상 유의할 점이 있습니다. `item_pop_log`는 `history_df`에서만 집계해 완전히 인과적이지만, `item_avg_rating`과 `item_rating_num_log`(Gain 2위 `17.5%`)는 공개 데이터셋의 정적 카탈로그 `items_df`에서 읽으므로 크롤링 시점 누적 리뷰 수가 일부 반영될 수 있습니다. 프로덕션에서는 반드시 **t-1 시점 Point-in-Time 리뷰 스냅샷**으로 대체해 메타데이터 누수를 완전히 닫습니다.

```python
# style_models/features.py: Strictly causal user profiles built ONLY from history_df
pop_counts = history_df["item_id"].astype(str).value_counts()
self.item_pop_log = {str(k): float(np.log1p(v)) for k, v in pop_counts.items()}

for row in history_df.sort_values("timestamp_ms").itertuples(index=False):
    uid, iid = str(row.user_id), str(row.item_id)
    if iid not in self.item_to_idx:
        continue
    self.user_brands[uid][self.item_brand[iid]] += 1
    self.user_cats[uid][self.item_cat[iid]] += 1
    self.user_prices[uid].append(self.item_price[iid])
```

### 1.1 Pointwise Binary LogLoss + Isotonic 선택 근거와 GBDT vs Deep Ranking

[`style_models/ranker.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/style_models/ranker.py)는 Pairwise/Listwise 손실(`LGBMRanker`, LambdaRank) 대신 **Pointwise Binary LogLoss** (`LGBMClassifier`)로 학습한 뒤 `T3` 검증 창에서 `IsotonicRegression`으로 확률을 보정합니다.

```python
# style_models/ranker.py: Pointwise Binary LogLoss + T3 Isotonic Calibration
self.model = lgb.LGBMClassifier(
    n_estimators=220, learning_rate=0.05, num_leaves=31,
    colsample_bytree=0.85, subsample=0.85, subsample_freq=1, min_child_samples=25,
    random_state=random_state, verbose=-1,
)
self.calibrator = IsotonicRegression(y_min=1e-4, y_max=0.9999, out_of_bounds="clip")

self.model.fit(
    x_tr, y_tr,
    eval_set=[(x_va, y_va)],
    callbacks=[lgb.early_stopping(stopping_rounds=25, verbose=False)],
)
raw_va_prob = self.model.predict_proba(x_va)[:, 1]
self.calibrator.fit(raw_va_prob, y_va)
```

| 설계 축 | 구오글스타일 선택 (Pointwise LightGBM + Isotonic) | 대안 (LambdaRank / DCN-v2, DIN) | 선택 기준 |
| :--- | :--- | :--- | :--- |
| **손실 함수** | Pointwise Binary LogLoss | Pairwise/Listwise (LambdaRank) | LambdaRank는 임의 실수 스코어를 출력해 `P(click) × margin_rate` 기대 마진 계산에 직접 투입 불가 |
| **모델 아키텍처** | LightGBM (연속, 집계 피처 19개, CPU 서빙) | Deep Ranking (DCN-v2, DIN, DLRM) | 19개 정형 피처와 CPU 1-10 ms 예산에서는 GBDT가 우위. 1,000만+ 희소 ID와 실시간 클릭 시퀀스 어텐션이 필요할 때 Deep Ranking으로 전환 |

### 1.2 Negative Sampling Prior Shift와 두 가지 평가 함정

오프라인 랭킹 실험에서는 코드가 오류 없이 끝나더라도 수치에 착시가 생기는 문제가 발생합니다.

#### 함정 1: 음성 샘플링(Negative Sampling) 점수 절단과 Prior Shift 복원
초기 실험에서는 Stage 1 Top-100 딕셔너리에 없는 랜덤 음성 샘플의 Stage 1 점수를 `0.0`으로 채웠습니다. 그 결과 LightGBM이 "점수가 0이 아니면 양성"이라는 지름길을 학습해 `s1_fusion_score` 중요도가 `89%`까지 쏠리고 `NDCG@10`이 비현실적으로 치솟았습니다. 이를 바로잡기 위해 [`eval/run_exp2_ranking.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/eval/run_exp2_ranking.py)는 `fusion.recommend(uid, top_k=60)`에서 Hard Negative 50% + 재고 풀에서 Random Negative 50%(T2/T3 사용자당 30개, T4 35개)를 뽑고, 모든 `(user, item)` 쌍에 대해 `score_pair()` 연속 점수와 선형 결합 `s1_fusion_score = 0.40 * s_als + 0.35 * s_vis + 0.25 * s_tt`를 계산합니다. 이때 2편의 RRF(순위 역수 합)와 달리 랜덤 음성 샘플까지 빠짐없이 연속 점수를 산출하기 위해 선형 결합을 사용했으나, 채널별 스케일이 비정규화된 상태이므로 프로덕션에서는 채널별 z-score, 분위수 정규화나 RRF 순위 피처를 함께 투입하는 편이 안정적입니다.

또한 음성을 다운샘플링(음성 유지 비율 $w \in (0, 1]$, 예: `0.2`)하면 학습 셋의 양성 비율이 약 `4.8%`로 실제 노출 CTR(`0.5-2.0%`)보다 높아집니다. 프로덕션에서 기대 마진을 과대추정하지 않으려면 서빙 시점에 아래 **Log-Odds Prior Correction**으로 실제 노출 분포 확률을 복원합니다.

$$
p_{\text{true}} = \frac{p_{\text{sampled}}}{p_{\text{sampled}} + (1 - p_{\text{sampled}}) / w}
$$

#### 함정 2: Isotonic 계단형 동점(Tie) 정렬 순서 편향
Isotonic Regression은 계단형(Piecewise Constant) 단조 함수이므로 같은 구간에 속한 여러 후보가 동일한 보정 확률을 받습니다. 만약 평가 프레임에 양성(Label=1) 행이 먼저 쌓여 있으면 동점 정렬 시 양성이 상위로 올라가 보정 전보다 `NDCG@10`이 인위적으로 높아집니다. 아래 코드처럼 사용자별 후보 쌍을 무작위 셔플(`rng.shuffle`)하고, 동점 발생 시 원본 LightGBM 연속 점수(`tiebreak`)로 2차 정렬해 단조 보정의 수학적 성질(순위 보존 + 확률 오차 감소)을 일치시켰습니다.

```python
# eval/run_exp2_ranking.py: Candidate shuffle + raw-score tie-breaking
cand_pairs: list[tuple[str, int, int]] = [(iid, m, 1) for iid, m in pos_list]
cand_pairs.extend((iid, ref_month, 0) for iid in (hard_negs + rand_negs))
rng.shuffle(cand_pairs)

# Evaluation sort preserving strict ranking order on isotonic plateaus
df["score"] = scores
df["tiebreak"] = tiebreak_scores if tiebreak_scores is not None else scores
grp_s = grp.sort_values(["score", "tiebreak"], ascending=[False, False])
```

---

## 2. Exp 2 벤치마크 결과: 랭킹 리프트와 ECE 확률 보정

아래 차트와 표는 두 가지 함정을 모두 제거한 뒤 `Held-Out T4`(`36,752`행, 1,000명 사용자)에서 5개 모델을 동일 조건으로 비교한 결과입니다([`eval/results/exp2_ranking.json`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/eval/results/exp2_ranking.json)).

![Stage 2 LightGBM 컨텍스트 랭킹 및 Isotonic 확률 보정 결과](/assets/image/posts/gouglestyle/03a-stage2-lgbm-calibration-features.svg)

| 모델 | NDCG@10 | Recall@10 | Season-Fit@10 | Test ECE (낮을수록 우수) | Test LogLoss | Unique Brands@10 | 스코어링 지연 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `stage1_two_tower_only` | **0.0474** | 9.26% | 0.7034 | **0.57772** | 1.1952 | 8.31 | 0.15 ms |
| `stage1_fusion_only` | **0.0466** | 8.60% | 0.7024 | **0.77451** | 4.5868 | 8.17 | 0.20 ms |
| `lgbm_basic_calibrated` | **0.3202** | 47.92% | 0.6785 | **0.00741** | 0.1809 | 9.69 | 0.01 ms |
| `lgbm_context_uncalibrated` | **0.3270** | 48.86% | 0.7053 | **0.01499** | 0.1930 | 9.85 | 0.01 ms |
| `lgbm_context_calibrated` | **0.3270** | 48.86% | 0.7053 | **0.00877** | 0.2097 | 9.85 | 0.01 ms |

1. **Stage 1 단독 대비 LightGBM 랭커의 순위 및 다양성 개선**: `stage1_fusion_only`의 `NDCG@10`은 `0.0466`, `Recall@10`은 `8.60%`에 머물렀지만, `lgbm_context_calibrated`는 `NDCG@10 0.3270`(약 7배), `Recall@10 48.86%`(5.7배), `Unique Brands@10 9.85개`로 올라갔고 단일 브랜드 점유율(`max_brand_share@10`)도 `0.2482`에서 `0.1142`로 절반 이하로 완화되었습니다. 표의 `0.01 ms`(측정치 `0.009 ms`)는 `36,752`행 배치 CPU 추론을 1,000명으로 나눈 순수 모델 스코어링 비용이며, `stage1`의 `0.15/0.20 ms`는 비교용 기준 상수입니다. 프로덕션 단건 요청에서는 모델 추론(0.5-2 ms)보다 피처 하이드레이션(Redis 조회, p99 5-15 ms)이 지연의 대부분을 차지합니다.
2. **컨텍스트 피처 추가 효과**: `lgbm_basic_calibrated`는 `Season-Fit@10`이 `0.6785`로 오히려 Stage 1(`0.7024`)보다 떨어졌으나, 컨텍스트 피처를 추가한 `lgbm_context_calibrated`는 `NDCG@10`(`0.3202 → 0.3270`)과 `Season-Fit@10`(`0.6785 → 0.7053`, `+0.0268`)을 동시에 끌어올렸습니다. 실제 Gain 비중을 뜯어보면 이 개선을 견인한 신호는 `is_cold_start(7.1%)`, `category_affinity(4.3%)`, `season_fit(2.5%)`, `visual_sim_recent(1.9%)`, `seoul_temp_c(0.8%)`, `llm_style_match(0.5%)`, `price_ratio_to_user(0.4%)`입니다.

### 2.1 Isotonic 확률 보정, ECE 수식과 LogLoss 트레이드오프

[`eval/metrics.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/eval/metrics.py)는 예측 확률을 $M=10$개 균등 구간으로 나누어 Expected Calibration Error(ECE)를 계산합니다.

$$
\text{ECE} = \sum_{m=1}^{M} \frac{|B_m|}{N} \left| \text{acc}(B_m) - \text{conf}(B_m) \right|
$$

`stage1_fusion_only`의 원시 점수에 고정 시그모이드(`1 / (1 + exp(-25 * score))`)를 씌운 기준선은 `Test ECE 0.77451`로 실제 클릭 확률과 큰 차이를 보입니다. 비보정 LightGBM(`lgbm_context_uncalibrated`) 역시 `ECE 0.01499`의 편차를 보였지만, `T3` 별도 검증 창에서 Isotonic 보정을 적용한 `lgbm_context_calibrated`는 `NDCG@10(0.3270)`과 `Recall@10(48.86%)`을 손실 없이 유지하면서 `Test ECE`를 **`0.00877`** (-41.5%)로 낮췄습니다.

한편 `Test LogLoss`가 `0.1930`에서 `0.2097`로 소폭 올라간 수학적 원인은 명확합니다. `T3`에서 양성이 0건이었던 구간을 Isotonic이 하한 `y_min=1e-4`로 클리핑했는데, 미래 `T4`에서 이 구간에 단 1건의 양성만 떨어져도 $-\ln(10^{-4}) \approx 9.21$의 큰 로그 손실 페널티가 더해집니다. 또한 `ranker.py`가 `T3`를 LightGBM 조기 종료와 Isotonic 피팅에 함께 써 `T3` 검증 ECE(`0.00001`)가 `T4`(`0.00877`)보다 낙관적으로 나오는 미세 편향도 존재합니다. 프로덕션에서는 `T3`를 `T3_es` / `T3_cal`로 분리하거나 아래 기준에 따라 보정 기법을 선택합니다.

| 보정 기법 | 파라미터 / 특성 | 필요 검증 샘플 | 꼬리 LogLoss 안정성 | 적합한 환경 |
| :--- | :--- | :---: | :---: | :--- |
| **Platt Scaling** | 2개 (시그모이드 회귀) | 소규모 (`< 5,000`) | 높음 (극단 클리핑 없음) | 소표본, LogLoss가 1차 SLA인 환경 |
| **Isotonic Regression** | 비모수 계단형 단조 함수 | 중대규모 (`>= 10,000`, T3 `25,227`행 충족) | 중간 (`y_min` 클리핑 튜닝 필요) | 비시그모이드 왜곡이 큰 GBDT 출력 보정 |
| **Temperature / Beta Calibration** | 1-3개 (로짓 스케일/베타 분포) | 소중규모 | 높음 | 딥러닝 로짓 또는 다중 헤드 확률 보정 |

---

## 3. 피처 중요도(Gain Share), Gain 0.0% 피처 진단과 프로덕션 확장

`lgbm_context_calibrated`의 상위 10개 피처 중요도(Gain Share)는 Stage 1 신호, 상품 신뢰도, 문맥 피처에 고르게 분포했습니다.

| 순위 | 피처명 | Gain 비중 | 역할 |
| :---: | :--- | :---: | :--- |
| 1 | `s1_fusion_score` | 34.1% | ALS, Visual, Two-Tower 3개 채널 선형 통합 점수 |
| 2 | `item_rating_num_log` | 17.5% | 누적 리뷰 수 기반 상품 신뢰도 |
| 3 | `item_pop_log` | 16.6% | 직전 시점까지 누적 상품 인기도 |
| 4 | `is_cold_start` | 7.1% | 신상품 구간 분기 처리 |
| 5 | `s1_als_score` | 6.9% | 협업 필터링 잠재 유사도 |
| 6 | `s1_tt_score` | 4.5% | Two-Tower 신경망 점수 |
| 7 | `category_affinity` | 4.3% | 사용자 선호 카테고리 일치도 |
| 8 | `season_fit` | 2.5% | 서울 월별 기온 대비 계절 적합도 |
| 9 | `visual_sim_recent` | 1.9% | 최근 8개 구매 의류와의 OpenCLIP 시각 유사도 |
| 10 | `item_avg_rating` | 1.5% | 상품 평균 평점 |

### 3.1 `best_iteration=6`과 Gain `0.0%` 피처 4종 진단

[`eval/results/exp2_ranking.json`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/eval/results/exp2_ranking.json)을 자세히 보면 `lgbm_context`는 `best_iteration=6`(`lgbm_basic`은 2)에서 조기 종료되었고, 19개 피처 중 4개(`brand_affinity`, `core_size_ratio`, `size_availability_ratio`, `llm_temp_band_fit`)의 Gain은 `0.0%`였습니다.

**`best_iteration=2/6` 조기 종료 원인**

- `T2`(여름, `T1` 이력 기반)에서 학습한 뒤 `T3`(가을, `T1+T2` 누적 이력 기반)로 검증하면서 계절과 사용자 이력 밀도 분포가 동시에 이동(Distribution Shift)했습니다.
- 트리 반복이 2-6회에서 조기 중단되며 원시 확률 대역이 좁게 압축되어 Isotonic 보정기의 확률 재매핑 비중이 커졌으므로, 프로덕션에서는 롤링 윈도우 재학습, `T3_es`/`T3_cal` 분리, `min_child_samples`와 L2 정규화 튜닝으로 조기 종료 민감도를 낮춥니다.

**Gain `0.0%` 피처 4종**

- **`brand_affinity` (`0.0%`)**: 12,000 SKU에 4,557개 브랜드가 흩어진 Amazon 리뷰 데이터는 브랜드 팬덤 재구매가 강한 한국 패션 플랫폼과 달리 동일 브랜드 재구매 희소성이 극심해 트리 분기 이득이 나오지 않았습니다.
- **`core_size_ratio`, `size_availability_ratio` (`0.0%`)**: 과거 Amazon 클릭 라벨과 독립적으로 생성한 합성 재고 오버레이이므로 오프라인 클릭 예측에는 기여하지 않고, 실제 효과는 5편 Stage 3 패널티에서 발현됩니다.
- **`llm_temp_band_fit` (`0.0%`)**: `llm_tags_map=None` 폴백 시 `garment_season`에서 고정 기온대로 결정론 매핑되어 `season_fit(2.5%)` 및 `seoul_temp_c(0.8%)`와 공선성이 발생했습니다.

### 3.2 Multi-Task(ESMM), Position Bias와 한국 패션 지연 피드백

실제 한국 패션 커머스에서는 자극적인 썸네일로 클릭률은 높고 실제 구매 전환율이 낮거나 반품률(15-30%)이 치솟는 상품이 흔합니다. 프로덕션 Stage 2에서는 **ESMM(Entire Space Multi-Task Model)** 구조로 전체 노출 공간에서 `pCTCVR = pCTR × pCVR`을 공동 학습해 클릭 표본 선택 편향(Sample Selection Bias)을 줄이고, 학습 시 `slot_position`을 별도 Shallow Tower 피처로 넣었다가 서빙 시 상수로 고정하는 **PAL** (Position-Aware Learning)로 1번 슬롯 편향을 제거합니다. 무료 반품 역물류 비용까지 반영한 최종 기대 순마진은 아래 식으로 확장합니다.

$$
E[\text{NetMargin}] = P(\text{click}) \times P(\text{purchase} \mid \text{click}) \times \left[ (1 - P(\text{return} \mid \text{purchase})) \times \text{final\_price} \times \text{margin\_rate} - P(\text{return} \mid \text{purchase}) \times \text{return\_shipping\_cost} \right]
$$

특히 한국 패션 특유의 **사이즈 브래케팅**(M/L 동시 주문 후 무료 반품)은 배송 완료 후 7-14일이 지나야 반품 라벨이 확정되므로, `P(return | purchase)` 헤드에는 Delayed Feedback 윈도우 보정을 적용하고 정가가 아닌 쿠폰, 등급 할인 반영 최종가(`final_price`)를 가격 비율 피처로 씁니다.

### 3.3 온라인 피처 계층, Skew 방지와 프로모션 Calibration Drift

| 피처 갱신 계층 | 저장소 및 주기 | 대표 피처 |
| :--- | :--- | :--- |
| **Batch (일간)** | BigQuery → Redis / Feature Store | `item_pop_log`, `brand_affinity`, `user_price_mean` |
| **Streaming (초-분)** | Kafka / Pub/Sub → Redis | `visual_sim_recent`(최근 8개 클릭), 실시간 `core_size_ratio` |
| **Request-time (실시간)** | 서빙 컨테이너 즉석 계산 | 기상청 단기예보 체감온도 및 강수확률, 쿠폰 적용 `price_ratio_to_user` |

서빙 시점 실제 피처 벡터를 그대로 BigQuery에 적재해 다음 학습에 재사용하는 **Log-and-Wait** 패턴과, Redis 타임아웃 시 결측치 폴백(`visual_sim_recent=0.0`, `u_price=40.0`)의 온/오프라인 동일 코드를 유지하면 Training-Serving Skew를 방지할 수 있습니다. 또한 무진장 블랙프라이데이 같은 대형 프로모션에서는 기본 CTR이 2-3배 급등해 `T3` 보정기가 즉시 과소 예측(Calibration Drift)을 일으키므로, 슬라이스별 **P/O Ratio** (Predicted / Observed Click Ratio, 허용 구간 `0.95-1.05`)를 감시하고 최근 24시간 로그로 경량 보정기만 시간 단위로 재피팅하는 Fast Recalibration 파이프라인을 둡니다.

다음 4편에서는 Stage 2 랭킹이나 Top-20 리랭킹을 실제 Vertex AI Gemini 모델(`gemini-3.5-flash-lite`, `gemini-3.8-flash`)로 대체했을 때의 정확도, 계절 적합도, 지연, 비용 트레이드오프(Exp 3)와 프로덕션 LLM Ops를 다룹니다.
