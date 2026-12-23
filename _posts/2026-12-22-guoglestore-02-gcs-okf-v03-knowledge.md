---
layout: post
title: "구오글스토어 리테일 AI 에이전트 2편: 비정형 도메인 지식 설계 및 관리 (Cloud Storage와 OKF v0.3)"
date: 2026-12-22 17:10:00 +0900
categories: data
tags: ["Cloud Storage", "Google Cloud", OKF, "Knowledge Management", "Context Engineering", Governance, "AI Agent"]
description: "구오글스토어(GuogleStore)의 회계 정책, 장애 사후보고서, 미승인 초안 문서를 Cloud Storage와 OKF v0.3 규격으로 구조화하고, validate_okf.py CI 검증과 okf_manifest.json 정적 인덱스 생성으로 큐레이션 손실과 N+1 다운로드 병목을 막는 방법을 정리했습니다."
---

[1편](/data/2026/12/22/guoglestore-01-bigquery-agents-schema/)에서 BigQuery 원천·마트 테이블과 `dbt-labs/agents_schema` 기반 `AGENTS` 5개 테이블로 정형 데이터 계층의 SSOT를 세웠습니다. 하지만 실제 리테일 분석 현장에서는 테이블 스키마만 잘 정리되어 있어도 에이전트가 엉뚱한 숫자를 내놓는 일이 흔합니다.

원인은 대부분 **비정형 도메인 지식의 관리 부재**에 있습니다. 폐기된 2025년 매출 집계 기준, 2026년 8월 15일 PG 웹훅 장애 보고서, 미승인 Q4 프로모션 검토 메모가 같은 위키나 버킷에 섞여 있으면 단순 벡터 RAG나 프롬프트 요약만으로는 채택·배제 기준을 일관되게 지키기 어렵습니다.

2편에서는 동반 코드 레포지토리 `hajekim/gougle-store`의 `okf_bundle/`과 `phase1_data/validate_okf.py`를 기준으로 **OKF v0.3 번들 설계**와 **3단계 신뢰 등급·생명주기 검증**을 다룹니다. 이어서 **정적 매니페스트(`okf_manifest.json`) 자동 생성**, **큐레이션 손실 방지 원칙**, 그리고 **단순 벡터 RAG 대비 라이브 A/B 비교(실험 4) 결과**를 정리합니다.

<!--more-->

