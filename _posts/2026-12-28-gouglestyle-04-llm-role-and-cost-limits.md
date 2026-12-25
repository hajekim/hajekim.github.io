---
layout: post
title: "[구오글스타일 RecSys 4/6] 추천에서 LLM의 역할과 지연, 비용 한계"
date: 2026-12-28 08:04:00 +0900
categories: data
tags: ["RecSys", "LLM", "Vertex AI", "Gemini", "Latency", "Unit Economics", "Reranking"]
description: "패션 추천 파이프라인에서 Vertex AI Gemini(3.5 Flash-Lite, 3.8 Flash)를 직접 랭킹, Top-20 리랭킹(추천 사유 포함), 오프라인 신상품 태깅으로 라이브 테스트한 Exp 3 결과, JSON 파싱 및 클라이언트 재사용 구현 코드, 코디 보완재 역할, 그리고 트래픽 비중별 비용 민감도를 정리합니다."
permalink: /gouglestyle/04-llm-role/
---

추천 시스템 설계에서는 기존 ML 모델 대신 사용자 이력과 상품 후보를 LLM 프롬프트에 넣어 직접 정렬할 수 있는지 자주 논의됩니다.

이를 수치로 확인하기 위해 [`style_llm/fashion_llm.py`](https://github.com/hajekim/gougle-style/blob/main/style_llm/fashion_llm.py)와 [`eval/run_exp3_llm_role.py`](https://github.com/hajekim/gougle-style/blob/main/eval/run_exp3_llm_role.py)를 작성해 실제 Vertex AI 엔드포인트(`gemini-3.5-flash-lite`, `gemini-3.8-flash`)를 `Held-Out T4` 20개 사용자 세션에 대해 라이브 호출했습니다. 모든 온라인 호출은 지연 시간을 줄이기 위해 `thinking_budget=0`으로 설정했고, 실제 입출력 토큰(`usage_metadata`)을 기준으로 월 100만 추천 요청당 비용(2026년 단가 및 2027년 표준 단가)을 환산했습니다.

<!--more-->

> **시리즈 구성: 구오글스타일(GougleStyle) 패션 AI 추천 시스템 아키텍처 (6편 완결)**
> 1. **1편 (데이터와 멀티모달)**: [패션 추천 데이터셋과 멀티모달 임베딩](/gouglestyle/01-data-multimodal/)
> 2. **2편 (Stage 1 후보 추출)**: [4-Channel 후보 추출과 Cold-Start 복원](/gouglestyle/02-retrieval/)
> 3. **3편 (Stage 2 랭킹과 보정)**: [컨텍스트 랭킹(LightGBM)과 확률 보정](/gouglestyle/03-ranking/)
> 4. **4편 (현재 글, Stage 4 LLM 역할과 한계)**: 추천에서 LLM의 역할과 지연, 비용 한계
> 5. **5편 (Stage 3 Decision Model과 평가)**: [Decision Model 최적화, OPE와 A/B 가드레일](/gouglestyle/05-decision-model/)
> 6. **6편 (서빙 계약과 참조 아키텍처)**: [실시간 서빙 계약, 참조 아키텍처와 TCO](/gouglestyle/06-architecture/)

---

## 1. Exp 3 라이브 테스트 결과: 정확도 vs 계절 문맥 vs 지연과 비용

아래 도표와 표는 동일한 20개 `T4` 세션 후보군에 대해 LightGBM 단독 서빙, Pure-LLM Top-40 직접 정렬, 그리고 LightGBM Top-20을 통과한 후보를 Gemini 3.5 Flash-Lite와 3.8 Flash로 리랭킹한 결과를 나란히 비교한 것입니다.

![LLM 추천 역할 분리와 지연 비용 트레이드오프 벤치마크](/assets/image/posts/gouglestyle/04a-llm-role-cost-latency-tradeoff.svg)

| 서빙 모드 | NDCG@10 | Recall@10 | Season-Fit@10 | p50 지연 | p95 지연 | 1M 요청당 비용 (2026) | 1M 요청당 비용 (2027) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `lightgbm_only` | **0.3183** | **50.17%** | 0.6903 | **1.2 ms** | **1.2 ms** | **$0.00** | **$0.00** |
| `llm_direct_top40_lite` | 0.1281 | 16.33% | 0.8147 | 1,407.3 ms | 1,557.8 ms | $1,277.43 | $1,277.43 |
| `lgbm_plus_gemini_35_lite_rerank` | 0.2710 | 43.67% | **0.8506** | 1,323.9 ms | 1,662.8 ms | $985.59 | $985.59 |
| `lgbm_plus_gemini_38_flash_rerank` | 0.2621 | 47.83% | **0.8996** | 2,908.4 ms | 4,316.4 ms | $1,770.97 | $3,541.95 |

테스트 결과 ML 모델과 LLM은 서로 다른 축에서 강점을 보입니다. 표에서 `lightgbm_only`의 지연(`1.2 ms`)은 Exp 3에서 세션별 재측정 대신 Stage 2 참조 상수로 기입한 값이며, `$0.00`은 LLM 토큰 비용만 기준한 수치입니다. 20개 라이브 세션 표본은 호출당 지연과 토큰 단가 추산에는 충분하지만, 미세한 오프라인 순위 격차에 대한 통계적 검정력은 제한적이므로 큰 폭의 구조적 경향 위주로 해석합니다.

### 1.1 Pure-LLM 직접 정렬(`llm_direct_top40_lite`)이 실패하는 이유

Stage 2 LightGBM 없이 후보 40개를 `gemini-3.5-flash-lite`에 바로 넘겨 정렬하면 `NDCG@10`이 `0.3183`에서 `0.1281`로 **59.8% 하락**하고, `Recall@10`도 `50.17%`에서 `16.33%`로 급락합니다. 반면 응답 지연은 `1.2 ms`에서 `1,407.3 ms`로 1,100배 이상 늘어나고, 월 100만 홈 피드 호출당 `$1,277.43`의 토큰 비용이 발생합니다. LLM은 수십만 건의 협업 필터링 행렬과 사용자별 가격 민감도, 리뷰 분포를 수치적으로 학습한 예측기가 아니기 때문입니다.

### 1.2 Top-20 리랭킹의 트레이드오프: 과거 구매 예측 vs 현재 계절 문맥

LightGBM 상위 20개를 Gemini로 리랭킹하면 지표 방향이 엇갈립니다.

- `NDCG@10`은 LightGBM 단독(`0.3183`) 대비 `3.5-flash-lite`(`0.2710`, `-14.9%`)와 `3.8-flash`(`0.2621`, `-17.7%`)에서 뚜렷하게 하락했습니다.
- 반면 `Season-Fit@10`은 `0.6903`에서 `3.5-flash-lite` **`0.8506`** (+0.160), `3.8-flash` **`0.8996`** (+0.209)까지 크게 상승했습니다.

데이터셋의 과거 구매 기록에는 계절과 무관한 베이직 아이템이나 역시즌 특가 구매가 섞여 있어 LightGBM은 과거 행동 확률이 높은 상품을 최상단에 올립니다. 반면 LLM은 프롬프트에 포함된 현재 월과 서울 평균 기온 문맥을 강하게 해석해, 당장 입기 좋은 계절 의류를 상단으로 재배치합니다.

### 1.3 라이브 호출 운영 방어 코드: 클라이언트 재사용과 JSON 폴백

실제 Vertex AI 라이브 호출에서는 오프라인 테스트에서 보이지 않는 운영 이슈가 발생했습니다. `response_mime_type="application/json"`을 지정했더라도 경량 모델이 간헐적으로 객체(`{"ranked_ids": [...]}`) 대신 최상위 배열(`[...]`)을 반환하거나, 세션마다 신규 클라이언트를 생성하면 OAuth 토큰 갱신 및 TLS 재연결 과정에서 `SSLEOFError`가 발생했습니다. [`style_llm/fashion_llm.py`](https://github.com/hajekim/gougle-style/blob/main/style_llm/fashion_llm.py)는 아래 세 가지 방어 로직으로 20개 세션 전체를 오류 없이 처리했습니다.

```python
_CLIENT_CACHE: dict[tuple[str, str], genai.Client] = {}

def _get_client(project_id: str, location: str) -> genai.Client:
    key = (project_id, location)
    if key not in _CLIENT_CACHE:
        _CLIENT_CACHE[key] = genai.Client(vertexai=True, project=project_id, location=location)
    return _CLIENT_CACHE[key]

def _generate_with_retry(client: genai.Client, *, model_id: str, contents: str,
                         config: types.GenerateContentConfig, max_attempts: int = 3) -> Any:
    last_exc: Exception | None = None
    for attempt in range(max_attempts):
        try:
            return client.models.generate_content(model=model_id, contents=contents, config=config)
        except Exception as exc:  # noqa: BLE001
            last_exc = exc
            if attempt + 1 < max_attempts:
                time.sleep(1.5 * (attempt + 1))  # 1.5s, 3.0s linear backoff
    assert last_exc is not None
    raise last_exc

def _extract_json_obj(raw_text: str) -> dict[str, Any]:
    text = raw_text.strip()
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return parsed
        if isinstance(parsed, list):
            return {"ranked_ids": [str(x) for x in parsed], "reasons": {}}
    except json.JSONDecodeError:
        pass
    ids = re.findall(r'"([A-Z0-9]{8,14})"', text)
    return {"ranked_ids": ids, "reasons": {}}
```

---

## 2. 추천 파이프라인에서 LLM의 세 가지 배치 위치

Exp 3의 지연과 비용 곡선을 보면 홈 피드 전체 트래픽(100%)의 직렬 경로에 LLM을 넣는 설계는 지연(`1.3-4.3초`)과 비용(`$986-$3,542 / 1M`) 양쪽에서 성립하지 않습니다. 반대로 아래 세 위치에서는 LLM이 기존 ML 모델이 못 하는 역할을 저비용으로 채워 줍니다.

### 2.1 오프라인 신상품 속성 태깅 (온라인 지연 0ms, 10,000 SKU당 $2.18)

신상품이 입고될 때 `gemini-3.5-flash-lite`로 20개씩 묶어 스타일 태그(`minimal`, `casual`), TPO(`office`, `outdoor`), 적정 착용 기온대(`temp_min_c`, `temp_max_c`)를 1회 추출해 카탈로그 DB와 LightGBM 피처(`llm_style_match`, `llm_temp_band_fit`)로 저장하는 방식입니다.

| 항목 | 테스트 결과 (`gemini-3.5-flash-lite`) |
| :--- | :--- |
| 배치 크기 및 성공률 | 20개 상품/호출, **20/20 (100%) 파싱 성공** |
| 배치 1회 소요 시간 | `4,433.3 ms` (오프라인 비동기 처리, 온라인 지연 `0 ms`) |
| 10,000 SKU 전수 태깅 추정 비용 | **$2.18** (신상품 등록 시 1회성) |

온라인에서 매번 100만 번 호출하면 `$986-$3,542`가 들지만, 오프라인에서 1만 개 카탈로그를 1회 태깅하는 데 드는 비용은 `$2.18` 수준입니다.

### 2.2 고의도 요청(약 10%) 한정 조건부 Top-20 리랭킹과 코디 보완재 역할

홈 피드 진입처럼 50ms 이내 응답이 필수인 구간은 Stage 1-3 ML 및 Decision Model로 즉시 응답합니다. 대신 사용자가 [구오글샵 B2C 쇼핑 에이전트](/guogleshop/01-projection/)에서 "3월 서울 간절기 출근룩으로 네이비 슬랙스에 어울리는 아우터 골라 줘"처럼 자연어 TPO 조건이나 **보완재(Complementary Outfit) 코디 질문**을 입력한 고의도 트래픽에만 LLM을 조건부 호출합니다.

기존 Visual ANN은 "네이비 슬랙스와 비슷한 또 다른 네이비 슬랙스(대체재, Substitute)"를 잘 찾지만, "네이비 슬랙스와 어울리는 베이지 트렌치코트(보완재, Complementary)"를 고르는 데는 약합니다. Stage 1-2에서 아우터 카테고리 후보 20개를 추려 넘기고, Stage 4 LLM이 컬러 조화와 TPO 문맥을 해석해 리랭킹하는 분업이 효과적입니다.

| 트래픽 비중 (월 100만 요청 기준) | `3.5-flash-lite` 월 LLM 비용 | `3.8-flash` 월 LLM 비용 (2027 단가) | 홈 피드 체감 지연 영향 |
| :--- | :---: | :---: | :--- |
| **0% (오프라인 태깅만 사용)** | **$2.18 / 1만 SKU** | - | `0 ms` (영향 없음) |
| **10% (PDP 코디, 대화형 질의 한정)** | **$98.56 / 월** | $354.20 / 월 | 홈 피드 `0 ms`, 코디 경로 `1.3-2.9초` |
| **30% (검색 + 카테고리 일부 확대)** | $295.68 / 월 | $1,062.59 / 월 | 검색, 탐색 구간 지연 체감 증가 |
| **100% (홈 피드 전면 직렬 적용)** | $985.59 / 월 | $3,541.95 / 월 | 전 구간 p95 `1.6-4.3초` (비권장) |

### 2.3 확정된 Top-10에 대한 비동기 1줄 추천 사유 생성

Stage 3에서 최종 Top-10 상품 목록이 확정된 뒤 상품 카드만 먼저 화면에 띄우고, 1줄 추천 사유는 비동기 백그라운드 호출로 뒤이어 채워 넣습니다. Exp 3 라이브 실행에서 `gemini-3.5-flash-lite` Top-20 리랭킹 호출 시 상위 3개 상품에 대해 함께 생성된 한국어 추천 사유 예시는 다음과 같으며, 프로덕션에서는 동일한 프롬프트 패턴을 Stage 3 확정 후 비동기 경로로 분리합니다.

- 3월 서울 세션(`B0BLXPNPQV`): `"3월 서울의 쌀쌀한 날씨에 입기 좋은 따뜻한 풀집 플리스입니다."`
- 12월 서울 세션(`B086DWC5BN`): `"12월 겨울 날씨에 어울리는 따뜻한 패딩 베스트입니다."`
- 12월 서울 세션(`B09DKQ9249`): `"겨울철에 활용하기 좋은 도톰한 후드 집업 자켓입니다."`

상품 순위 결정과 설명 문구 생성을 분리하면 사용자 체감 대기 시간을 50ms 이하로 유지하면서도 개인화된 코디 설명을 함께 제공할 수 있습니다.

다음 5편에서는 Stage 2의 보정 확률 `P(click)`을 받아 마진, 계절성, 브랜드 다양성, 신상품 탐색, 주력 사이즈 결품 패널티를 동시에 최적화하는 **Stage 3 Decision Model** (LinUCB, Thompson Sampling + 3-Pass Slate Optimizer)의 수식과 코드, Exp 4 600세션 시뮬레이션, 그리고 Counterfactual Evaluation(IPS/DR)과 온라인 A/B 가드레일을 다룹니다.
