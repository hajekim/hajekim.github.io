---
layout: post
title: "[구오글스타일 RecSys 3/6] 컨텍스트 랭킹(LightGBM)과 확률 보정"
date: 2026-12-31 08:00:00 +0900
categories: data
tags: ["RecSys", "LightGBM", "Probability Calibration", "Isotonic Regression", "Feature Engineering", "ECE"]
description: "패션 추천 Stage 2에서 시점 누수를 차단한 19개 컨텍스트 피처 코드, Pointwise vs LambdaRank 선택 근거, Isotonic 확률 보정(Stage 1 대비 ECE 0.77451 → 0.01499 → 0.00877), 그리고 Multi-Task(CTR/CVR/반품률)와 Training-Serving Skew 대응 전략을 정리합니다."
permalink: /gouglestyle/03-ranking/
---

Stage 1이 2ms 안에 추려낸 후보군에는 사용자가 실제로 클릭할 만한 상품도 있지만, 지금 계절과 맞지 않는 아우터나 평소 구매 가격대를 크게 벗어나는 상품도 함께 섞여 있습니다. Stage 2(Ranking)는 이 후보군을 현재 시점 문맥에 맞게 줄 세우고, Stage 3 Decision Model이 기대 마진(`P(click) × margin_rate`)을 계산할 수 있도록 **실제 클릭 확률로 보정된 점수**를 출력합니다.