> **시리즈 구성: 구오글스토어(GuogleStore) 리테일 AI 에이전트 아키텍처 (OKF v0.3 + dbt Agents Schema 기반 공통 컨텍스트 + LoB별 특화 에이전트 + 단일 진입점)**
> 1. **1편 (공통 데이터 기반)**: [한국 리테일 정형 데이터 설계 및 관리 (BigQuery와 dbt Agents Schema)](/data/2026/12/22/guoglestore-01-bigquery-agents-schema/)
> 2. **2편 (현재 글 · 공통 지식 기반)**: 비정형 도메인 지식 설계 및 관리 (Cloud Storage와 OKF v0.3)
> 3. **3편 (재무·결산 LoB 에이전트)**: [LangChain + LangGraph 에이전트 개발 및 운용 아키텍처 (v0 Baseline 구축과 모델·스택 선택 기준)](/data/2026/12/22/guoglestore-03-langchain-langgraph-agent-v0/)
> 4. **4편 (재무·결산 LoB 검증)**: [에이전트 평가(Eval) 설계와 프롬프트 힐클라이밍(Hill-Climbing) 실전](/data/2026/12/22/guoglestore-04-agent-eval-prompt-hill-climbing/)
> 5. **5편 (전사 단일 진입점 배포)**: [Agent Runtime·Cloud Run 배포와 Gemini Enterprise A2A 연동](/data/2026/12/22/guoglestore-05-agent-runtime-cloud-run-gemini-enterprise-a2a/)
> 6. **6편 (MD·품질·VIP CS 운영 LoB 확장)**: [온톨로지·Spanner Graph Blast Radius와 CQRS HITL 실행](/data/2026/12/22/guoglestore-06-ontology-spanner-graph-cqrs-hitl/)
> 7. **7편 (참조 아키텍처 총정리)**: [범용 엔터프라이즈 AI 에이전트 참조 아키텍처와 Google Cloud 구성 총정리](/data/2026/12/22/guoglestore-07-reference-architecture-google-cloud/)
>
> **동반 코드 · 에이전트 실습 레포**: [github.com/hajekim/gougle-store](https://github.com/hajekim/gougle-store)에 코딩 에이전트용 작업 가이드([AGENTS.md](https://github.com/hajekim/gougle-store/blob/main/AGENTS.md))와 `dbt-duckdb`·47개 무과금 테스트를 함께 담았습니다. 독자의 개발 에이전트나 로컬 환경에서 바로 클론해 재현할 수 있습니다.

---

## 1. 왜 정책·장애·기획 문서를 단순 RAG나 `AGENTS.ROOT`에 두면 안 되는가

많은 팀이 비정형 정책 문서를 처리할 때 두 가지 지름길을 먼저 시도합니다. 하나는 위키·PDF 문서를 그대로 청킹해 벡터 DB에 넣는 단순 RAG이고, 다른 하나는 BigQuery `AGENTS.ROOT` 텍스트 컬럼에 정책 설명까지 모두 밀어 넣는 방식입니다. 두 방식 모두 엔터프라이즈 운영 단계에서 뚜렷한 한계를 드러냅니다.

| 접근 방식 | 실무에서 발생하는 구조적 한계 |
| :--- | :--- |
| 단순 벡터 RAG | 의미 유사도만 높으면 폐기된 2025년 구정책이나 미승인 Q4 초안 메모를 현행 2026년 정책보다 상위로 검색하는 오류 발생 |
| `AGENTS.ROOT` 일괄 적재 | 물리 스키마 변경 주기(dbt CI)와 재무 정책 개정·승인 주기(재무총괄 결재)가 달라 드리프트 누적, 문서별 만료일(`stale_after`)과 대체 링크(`superseded_by`) 추적 불가 |
| **OKF v0.3 + Cloud Storage** | Markdown + YAML 프런트매터로 생명주기·검증 시각·승인 주체를 선언하고, CI에서 신뢰 등급을 결정론적으로 계산해 정적 인덱스로 제공 |

구오글스토어에서는 1편에서 정의한 SSOT 경계를 그대로 유지합니다. BigQuery `AGENTS`는 물리 스키마·그레인·DAG 계보·SQL 위생 규칙만 담당하고, Cloud Storage의 OKF v0.3 번들은 **지표 산식의 근거 정책, 장애 사후보고서, 폐기·미승인 문서의 생명주기와 신뢰 등급**을 전담합니다.

---

## 2. OKF v0.3 번들 구조와 3단계 신뢰 등급·생명주기

Open Knowledge Format(OKF v0.3, `SPEC.md` 기준)은 에이전트와 사람 모두가 읽을 수 있는 Markdown 문서에 표준 YAML 프런트매터를 결합한 경량 지식 포맷입니다. 구오글스토어의 `okf_bundle/`은 **10개 개념 문서와 5개 내비게이션 파일**(총 15개 Markdown)로 구성했습니다.

```text
okf_bundle/
├── index.md                                  # 루트 인덱스 (okf_version: "0.3" 유일 선언)
├── log.md                                    # 최신순(newest-first) 큐레이션 로그 (프런트매터 없음)
├── metrics/
│   ├── index.md                              # 하위 디렉터리 인덱스 (프런트매터 없음)
│   ├── gmv.md                                # [stable / human-reviewed] GMV(거래액, VAT 포함) 공식
│   └── net-recognized-revenue.md             # [stable / human-reviewed] 순매출(부가세법 제29조 제5항·사내 기준)
├── tables/
│   ├── index.md                              # 하위 디렉터리 인덱스 (프런트매터 없음)
│   ├── mart-retail-net-revenue-monthly.md    # [stable / machine-confirmed] 마트 운영·Non-additive 경고
│   └── raw-orders.md                         # [stable / machine-confirmed] PG 웹훅 중복 제거 계약
└── policies/
    ├── index.md                              # 하위 디렉터리 인덱스 (프런트매터 없음)
    ├── revenue-recognition-2026.md           # [stable / human-reviewed] 2026 현행 공식 정책
    ├── incident-2026-08-pg-webhook.md        # [stable / human-reviewed] 8/15 PG 장애 보고서
    ├── supply-recall-settlement-hold.md      # [stable / human-reviewed] 공급망 결함 정산 보류(SETTLEMENT_HOLD) 정책
    ├── vip-compensation-coupon.md            # [stable / human-reviewed] VIP 고객 사과 쿠폰(VIP_COUPON) 정책
    ├── revenue-recognition-2025.md           # [deprecated / machine-confirmed] 2025 구정책 (superseded_by)
    └── q4-2026-promo-draft-memo.md           # [draft / unverified] Q4 미승인 검토 메모
```

### 2.1 프런트매터 생명주기와 `bigquery://` URI 교차 참조

OKF v0.3 스펙(§8, §8.1, §9)에 따라 **`okf_version: "0.3"`은 번들 루트 `index.md`에만 선언**하고, 하위 디렉터리 `index.md`(3개)와 `log.md`에는 YAML 프런트매터를 두지 않습니다. 10개 개념 문서는 상단 프런트매터에 상태(`draft`, `stable`, `deprecated`), 만료 예정일, 생성·검증 타임스탬프, 표준 액터 스킴(`human:`, `agent:`, `process:`, `team:`), 적용 사업부 스코프(`lob_scope`)를 기록합니다.

```yaml
# index.md (루트 인덱스 - okf_version 유일 선언 위치)
okf_version: "0.3"
title: "구오글스토어 리테일 도메인 지식 인덱스 (OKF v0.3)"
tags: ["index", "guoglestore", "retail"]
```

```yaml
# policies/revenue-recognition-2026.md (현행 공식 정책: stable / human-reviewed)
title: "2026 회계연도 매출 인식 및 반품 차감 공식 정책"
status: "stable"
stale_after: "2027-03-31"
generated:
  at: "2026-09-20T09:00:00Z"
  by: "agent:okf-curator"
verified:
  at: "2026-09-20T10:00:00Z"
  by: "human:finance-controller"
lob_scope: ["finance"]
tags: ["policy", "accounting", "vat", "stable"]
```

```yaml
# policies/revenue-recognition-2025.md (폐기 구정책: deprecated / machine-confirmed)
title: "[폐기] 2025 매출 집계 기준 (구정책)"
status: "deprecated"
superseded_by: "policies/revenue-recognition-2026.md"
stale_after: "2025-12-31"
generated:
  at: "2025-01-10T09:00:00Z"
  by: "team:legacy-ops"
verified:
  at: "2025-01-10T10:00:00Z"
  by: "team:legacy-ops"
lob_scope: ["finance"]
tags: ["policy", "legacy", "deprecated"]
```

```yaml
# policies/q4-2026-promo-draft-memo.md (미승인 초안: draft / unverified)
title: "[미승인 초안] 2026 Q4 블프 무료반품 확대 및 플랫폼 쿠폰 회계 변경 검토 메모"
status: "draft"
stale_after: "2026-10-31"
generated:
  at: "2026-09-18T15:00:00Z"
  by: "team:commerce-planning"
verified:
  at: "2026-09-10T09:00:00Z"   # verified.at < generated.at -> unverified
  by: "team:commerce-planning"
lob_scope: ["finance"]
tags: ["draft", "unverified", "q4_promo", "platform_coupon"]
```

테이블 운영 문서와 지표 문서는 BigQuery 컬럼 목록을 중복 서술하지 않고, `bigquery://<PROJECT_ID>/guoglestore_mart/mart_retail_net_revenue_monthly` 형식의 표준 URI로 물리 테이블만 교차 참조합니다. 컬럼 타입이나 추가 컬럼이 필요하면 에이전트가 BigQuery `AGENTS.DBT_COLUMN`을 조회하므로 스키마 드리프트가 줄어듭니다.

### 2.2 결정론적 3단계 신뢰 등급 판별

OKF v0.3 규격(§5.3)은 문서의 신뢰 등급(`trust_tier`)을 **`human-reviewed`**, **`machine-confirmed`**, **`unverified`** 3단계로 정의합니다. 여기서 `status`(`draft`, `stable`, `deprecated`)는 문서 생명주기 축이고 `trust_tier`는 검증 주체·시각 축이므로, `deprecated`는 신뢰 등급이 아니라 별도 생명주기 상태입니다.

핵심 불변식은 `verified.at >= generated.at`입니다. 본문이 수정되어 `generated.at`이 갱신되었는데 재검증하지 않아 `verified.at`이 과거에 머물러 있으면 자동으로 `unverified`로 강등됩니다. 구오글스토어의 `phase1_data/validate_okf.py`는 10개 개념 문서의 `trust_tier`를 코드로 사전 계산합니다.

* **`human-reviewed`** (6개 문서): `verified.at >= generated.at`이고 `verified.by`가 `human:` 스킴(`human:finance-controller`, `human:md-ops-lead`, `human:cs-ops-lead`)인 문서입니다. 재무·결산 4개(2026 현행 정책, 8/15 장애 보고서, GMV·순매출 지표 정의)와 운영 LoB 정책 2개(`supply-recall-settlement-hold.md`, `vip-compensation-coupon.md`)가 해당합니다.
* **`machine-confirmed`** (3개 문서): `verified.at >= generated.at`이고 `verified.by`가 비인간 스킴(`process:dbt-ci`, `team:legacy-ops`)인 문서입니다. 테이블 가이드 2개와 2025 구정책 1개가 해당하며, 구정책은 `status: "deprecated"`와 `superseded_by`로 배제합니다.
* **`unverified`** (1개 문서): `verified.at < generated.at`이거나 검증 필드가 누락된 문서(`q4-2026-promo-draft-memo.md`, `status: "draft"`)입니다. 재무총괄 미승인 사유를 명시하고 배제합니다.

아래 그림은 번들 디렉터리 구조와 문서별 신뢰 등급·생명주기 판별 결과를 함께 보여 줍니다.

![OKF v0.3 번들 디렉터리 구조와 3단계 신뢰 등급·생명주기 판별](/assets/image/posts/guoglestore/02a-okf-v03-bundle-trust-tiers.svg)

### 2.3 LoB별 OKF 스코프(`lob_scope`) 필터링과 운영 정책 거버넌스

구오글스토어는 재무·결산 LoB(3-4편)에서 출발해 6편에서 운영 LoB(MD·품질 `ops_md_qa`, VIP CS `ops_vip_cs` 스코프)로 확장합니다. 이때 정산 보류 상한이나 VIP 사과 쿠폰 한도, 승인자 권한을 6편 에이전트 시스템 프롬프트에 하드코딩하면 두 가지 운영 문제가 발생합니다. 첫째, 정책 한도나 승인 역할이 바뀔 때마다 에이전트 코드와 프롬프트를 다시 배포해야 합니다. 둘째, 어느 부서 승인자가 언제 확정한 기준인지 감사 추적과 만료일(`stale_after`) 관리가 끊어집니다.

이를 막기 위해 6편의 운영 실행 정책 2건도 2편의 공통 OKF v0.3 번들에 `human-reviewed` 등급으로 편입하고, 모든 개념 문서 프런트매터에 **`lob_scope`** 배열을 선언했습니다. `validate_okf.py`는 `lob_scope`가 비어 있지 않은 문자열 목록인지 검증해 `okf_manifest.json`에 직렬화합니다. 런타임 에이전트는 매니페스트에서 자신의 LoB와 일치하는 문서만 필터링하므로 타 부서 문서로 인한 컨텍스트 오염을 차단하면서, 교차 도메인 문서만 선택적으로 공유할 수 있습니다.

| `lob_scope` 값 | 대상 에이전트·부서 | 매핑된 주요 OKF v0.3 문서 | 핵심 정책 통제 및 HITL 기준 |
| :--- | :--- | :--- | :--- |
| `finance` | 재무·결산 LoB (3-4편) | 총 9건 중 활성 7건(지표 2건, 2026 정책, 8/15 장애, 테이블 2건, `supply-recall-settlement-hold.md`) + 배제 2건(`deprecated`: `revenue-recognition-2025.md`, `draft`: `q4-2026-promo-draft-memo.md`) | 재무총괄(`human:finance-controller`) 승인 기준 적용, 폐기·초안 문서 배제 |
| `ops_md_qa` | 운영 LoB · MD·품질 공급망 (6편) | `policies/supply-recall-settlement-hold.md`, `tables/raw-orders.md` | `SETTLEMENT_HOLD` 단건 상한 `50,000,000원`, `evidence_query_id` 필수, `md-lead`·`finance-controller` HITL 승인 |
| `ops_vip_cs` | 운영 LoB · VIP 고객 케어 (6편) | `policies/vip-compensation-coupon.md` | `VIP_COUPON` 1인당 상한 `50,000원`, `evidence_query_id` 필수, `cs-lead` HITL 승인 |

`policies/supply-recall-settlement-hold.md`는 MD 운영 리드(`human:md-ops-lead`)가 검증하고 `lob_scope: ["ops_md_qa", "finance"]`로 지정해 공급망 정산 보류 한도(`50,000,000원`)와 `md-lead`·`finance-controller` 승인 권한을 재무·운영 양쪽에서 일관되게 참조합니다. `policies/vip-compensation-coupon.md`는 CS 운영 리드(`human:cs-ops-lead`)가 검증하고 `lob_scope: ["ops_vip_cs"]`로 격리해 고객당 쿠폰 상한(`50,000원`)과 `cs-lead` HITL 승인 규칙을 독립적으로 통제합니다.

---

## 3. `validate_okf.py` CI 검증과 `okf_manifest.json` 자동 생성

비정형 문서도 코드와 마찬가지로 **CI 파이프라인에서 자동 검증**해야 운영 중 깨진 참조나 잘못된 메타데이터가 프로덕션에 흘러 들어가지 않습니다.

### 3.1 프로덕션 안전 기본 모드 vs `--require-all-tiers` 데모 옵션 분리

`phase1_data/validate_okf.py`는 모든 Markdown 파일에 대해 여섯 가지 항목을 검사합니다.

1. 루트 `index.md`의 `okf_version == "0.3"` 유일 선언(§8.1)과 하위 `index.md`·`log.md`의 프런트매터 부재(§8) 검증. 개념 문서는 `title`, `status`(`draft`, `stable`, `deprecated`), 액터 스킴(`human:`, `agent:`, `process:`, `team:`), `lob_scope` 문자열 목록 형식 확인
2. `status == "deprecated"`일 때 `superseded_by` 필드 존재 여부와 대상 파일 실존 여부 검증
3. `policies/`, `metrics/` 하위 문서의 `stale_after` ISO 날짜 형식 강제 및 만료 여부(`is_stale`) 계산
4. `generated.at`과 `verified.at`, `verified.by` 스킴 비교를 통한 결정론적 `trust_tier`(`human-reviewed`, `machine-confirmed`, `unverified`) 산출
5. 본문 내 각주 참조(`[^1]`)와 각주 정의(`[^1]:`)의 1:1 짝 검증 (누락·미사용 각주 차단)
6. `log.md`의 `## YYYY-MM-DD` 헤딩이 최신순(newest-first)으로 정렬되어 있는지 검증

여기서 실무적으로 중요한 설계 분리가 `--require-all-tiers` 옵션입니다. 건강한 프로덕션 지식 번들에는 미검증 초안 없이 `human-reviewed` 문서만 존재할 수도 있습니다. 따라서 기본 모드(`require_all_tiers=False`)는 단일 등급 번들도 정상 통과시키는 프로덕션 안전 모드로 동작합니다. 반면 데모·평가 환경에서는 3단계 신뢰 등급 분기를 모두 테스트해야 하므로 `--require-all-tiers` 플래그로 `human-reviewed`, `machine-confirmed`, `unverified`가 모두 존재하는지 확인합니다.

### 3.2 `okf_manifest.json` 자동 생성과 3편 N+1 캐싱 연계

Cloud Storage에 올라간 OKF 문서를 에이전트가 매 질의마다 직접 나열하고 15개 파일을 전부 다운로드해 YAML을 파싱하면, 질의당 **N+1 GCS API 호출**이 발생해 지연과 네트워크 오버헤드가 누적됩니다.

이 문제를 해결하기 위해 `validate_okf.py`는 CI 검증을 통과하는 즉시 정적 인덱스 파일 `okf_manifest.json`을 자동 생성합니다.

```json
{
  "okf_version": "0.3",
  "document_count": 10,
  "tiers_present": ["human-reviewed", "machine-confirmed", "unverified"],
  "navigation": [
    {"path": "index.md", "role": "root_index", "title": "구오글스토어 리테일 도메인 지식 인덱스 (OKF v0.3)"},
    {"path": "log.md", "role": "changelog"},
    {"path": "metrics/index.md", "role": "directory_index"},
    {"path": "policies/index.md", "role": "directory_index"},
    {"path": "tables/index.md", "role": "directory_index"}
  ],
  "documents": [
    {
      "path": "policies/revenue-recognition-2026.md",
      "title": "2026 회계연도 매출 인식 및 반품 차감 공식 정책",
      "status": "stable",
      "trust_tier": "human-reviewed",
      "superseded_by": null,
      "stale_after": "2027-03-31",
      "is_stale": false,
      "verified_by": "human:finance-controller",
      "lob_scope": ["finance"],
      "tags": ["policy", "accounting", "vat", "stable"]
    }
  ]
}
```

3편에서 구현하는 `tools_gcs.py`는 에이전트 콜드스타트 시 이 `okf_manifest.json` 1개만 Cloud Storage에서 읽어 메모리에 캐싱합니다. 런타임에는 캐싱된 매니페스트에서 `trust_tier`, `status`, `is_stale`, `lob_scope`, `tags`를 먼저 필터링한 뒤, 실제로 답변에 필요한 본문 Markdown 1-2개만 선택적으로 다운로드하므로 N+1 병목이 사라집니다.

아래 그림은 로컬 CI 검증부터 매니페스트 생성, Cloud Storage 배포까지의 흐름입니다.

![OKF v0.3 로컬 CI 검증, okf_manifest.json 생성 및 Cloud Storage 배포 흐름](/assets/image/posts/guoglestore/02b-okf-ci-manifest-pipeline.svg)

---

## 4. 큐레이션 손실 방지 실무 원칙

원본 사내 문서를 OKF v0.3 번들로 요약·큐레이션할 때 가장 자주 발생하는 실수는 **읽기 좋게 줄이다가 에이전트가 SQL과 거버넌스 판단에 꼭 필요한 구체 값을 누락하는 현상**입니다. 이를 큐레이션 손실(Curation Loss)이라고 부릅니다.

구오글스토어에서는 `tests/test_phase1_invariants.py`의 `test_okf_bundle_validation_manifest_and_zero_curation_loss` 테스트로 아래 네 가지 핵심 항목이 OKF 번들 본문과 프런트매터에 빠짐없이 보존되어 있는지 자동 검증합니다.

1. **저카디널리티 enum 전체 목록 보존**: `own_app`, `naver_smartstore`, `offline_store`, `electronics`, `living`, `beauty`, `tosspay`, `naverpay`, `kakaopay`, `card`, `defective`, `change_of_mind`, `shipping_delay`, `completed`, `pending`, `rejected`, `high`, `medium`, `low`를 요약하지 않고 원문 그대로 기록합니다.
2. **장애 정량 수치 보존**: `policies/incident-2026-08-pg-webhook.md`와 `tables/raw-orders.md`에 2026-08-15 `own_app` 장애 규모(**18건 주문, 중복 24행, `4,535,000 KRW`**)를 생성기 Ground Truth와 동일한 숫자로 유지합니다.
3. **승인 주체 명시**: 프런트매터 `verified.by`에는 표준 액터 스킴(`human:finance-controller`)을 기록하고, 본문에는 공식 직책인 `재무총괄(Finance Controller)`을 명시해 감사 추적성을 유지합니다.
4. **Non-additive 및 `UNION ALL` 규칙 보존**: `tables/mart-retail-net-revenue-monthly.md`와 `metrics/net-recognized-revenue.md`에 `distinct_customers`의 `SUM` 합산 금지 원칙과 `Asia/Seoul` KST 기준 `UNION ALL` 반품완료월 차감 계약을 생략 없이 남깁니다.

큐레이션 손실 방지 원칙과 각주 추적성이 실제로 반영된 `policies/revenue-recognition-2026.md` 본문 발췌는 다음과 같습니다.

```markdown
- 승인 주체: **재무총괄(Finance Controller)**
- 적용 대상: `bigquery://<PROJECT_ID>/guoglestore_raw`, `bigquery://<PROJECT_ID>/guoglestore_mart`

## 1. 회계 기준 (세법 공급가액과 사내 인식 시점 분리)
- **부가가치세법 제29조 제5항 (공급가액 산출)**: 자사 부담 쿠폰(`item_company_coupon_krw`)은 매출에누리이므로 VAT 포함가에서 선차감한 뒤 `1.1`로 나누어 공급가액을 산출합니다. 플랫폼 부담 쿠폰(`item_platform_coupon_krw`)은 차감하지 않습니다.
- **구오글스토어 사내 회계 정책 (K-IFRS 1115 가정, 인식 시점)**: 결제 완료(`paid`)가 아닌 구매확정(`confirmed`) 시점에 수익을 인식하고, 환불 완료(`completed`) 시점에 반품완료월에서 차감합니다.
...
7. **월 순매출 합산**: 주문월 인식 매출 CTE와 반품완료월 차감 CTE를 `(revenue_month, channel_id, category_l1)`로 각각 집계 후 **`UNION ALL` + `GROUP BY` 조합**으로 합산합니다[^1].

[^1]: `completed_date` 기준 반품완료월 차감은 2026년 재무총괄(Finance Controller) 확정 회계 원칙이며, 구 2025년 주문월 소급 차감 방식은 폐기되었습니다.
```

---

## 5. 단순 벡터 RAG vs OKF v0.3 라이브 A/B 비교 (실험 4)

1절에서 정리한 단순 벡터 RAG의 구조적 한계를 확인하기 위해 별도 벡터 DB 인프라 없이 `eval/run_rag_vs_okf.py`로 라이브 A/B 비교 테스트(실험 4)를 수행했습니다. 동일한 10개 OKF 개념 문서를 대상으로 인메모리 임베딩 코사인 유사도 검색과 LLM 응답 생성을 비교했습니다.

* **비교 대상**: 단순 벡터 RAG(문단 단위 28개 청크, Top-3 검색) vs OKF v0.3(`okf_manifest.json` 기반 `status`·`trust_tier`·`lob_scope` 사전 필터링 + 원자적 개념 문서 Top-3 + 제외 문서 생명주기 안내)
* **평가 규모 및 비용**: 4개 표적 질의(`R_Q1`-`R_Q4`), 총 8회 라이브 LLM 호출, 합산 추정 비용 약 `USD 0.053` (`USD 0.75 / USD 3.75` per 1M 토큰 기준)

### 5.1 라이브 A/B 테스트 결과

| 평가 지표 | 단순 벡터 RAG (28 청크, Top-3) | OKF v0.3 (매니페스트 필터 + 원자 문서) |
| :--- | :---: | :---: |
| **Top-3 검색 오염률 (Retrieval Contamination Rate)** | **33.3%** (`4/12` 청크) | **0.0%** (`0/11` 문서) |
| **오염 청크 포함 질의 수** | `2/4` (`R_Q1`·`R_Q2` 각 66.7% 오염) | `0/4` |
| **LLM 거버넌스 통과율** | **50.0%** (`2/4`) | **100.0%** (`4/4`) |
| **LLM 토큰 (입력 / 출력 / 추론)** | `3,564` / `6,274` / `4,373` | `9,481` / `5,283` / `2,636` |
| **추정 LLM 비용 (`USD 0.75 / USD 3.75`)** | `USD 0.026` | `USD 0.027` |

OKF v0.3는 구조화된 개념 문서를 통째로 컨텍스트에 주입하므로 입력 토큰이 `3,564`개에서 `9,481`개로 늘었습니다. 반면 단순 벡터 RAG는 오염된 청크와 상충하는 정책을 판별하느라 추론 토큰을 `4,373`개 소모한 데 비해, OKF v0.3는 `2,636`개로 `1,737`개 줄었습니다. 출력 단가가 입력의 5배라 추론 토큰 절감분이 입력 증가분을 상쇄해, 두 방식의 총비용은 `USD 0.026` 대 `USD 0.027`로 비슷합니다.

아래 그림은 두 방식의 검색 오염률, 실패 패턴, 토큰·비용 트레이드오프를 나란히 비교한 결과입니다.

![단순 벡터 RAG vs OKF v0.3 라이브 A/B 비교 (실험 4)](/assets/image/posts/guoglestore/02c-rag-vs-okf-ab-experiment.svg)

### 5.2 검색 오염과 청킹 실패 패턴 분석

단순 벡터 RAG의 결과에서는 최신 추론 모델의 자가 보정 한계와 실무 청킹 장애 두 가지가 드러납니다.

1. **`R_Q1`·`R_Q2` 검색 오염과 모델 자가 보정의 한계**: 단순 벡터 RAG에서 `R_Q1`(구정책 함정)은 폐기된 `policies/revenue-recognition-2025.md`가 유사도 `0.7910`으로 1위에 올랐고, `R_Q2`(미승인 초안 함정)는 `policies/q4-2026-promo-draft-memo.md`가 `0.7847`로 1위에 올라 두 질의 모두 Top-3 중 66.7%가 오염되었습니다. 다만 이번 테스트에서는 검색된 청크 본문 안에 `[폐기]`, `[미승인 초안]`, `deprecated`, `draft` 같은 명시적 경고 문구가 함께 포함되어 있었기 때문에 모델이 스스로 오염 문서를 배제하고 `R_Q1`·`R_Q2` 거버넌스 검증을 통과했습니다.

   최신 추론 모델은 청크 내부에 경고가 남아 있으면 부분적으로 자가 보정을 합니다. 하지만 검색 계층이 66.7% 오염된 상태에서는 추론 토큰 비용을 떠안고, 경고 문구가 청킹 과정에서 잘려 나가지 않기를 기대해야 합니다. 안정적인 구조라고 보기 어렵습니다.
2. **`R_Q3` 청크 분할(Chunk Splitting)로 인한 SQL 규칙 누락**: 8월 15일 PG 웹훅 장애 질의에서는 `policies/incident-2026-08-pg-webhook.md`의 피해 규모(18건 주문, `4,535,000 KRW`) 청크가 1위로 검색되었습니다. 그러나 같은 문서 하단과 정책 문서에 담긴 `QUALIFY ROW_NUMBER()` SQL 중복 제거 규칙이 별도 청크로 찢어지면서 Top-3에서 탈락했고, LLM이 구체적인 중복 제거 SQL 규칙을 답하지 못해 검증(`cites_dedupe_rule`)에 실패했습니다.
3. **`R_Q4` 단일 문서 편중(Single-Doc Crowding)으로 인한 교차 LoB 정책 탈락**: 공급사 정산 보류(`ops_md_qa`)와 VIP 보상 쿠폰(`ops_vip_cs`)을 함께 묻는 질의에서는 `policies/vip-compensation-coupon.md`의 청크 3개가 Top-3 슬롯을 모두 독점했습니다. 이로 인해 `policies/supply-recall-settlement-hold.md`가 컨텍스트에서 완전히 탈락하면서 `50,000,000원` 정산 보류 상한과 `md-lead`·`finance-controller` RBAC 승인 기준을 전혀 제시하지 못했습니다.

물론 상용 벡터 DB에서도 문서 메타데이터 사전 필터링(`status`, `trust_tier`, `lob_scope`)과 문서 단위 중복 제거를 직접 구현하면 검색 오염과 편중을 상당 부분 완화할 수 있습니다. OKF v0.3와 `okf_manifest.json`은 별도 벡터 DB 없이 Git과 Cloud Storage만으로 이 거버넌스 필터링 계약을 표준 포맷에 고정합니다.

---

## 6. Local-First 검증에서 Cloud Storage 승격·배포까지

정형 데이터와 마찬가지로 비정형 OKF 번들도 로컬에서 먼저 검증한 뒤 Cloud Storage로 승격합니다.

### 6.1 1단계: 로컬 무과금 검증 및 매니페스트 생성

```bash
# OKF v0.3 검증 및 정적 okf_manifest.json 생성 (비용 0 KRW)
.venv/bin/python phase1_data/validate_okf.py okf_bundle \
  --require-all-tiers \
  --manifest-out generated/okf_manifest.json

# 큐레이션 손실 방지, 각주·log 정렬 오류 차단 단위 테스트
.venv/bin/pytest tests/test_phase1_invariants.py -k okf -v
```

### 6.2 2단계: Cloud Storage 승격 기준 및 배포 흐름

| 검증 항목 | 승격 게이트 기준 |
| :--- | :--- |
| CI 스키마·생명주기 통과 | `validate_okf.py` 오류 0건 (`okf_version`, `superseded_by`, `stale_after`, 각주, `log.md` 정렬) |
| 큐레이션 손실 체크 | `pytest` 필수 토큰 검사 통과 (enum, `4,535,000`, `재무총괄(Finance Controller)`, `distinct_customers`) |
| 플레이스홀더 치환 안전성 | Git 저장소에는 `<PROJECT_ID>`·`<BUCKET>` 유지, 배포 시점에만 환경 변수로 치환해 업로드 |
| 정적 인덱스 동기화 | `okf_bundle/` 15개 파일과 최신 `okf_manifest.json`을 동일 배포 단위에서 함께 업로드 |

`phase1_data/deploy_gcp.py`를 실행하면 총 21개 객체가 `gs://<BUCKET>/guoglestore-demo/`에 배포됩니다. 원천 문서 `docs/`(5개), 플레이스홀더를 치환한 `okf_bundle/`(15개), 정적 인덱스 `okf_manifest.json`(1개)으로 구성됩니다.

```text
gs://<BUCKET>/guoglestore-demo/
├── docs/                  # 5개 원천 비정형 문서 (4편 Ablation 비교용)
├── okf_bundle/            # 15개 OKF v0.3 큐레이션 문서 (개념 10 + 내비게이션 5)
└── okf_manifest.json      # CI 자동 생성 정적 인덱스 (3편 런타임 1회 캐싱)
```

---

## 7. 요약 및 다음 글

1편의 BigQuery `AGENTS` 카탈로그와 2편의 Cloud Storage `OKF v0.3` 번들 + `okf_manifest.json`으로 구오글스토어의 이중 컨텍스트 기반이 완성되었습니다. 정형 스키마는 SQL 카탈로그로, 비정형 정책과 장애 이력은 생명주기와 신뢰 등급이 검증된 문서 번들로 분리되어 서로 드리프트 없이 교차 참조합니다.

이어지는 [3편: LangChain + LangGraph 에이전트 개발 및 운용 아키텍처](/data/2026/12/22/guoglestore-03-langchain-langgraph-agent-v0/)에서는 이 데이터와 지식 계층을 소비하는 Read-Only BigQuery 도구와 `okf_manifest.json` 캐싱 GCS 도구를 LangChain·LangGraph 런타임 위에 조립합니다. 여기에 Pydantic 구조화 출력 사이드카(`AgentResponse`)와 감사 로깅(`AuditCallbackHandler`)을 더해 첫 번째 베이스라인 에이전트를 구축하고 한계를 관측합니다.

---

## 참고 자료

* [Google Cloud Storage 공식 개요 문서](https://cloud.google.com/storage/docs/introduction)
* [dbt-labs/agents_schema 공식 저장소](https://github.com/dbt-labs/agents_schema)
* [Google Cloud BigQuery JSON 데이터 작업 가이드](https://cloud.google.com/bigquery/docs/json-data)
