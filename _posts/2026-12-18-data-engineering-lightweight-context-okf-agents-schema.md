---
title: "현대 데이터 스택 보충 편: 그래프 DB 없이 시작하는 AI 컨텍스트 표준(OKF · Agents Schema)과 온톨로지 vs 그래프 DB"
date: 2026-12-18 12:00:00 +0900
description: "전용 온톨로지 플랫폼이나 별도 그래프 DB를 도입하기 전에 팀 단위로 가볍게 AI 컨텍스트를 정비할 수 있는 Google Cloud OKF(Open Knowledge Format v0.3)와 dbt·Fivetran Agents Schema(AGENTS.*), 그리고 온톨로지와 그래프 DB의 설계 차이를 정리했습니다."
categories: data
tags: [OKF, "Agents Schema", Ontology, "Graph DB", "Context Engineering", "AI Agent", dbt, "Google Cloud"]
---

실무에서 온톨로지와 AI 에이전트 아키텍처를 검토할 때 가장 먼저 부딪히는 질문은 두 가지입니다. "온톨로지와 그래프 DB는 같은 것인가", 그리고 "전용 온톨로지 플랫폼이나 별도 그래프 DB 없이 기존 데이터 웨어하우스와 Git 환경만으로 가볍게 시작할 방법은 없는가"입니다.

[2편](/data/2026/12/18/data-engineering-deep-dive-iceberg-ontology-duckdb/)의 엔터프라이즈 3계층(시맨틱 레이어·지식 그래프·운영 온톨로지)과 [3편](/data/2026/12/18/data-engineering-roadmap-and-reference-architectures/)의 `0단계(소규모 팀 기본형)`를 잇는 보충 편으로, **온톨로지 vs 그래프 DB의 구분**과 경량 오픈 표준인 **OKF**(Open Knowledge Format) · **Agents Schema**(`AGENTS.*`)의 구조와 운영 한계를 정리했습니다.

<!--more-->

> **시리즈 구성: 현대 데이터 엔지니어링 총정리**
> 1. **1편**: [데이터 엔지니어링의 진화: 온프레미스 EDW·하둡부터 AI 네이티브·온톨로지까지](/data/2026/12/18/data-engineering-evolution-edw-to-ontology/)
> 2. **2편**: [현대 데이터 스택 핵심 계층 심화: Iceberg 오픈 카탈로그, 시맨틱 레이어 vs 온톨로지, DuckDB·Polars 경량 스택](/data/2026/12/18/data-engineering-deep-dive-iceberg-ontology-duckdb/)
> 3. **3편**: [2026년 데이터 엔지니어 역량 로드맵과 도메인 참조 아키텍처: AI 에이전트 & 실시간 분석](/data/2026/12/18/data-engineering-roadmap-and-reference-architectures/)
> 4. **보충 편 (현재 글)**: 그래프 DB 없이 시작하는 AI 컨텍스트 표준(OKF · Agents Schema)과 온톨로지 vs 그래프 DB

---

## 1. 온톨로지 vs 그래프 DB: 설계도와 엔진의 차이

온톨로지와 그래프 DB는 자주 혼용되지만 층위가 완전히 다릅니다.

* **온톨로지 (논리적 설계도)**: 도메인에 어떤 개체(Object), 속성(Property), 관계(Link), 비즈니스 규칙, 실행 가능한 행동(Action)이 존재하는지 정의하는 **모델링 규약**입니다.
* **그래프 DB (물리적 저장·탐색 엔진)**: 개별 데이터 오브젝트를 노드와 엣지로 저장하고 3-5홉 이상의 다중 홉 관계를 저지연으로 순회하는 **스토리지·쿼리 엔진**(Neo4j, Amazon Neptune, Spanner Graph 등)입니다.

관계형 데이터 모델링과 PostgreSQL이 다른 것과 같습니다. 따라서 별도 그래프 DB 없이 레이크하우스(Parquet/Iceberg)나 클라우드 DW 위에 논리적 온톨로지와 시맨틱 계층을 먼저 얹을 수 있고, 연쇄 공급망 영향도나 사기 탐지처럼 복잡한 다중 홉 탐색이 실제로 병목이 될 때 그래프 DB를 물리 저장 엔진으로 결합하면 됩니다.

---

## 2. OKF (Open Knowledge Format, Google Cloud)

