---
title: '[구오글스타일 RecSys 4/7] 추천에서 LLM의 역할과 지연, 비용 한계'
pubDatetime: 2026-12-30T08:10:00+0900
description: 패션 추천 파이프라인에서 Vertex AI Gemini(gemini-3.5-flash-lite, gemini-3.8-flash)를
  직접 랭킹, Top-20 리랭킹, 오프라인 신상품 태깅으로 호출 테스트한 Exp 3 결과, 4단계 JSON 폴백 및 환각 ID 차단 코드, 그리고
  Structured Output, Batch API, 캐싱, 표시광고법 가드레일까지 프로덕션 LLM Ops를 정리합니다.
categories:
- data
tags:
- RecSys
- LLM
- Vertex AI
- Gemini
- Latency
- Unit Economics
- Reranking
permalink: /gouglestyle/04-llm-role/
series: gouglestyle
seriesOrder: 4
---

추천 시스템 설계에서는 ML 모델 대신 사용자 이력과 상품 후보를 LLM 프롬프트에 넣어 직접 정렬할 수 있는지 자주 논의됩니다.

이를 수치로 확인하기 위해 [`style_llm/fashion_llm.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/style_llm/fashion_llm.py)와 [`eval/run_exp3_llm_role.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/eval/run_exp3_llm_role.py)를 작성해 `Held-Out T4` 20개 사용자 세션을 실제 Vertex AI 엔드포인트(`gemini-3.5-flash-lite`, `gemini-3.8-flash`)로 호출했습니다. 모든 온라인 호출은 지연과 출력 비용을 제어하기 위해 `thinking_budget=0`으로 설정했고, 실제 입출력 토큰(`usage_metadata`)을 기준으로 월 100만 추천 요청당 비용(2026년 도입 단가 및 2027년 표준 단가)을 환산했습니다.

<!--more-->

---

## 1. Exp 3 테스트: 토큰 단가, 정확도 vs 계절 문맥, 지연과 비용

Exp 3(`eval/run_exp3_llm_role.py`)은 `Held-Out T4` 20개 세션마다 사용자당 음성 39개를 포함한 후보 풀을 구성합니다. `llm_direct_top40_lite`는 Stage 1 `s1_fusion_score` Top-40을 LLM에 바로 넘기고, `lgbm_plus_*` 두 모드는 Stage 2 LightGBM Top-20을 넘깁니다. 프롬프트에는 사용자 요약(선호 브랜드 상위 3개, 선호 카테고리 상위 2개, 평균 구매가)과 현재 월, 서울 평균 기온, 그리고 후보별 `item_id`, `brand`, `price`, `season`, `title[:90]`을 직렬화해 입력합니다.

비교 대상으로는 B2E 시리즈에서 사용한 추론 중심 모델(`gemini-4-hydrogen`, `gemini-4-neon`)이나 `gemini-helium` 대신 저지연, 저비용 Flash 계열(`gemini-3.5-flash-lite`, `gemini-3.8-flash`)만 선정했습니다. 추천 리랭킹과 배치 태깅은 복잡한 다단계 추론보다 응답 지연과 월 100만 호출당 토큰 단가가 먼저 병목이 됩니다. 아래 결과에서도 `gemini-3.8-flash` 단계에서 이미 p95 `4.3초`와 2027년 기준 `$3,541.95/1M` 비용 때문에 온라인 동기 경로에서 제외되므로, 단가가 더 높은 상위 추론 모델은 추천 서빙 경로에 올릴 실익이 적습니다.

비용 환산에는 Vertex AI Global 공개 단가(`fashion_llm.py`)를 적용했습니다. 출력 과금 토큰은 `bill_out = candidates_token_count + thoughts_token_count`로 합산되므로, 온라인 추천에서는 thinking 토큰을 최소화하거나 비활성화하지 않으면 지연과 출력 비용이 동시에 급증합니다. *(참고: 아래 Exp 3 실험 코드는 실행 시점 설정대로 `ThinkingConfig(thinking_budget=0)`을 사용했으나, Gemini 3.x 이상 프로덕션 구현에서는 deprecated된 `thinking_budget` 대신 `thinking_level` 파라미터 사용을 권장합니다.)*

