---
layout: post
title: "[구오글스타일 RecSys 5/6] Decision Model 최적화, OPE와 A/B 가드레일"
date: 2026-12-28 08:05:00 +0900
categories: data
tags: ["RecSys", "Decision Model", "Contextual Bandit", "LinUCB", "Thompson Sampling", "OPE", "A/B Testing"]
description: "패션 추천 Stage 3에서 공유 선형 LinUCB(Sherman-Morrison)와 Thompson Sampling, 3-Pass 다목적 슬레이트 최적화 코드, Exp 4 600세션 시뮬레이션 결과(신상품 0% → 19.5%, 기대 마진 +26.0%), 그리고 반사실 평가(IPS/DR)와 온라인 A/B 가드레일 설계를 정리합니다."
permalink: /gouglestyle/05-decision-model/
---

정확도가 높고 확률 보정까지 마친 Stage 2 LightGBM 랭커가 있더라도, 클릭 확률(`P(click)`) 1위부터 10위까지를 그대로 화면에 뿌리는 탐욕적(Greedy CTR) 방식은 패션 커머스 운영에서 곧바로 한계에 부딪힙니다. 과거 클릭 데이터가 쌓인 인기 브랜드만 상단을 독점하고, 막 입고된 시즌 신상품(Cold-Start)은 클릭 확률 추정치가 낮아 노출 기회가 0%로 고착됩니다. 또한 클릭은 잘 나오지만 마진이 박하거나 주력 사이즈(M, L)가 결품 직전인 상품이 상단을 차지해 실제 수익성과 구매 전환율이 함께 떨어집니다.