Google Cloud가 공개한 **OKF**(Open Knowledge Format, v0.3 규격)는 별도 그래프 DB나 전용 메타데이터 서버 없이 **Markdown 파일 + YAML Frontmatter + 상대 링크**(`/tables/orders`)만으로 조직 지식을 묶는 Git 네이티브 경량 표준입니다.

* **핵심 동작**: 사람은 일반 문서처럼 읽고 PR로 리뷰하며, AI 에이전트는 별도 SDK 없이 파일과 상대 링크를 따라 그래프처럼 맥락을 탐색합니다.
* **신뢰·생명주기 신호**: 단순 위키와 달리 Frontmatter에 출처(`sources`), 생성·검증 주체(`generated`, `verified`), 상태 및 대체 문서(`status`, `superseded_by`), 신선도 만료 기준(`stale_after`)을 구조화해 폐기 정책이나 미승인 초안이 에이전트 답변에 섞이는 사고를 줄입니다.

```markdown
---
type: metric
title: "확정 순매출 (Net Revenue)"
status: active
stale_after: "90d"
sources:
  - path: "tables/fct_orders.md"
verified:
  by: "finance-data-team"
  at: "2026-12-01"
---

취소와 할인을 제외한 결제 완료 주문의 공급가액 합계입니다.
관련 원천 스키마는 [fct_orders](../tables/fct_orders.md)를 참고합니다.
```

* **운영 한계와 대응**: Git 문서와 실제 DW 스키마가 따로 놀면 컨텍스트 드리프트가 발생하므로 CI 단계에서 테이블 스키마·만료 일자(`stale_after`)를 자동 검증해야 합니다. 또한 리포지토리 단위 권한만 제공하므로 부서·행 단위 기밀 정책에는 적합하지 않으며, 사내 공용 도메인 지식과 정책 문서 관리에 우선 적용하는 편이 안전합니다.

---

## 3. Agents Schema (`AGENTS.*`, dbt Labs · Fivetran)

dbt Labs와 Fivetran이 공개한 **Agents Schema**(`dbt-labs/agents_schema`)는 별도 외부 지식 저장소를 두는 대신, 기존 데이터 웨어하우스(BigQuery, Snowflake, Databricks, ClickHouse) 내부에 `AGENTS` 스키마를 만들어 메타데이터를 **일반 SQL 테이블**로 물리화하는 오픈 표준입니다.

* **핵심 동작**: GitHub Actions 워크플로로 dbt `manifest.json`, Looker(LookML), Omni, OSI(Apache Ossie), Sigma, Markdown 스킬 문서를 동기화해 `AGENTS.DBT_MODEL`, `AGENTS.LOOKML_VIEW`, `AGENTS.OSI_DATASET` 같은 테이블에 적재합니다.
* **장점**: 코딩 에이전트나 사내 SQL 에이전트가 쿼리를 작성하기 전 기존 DW 커넥션으로 `AGENTS.*` 테이블을 먼저 조회해 정확한 테이블·컬럼 설명, 조인 경로, 지표 정의를 파악할 수 있습니다.

```sql
-- SQL 에이전트가 본 쿼리 생성 전에 모델 설명과 관련 메타데이터를 선조회
SELECT model_name, description, relation_name
FROM AGENTS.DBT_MODEL
WHERE LOWER(description) LIKE '%순매출%'
   OR LOWER(model_name) LIKE '%orders%';
```

* **운영 한계와 대응**: `AGENTS.*`는 에이전트가 원시 테이블 구조를 파악해 직접 SQL을 작성하도록 돕는 성격이 강합니다. 권한 통제가 없는 환경에서 원시 테이블 직접 SQL을 허용하면 지표 오계산이나 풀 스캔 비용 폭주가 생길 수 있으므로, 읽기 전용 뷰·스캔량 상한 가드레일과 결합하거나 핵심 재무·경영 KPI는 시맨틱 레이어 API와 병행하는 구성이 안전합니다.

---

## 4. 경량 표준 vs 그래프 DB vs 운영 온톨로지 비교 및 도입 기준