| 모델 ID | 2026년 단가 (입력 / 출력, 1M 토큰) | 2027년 표준 단가 (입력 / 출력, 1M 토큰) | 추론 토큰 설정 (실험 / 프로덕션) |
| :--- | :---: | :---: | :---: |
| `gemini-3.5-flash-lite` | `$0.30` / `$2.50` | `$0.30` / `$2.50` (동일) | `thinking_budget=0` / `thinking_level=minimal` |
| `gemini-3.8-flash` | `$0.75` / `$3.75` | `$1.50` / `$7.50` (2배 인상) | `thinking_budget=0` / `thinking_level=minimal` |

![LLM 추천 역할 분리와 지연 비용 트레이드오프 벤치마크](/assets/image/posts/gouglestyle/04a-llm-role-cost-latency-tradeoff.svg)

| 서빙 모드 | NDCG@10 | Recall@10 | Season-Fit@10 | p50 지연 | p95 지연 | 1M 요청당 비용 (2026) | 1M 요청당 비용 (2027) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `lightgbm_only` | **0.3183** | **50.17%** | 0.6903 | **1.2 ms** | **1.2 ms** | `$0.00` | `$0.00` |
| `llm_direct_top40_lite` | 0.1281 | 16.33% | 0.8147 | 1,407.3 ms | 1,557.8 ms | `$1,277.43` | `$1,277.43` |
| `lgbm_plus_gemini_35_lite_rerank` | 0.2710 | 43.67% | **0.8506** | 1,323.9 ms | 1,662.8 ms | `$985.59` | `$985.59` |
| `lgbm_plus_gemini_38_flash_rerank` | 0.2621 | 47.83% | **0.8996** | 2,908.4 ms | 4,316.4 ms | `$1,770.97` | `$3,541.95` |

테스트 결과 ML 모델과 LLM은 서로 다른 축에서 강점을 보입니다. 표에서 `lightgbm_only`의 지연(`1.2 ms`)은 Exp 3에서 세션별 재측정 대신 Stage 2 참조 상수로 기입한 값이며, `$0.00`은 LLM 토큰 비용만 산정한 수치입니다. 20개 세션 표본은 호출당 지연과 토큰 단가 추산에는 충분하지만, 미세한 오프라인 순위 격차에 대한 통계적 검정력은 제한적이므로 큰 폭의 구조적 경향 위주로 해석합니다.

### 1.1 Pure-LLM 직접 정렬(`llm_direct_top40_lite`)이 실패하는 세 가지 구조적 원인

Stage 2 LightGBM 없이 후보 40개를 `gemini-3.5-flash-lite`에 바로 넘겨 정렬하면 `NDCG@10`이 `0.3183`에서 `0.1281`로 **59.8% 하락**하고, `Recall@10`도 `50.17%`에서 `16.33%`로 급락합니다. 반면 응답 지연은 `1.2 ms`에서 `1,407.3 ms`로 1,100배 이상 늘어나고 월 100만 호출당 `$1,277.43`의 토큰 비용이 발생합니다.

1. **협업 필터링 및 확률 보정 신호 부재**: 텍스트 요약(`preferred_brands`, `avg_price`)만으로는 수십만 건 인터랙션에서 학습한 ALS, Two-Tower 잠재 벡터와 LightGBM의 Isotonic 보정 확률(`P(click)`)을 대체할 수 없습니다.
2. **컨텍스트 위치 편향(Lost in the Middle)과 후보 수 선형 비용**: 후보 40개를 직렬화하면 입력 토큰이 늘어나 prefill 지연과 비용(`$1,277.43` vs Top-20 `$985.59`)이 증가하고 목록 중간 후보에 대한 주의력이 떨어집니다.
3. **Autoregressive JSON 디코딩 병목**: LightGBM이 40개 후보를 벡터화 연산으로 `1.2 ms`에 일괄 채점하는 반면, LLM은 JSON 키와 ID 문자열을 토큰 단위로 순차 생성하므로 p50 지연이 `1.3-2.9초` 밑으로 내려가지 않습니다.

### 1.2 Top-20 리랭킹의 트레이드오프와 `Recall@10` vs `NDCG@10` 역전

LightGBM 상위 20개를 Gemini로 리랭킹하면 지표 방향이 엇갈립니다.

- `NDCG@10`은 LightGBM 단독(`0.3183`) 대비 `gemini-3.5-flash-lite`(`0.2710`, `-14.9%`)와 `gemini-3.8-flash`(`0.2621`, `-17.7%`)에서 뚜렷하게 하락했습니다.
- 반면 `Season-Fit@10`은 `0.6903`에서 `gemini-3.5-flash-lite` **`0.8506`** (+0.160), `gemini-3.8-flash` **`0.8996`** (+0.209)까지 크게 상승했습니다.

