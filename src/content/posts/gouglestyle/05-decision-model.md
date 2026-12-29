---
title: '[구오글스타일 RecSys 5/7] Decision Model 최적화, OPE와 A/B 가드레일'
pubDatetime: 2026-12-31T08:00:00+0900
description: 패션 추천 Stage 3에서 공유 선형 LinUCB(Sherman-Morrison)와 Thompson Sampling 코드,
  3-Pass 다목적 슬레이트 최적화와 MMR 비교, 한국 패션 공헌이익 및 Pass 0 광고 핀닝 현실화, Exp 4 Oracle 수식, 그리고
  DM/IPS/SNIPS/DR 반사실 평가와 SUTVA, CUPED A/B 가드레일을 정리합니다.
categories:
- data
tags:
- RecSys
- Decision Model
- Contextual Bandit
- LinUCB
- Thompson Sampling
- OPE
- A/B Testing
permalink: /gouglestyle/05-decision-model/
series: gouglestyle
seriesOrder: 5
---

정확도가 높고 확률 보정까지 마친 Stage 2 LightGBM 랭커가 있더라도, 클릭 확률(`P(click)`) 1위부터 10위까지를 그대로 화면에 뿌리는 탐욕적(Greedy CTR) 방식은 패션 커머스 운영에서 곧바로 한계에 부딪힙니다. 과거 클릭 데이터가 쌓인 인기 브랜드만 상단을 독점하고, 막 입고된 시즌 신상품(Cold-Start)은 클릭 확률 추정치가 낮아 노출 기회가 0%로 고착됩니다. 또한 클릭은 잘 나오지만 마진이 박하거나 주력 사이즈(M, L)가 결품 직전인 상품이 상단을 차지해 실제 수익성과 구매 전환율이 함께 떨어집니다.