3편에서는 [`style_models/features.py`](https://github.com/hajekim/gougle-style/blob/main/style_models/features.py)의 인과 피처 생성 코드, [`style_models/ranker.py`](https://github.com/hajekim/gougle-style/blob/main/style_models/ranker.py)의 LightGBM + Isotonic 확률 보정 구현, [`eval/run_exp2_ranking.py`](https://github.com/hajekim/gougle-style/blob/main/eval/run_exp2_ranking.py)에서 발견해 바로잡은 두 가지 평가 함정, 그리고 프로덕션 확장을 위한 Multi-Task 분해와 Training-Serving Skew 대응을 정리합니다.

<!--more-->

> **시리즈 구성: 구오글스타일(GougleStyle) 패션 AI 추천 시스템 아키텍처 (6편 완결)**
> 1. **1편 (데이터와 멀티모달)**: [패션 추천 데이터셋과 멀티모달 임베딩](/gouglestyle/01-data-multimodal/)
> 2. **2편 (Stage 1 후보 추출)**: [4-Channel 후보 추출과 Cold-Start 복원](/gouglestyle/02-retrieval/)
> 3. **3편 (현재 글, Stage 2 랭킹과 보정)**: 컨텍스트 랭킹(LightGBM)과 확률 보정
> 4. **4편 (Stage 4 LLM 역할과 한계)**: [추천에서 LLM의 역할과 지연, 비용 한계](/gouglestyle/04-llm-role/)
> 5. **5편 (Stage 3 Decision Model과 평가)**: [Decision Model 최적화, OPE와 A/B 가드레일](/gouglestyle/05-decision-model/)
> 6. **6편 (서빙 계약과 참조 아키텍처)**: [실시간 서빙 계약, 참조 아키텍처와 TCO](/gouglestyle/06-architecture/)

---

## 1. 시점 누수를 차단한 19개 패션 컨텍스트 피처 설계

랭킹 모델의 성능은 모델 알고리즘보다 어떤 피처를 시점 누수 없이 넣었는지에 좌우됩니다. `T2` 학습 프레임(`47,302`행)은 오직 `T1` 과거 이력으로만, `T3` 보정 프레임(`25,227`행)은 `T1+T2` 이력으로만, `T4` 최종 평가 프레임(`36,752`행)은 `T1+T2+T3` 이력으로만 피처를 집계합니다.

| 피처 그룹 | 적용 모델 | 주요 피처명 | 반영하는 패션 도메인 신호 |
| :--- | :---: | :--- | :--- |
| **Stage 1 채널 점수** | Basic + Context | `s1_als_score`, `s1_vis_score`, `s1_tt_score`, `s1_fusion_score` | ALS, Visual, Two-Tower 연속 점수 및 3채널 가중 통합 점수 |
| **상품 기본 속성** | Basic + Context | `item_pop_log`, `item_avg_rating`, `item_rating_num_log`, `item_price_log` | 직전 시점까지 누적 인기도, 평점, 리뷰 수, 로그 가격 |
| **계절, 기온 문맥** | Context 전용 | `season_fit`, `seoul_temp_c`, `llm_temp_band_fit` | 서울 월별 평균 기온, 상품 계절 적합도, 적정 기온대 일치도 |
| **재고, 신상품, 스타일** | Context 전용 | `is_cold_start`, `core_size_ratio`, `size_availability_ratio`, `llm_style_match` | 신상품 여부, 주력 및 전체 사이즈 가용 비율, 스타일 태그 일치도 |
| **사용자 개인화 친화도** | Context 전용 | `brand_affinity`, `category_affinity`, `price_ratio_to_user`, `visual_sim_recent` | 선호 브랜드, 선호 카테고리, 평소 구매가 대비 비율, 최근 구매 상품과의 OpenCLIP 코사인 유사도 |

`CausalFeatureBuilder`는 생성자에 전달된 `history_df`만 읽어 사용자별 브랜드 카운트, 카테고리 분포, 평균 구매가, 최근 임베딩 프로필을 사전 집계합니다. Exp 2에서 `llm_tags_map`을 전달하지 않을 때는 `features.py`의 결정론 스타일 토큰 추출과 계절별 기온대 폴백이 동작해 오프라인 재현성을 유지합니다.

```python
# style_models/features.py — Strictly causal user profiles built ONLY from history_df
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

### 1.1 왜 LambdaRank가 아니라 Pointwise Binary LogLoss + Isotonic인가

랭킹 모델로 Pairwise/Listwise 손실(`LGBMRanker`, LambdaRank)을 쓰면 NDCG 자체는 소폭 유리할 수 있지만, 출력값이 임의의 실수 스코어(Margin Score)이므로 실제 클릭 확률 `P(click)`로 해석할 수 없습니다. 구오글스타일의 Stage 3 Decision Model은 `0.50 * P(click) + 0.25 * (P(click) * margin_rate)`처럼 확률과 마진율을 직접 곱해 기대 수익을 계산합니다. 따라서 확률 해석이 가능한 **Pointwise Binary LogLoss** (`LGBMClassifier`)로 학습한 뒤, 별도 시점 창(`T3`)에서 **Isotonic Regression**으로 확률 편차를 한 번 더 보정하는 구조를 선택했습니다.

### 1.2 구현 중 발견해 바로잡은 두 가지 평가 함정

오프라인 랭킹 실험에서는 코드가 오류 없이 끝나더라도 수치에 착시가 생기는 두 가지 문제가 발생했습니다.

1. **음성 샘플링(Negative Sampling) 점수 절단 함정**: 처음 실험에서는 Stage 1 Top-100 딕셔너리에 없는 랜덤 음성 샘플의 Stage 1 점수를 `0.0`으로 채웠습니다. 그 결과 LightGBM이 "점수가 0이 아니면 양성"이라는 지름길을 학습해 `s1_fusion_score` 중요도가 `89%`까지 쏠리고 `NDCG@10`이 비현실적으로 치솟았습니다. 모든 `(user, item)` 쌍에 대해 ALS, Visual, Two-Tower의 정확한 연속 점수(`score_pair`)를 계산하고 Hard Negative 50% + Random Negative 50%를 섞도록 고친 뒤 정상 분포가 복원되었습니다.
2. **Isotonic 동점(Tie) 정렬 순서 편향**: Isotonic Regression은 계단형(Piecewise Constant) 단조 함수이므로 같은 구간에 속한 여러 후보가 동일한 보정 확률을 받습니다. 만약 평가 프레임에 양성(Label=1) 행이 먼저 쌓여 있으면 동점 정렬 시 양성이 상위로 올라가 보정 전보다 `NDCG@10`이 인위적으로 높아집니다. 아래 코드처럼 사용자별 후보 쌍을 무작위 셔플(`rng.shuffle`)하고, 동점 발생 시 원본 LightGBM 연속 점수(`tiebreak`)로 2차 정렬하도록 수정해 단조 보정의 수학적 성질(순위 보존 + 확률 오차 감소)을 정확히 일치시켰습니다.

```python
# eval/run_exp2_ranking.py — Candidate shuffle + raw-score tie-breaking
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

아래 차트와 표는 두 가지 함정을 모두 제거한 뒤 `Held-Out T4`(`36,752`행, 1,000명 사용자)에서 5개 모델을 동일 조건으로 비교한 결과입니다.

![Stage 2 LightGBM 컨텍스트 랭킹 및 Isotonic 확률 보정 결과](/assets/image/posts/gouglestyle/03a-stage2-lgbm-calibration-features.svg)

| 모델 | NDCG@10 | Recall@10 | Season-Fit@10 | Test ECE (낮을수록 우수) | Test LogLoss | Unique Brands@10 | 스코어링 지연 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `stage1_two_tower_only` | **0.0474** | 9.26% | 0.7034 | **0.57772** | 1.1952 | 8.31 | 0.15 ms |
| `stage1_fusion_only` | **0.0466** | 8.60% | 0.7024 | **0.77451** | 4.5868 | 8.17 | 0.20 ms |
| `lgbm_basic_calibrated` | **0.3202** | 47.92% | 0.6785 | **0.00741** | 0.1809 | 9.69 | 0.01 ms |
| `lgbm_context_uncalibrated` | **0.3270** | 48.86% | 0.7053 | **0.01499** | 0.1930 | 9.85 | 0.01 ms |
| `lgbm_context_calibrated` | **0.3270** | 48.86% | 0.7053 | **0.00877** | 0.2097 | 9.85 | 0.01 ms |

비교 결과는 세 가지로 요약됩니다.

1. **Stage 1 단독 대비 LightGBM 랭커의 순위 개선**: `stage1_fusion_only`의 `NDCG@10`은 `0.0466`, `Recall@10`은 `8.60%`에 머물렀지만, 컨텍스트 피처를 결합한 `lgbm_context_calibrated`는 `NDCG@10 0.3270`(약 7배), `Recall@10 48.86%`(약 5.7배), `Unique Brands@10 9.85개`로 올라갔습니다. 사용자당 CPU 스코어링 지연은 `0.01ms` 수준입니다.
2. **컨텍스트 피처 추가 효과**: Stage 1 점수와 기본 인기도만 쓴 `lgbm_basic_calibrated`는 `Season-Fit@10`이 `0.6785`로 오히려 Stage 1(`0.7024`)보다 떨어졌으나, 계절 적합도와 브랜드, 가격, 사이즈 가용 비율, 시각 유사도를 추가한 `lgbm_context_calibrated`는 `NDCG@10`(`0.3202 → 0.3270`)과 `Season-Fit@10`(`0.6785 → 0.7053`, `+0.0268`)을 동시에 끌어올렸습니다.
3. **Isotonic 확률 보정의 효과와 LogLoss 트레이드오프**: `stage1_fusion_only`의 원시 점수에 고정 시그모이드(`1 / (1 + exp(-25 * score))`)를 씌운 기준선은 `Test ECE 0.77451`로 실제 클릭 확률과 큰 차이를 보입니다. 비보정 LightGBM(`lgbm_context_uncalibrated`) 역시 `ECE 0.01499`의 편차를 보였지만, `T3` 별도 검증 창에서 Isotonic 보정을 적용한 `lgbm_context_calibrated`는 `NDCG@10(0.3270)`과 `Recall@10(48.86%)`을 손실 없이 그대로 유지하면서 `Test ECE`를 **`0.00877`** (-41.5%)로 낮췄습니다. 다만 유한한 `T3` 구간에서 피팅된 계단형 Isotonic 함수는 미래 `T4`의 극단 표본에 지나치게 낮은 경계 확률을 부여해 `Test LogLoss`가 `0.1930`에서 `0.2097`로 소폭 올라갔습니다. LogLoss 자체가 핵심 SLA인 운영 환경에서는 확률 클리핑 하한을 높이거나 Platt Scaling을 병행해 꼬리 손실을 제어합니다.

---

## 3. 피처 중요도(Gain Share)와 프로덕션 확장 과제

`lgbm_context_calibrated`의 상위 10개 피처 중요도(Gain Share)는 특정 피처 하나에 치우치지 않고 Stage 1 신호, 상품 검증도, 문맥 피처에 고르게 분포했습니다.

| 순위 | 피처명 | Gain 비중 | 역할 |
| :---: | :--- | :---: | :--- |
| 1 | `s1_fusion_score` | 34.1% | ALS, Visual, Two-Tower 3개 채널 가중 통합 점수 |
| 2 | `item_rating_num_log` | 17.5% | 누적 리뷰 수 기반 상품 검증도 |
| 3 | `item_pop_log` | 16.6% | 직전 시점까지 누적 상품 인기도 |
| 4 | `is_cold_start` | 7.1% | 신상품 구간 분기 처리 |
| 5 | `s1_als_score` | 6.9% | 협업 필터링 잠재 유사도 |
| 6 | `s1_tt_score` | 4.5% | Two-Tower 신경망 점수 |
| 7 | `category_affinity` | 4.3% | 사용자 선호 카테고리 일치도 |
| 8 | `season_fit` | 2.5% | 서울 월별 기온 대비 계절 적합도 |
| 9 | `visual_sim_recent` | 1.9% | 최근 구매 의류와의 OpenCLIP 시각 유사도 |
| 10 | `item_avg_rating` | 1.5% | 상품 평균 평점 |

### 3.1 Multi-Task 확장: 클릭에서 순매출(Net GMV)과 반품률까지

구오글스타일 PoC는 단일 타깃 `P(click)`을 예측하지만, 실제 한국 패션 커머스에서는 자극적인 썸네일로 클릭률은 높고 실제 구매 전환율이 낮거나 반품률(15-30%)이 치솟는 상품이 흔합니다. 프로덕션 Stage 2에서는 다중 과제 학습(MMoE, PLE) 또는 독립 보정된 3개의 GBDT 헤드로 아래 기대 순마진을 산출합니다.

$$E[\text{NetMargin}] = P(\text{click}) \times P(\text{purchase} \mid \text{click}) \times (1 - P(\text{return} \mid \text{purchase})) \times \text{price} \times \text{margin\_rate}$$

### 3.2 Training-Serving Skew 방지

오프라인 학습 시 `CausalFeatureBuilder`가 계산한 `brand_affinity`나 `price_ratio_to_user`가 온라인 서빙 시점의 피처 저장소(Redis, Firestore) 집계와 어긋나면 모델 성능이 급격히 저하됩니다. 프로덕션에서는 **서빙 시점 피처 로깅(Log-and-Wait)** 패턴을 적용해 실제 온라인 추론에 들어간 피처 벡터를 그대로 BigQuery에 적재한 뒤 다음 학습 셋(`T2`)으로 재사용함으로써 학습-서빙 편차를 구조적으로 차단합니다.

다음 4편에서는 Stage 2 랭킹이나 Top-20 리랭킹을 실제 Vertex AI Gemini 모델(`gemini-3.5-flash-lite`, `gemini-3.8-flash`)로 대체했을 때의 정확도, 계절 적합도, 지연, 비용 트레이드오프(Exp 3)를 다룹니다.