`gemini-3.8-flash`의 `Recall@10`(`47.83%`)이 `gemini-3.5-flash-lite`(`43.67%`)보다 높고 LightGBM 단독(`50.17%`)에 근접하는데도 `NDCG@10`(`0.2621`)은 더 낮습니다. `gemini-3.8-flash`는 정답 상품을 Top-10 범위 안에 더 잘 유지하지만, 1-3위 최상단 슬롯에 서울 기온에 맞는 계절 상품을 강하게 끌어올리면서 할인 가중치(`1 / log2(rank + 1)`)가 큰 상위 구간의 과거 역시즌 정답 순위가 밀려났습니다.

### 1.3 API 호출 네 가지 운영 방어 로직

실제 Vertex AI API 호출에서는 오프라인 테스트에서 보이지 않는 운영 이슈가 발생했습니다. `response_mime_type="application/json"`을 지정했더라도 경량 모델이 간헐적으로 객체(`{"ranked_ids": [...]}`) 대신 최상위 배열(`[...]`)을 반환했습니다. 또한 세션마다 신규 클라이언트를 생성하면 OAuth 토큰 갱신 및 TLS 재연결 과정에서 `SSLEOFError`가 발생했습니다. 출력 토큰 한도(`max_output_tokens=600`) 절단이나 후보 외 환각 ID 생성도 발생할 수 있어 별도 방어가 필요했습니다. [`style_llm/fashion_llm.py`](https://github.com/hajekim/blog-labs/blob/main/gougle-style/style_llm/fashion_llm.py)는 클라이언트 캐싱, 선형 백오프 재시도(`1.5초`, `3.0초`), 4단계 JSON 폴백 파서, `valid_ids` 환각 차단 및 LightGBM 순위 백필 네 가지 방어 로직을 적용했습니다.

```python
# style_llm/fashion_llm.py: 4-stage JSON fallback parser + valid_ids hallucination guard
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
    m = re.search(r"\{.*\}", text, re.DOTALL)
    if m:
        try:
            obj = json.loads(m.group(0))
            if isinstance(obj, dict):
                return obj
        except json.JSONDecodeError:
            pass
    m_arr = re.search(r"\[.*\]", text, re.DOTALL)
    if m_arr:
        try:
            arr = json.loads(m_arr.group(0))
            if isinstance(arr, list):
                return {"ranked_ids": [str(x) for x in arr], "reasons": {}}
        except json.JSONDecodeError:
            pass
    # Amazon ASIN 예시 패턴; 숫자형, UUID, 하이픈 SKU 환경에서는 설정 가능한 정규식으로 치환
    ids = re.findall(r'"([A-Z0-9]{8,14})"', text)
    return {"ranked_ids": ids, "reasons": {}}

# Filter hallucinated IDs, deduplicate preserving order, truncate to top_k, and backfill
valid_ids = {c["item_id"] for c in candidates}
ranked_ids = list(dict.fromkeys(
    str(i) for i in (parsed.get("ranked_ids") or []) if str(i) in valid_ids
))[:top_k]
seen = set(ranked_ids)
for c in candidates:
    if len(ranked_ids) >= top_k:
        break
    if c["item_id"] not in seen:
        ranked_ids.append(c["item_id"])
        seen.add(c["item_id"])
```

---

## 2. 추천 파이프라인에서 LLM의 세 가지 배치 위치

Exp 3의 지연과 비용 곡선을 보면 홈 피드 전체 트래픽(100%)의 직렬 경로에 LLM을 넣는 설계는 지연(`1.3-4.3초`)과 비용(`$986-$3,542 / 1M`) 양쪽에서 성립하지 않습니다. 반대로 아래 세 구간에서는 LLM이 ML 모델의 빈자리를 낮은 비용으로 보완합니다.

### 2.1 오프라인 신상품 속성 태깅 (온라인 지연 0 ms, 10,000 SKU당 $2.18)

신상품이 입고될 때 `gemini-3.5-flash-lite`로 20개씩 묶어 스타일 태그(`style_tags`), TPO(`tpo_tags`), 적정 착용 기온대(`temp_min_c`, `temp_max_c`)를 1회 추출해 카탈로그 DB와 LightGBM 피처(`llm_style_match`, `llm_temp_band_fit`)로 저장합니다. `style_models/features.py`의 `CausalFeatureBuilder`는 `llm_tags_map`을 주입받아 해당 피처를 계산하며, 미적재 상품은 상품명과 카테고리 키워드 규칙(`_extract_style_tokens`)으로 폴백합니다.

```json
{
  "items": {
    "B0BLXPNPQV": {
      "style_tags": ["casual", "fleece", "outerwear"],
      "tpo_tags": ["daily", "outdoor"],
      "temp_min_c": 2,
      "temp_max_c": 14
    }
  }
}
```

| 항목 | 테스트 결과 (`gemini-3.5-flash-lite`) |
| :--- | :--- |
| 배치 크기 및 성공률 | 20개 상품/호출, **20/20 (100%) 파싱 성공** |
| 배치 1회 소요 시간 | `4,433.3 ms` (오프라인 비동기 처리, 온라인 지연 `0 ms`) |
| 10,000 SKU 전수 태깅 추정 비용 | `$2.18` (Vertex AI Batch API 50% 할인 적용 시 약 `$1.09`) |

위 오프라인 태깅 테스트는 20개 SKU의 스키마 파싱 안정성과 비용 단가를 확인한 단계이며, 추출 태그(`llm_tags_map`)를 전체 카탈로그에 적재했을 때의 Stage 2 LightGBM 순위 리프트는 Exp 2/3에서 별도 측정하지 않았습니다.

### 2.2 고의도 요청(약 10%) 한정 조건부 Top-20 리랭킹과 코디 보완재 역할

홈 피드 진입처럼 50 ms 이내 응답이 필수인 구간은 Stage 1-3 ML 및 Decision Model로 즉시 응답합니다. 대신 사용자가 [구오글샵 B2C 쇼핑 에이전트](/guogleshop/01-projection/)에서 "3월 서울 간절기 출근룩으로 네이비 슬랙스에 어울리는 아우터 골라 줘"처럼 자연어 TPO 조건이나 **보완재 코디 질문**을 입력한 고의도 트래픽에만 LLM을 조건부 호출합니다.

Visual 벡터 검색은 "네이비 슬랙스와 비슷한 또 다른 네이비 슬랙스(대체재, Substitute)"를 잘 찾지만, "네이비 슬랙스와 어울리는 베이지 트렌치코트(보완재, Complementary)"를 고르는 데는 약합니다. Stage 1-2에서 아우터 카테고리 후보 20개를 추려 넘기고, Stage 4 LLM이 컬러 조화와 TPO 문맥을 해석해 리랭킹하는 분업이 효과적입니다.

| 트래픽 비중 (월 100만 요청 기준) | `gemini-3.5-flash-lite` 월 비용 | `gemini-3.8-flash` 월 비용 (2027 단가) | 홈 피드 체감 지연 영향 |
| :--- | :---: | :---: | :--- |
| **0% (오프라인 태깅만 사용)** | `$2.18` / 1만 SKU | - | `0 ms` (영향 없음) |
| **10% (PDP 코디, 대화형 질의 한정)** | `$98.56 / 월` | `$354.20 / 월` | 홈 피드 `0 ms`, 코디 경로 `1.3-2.9초` |
| **30% (검색 + 카테고리 일부 확대)** | `$295.68 / 월` | `$1,062.59 / 월` | 검색, 탐색 구간 지연 체감 증가 |
| **100% (홈 피드 전면 직렬 적용)** | `$985.59 / 월` | `$3,541.95 / 월` | 전 구간 p95 `1.66-4.32초` (비권장) |

### 2.3 확정된 Top-10에 대한 비동기 1줄 추천 사유 생성

Stage 3에서 최종 Top-10 상품 목록이 확정된 뒤 상품 카드만 먼저 화면에 띄우고, 1줄 추천 사유는 비동기 백그라운드 호출로 뒤이어 채워 넣습니다. Exp 3 실제 실행에서 `gemini-3.5-flash-lite` Top-20 리랭킹 시 상위 3개 상품에 대해 함께 생성된 한국어 추천 사유 예시는 다음과 같습니다. 프로덕션에서는 동일한 프롬프트 패턴을 Stage 3 확정 이후 비동기 경로로 분리합니다.

- 3월 서울 세션(`B0BLXPNPQV`, 계절형): `"3월 서울의 쌀쌀한 날씨에 입기 좋은 따뜻한 풀집 플리스입니다."`
- 12월 서울 세션(`B086DWC5BN`, 계절형): `"12월 겨울 날씨에 어울리는 따뜻한 패딩 베스트입니다."`
- 12월 서울 세션(`B09DKQ9249`, 계절형): `"겨울철에 활용하기 좋은 도톰한 후드 집업 자켓입니다."`
- 12월 서울 세션(`B09ZHN35YL`, 사계절/취향형): `"여성용 스니커즈로 사용자 선호 카테고리와 잘 맞습니다."`

계절성 아우터는 서울 기온 문맥을, 사계절 스니커즈는 사용자 선호 카테고리를 근거로 삼아 45자 이내 한국어 문장을 생성하며, 순위 결정과 설명 문구 생성을 분리하면 체감 대기 시간을 50 ms 이하로 유지할 수 있습니다.

---

## 3. 프로덕션 LLM Ops: 출력 제어, 캐싱, 장애 격리와 한국 패션 리스크

### 3.1 Structured Output과 온라인 Hard Timeout, Circuit Breaker 분리

`response_mime_type="application/json"`은 유연하지만 최상위 배열 드리프트가 발생하므로, 프로덕션에서는 `response_schema` (**Constrained Decoding**)로 JSON 스키마를 강제하고 `valid_ids` allowlist를 이중 적용합니다. 또한 `fashion_llm.py`의 선형 백오프 재시도(`1.5초`, `3.0초`)는 오프라인 벤치마크용입니다. 온라인 코디 경로에서는 p95가 `4.3초`에 달하는 `gemini-3.8-flash`를 동기 경로에서 제외하고, `gemini-3.5-flash-lite` 단일 모델에 재시도 없는 **Hard Timeout(`2,000-2,500 ms`, 사유 생성 분리 시 `1,500 ms`) + Circuit Breaker**를 둡니다. 블랙프라이데이 같은 트래픽 급증 시 `429 Resource Exhausted`나 지연 스파이크가 터지면 즉시 Stage 3 ML 슬레이트로 폴백합니다.

### 3.2 비용 절감 레버: Batch API, PDP 캐싱과 한국어 출력 토큰 통제

- **Vertex AI Batch Prediction API**: 일 단위 신상품 오프라인 태깅에 Batch API(표준 단가 50% 할인)를 적용해 10,000 SKU당 비용을 `$2.18`에서 약 `$1.09`로 낮추고, 저신뢰 항목만 MD 검수 큐로 분기합니다.
- **PDP 보완재 코디 캐싱**: `앵커 상품 ID + 월/기온 구간 + 스타일 세그먼트` 키로 Top-20 슬레이트를 Redis에 24시간 캐싱해 호출량을 70-85% 줄이고, 적중 직후 실시간 `in_stock_mask`로 품절을 제외합니다.
- **한국어 토큰 예산 통제**: 한국어는 영어 대비 출력 토큰 소모가 크므로 프롬프트의 `<= 45자, no markdown` 제약과 `max_output_tokens=600` 상한이 곧 지연과 단가 상한선이 됩니다.

### 3.3 한국 패션 커머스의 목적 함수 분리와 표시광고법 환각 가드레일

8월 역시즌 패딩이나 2월 선오픈 봄 아우터가 활발한 한국 패션 플랫폼에서는 **홈 피드**(전환율과 역시즌 특가 포함, LightGBM + Decision)와 **오늘 뭐 입지, 대화형 코디**(계절 적합도 우선, LLM 리랭킹)의 최적화 목표를 분리합니다. 또한 비동기 추천 사유에서 LLM이 메타데이터에 없는 소재("캐시미어 100%"), 할인율("30% 특가"), 배송 조건("당일 발송")을 지어내면 CS 클레임과 표시광고법 위반으로 이어집니다. 입력 메타데이터 외 속성 언급 금지 지시와 출력 단계의 수치, 금칙어 정규식 필터(위반 시 정적 템플릿 대체)를 함께 둡니다.

다음 5편에서는 Stage 2의 보정 확률 `P(click)`을 받아 마진, 계절성, 브랜드 다양성, 신상품 탐색, 주력 사이즈 결품 패널티를 동시에 최적화하는 **Stage 3 Decision Model**을 다룹니다. LinUCB와 Thompson Sampling, 3-Pass Slate Optimizer의 수식과 코드, Exp 4 600세션 시뮬레이션, 그리고 Counterfactual Evaluation(IPS/DR)과 온라인 A/B 가드레일을 살펴봅니다.