| 구분 | 층위 | 주 저장 형태 | 핵심 역할 | 쓰기·업무 실행 | 적합한 시작 상황 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **OKF (Google Cloud)** | 경량 컨텍스트 포맷 | Git 내 Markdown + YAML + 링크 | 별도 DB 없이 파일 기반으로 지식·신뢰 신호·연결 제공 | 문서·지식 갱신 (Git/PR) | 별도 DB 없이 정책·장애 문서 사일로 해소 및 빠른 시작 |
| **Agents Schema (dbt·Fivetran)** | SQL 메타데이터 표준 | DW 내부 `AGENTS.*` SQL 테이블 | SQL 에이전트에게 스키마·지표·리니지 맥락 제공 | 읽기·맥락 조회 중심 | 기존 BigQuery·Snowflake·dbt의 Text-to-SQL 정확도 개선 |
| **그래프 DB (Neo4j·Neptune 등)** | 물리 저장·탐색 엔진 | 노드·엣지 기반 그래프 저장소 | 실제 오브젝트 간 다중 홉 관계 저장·고속 탐색 | 그래프 데이터 저장·탐색 | 3홉 이상 연쇄 영향도·사기 탐지·GraphRAG |
| **운영 온톨로지 (Palantir AIP 등)** | 실행형 디지털 트윈 | Semantic(Object·Link) + Kinetic(Action) | 의미·관계 모델링 + 권한 검증·승인·운영 시스템 실행 | 핵심 기능 (ERP·CRM Write-Back) | 분석 직후 승인 기반 업무 자동화·시스템 반영 |

### 언제 여기서 멈추고, 언제 확장할 것인가

* **여기서 멈추는 경우 (`3편 0단계` 기본형)**: 2-5명 규모 팀, 핵심 지표 20개 이하, 주된 AI 활용이 정형 질의응답·리포트 요약·사내 정책 확인이라면 `Agents Schema`(정형 메타데이터) + `OKF`(비정형 정책·장애 지식) 조합만으로 과도한 인프라 없이 높은 정확도를 확보할 수 있습니다.
* **2-3편 엔터프라이즈 계층으로 확장하는 신호**: (1) 지표 수식이 부서·도구별로 갈라져 결정론적 SQL 컴파일러(시맨틱 레이어)가 필요할 때, (2) 계약서·공급망·사기 탐지처럼 3홉 이상 관계 순회가 빈번해 그래프 DB가 필요할 때, (3) 에이전트가 승인 절차를 거쳐 ERP·CRM 상태를 직접 변경해야 할 때(운영 온톨로지) 단계적으로 확장합니다.

> **실전 구현 연계**: 이 보충 편에서 다룬 `dbt Agents Schema`와 `OKF v0.3`를 실제 한국 리테일 시나리오(BigQuery + Cloud Storage + CI 검증 + 절제 실험)로 구현한 핸즈온 사례는 [구오글스토어 리테일 AI 에이전트 1편(BigQuery와 dbt Agents Schema)](/data/2026/12/22/guoglestore-01-bigquery-agents-schema/)과 [2편(Cloud Storage와 OKF v0.3)](/data/2026/12/22/guoglestore-02-gcs-okf-v03-knowledge/)에서 확인할 수 있습니다.

* **이전 글**: [3편: 2026년 데이터 엔지니어 역량 로드맵과 도메인 참조 아키텍처 (AI 에이전트 & 실시간 분석)](/data/2026/12/18/data-engineering-roadmap-and-reference-architectures/)
* **2편 다시 보기**: [2편: 현대 데이터 스택 핵심 계층 심화 (Iceberg 오픈 카탈로그, 시맨틱 레이어 vs 온톨로지, DuckDB·Polars 경량 스택)](/data/2026/12/18/data-engineering-deep-dive-iceberg-ontology-duckdb/)

---

## 참고 자료

* [Google Cloud Blog: How the Open Knowledge Format (OKF) can improve data sharing](https://cloud.google.com/blog/products/data-analytics/how-the-open-knowledge-format-can-improve-data-sharing)
* [Open Knowledge Format (OKF) Specification & GitHub](https://github.com/open-knowledge-format/open-knowledge-format)
* [dbt Labs & Fivetran: Agents Schema Specification (GitHub)](https://github.com/dbt-labs/agents_schema)
* [Neo4j: Relational to Graph Data Modeling](https://neo4j.com/docs/getting-started/data-modeling/relational-to-graph-modeling/)
* [Palantir Foundry Ontology Overview](https://www.palantir.com/docs/foundry/ontology/overview/)