5편에서는 **예측**(Prediction)과 **의사결정**(Decision)을 분리하는 Stage 3 Decision Model([`style_decision/`](https://github.com/hajekim/blog-labs/tree/main/gougle-style/style_decision))의 수식과 구현 코드를 살펴보고, `Held-Out T4` 600세션 시뮬레이션 결과(Exp 4)와 함께 프로덕션 평가를 위한 **반사실 평가(OPE: DM, IPS, SNIPS, DR)** 및 **온라인 A/B 가드레일** 설계를 다룹니다.

<!--more-->

---

## 1. Contextual Bandit: 공유 선형 LinUCB와 Thompson Sampling

Stage 2 LightGBM은 개별 상품의 클릭 확률 **예측**을 담당합니다. Stage 3 Decision Model은 이 예측값을 바탕으로 단기 클릭, 상품 마진, 계절 적합도, 브랜드 다양성, 신상품 탐색을 동시에 고려해 최종 Top-10을 조합하는 **의사결정 최적화**를 담당합니다.

![Stage 3 Decision Model Bandit, 3-Pass 슬레이트 최적화 및 Exp 4 결과](/assets/image/posts/gouglestyle/05a-decision-model-bandit-and-ope.svg)

상품마다 독립된 Arm을 두는 Disjoint Bandit은 12,000 SKU 규모에서 수렴이 느리고 신상품에 정보를 전이하지 못합니다. [`style_decision/bandit.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/style_decision/bandit.py)는 6차원 사용자-상품 컨텍스트 벡터 $x \in \mathbb{R}^6$(`calibrated_ctr`, `brand_affinity`, `season_fit`, `visual_sim_recent`, `is_cold_start`, `core_size_ratio`)를 공유하는 **Shared Linear LinUCB**와 **Linear Gaussian Thompson Sampling**을 구현했습니다.

LinUCB는 공분산 역행렬 $A^{-1}$를 매 클릭 피드백마다 $O(d^3)$ 역행렬 재계산 대신 **Sherman-Morrison 공식**으로 $O(d^2)$ 갱신합니다.

$$
\text{bonus}(x) = \alpha \sqrt{x^\top A^{-1} x}, \qquad A^{-1}_{\text{new}} = A^{-1} - \frac{(A^{-1} x)(A^{-1} x)^\top}{1 + x^\top A^{-1} x}
$$

```python
# style_decision/bandit.py: Shared Linear LinUCB + Gaussian Thompson Sampling
class LinUCBBandit:
    def __init__(self, dim: int, *, alpha: float = 0.35, reg_lambda: float = 1.0) -> None:
        self.dim = dim
        self.alpha = alpha
        self.a_mat = np.eye(dim, dtype=np.float64) * reg_lambda
        self.a_inv = np.eye(dim, dtype=np.float64) / reg_lambda
        self.b_vec = np.zeros(dim, dtype=np.float64)

    def score_and_bonus(self, x: np.ndarray) -> tuple[float, float]:
        x = np.asarray(x, dtype=np.float64)
        theta = self.a_inv @ self.b_vec
        mean = float(np.dot(theta, x))
        var = max(0.0, float(x @ self.a_inv @ x))
        return mean, self.alpha * float(np.sqrt(var))

    def update(self, x: np.ndarray, reward: float) -> None:
        x = np.asarray(x, dtype=np.float64)
        self.a_mat += np.outer(x, x)
        self.b_vec += float(reward) * x
        ax = self.a_inv @ x
        self.a_inv -= np.outer(ax, ax) / (1.0 + float(np.dot(x, ax)))


class ThompsonSamplingBandit:
    def sample_theta(self) -> np.ndarray:
        """세션/의사결정당 1회만 사후 파라미터 벡터를 샘플링해 모든 후보에 공유합니다."""
        mean_theta = self.a_inv @ self.b_vec
        cov = (self.v_scale ** 2) * self.a_inv
        cov = 0.5 * (cov + cov.T) + 1e-8 * np.eye(self.dim)
        return self.rng.multivariate_normal(mean_theta, cov)

    def score(self, x: np.ndarray, sampled_theta: np.ndarray) -> float:
        x = np.asarray(x, dtype=np.float64)
        return float(np.dot(sampled_theta, x))
```

구현에서 세 가지 실무 디테일이 중요합니다.

1. **`linucb_slate` vs `thompson_slate`의 `bandit_bonus`와 세션 단위 샘플링**: [`style_decision/simulator.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/style_decision/simulator.py)에서 `linucb_slate`는 점추정치 `mean`을 버리고 순수 불확실성 보너스($\ge 0$)만 `bandit_bonus`에 넣어 Stage 2 `calibrated_ctr` 이중 반영을 막습니다. 반면 `thompson_slate`는 사후 분포 샘플 점수 $\tilde{\theta}_t^\top x$(음수 가능)를 그대로 넣기 때문에 Exp 4에서는 `v_scale=0.22`를 `alpha=0.40`보다 보수적으로 설정했습니다. Linear Thompson Sampling은 **의사결정/세션당 $\tilde{\theta}_t$를 1회만 샘플링**해 전체 후보에 공유해야 후보 간 공분산 상관관계가 유지되고 요청당 불필요한 공분산 분해 비용(45-60회 반복)을 피할 수 있습니다.
2. **공분산 수치 안정성과 Discounted LinUCB**: Sherman-Morrison 갱신을 수만 번 반복하면 부동소수점 비대칭 오차가 누적되므로 `0.5 * (cov + cov.T) + 1e-8 * I`로 양정치성을 보장하고, 장기 운영에서는 `a_mat` 기준 주기적 Cholesky 역행렬 재계산을 수행합니다. 또한 계절 전환기(3월, 9월)에는 과거 시즌 가중치를 감쇠시키는 **Discounted LinUCB**($A_t = \gamma A_{t-1} + x_t x_t^\top$, $b_t = \gamma b_{t-1} + r_t x_t$, $\gamma = 0.98$)로 확장합니다. 감쇠 적용 시에는 일반 Sherman-Morrison을 바로 쓰지 않고 사전 역행렬 스케일링($\gamma^{-1} A_{t-1}^{-1}$)과 정규화 하한($\lambda I$) 유지를 병행하거나 시간 버킷별 통계량 합산 후 역행렬을 재계산합니다.
3. **지연 피드백(Delayed Feedback) 분리**: 클릭은 초 단위로 미니배치(Woodbury 항등식) 갱신하고, 7-14일 지연이 있는 반품률과 마진 가중치는 일/주 단위 오프라인 보정으로 분리 운영합니다.

---

## 2. 다목적 가치 함수, 3-Pass 슬레이트 선택과 한국 패션 현실

[`style_decision/slate_optimizer.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/style_decision/slate_optimizer.py)의 `multi_objective_slate_optimize()`는 보정된 클릭 확률, 기대 마진, 계절 적합도, Bandit 탐색 보너스, 주력 사이즈 결품 패널티를 합산해 정렬한 뒤 3-Pass 규칙으로 Top-10을 구성합니다.

```python
# style_decision/slate_optimizer.py: Linear utility + 3-Pass constrained slate selection
def multi_objective_slate_optimize(
    candidates: list[CandidateItem], k: int = 10, *,
    w_ctr: float = 0.50, w_margin_ev: float = 0.25, w_season: float = 0.15,
    w_bandit: float = 0.10, max_per_brand: int = 2,
    min_cold_start_slots: int = 1, size_penalty_weight: float = 0.12,
) -> list[CandidateItem]:
    def _utility(c: CandidateItem) -> float:
        expected_margin = c.calibrated_ctr * c.margin_rate
        size_penalty = (1.0 - c.core_size_ratio) * size_penalty_weight
        return (w_ctr * c.calibrated_ctr + w_margin_ev * expected_margin
                + w_season * c.season_fit + w_bandit * c.bandit_bonus - size_penalty)

    ranked = sorted(candidates, key=_utility, reverse=True)
    selected, selected_ids, brand_counts = [], set(), Counter()
    cold_pool = [c for c in ranked if c.is_cold_start]
    reserved_cold = min(min_cold_start_slots, len(cold_pool), k)
    main_budget = k - reserved_cold

    # Pass 1: Fill main slots under brand cap
    for cand in ranked:
        if len(selected) >= main_budget:
            break
        if brand_counts[cand.brand] >= max_per_brand:
            continue
        selected.append(cand); selected_ids.add(cand.item_id); brand_counts[cand.brand] += 1

    # Pass 2: Guarantee Cold-Start quota (counting cold items already added in Pass 1)
    cold_added = sum(1 for c in selected if c.is_cold_start)
    for cand in cold_pool:
        if cold_added >= reserved_cold or len(selected) >= k:
            break
        if cand.item_id in selected_ids or brand_counts[cand.brand] >= max_per_brand:
            continue
        selected.append(cand); selected_ids.add(cand.item_id); brand_counts[cand.brand] += 1
        cold_added += 1

    # Pass 3a: Backfill remaining slots while STILL respecting max_per_brand
    for cand in ranked:
        if len(selected) >= k:
            break
        if cand.item_id in selected_ids or brand_counts[cand.brand] >= max_per_brand:
            continue
        selected.append(cand); selected_ids.add(cand.item_id); brand_counts[cand.brand] += 1

    # Pass 3b: Relax brand cap ONLY if candidate pool is still shorter than k
    for cand in ranked:
        if len(selected) >= k:
            break
        if cand.item_id in selected_ids:
            continue
        selected.append(cand); selected_ids.add(cand.item_id); brand_counts[cand.brand] += 1
    return selected[:k]
```

### 2.1 MMR 기준선 비교, 스케일 불균형과 슬롯 위치 딜레마

**MMR(`mmr_rerank`, `lam=0.72`)과의 차이**
- 비교 기준선인 `mmr_rerank()`는 $\lambda \cdot \text{CTR} - (1 - \lambda) \max_{s \in S} \langle e_i, e_s \rangle$로 이미 선택된 상품과 시각 임베딩 코사인 유사도가 높은 후보에 패널티를 줍니다.
- 반면 `multi_objective_slate_optimize()`는 선형 효용 1회 정렬 + 3-Pass 제약으로 동작하며, 완전한 조합 다양성이 필요한 대형 피드에서는 DPP(Determinantal Point Processes)로 확장합니다.

**원시 피처 스케일 불균형과 Pass 2 하단(9-10번) 배치 딜레마**
- `season_fit`(`0-1`)은 `calibrated_ctr`(`0.05-0.20`)보다 원시 분산이 크므로 프로덕션에서는 항목별 z-score 정규화나 라그랑주 쌍대 변수 $\lambda$ 기반 제약 최적화로 가중치 민감도를 제어합니다.
- Pass 2에서 신상품을 9-10번 슬롯에 채우면 1번 슬롯(`1.00`) 대비 PBM 열람 확률이 9번(`0.301`), 10번(`0.289`)으로 낮아져 상단 Exploration Tax는 줄지만 Bandit 학습 속도가 느려집니다(600세션 1,172회 신상품 노출에서 클릭 11건, 약 `0.94%`). 모바일 화면에서는 4-6번 중상단 탐색 슬롯을 별도 지정해 탐색 속도와 CTR 균형을 맞춥니다.

### 2.2 한국 패션 커머스 Decision Ops 현실화

1. **위탁 수수료 vs 직매입/PB 공헌이익**: 단순 `CTR * margin_rate`는 저단가 고마진(양말, 비니)을 고단가 아우터보다 과대평가할 수 있습니다. 실무에서는 `P(click) * P(conv|click) * (판매가 * 실질 마진율 - 쿠폰, 배송 보조금)` 기반 원화 공헌이익을 씁니다.
2. **카테고리별 주력 사이즈 분기**: 남성 의류(M, L, XL), 여성 의류(S, M), 신발(260-275 mm)은 주력 사이즈 집합이 다르며, FREE 사이즈나 잡화는 결품 패널티에서 제외합니다.
3. **Pass 0 광고(CPC) 및 MD 고정 구좌(Pinning) 공존**: 실무 3-Pass 파이프라인 앞단에는 `Pass 0`으로 광고와 MD 고정 슬롯을 먼저 예약하고, 이미 점유된 슬롯과 브랜드를 차감한 상태에서 `max_per_brand`와 `min_cold_start_slots`를 적용합니다.

---

## 3. Exp 4 시뮬레이션 결과: Greedy CTR vs MMR vs Decision Model

### 3.1 반합성 PBM Oracle 시뮬레이터 설계

오프라인 정적 로그만으로는 Bandit의 탐색-활용(Explore-Exploit) 루프를 평가할 수 없으므로, [`style_decision/simulator.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/style_decision/simulator.py)와 [`eval/run_exp4_decision.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/eval/run_exp4_decision.py)에 Position-Based Examination(`1 / log2(rank + 1)`) 기반 **반합성 온라인 Bandit 시뮬레이터**를 구현했습니다. 3편에서 학습, 보정한 누수 없는 LightGBM을 입력으로 연결해 `Held-Out T4` 600세션을 순차 실행했습니다(4개 정책 × 600세션, 총 2,400회 의사결정 전체 소요 시간 `1.86초`, 의사결정당 `< 1 ms`, `min_cold_start_slots=2` 적용).

- **후보 풀 구성**: 세션당 Stage 1 Fusion Top-45를 가져오되, 신상품 후보가 4개 미만(`cold_in_pool < 4`)이면 재고 있는 Cold-Start 상품을 보충해 최소 4개 신상품 후보를 보장합니다.
- **Oracle 클릭 확률 수식**:
  $$
  p_{\text{oracle}}(u, i) = \text{clip}\Big(\big(p_{\text{cal}} + 0.08 \max(0, \text{visual\_sim\_recent}) \cdot \mathbb{I}[\text{cold}]\big) \cdot (0.65 + 0.35 \cdot \text{core\_size\_ratio}) \cdot (0.75 + 0.25 \cdot \text{season\_fit}),\ 0.01,\ 0.85\Big)
  $$
- **지표 정의**: `세션당 기대 마진`은 단가를 제외한 `clicked * margin_rate`의 세션 평균, `주력 사이즈 결품 노출률`은 `core_size_ratio < 0.5`인 상품의 노출 비중, `평균 Regret`은 Oracle 최적 기대 클릭 수 대비 슬레이트 기대 클릭 수 손실(`oracle_exp_clicks - slate_exp_clicks`)입니다.

### 3.2 4개 정책 600세션 비교 결과

| 정책 (Policy) | 세션당 CTR | 세션당 기대 마진 | Season-Fit@10 | Unique Brands@10 | 최대 브랜드 점유율 | Cold-Start 노출 비중 | Cold-Start 클릭 수 | 주력 사이즈 결품 노출률 | 평균 Regret |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `greedy_ctr` | 0.4350 | **0.1435** | 0.6752 | 8.47 | 0.222 | **0.00%** | 0 | 2.47% | 0.0544 |
| `mmr_diversity` | 0.4283 | **0.1471** | 0.7182 | **9.31** | 0.155 | **1.03%** | 0 | 2.05% | 0.0631 |
| `linucb_slate` | **0.4533** | **0.1808** | **0.9508** | 8.77 | 0.184 | **19.53%** | **11** | **0.18%** | 0.0501 |
| `thompson_slate` | **0.4533** | **0.1797** | **0.9498** | 8.80 | 0.183 | **19.53%** | **11** | **0.18%** | **0.0499** |

1. **Cold-Start 신상품 노출 0.00% 고착 해소**: `greedy_ctr`은 600개 세션(6,000개 슬롯) 동안 신상품을 단 한 번도 노출하지 못했고(`0.00%`, 클릭 `0건`), `mmr_diversity`도 `1.03%`(클릭 `0건`)에 그쳤습니다. 반면 `linucb_slate`와 `thompson_slate`는 신상품 노출 비중 `19.53%`와 실제 Cold-Start 클릭 `11건`을 기록했습니다.
2. **MMR의 한계와 Decision Model의 다목적 개선**: `mmr_diversity`는 `Unique Brands@10` 최고(`9.31`)와 `최대 브랜드 점유율` 최저(`0.155`)를 기록했지만, 시각 다양성만 쫓다가 마진, 계절, 결품을 놓쳐 CTR(`0.4283`)과 Regret(`0.0631`)이 4개 정책 중 가장 나빴습니다. 반면 `linucb_slate`는 세션당 CTR(`0.4350 → 0.4533`, `+4.2%`), 세션당 기대 마진(`0.1435 → 0.1808`, **+26.0%**), `Season-Fit@10`(`0.6752 → 0.9508`, **+0.276**)을 동시에 개선했습니다.
3. **주력 사이즈 결품 노출 92.7% 감소 및 최저 Regret**: 결품 위험 상품 노출률이 `2.47%`에서 `0.18%`로 줄었고, `thompson_slate`가 가장 낮은 평균 클릭 Regret(`0.0499`)을 기록했습니다.

> **시뮬레이션 해석 한계**: 위 Oracle 수식은 협업 필터링 랭커가 과소평가한 계절 적합도, 주력 사이즈 가용성, 신상품 시각 유사도를 보상에 직접 반영하므로 슬레이트 최적화기에 유리하게 작용합니다. 실제 온라인 A/B 테스트에서는 신상품 20% 쿼터(`min_cold_start_slots=2`)를 강제할 때 단기 탐색 CTR 비용(Exploration Tax)이 발생할 수 있으므로 온라인 가드레일과 함께 쿼터 비중을 점진적으로 조정합니다.

---

## 4. 프로덕션 평가: 반사실 평가(OPE)와 온라인 A/B 가드레일

반합성 시뮬레이터는 정책 간 방향성을 확인하는 출발점이며, 프로덕션 배포 전후에는 실제 트래픽 로그 기반의 **반사실 평가**(Off-Policy Evaluation, OPE)와 **온라인 A/B 가드레일**이 뒤따릅니다.

### 4.1 Propensity 로깅, OPE 추정량 비교와 Slate-Level OPE

정적 클릭 로그에는 로깅 정책 $\pi_0$가 노출한 상품의 결과만 기록되어 있어 평가 대상 정책 $\pi$를 단순 평균으로 평가하면 선택 편향(Selection Bias)이 생깁니다. `/api/recommend` 응답 스키마에는 모든 노출 아이템의 `propensity` 필드를 포함합니다(상세 서빙 계약은 6편에서 다룹니다). 현재 PoC API는 결정론적 3-Pass 선택 위에 로깅 스키마 확인용 softmax 프록시를 기록하므로, 프로덕션 OPE에서는 로깅 정책 $\pi_0$를 Gumbel-Top-k, Plackett-Luce, 또는 Thompson Sampling Monte Carlo 확률로 확률화해 공통 지지(Positivity, $\pi_0(a \mid x) > 0$) 가정을 충족시킵니다.

$$
\hat{V}_{\text{Clipped-DR}}(\pi) = \frac{1}{N} \sum_{i=1}^{N} \left[ \sum_{a} \pi(a \mid x_i)\hat{r}(x_i, a) + \frac{\pi(a_i \mid x_i)}{\max(\pi_0(a_i \mid x_i), \epsilon)} \big(r_i - \hat{r}(x_i, a_i)\big) \right]
$$

*(참고: 분모 하한 클리핑 $\max(\pi_0, \epsilon)$을 적용하면 순수 DR 대비 소폭의 편향이 생기는 대신, 극소 propensity로 인한 분산 폭발을 억제하는 Clipped DR로 동작합니다.)*

| OPE 추정량 | 편향 (Bias) | 분산 (Variance) | 특징 및 실무 용도 |
| :--- | :---: | :---: | :--- |
| **Direct Method (DM)** | 높음 (보상 모델 오차 의존) | 낮음 | 보상 모델 $\hat{r}$ 품질이 높을 때 빠른 방향성 탐색 |
| **IPS** | 0 (비편향) | 매우 높음 | Propensity가 작을 때 분산 폭발, 단독 사용 주의 |
| **Clipped IPS / SNIPS** | 소폭 발생 | 중간 | 분모 클리핑 $\epsilon$(`0.01`) 또는 자기정규화로 분산 억제 |
| **Doubly Robust (DR)** | 이중 강건 (모델 또는 $\pi_0$ 중 하나만 정확하면 비편향) | 낮음-중간 | 프로덕션 정책 사전 평가 표준, **유효 표본 크기(ESS)** 병행 감시 |

또한 45개 후보 중 10개 슬레이트를 뽑는 조합 공간 $\binom{45}{10}$에서는 슬레이트 전체 단위 IPS의 propensity가 0에 수렴해 분산이 폭발하므로, 실무에서는 위치 독립 가정 기반 **Item-Level / Position-Based IPS**나 **Pseudoinverse(PI) Slate OPE**를 적용합니다.

### 4.2 온라인 A/B 가드레일, SUTVA 재고 경합과 CUPED

| 가드레일 항목 | 감시 지표 및 임계치 예시 | 이상 감지 시 조치 |
| :--- | :--- | :--- |
| **Exploration Tax (탐색 비용)** | Control 대비 전체 CTR 하락폭 `-2.0%` 이내, 구매 전환율 비열위 | `min_cold_start_slots`를 `2 → 1`로 완화 또는 `alpha` 축소 |
| **패션 품질 가드레일** | 품절 클릭률 `0.5%` 미만, 주력 사이즈 결품 노출률 `1.0%` 미만, 반품률 상승 `+0.5%p` 이내 | `size_penalty_weight` 상향 및 재고 동기화 지연 점검 |
| **실험 무결성 (SRM)** | Sample Ratio Mismatch 카이제곱 검정 `p < 0.001` 여부 | 트래픽 해시 분배기 및 봇 필터링 즉시 점검 |
| **계절 전환기 Concept Drift** | 3월(봄), 9월(가을) 구간 주간 ECE `> 0.02` 또는 `Season-Fit` 클릭률 급변 | Discounted LinUCB($\gamma=0.98$) 적용 및 `T2-T3` 재학습 단축 |

패션 커머스 온라인 A/B 테스트에서는 두 가지 통계 이슈를 추가로 관리합니다. 첫째, Treatment 그룹이 인기 SKU의 마지막 M/L 사이즈를 소진하면 Control 그룹도 품절을 겪는 **재고 경합** (SUTVA 위반)이 발생하므로, 한정 드롭 테스트에서는 단순 사용자 분할 대신 시간대 교차(Switchback)나 클러스터 분할을 검토합니다. 둘째, CTR은 2-3일이면 유의성에 도달하지만 마진과 반품률은 분산이 크고 7-14일 지연이 있으므로, 실험 전 공변량을 활용하는 **CUPED** 분산 축소와 최소 2주 관측 창(`5% → 20% → 50%` 단계적 램프업)을 둡니다.

다음 6편에서는 지금까지 구축한 4-Stage 전체를 하나로 묶는 FastAPI 실시간 서빙 계약을 다룹니다. 이어서 Hot SKU 쓰기 경합을 해소한 Memorystore(Redis) + Cloud Firestore + BigQuery 참조 아키텍처, 벤더 중립 멀티클라우드 블루프린트, 그리고 월 100만에서 1억 요청까지 규모별 TCO 매트릭스를 정리합니다.