5편에서는 **예측**(Prediction)과 **의사결정**(Decision)을 분리하는 Stage 3 Decision Model([`style_decision/`](https://github.com/hajekim/gougle-style/tree/main/style_decision))의 수식과 구현 코드를 해부하고, `Held-Out T4` 600세션 시뮬레이션 결과(Exp 4)와 함께 프로덕션 검증을 위한 **반사실 평가(OPE: IPS, DR)** 및 **온라인 A/B 가드레일** 설계를 다룹니다.

<!--more-->

> **시리즈 구성: 구오글스타일(GougleStyle) 패션 AI 추천 시스템 아키텍처 (6편 완결)**
> 1. **1편 (데이터와 멀티모달)**: [패션 추천 데이터셋과 멀티모달 임베딩](/gouglestyle/01-data-multimodal/)
> 2. **2편 (Stage 1 후보 추출)**: [4-Channel 후보 추출과 Cold-Start 복원](/gouglestyle/02-retrieval/)
> 3. **3편 (Stage 2 랭킹과 보정)**: [컨텍스트 랭킹(LightGBM)과 확률 보정](/gouglestyle/03-ranking/)
> 4. **4편 (Stage 4 LLM 역할과 한계)**: [추천에서 LLM의 역할과 지연, 비용 한계](/gouglestyle/04-llm-role/)
> 5. **5편 (현재 글, Stage 3 Decision Model과 평가)**: Decision Model 최적화, OPE와 A/B 가드레일
> 6. **6편 (서빙 계약과 참조 아키텍처)**: [실시간 서빙 계약, 참조 아키텍처와 TCO](/gouglestyle/06-architecture/)

---

## 1. Contextual Bandit: 공유 선형 LinUCB와 Thompson Sampling

Stage 2 LightGBM은 개별 상품의 클릭 확률 **예측**을 담당합니다. Stage 3 Decision Model은 이 예측값을 바탕으로 단기 클릭, 상품 마진, 계절 적합도, 브랜드 다양성, 신상품 탐색을 동시에 고려해 최종 Top-10을 조합하는 **의사결정 최적화**를 담당합니다.

![Stage 3 Decision Model Bandit, 3-Pass 슬레이트 최적화 및 Exp 4 결과](/assets/image/posts/gouglestyle/05a-decision-model-bandit-and-ope.svg)

상품마다 독립된 Arm을 두는 Disjoint Bandit은 12,000 SKU 규모에서 수렴이 느리고 신상품에 정보를 전이하지 못합니다. [`style_decision/bandit.py`](https://github.com/hajekim/gougle-style/blob/main/style_decision/bandit.py)는 6차원 사용자-상품 컨텍스트 벡터 $x \in \mathbb{R}^6$(`calibrated_ctr`, `brand_affinity`, `season_fit`, `visual_sim_recent`, `is_cold_start`, `core_size_ratio`)를 공유하는 **Shared Linear LinUCB**와 **Linear Gaussian Thompson Sampling**을 구현했습니다.

LinUCB는 공분산 역행렬 $A^{-1}$를 매 클릭 피드백마다 $O(d^3)$ 역행렬 재계산 대신 **Sherman-Morrison 공식**으로 $O(d^2)$ 갱신합니다.

$$\text{bonus}(x) = \alpha \sqrt{x^\top A^{-1} x}, \qquad A^{-1}_{\text{new}} = A^{-1} - \frac{(A^{-1} x)(A^{-1} x)^\top}{1 + x^\top A^{-1} x}$$

```python
class LinUCBBandit:
    """Disjoint-free shared linear UCB bandit over compact item-user context vectors."""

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
        bonus = self.alpha * float(np.sqrt(var))
        return mean, bonus

    def update(self, x: np.ndarray, reward: float) -> None:
        x = np.asarray(x, dtype=np.float64)
        self.a_mat += np.outer(x, x)
        self.b_vec += float(reward) * x
        # Sherman-Morrison O(d^2) rank-1 inverse update
        ax = self.a_inv @ x
        denom = 1.0 + float(np.dot(x, ax))
        self.a_inv -= np.outer(ax, ax) / denom
```

`ThompsonSamplingBandit`는 동일한 $A^{-1}$와 $b$를 유지하면서 추론 시 사후 분포 $\mathcal{N}(A^{-1}b, v^2 A^{-1})$에서 $\tilde{\theta}$를 샘플링해 $\tilde{\theta}^\top x$를 계산합니다. Exp 4 시뮬레이션에서는 `alpha=0.40`, `v_scale=0.22`를 적용했습니다.

---

## 2. 다목적 가치 함수와 3-Pass 슬레이트 선택기

[`style_decision/slate_optimizer.py`](https://github.com/hajekim/gougle-style/blob/main/style_decision/slate_optimizer.py)의 `multi_objective_slate_optimize()`는 보정된 클릭 확률, 기대 마진, 계절 적합도, Bandit 탐색 보너스, 주력 사이즈 결품 패널티를 단일 효용 함수로 합산해 정렬한 뒤 3-Pass 규칙으로 Top-10을 구성합니다.

```python
def _utility(c: CandidateItem) -> float:
    expected_margin = c.calibrated_ctr * c.margin_rate
    size_penalty = (1.0 - c.core_size_ratio) * size_penalty_weight  # 0.12
    return (
        0.50 * c.calibrated_ctr
        + 0.25 * expected_margin
        + 0.15 * c.season_fit
        + 0.10 * c.bandit_bonus
        - size_penalty
    )

# Pass 1: 브랜드 상한(max_per_brand=2)을 지키며 본 슬롯(k - reserved_cold) 채우기
# Pass 2: 신상품 쿼터(min_cold_start_slots=2, 기본값 1) 우선 배치
# Pass 3: 브랜드 상한으로 슬롯이 모자랄 때 잔여 상위 후보 백필
```

설계 경계도 명확히 구분합니다. 현재 구현은 선형 효용 1회 정렬 + 3-Pass 탐욕 제약 방식이며, `CandidateItem.embedding` 벡터는 비교 기준선인 `mmr_rerank()`의 시각 중복 제거에 사용합니다. 완전한 조합 슬레이트 최적화(예: Determinantal Point Processes 기반 시각 다양성 + 위치별 클릭 상호작용 모델링)가 필요한 대형 피드에서는 3-Pass 대신 그리디 서브모듈러 DPP로 확장할 수 있습니다. 완전 품절 SKU 차단은 상위 Stage 1 재고 필터가 전담합니다.

---

## 3. Exp 4 시뮬레이션 결과: Greedy CTR vs Decision Model

오프라인 정적 로그만으로는 Bandit의 탐색-활용(Explore-Exploit) 루프를 평가할 수 없으므로, [`style_decision/simulator.py`](https://github.com/hajekim/gougle-style/blob/main/style_decision/simulator.py)에 **반합성 온라인 Bandit 시뮬레이터** (Position-Based Examination `1/log2(rank+1)` + Held-Out Oracle 응답)를 구현했습니다. 3편에서 검증한 누수 없는 보정 LightGBM을 입력으로 연결해 `Held-Out T4` 600개 세션을 순차 실행한 결과는 아래와 같습니다.

| 정책 (Policy) | 세션당 CTR | 세션당 기대 마진 | Season-Fit@10 | Unique Brands@10 | 최대 브랜드 점유율 | Cold-Start 노출 비중 | Cold-Start 클릭 수 | 주력 사이즈 결품 노출률 | 평균 Regret |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `greedy_ctr` | 0.4350 | **0.1435** | 0.6752 | 8.47 | 0.222 | **0.00%** | 0 | 2.47% | 0.0544 |
| `mmr_diversity` | 0.4283 | **0.1471** | 0.7182 | **9.31** | 0.155 | **1.03%** | 0 | 2.05% | 0.0631 |
| `linucb_slate` | **0.4533** | **0.1808** | **0.9508** | 8.77 | 0.184 | **19.53%** | **11** | **0.18%** | 0.0501 |
| `thompson_slate` | **0.4533** | **0.1797** | **0.9498** | 8.80 | 0.183 | **19.53%** | **11** | **0.18%** | **0.0499** |

600개 세션 누적 결과에서 세 가지 변화가 확인됩니다.

1. **Cold-Start 신상품 노출 0.00% 고착 해소**: `greedy_ctr`은 600개 세션(6,000개 슬롯) 동안 신상품을 단 한 번도 노출하지 못했습니다(`0.00%`, 클릭 `0건`). 다양성만 추가한 `mmr_diversity`도 신상품 노출이 `1.03%`(클릭 `0건`)에 그쳤습니다. 반면 `linucb_slate`와 `thompson_slate`는 신상품 노출 비중을 `19.53%`까지 확보하면서 실제 Cold-Start 클릭 `11건`을 만들어 냈습니다.
2. **기대 마진 `+26.0%`, 계절 적합도 `+27.6%p` 동시 개선**: 시뮬레이션 환경에서 `linucb_slate`는 세션당 CTR(`0.4350 → 0.4533`, `+4.2%`), 세션당 기대 마진(`0.1435 → 0.1808`, **`+26.0%`**), `Season-Fit@10`(`0.6752 → 0.9508`, **`+27.6%p`**)을 모두 끌어올렸습니다. 다만 반합성 Oracle 보상 모델이 계절 적합도와 결품 제약을 반영하므로 슬레이트 최적화기에 유리하게 작용하는 측면이 있습니다. 실제 온라인 A/B 테스트에서는 신상품 20% 쿼터(`min_cold_start_slots=2`)를 강제할 때 단기 탐색 CTR 비용(Exploration Tax)이 발생할 수 있으므로, 온라인 가드레일 지표와 함께 쿼터 비중을 점진적으로 조정합니다.
3. **주력 사이즈 결품 노출 92.7% 감소 및 Regret 최소화**: 주력 사이즈 결품 위험 상품 노출률이 `2.47%`에서 `0.18%`로 줄었고, 누적 의사결정 손실인 평균 Regret도 `thompson_slate`가 `0.0499`로 가장 낮았습니다.

---

## 4. 프로덕션 검증: 반사실 평가(OPE)와 온라인 A/B 가드레일

반합성 시뮬레이터는 정책 간 방향성을 검증하는 출발점일 뿐, 프로덕션 배포 전후에는 실제 트래픽 로그 기반의 **반사실 평가**(Off-Policy Evaluation, OPE)와 **온라인 A/B 가드레일**이 뒤따릅니다.

### 4.1 Propensity 로깅과 IPS / Doubly Robust(DR) 추정

정적 클릭 로그에는 기존 로깅 정책 $\pi_0$가 노출한 상품의 결과만 기록되어 있어 새로운 정책 $\pi$를 단순 평균으로 평가하면 선택 편향(Selection Bias)이 생깁니다. 6편에서 다루는 `/api/recommend` 응답은 모든 노출 아이템에 `propensity` 필드를 함께 기록합니다. 다만 현재 PoC API는 결정론적 3-Pass 선택 위에 로깅 스키마 검증용 softmax 프록시를 기록하므로, 프로덕션 OPE(IPS, Doubly Robust)에서는 로깅 정책 $\pi_0$를 Plackett-Luce, Boltzmann 샘플링이나 Thompson Sampling Monte Carlo 확률로 확률화해 공통 지지(Positivity) 가정을 충족시킵니다. 이 확률 로그가 BigQuery에 쌓이면 온라인 트래픽을 태우기 전에 **IPS**(Inverse Propensity Scoring)와 **Doubly Robust**(DR) 추정량으로 신규 정책의 기대 보상을 사전 검증합니다.

$$\hat{V}_{\text{DR}}(\pi) = \frac{1}{N} \sum_{i=1}^{N} \left[ \hat{r}(x_i, \pi(x_i)) + \frac{\pi(a_i \mid x_i)}{\max(\pi_0(a_i \mid x_i), \epsilon)} \big(r_i - \hat{r}(x_i, a_i)\big) \right]$$

여기서 분모 클리핑 하한 $\epsilon$(예: `0.01`)은 극단적인 Propensity로 인한 분산 폭발을 막기 위해 적용합니다.

### 4.2 온라인 A/B 가드레일과 계절 전환기 Concept Drift

OPE를 통과한 정책을 실제 트래픽(예: 5% → 20% → 50%)에 배포할 때는 네 가지 운영 가드레일을 동시에 감시합니다.

| 가드레일 항목 | 감시 지표 및 임계치 예시 | 이상 감지 시 조치 |
| :--- | :--- | :--- |
| **Exploration Tax (탐색 비용)** | Control 대비 전체 CTR 하락폭 `-2.0%` 이내, 구매 전환율 비열위 | `min_cold_start_slots`를 `2 → 1`로 완화 또는 `alpha` 축소 |
| **패션 품질 가드레일** | 품절 클릭률 `0.5%` 미만, 주력 사이즈 결품 상품 노출률 `1.0%` 미만, 반품률 상승 `+0.5%p` 이내 | `size_penalty_weight` 상향 및 재고 동기화 지연 점검 |
| **실험 무결성 (SRM)** | Sample Ratio Mismatch 카이제곱 검정 `p < 0.001` 여부 | 트래픽 해시 분배기 및 봇 필터링 즉시 점검 |
| **계절 전환기 Concept Drift** | 3월(봄 전환), 9월(가을 전환) 구간 주간 ECE `> 0.02` 또는 `Season-Fit` 클릭률 급변 | Discounted LinUCB 감쇠율($\gamma=0.98$) 적용 및 `T2-T3` 재학습 주기 단축 |

다음 마지막 6편에서는 지금까지 구축한 4-Stage 전체를 하나로 묶는 **FastAPI 실시간 서빙 계약(`/api/recommend`, `/api/similar-image`, `/api/feedback`)**, Hot SKU 쓰기 경합을 피하는 **Memorystore(Redis) + Cloud Firestore + BigQuery 참조 아키텍처**, **벤더 중립 블루프린트**, 그리고 **월 100만에서 1억 요청까지 규모별 TCO 매트릭스**를 정리합니다.
