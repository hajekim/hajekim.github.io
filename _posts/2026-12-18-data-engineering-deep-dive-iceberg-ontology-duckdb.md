---
title: "현대 데이터 스택 핵심 계층 심화: Iceberg 오픈 카탈로그, 시맨틱 레이어 vs 온톨로지, DuckDB·Polars 경량 스택"
date: 2026-12-18 10:00:00 +0900
description: "현대 데이터 아키텍처의 세 가지 핵심 계층인 Apache Iceberg + 오픈 카탈로그(Polaris·Unity Catalog), 시맨틱 레이어 vs 지식 그래프 vs 운영 온톨로지 구현 사례, DuckDB·Polars·Arrow 기반 경량 데이터 스택 설계를 코드와 스키마 예시로 정리했습니다."
categories: data
tags: [Iceberg, "REST Catalog", Polaris, "Semantic Layer", Ontology, GraphRAG, DuckDB, Polars, DuckLake]
---

1편에서 데이터 엔지니어링의 6세대 진화 흐름을 훑어보았다면, 이제 실제 아키텍처를 설계할 때 가장 자주 의사결정이 필요한 세 가지 핵심 계층을 깊이 들여다볼 차례입니다.

1. 물리 저장소와 Control Plane: **Apache Iceberg v2/v3 + 오픈 카탈로그(REST Catalog)**
2. 의미·관계·실행 계층: **시맨틱 레이어 vs 지식 그래프 vs 운영 온톨로지**
3. 단일 노드 고성능 처리: **DuckDB·Polars·Apache Arrow 기반 경량 스택**

<!--more-->

> **시리즈 구성: 현대 데이터 엔지니어링 총정리**
> 1. **1편**: [데이터 엔지니어링의 진화: 온프레미스 EDW·하둡부터 AI 네이티브·온톨로지까지](/data/2026/12/18/data-engineering-evolution-edw-to-ontology/)
> 2. **2편 (현재 글)**: 현대 데이터 스택 핵심 계층 심화: Iceberg 오픈 카탈로그, 시맨틱 레이어 vs 온톨로지, DuckDB·Polars 경량 스택
> 3. **3편**: [2026년 데이터 엔지니어 역량 로드맵과 도메인 참조 아키텍처: AI 에이전트 & 실시간 분석](/data/2026/12/18/data-engineering-roadmap-and-reference-architectures/)

---

## 1. Apache Iceberg와 오픈 카탈로그 아키텍처

오픈 테이블 포맷 경쟁은 Apache Iceberg를 중심으로 수렴하고 있으며, 플랫폼 간 차별화 지점은 파일 포맷에서 메타데이터 Control Plane인 **Iceberg REST Catalog** 계층으로 이동했습니다. 단일 스토리지에 저장된 물리 테이블을 BigQuery, Spark, Flink, Trino, DuckDB, Snowflake가 복사 없이 공유하려면 메타데이터 구조, 카탈로그 프로토콜, Credential Vending, 유지보수 파이프라인을 함께 설계해야 합니다.

### 1.1 Iceberg v2/v3 메타데이터 계층과 스캔 프루닝

Iceberg는 디렉터리 리스팅에 의존하던 Hive 구조와 달리 불변(Immutable) 스냅샷 트리로 테이블 상태를 추적합니다.

![Apache Iceberg v2/v3 메타데이터 계층 및 스캔 프루닝](/assets/image/posts/data-engineering/02-iceberg-metadata-architecture.svg)

* **Hidden Partitioning**: 쿼리 `WHERE` 절에 별도 파티션 컬럼을 명시하지 않아도 `days(event_ts)`, `bucket(16, user_id)` 같은 변환 함수를 자동 적용해 프루닝합니다. 파티션 스펙이 바뀌어도 기존 파일을 재작성하지 않는 Partition Evolution을 지원합니다.
* **스냅샷 격리와 WAP (Write-Audit-Publish)**: 모든 쓰기는 새 스냅샷을 생성해 Time Travel 조회와 롤백을 보장합니다. 메타데이터 브랜치(`audit_branch`)에 먼저 적재해 품질 검증을 통과한 뒤 `main`으로 Fast-Forward 병합하는 패턴을 구현할 수 있습니다.
* **Iceberg v3 핵심 확장 (2025-2026)**: v2 Merge-on-Read의 읽기 조인 병목을 줄이기 위해 Roaring Bitmap 기반 **Deletion Vectors**를 Puffin 파일에 저장합니다. 이 외에도 Row Lineage(`_row_id`), 반정형 `variant` 타입, 컬럼 기본값(Default Values), 나노초 타임스탬프와 공간 데이터 타입이 추가되었습니다.

| 구분 | Copy-on-Write (CoW) | Merge-on-Read (MoR, v2) | Merge-on-Read (MoR, v3 DV) |
| :--- | :--- | :--- | :--- |
| **쓰기 방식** | 수정·삭제 행이 속한 데이터 파일 전체 재작성 | Positional/Equality Delete 파일 추가 | Roaring Bitmap Deletion Vectors를 Puffin에 기록 |
| **쓰기 증폭** | 높음 (1행 수정 시 256MB 전체 재작성 가능) | 낮음 (변경 행 위치·키만 Small Files 기록) | 매우 낮음 (데이터 파일당 단일 비트맵 유지) |
| **읽기 성능** | 빠름 (추가 병합 연산 없음) | 저하 가능 (삭제 파일과 Sort-Merge Join) | 빠름 (파일 로컬 `O(1)` 비트맵 조회) |
| **적합 워크로드** | 읽기 집중형 BI·대시보드, 일괄 배치 | 고빈도 CDC 스트리밍, 잦은 Upsert | 실시간 CDC와 저지연 분석 동시 수행 |

### 1.2 주요 Iceberg REST Catalog 구현체 비교

OpenAPI 기반 표준 프로토콜(`rest-catalog-open-api.yaml`) 덕분에 엔진과 메타데이터 저장소가 분리되었습니다.

| 구현체 | 운영 모델 | 핵심 강점 | 거버넌스·인증 방식 | 선택 기준 |
| :--- | :--- | :--- | :--- | :--- |
| **Apache Polaris** | 오픈소스 (Apache TLP) | 벤더 중립, 멀티 클라우드, REST 레퍼런스 구현 | OAuth2, 세분화 RBAC, Credential Vending | 자체 Kubernetes 기반 멀티 엔진 통합 제어 |
| **Google Cloud BigLake / Snowflake Horizon** | 클라우드 DW 네이티브 | DW와 외부 오픈소스 엔진 간 무복제 양방향 공유 | WIF(OIDC), Dataplex 연동, Scan Plan API | 기존 주력 DW 중심 연합 구성 |
| **Databricks Unity Catalog** | 관리형 SaaS + 오픈 코어 | Delta·Iceberg 통합 거버넌스, UniForm 및 Managed REST | Unity 권한 모델, OAuth/PAT, Credential Vending | Databricks 중심 거버넌스 확장 |
| **AWS Glue / S3 Tables** | AWS 완전 관리형 서버리스 | IAM·Lake Formation 네이티브 통합, 자동 컴팩션·만료 | SigV4, Lake Formation FGAC, Credential Vending | AWS 단일 클라우드 및 무운영 유지보수 우선 |
| **Project Nessie** | 오픈소스 | 카탈로그 전체 단위 Git형 브랜치·태그·머지 | OAuth2/OIDC, 자체 권한 모델 + REST | 멀티 테이블 원자적 CI/CD·격리 검증 |
| **Lakekeeper** | 오픈소스 (Rust 기반) | 낮은 메모리 점유율, 빠른 응답 속도, 경량 임베딩 | OAuth2/OIDC, OpenFGA 세분화 권한 | 경량 자체 호스팅·고속 메타데이터 처리 |

### 1.3 Credential Vending 보안과 테이블 유지보수

컴퓨팅 워커에 GCS/S3 버킷 전체의 장기 IAM 키를 부여하면 거버넌스를 우회할 수 있습니다. **Credential Vending**은 엔진이 카탈로그에 인증(`X-Iceberg-Access-Delegation: vended-credentials`)하면 카탈로그가 해당 테이블 프리픽스에만 유효한 단기 STS 토큰(15-60분)을 발급하는 방식입니다. 다만 행 수준 보안(RLS)과 컬럼 마스킹은 파일 단위 자격 증명으로 강제할 수 없으므로, 서버 측 스캔 플랜(Horizon Scan Plan API 등), 물리 파생 테이블 분리, 또는 Parquet 컬럼 암호화로 보완해야 합니다.

![Credential Vending 4단계 인증 시퀀스 및 RLS 보안 경계](/assets/image/posts/data-engineering/09-iceberg-credential-vending-rls.svg)

운영 단계에서는 Small Files 누적과 OCC(Optimistic Concurrency Control) 충돌을 막기 위해 아래 순서로 유지보수를 자동화합니다.

```sql
-- 1단계: 7일 이전 스냅샷 만료 (최근 10개 유지)
CALL polaris.system.expire_snapshots(
  table => 'analytics.orders',
  older_than => TIMESTAMP '2026-03-01 00:00:00.000',
  retain_last => 10
);

-- 2단계: 3일 이상 경과한 Orphan Files 정리 (먼저 dry_run => true 확인 권장)
CALL polaris.system.remove_orphan_files(
  table => 'analytics.orders',
  older_than => TIMESTAMP '2026-03-05 00:00:00.000',
  dry_run => false
);

-- 3단계: 최근 1일 파티션 대상 256MB 목표 Bin-pack 컴팩션
CALL polaris.system.rewrite_data_files(
  table => 'analytics.orders',
  strategy => 'binpack',
  options => map('target-file-size-bytes', '268435456', 'min-input-files', '5'),
  where => 'order_date >= current_date() - INTERVAL 1 DAY'
);

-- 4단계: 매니페스트 파일 병합
CALL polaris.system.rewrite_manifests('analytics.orders');
```

---

## 2. 시맨틱 레이어 vs 지식 그래프 vs 운영 온톨로지

메달리온 레이크하우스(Bronze/Silver/Gold)만으로 BI 지표 일관성과 AI 에이전트 실행 정확도를 동시에 확보하기는 어렵습니다. Gold 테이블이 정제되어 있더라도 도구마다 조인 경로와 집계 기준이 달라지면 지표 불일치가 생기고, 비정형 문서에 흩어진 인과 관계와 운영 시스템 쓰기(Write-Back)는 SQL 테이블만으로 해결되지 않습니다.

![메달리온 레이크하우스 위 의미·관계·운영 온톨로지 3계층](/assets/image/posts/data-engineering/03-semantic-kg-ontology-layers.svg)

### 2.1 세 계층의 구현 메커니즘

1. **시맨틱 레이어 (Semantic Layer)**: LLM의 역할을 "자연어 의도를 지표·차원 요청으로 해석하는 단계"로 제한하고, 실제 SQL 생성은 규칙 기반 컴파일러에 위임합니다. dbt MetricFlow(Apache 2.0), Cube, LookML, Snowflake Semantic Views, Databricks Unity Catalog Metric Views가 대표적이며, 최근에는 플랫폼 간 지표 정의를 교환하는 개방형 표준 **Open Semantic Interchange**(OSI) 및 **Apache Ossie**(incubating)로 연결되고 있습니다.
2. **지식 그래프와 GraphRAG**: 정형 엔티티(공급사·부품·주문)와 비정형 문서(계약서 위약금 조항, 장애 티켓)를 하나의 그래프 구조로 통합합니다. 규제 산업의 형식 논리 추론에는 **RDF/OWL**, 저지연 멀티홉 탐색과 Text-to-Cypher 에이전트에는 **LPG**(Neo4j, Amazon Neptune)가 널리 쓰입니다. 구축 시 가장 중요한 관문은 중복 노드를 막는 3단계 **Entity Resolution**(결정론적 키 매칭 → 임베딩 유사도 후보 생성 → WCC 그래프 클러스터링 병합)입니다.
3. **운영 온톨로지 (Operational Ontology)**: Palantir Foundry/AIP Ontology가 제시한 **Semantic 계층**(Object·Property·Link·Interface) + **Kinetic 계층**(Action Type·Function·Write-Back·동적 보안) 구조가 핵심입니다. Microsoft Fabric IQ(Preview) 등 레이크하우스 플랫폼으로 확산 중이며, AI 에이전트가 임의 SQL이나 비정형 API 대신 사전 검증된 Action Type만 도구로 호출하고 금액 임계치 초과 건은 담당자 승인 큐(HITL)로 라우팅하도록 통제합니다.

![Entity Resolution 전후 대조 및 멀티홉 GraphRAG 탐색](/assets/image/posts/data-engineering/11-graphrag-entity-resolution-multihop.svg)

#### MetricFlow 시맨틱 모델 선언 예시

```yaml
semantic_models:
  - name: orders
    model: ref('fct_orders')
    defaults:
      agg_time_dimension: ordered_at
    entities:
      - name: order_id
        type: primary
      - name: customer_id
        type: foreign
    dimensions:
      - name: ordered_at
        type: time
        type_params:
          time_granularity: day
      - name: sales_region
        type: categorical
    measures:
      - name: net_order_amount
        agg: sum
        expr: "CASE WHEN order_status = 'COMPLETED' THEN order_amount_usd - discount_usd ELSE 0 END"

metrics:
  - name: net_revenue
    description: "취소·할인을 제외한 확정 순매출 (USD)"
    type: simple
    type_params:
      measure: net_order_amount
```

#### 운영 온톨로지 Action Type 정의 예시 (재고 재배치 Write-Back)

![운영 온톨로지 Semantic + Kinetic Closed-Loop 실행 흐름](/assets/image/posts/data-engineering/10-ontology-semantic-kinetic-loop.svg)

```json
{
  "apiName": "ReallocateInventory",
  "parameters": {
    "source_lot_id": "InventoryLot",
    "target_order_id": "CustomerOrder",
    "allocate_qty": "integer"
  },
  "securityPolicy": {
    "allowedRoles": ["supply_chain_planner", "aip_supply_agent"],
    "humanApprovalRequiredWhen": "allocate_qty * source_lot.unit_cost_usd > 50000"
  },
  "validationRules": [
    "allocate_qty > 0",
    "allocate_qty <= source_lot.available_qty",
    "source_lot.sku_code == target_order.sku_code"
  ],
  "writeBackTarget": {
    "connector": "sap_s4hana_mm_api",
    "endpoint": "POST /api/v1/inventory/reservations",
    "idempotencyKey": "${action_execution_id}"
  }
}
```

### 2.2 온톨로지 vs 그래프 DB, 그리고 경량 컨텍스트 표준 (OKF · Agents Schema)

실무에서 온톨로지를 처음 접할 때 가장 자주 나오는 질문은 두 가지입니다. "온톨로지와 그래프 DB는 같은 것인가", 그리고 "전용 온톨로지 플랫폼이나 별도 그래프 DB 없이 가볍게 시작할 방법은 없는가"입니다.

* **온톨로지 vs 그래프 DB (설계도와 엔진의 차이)**: 온톨로지는 도메인에 어떤 개체·관계·규칙·행동이 존재하는지 정의하는 **논리적 설계도(모델)**이고, 그래프 DB(Neo4j, Amazon Neptune 등)는 개별 데이터 오브젝트를 노드(Node)와 엣지(Edge)로 저장해 다중 홉 관계를 빠르게 탐색하는 **물리적 저장·탐색 엔진**입니다. 관계형 데이터 모델링과 PostgreSQL이 다른 것과 같습니다. 따라서 그래프 DB 없이 레이크하우스(Parquet/Iceberg) 위에 논리적 온톨로지를 얹을 수도 있고, 복잡한 4-5홉 탐색이 필요할 때 온톨로지 설계도 아래 그래프 DB를 저장 엔진으로 결합할 수도 있습니다.
* **OKF (Open Knowledge Format, Google Cloud)**: 별도 그래프 DB나 전용 서버 없이 **Markdown 파일 + YAML Frontmatter + 상대 링크**(`/tables/customers`)만으로 지식을 묶는 Git 네이티브 경량 표준입니다. 에이전트가 링크를 따라 그래프처럼 맥락을 탐색할 수 있고, 출처·신뢰도·신선도·버전 수명·파이프라인 검증 여부 같은 신뢰 신호를 Frontmatter에 함께 기록합니다.
* **Agents Schema (`agents.*`, dbt Labs·Fivetran)**: 데이터 웨어하우스·레이크하우스 내부에 에이전트용 메타데이터를 일반 SQL 테이블(`agents.*`)로 물리화해 두는 오픈 표준입니다. dbt 모델, 지표 정의, 리니지, 비즈니스 규칙을 SQL로 조회 가능하게 모아 두어, SQL 에이전트가 쿼리를 짜기 전에 `agents.*`를 먼저 읽고 정확한 조인 경로와 집계 기준을 파악하도록 돕습니다.

| 구분 | 층위 | 주 저장 형태 | 핵심 역할 | 쓰기·업무 실행 | 적합한 시작 상황 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **OKF (Google Cloud)** | 경량 컨텍스트 포맷 | Git 내 Markdown + YAML + 링크 | 별도 DB 없이 파일 기반으로 지식·신뢰 신호·연결 제공 | 문서·지식 갱신 (Git/PR) | 별도 DB 없이 지식 사일로 해소·빠른 시작 |
| **Agents Schema (dbt·Fivetran)** | SQL 메타데이터 표준 | DW 내부 `agents.*` SQL 테이블 | SQL 에이전트에게 스키마·지표·리니지 맥락 제공 | 읽기·맥락 조회 중심 | 기존 BigQuery·Snowflake·dbt의 Text-to-SQL 정확도 개선 |
| **그래프 DB (Neo4j·Neptune)** | 물리 저장·탐색 엔진 | 노드·엣지 기반 그래프 저장소 | 실제 오브젝트 간 다중 홉 관계 저장·고속 탐색 | 그래프 데이터 저장·탐색 | 3홉 이상 연쇄 영향도·사기 탐지·GraphRAG |
| **운영 온톨로지 (Palantir AIP 등)** | 실행형 디지털 트윈 | Semantic(Object·Link) + Kinetic(Action) | 의미·관계 모델링 + 권한 검증·승인·운영 시스템 실행 | 핵심 기능 (ERP·CRM Write-Back) | 분석 직후 승인 기반 업무 자동화·시스템 반영 |

### 2.3 엔터프라이즈 조합 사례와 단계별 도입 기준

* **글로벌 제조·공급망 차질 대응**: 시맨틱 레이어로 `OTIF`와 `revenue_at_risk` 수치를 통일하고, Neo4j GraphRAG로 `2차 협력사 → 부품 → BOM → 완제품 SKU → 계약 위약금 조항`을 멀티홉 추적한 뒤, 운영 온톨로지 `ReallocateInventory` 액션으로 5만 달러 초과 건은 플래너 승인 후 SAP ERP에 반영합니다.
* **금융 Customer 360 및 AML 에이전트**: Snowflake Semantic Views로 순이자마진(NIM)·연체율 수치를 고정하고, 지식 그래프로 실소유주·동일 기기 접속 관계를 탐지한 뒤, 온톨로지 `FlagComplianceCase`·`AdjustCreditLimit` 액션으로 심사역 2차 승인을 거쳐 코어 뱅킹에 반영합니다.

| 판단 기준 | 시맨틱 레이어에서 종료 | 지식 그래프 / GraphRAG 추가 | 운영 온톨로지 구축 |
| :--- | :--- | :--- | :--- |
| **주요 질의 패턴** | KPI 집계, 기간 비교, 차원별 드릴다운 | 3홉 이상 관계 추적, 비정형 문서 결합 | 분석 직후 상태 변경, 승인, 운영 반영 |
| **쓰기(Write-Back) 요구** | 없음 (읽기 전용) | 없음 또는 파이프라인 배치 갱신 | 필수 (ERP·CRM·MES 트랜잭션 및 감사) |
| **AI 에이전트 역할** | 지표 조회, 리포트 요약 (Text-to-SQL) | 원인 분석, 영향도 조사, 복합 질의응답 | 도구 호출 기반 업무 실행·오케스트레이션 |
| **주의할 실패 패턴** | Metric Drift (BI·dbt·프롬프트 중복 정의) | Entity Resolution 누락으로 인한 그래프 파편화 | Modeling Bloat(전사 모델 집착) 및 Confused Deputy |

---

## 3. DuckDB·Polars·Apache Arrow 기반 경량 데이터 스택

Jordan Tigani가 2023년 "Big Data is Dead"에서 분석한 클라우드 데이터 웨어하우스(BigQuery·Redshift) 텔레메트리에 따르면, 전체 기업 데이터베이스의 95% 이상은 총 용량이 1 TB 미만이고 분석 쿼리의 95% 이상은 10 GB 미만의 활성 데이터셋만 스캔합니다. 반면 최신 단일 노드는 수십-192 vCPU, 수백 GB-수 TB RAM, 초당 수 GB NVMe 대역폭을 제공합니다. 단일 노드로 충분한 워크로드에 분산 클러스터를 쓰면 네트워크 셔플, JVM 콜드 스타트, 파티션 스큐 튜닝 비용만 불어납니다.

### 3.1 Apache Arrow Zero-Copy와 DuckDB·Polars·DuckLake 생태계

* **Apache Arrow Zero-Copy**: DuckDB와 Polars가 모두 Arrow C Data Interface(`__arrow_c_stream__`)를 지원하므로, 메모리 복사 없이 포인터만 넘겨 두 엔진을 밀리초 단위로 연결합니다.
* **DuckDB (1.4-2.0 LTS) & DuckLake**: 벡터화 실행과 Out-of-Core(Disk Spill)로 RAM보다 큰 Parquet·Iceberg 파일을 처리합니다. 특히 2026년 정식 출시된 **DuckLake**는 데이터는 GCS/S3 Parquet에 두되, 카탈로그(스키마·스냅샷·파일 매핑)를 표준 SQL DB(PostgreSQL 등)에 저장해 Iceberg의 다단계 매니페스트 탐색과 Small Files 경합을 크게 단순화했습니다. 여기에 하이브리드 클라우드 **MotherDuck**과 Postgres 내장 분석 확장 **`pg_duckdb`**가 더해져 클라우드·운영 DB 연계까지 폭이 넓어졌습니다.
* **Polars (2.0 스트리밍 엔진)**: Rust 기반 멀티코어 실행과 Lazy 옵티마이저를 제공하며, **Morsel-Driven Parallelism** 스트리밍 엔진으로 RAM을 초과하는 데이터도 `.sink_parquet()`으로 바로 출력합니다.

![메타데이터 조회 경로 비교: Apache Iceberg vs DuckLake](/assets/image/posts/data-engineering/12-ducklake-vs-iceberg-metadata.svg)

| 비교 항목 | Pandas (2.x) | Polars (2.0 기준) | DuckDB (1.4-2.0 기준) | Apache Spark |
| :--- | :--- | :--- | :--- | :--- |
| **구현·실행 모델** | Python/C, Eager | Rust, Lazy + 스트리밍 | C++, 비용 기반 SQL + 벡터화 | Scala/JVM, 분산 DAG |
| **병렬 처리** | 단일 스레드 기본 | 멀티 코어 자동 병렬화 | 멀티 코어 자동 병렬화 | 다중 노드 분산 병렬화 |
| **Out-of-Core 처리** | 제한적 (OOM 빈번) | 지원 (스트리밍·`sink_*`) | 지원 (Disk Spill) | 지원 (디스크 셔플·분산) |
| **적합 워크로드** | 소규모 탐색(1 GB 미만) | 복잡한 Python ETL·피처 생성 | SQL 집계, 다중 조인, 레이크 조회 | 수 TB 이상 단일 잡, 페타바이트 ETL |

### 3.2 End-to-End 경량 스택 청사진과 실행 코드

![DuckDB·Polars·Apache Arrow 기반 End-to-End 경량 데이터 스택](/assets/image/posts/data-engineering/04-duckdb-polars-lean-stack.svg)

아래 코드는 `pip install polars duckdb` 환경에서 Polars Lazy 전처리와 DuckDB SQL 윈도우 집계를 Arrow Zero-Copy로 연결하는 패턴입니다(`gs://analytics-lake/...`는 예시 경로이며, 로컬 테스트 시 로컬 Parquet 경로로 교체해 실행합니다).

```python
import duckdb
import polars as pl

# 1단계: Polars LazyFrame 전처리 (Projection·Predicate Pushdown + 스트리밍)
cleaned_df = (
    pl.scan_parquet("gs://analytics-lake/raw/orders/*.parquet")
    .filter((pl.col("status") == "paid") & (pl.col("amount_usd") > 0))
    .with_columns(
        pl.col("order_date").str.to_date("%Y-%m-%d").alias("order_dt"),
        (pl.col("amount_usd") * 1.1).round(2).alias("gross_usd"),
    )
    .select(["order_id", "order_dt", "category", "gross_usd"])
    .collect(engine="streaming")
)

# 2단계: DuckDB에서 Polars DataFrame을 메모리 복사 없이 직접 SQL 집계
con = duckdb.connect()
mart_df = con.sql("""
    WITH daily AS (
        SELECT order_dt, category, COUNT(*) AS order_cnt, ROUND(SUM(gross_usd), 2) AS daily_revenue
        FROM cleaned_df
        GROUP BY order_dt, category
    )
    SELECT
        order_dt, category, order_cnt, daily_revenue,
        ROUND(SUM(daily_revenue) OVER (
            PARTITION BY category ORDER BY order_dt
            ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
        ), 2) AS cumulative_revenue
    FROM daily
    ORDER BY category, order_dt
""").pl()
con.close()
```

### 3.3 사이징 임계치와 스케일아웃 전환 가이드

경량 스택을 오브젝트 스토리지(Parquet/Iceberg) + `dbt` SQL + Dagster 구조로 잡아 두면, 아래 임계치를 넘을 때 `dbt` 어댑터만 교체해 병목 워크로드부터 점진적으로 분산 엔진으로 분리할 수 있습니다.

| 판단 지표 | 경량 스택 적합 구간 (DuckDB / Polars) | 하이브리드 구간 (MotherDuck / DuckLake) | 분산·전용 엔진 전환 구간 (Spark / Trino / ClickHouse / DW) |
| :--- | :--- | :--- | :--- |
| **단일 쿼리 활성 스캔량** | 100 GB 미만 | 100 - 500 GB (고용량 단일 노드) | 500 GB - 수 TB 이상 단일 셔플·조인 |
| **동시 읽기 QPS** | 1 - 10 QPS (배치·소수 분석가) | 10 - 50 QPS (사용자별 격리) | 50 - 1,000+ QPS (고객 대면 대시보드·API) |
| **동시 쓰기 패턴** | 단일 배치 라이터 | 다수 배치 라이터 (DuckLake) | 초당 수만 건 스트리밍 인서트·실시간 CDC |
| **병목별 전환 대상** | 유지 | MotherDuck / DuckLake 확장 | 대형 셔플 → Spark, 고동시성 BI → ClickHouse/Pinot, 전사 DW → BigQuery/Snowflake |

마지막 3편에서는 이 기술 계층들을 실제로 다루기 위한 2026년 기준 데이터 엔지니어 역량 로드맵과, 엔터프라이즈 AI 에이전트 및 실시간 분석 도메인의 엔드투엔드 참조 아키텍처를 정리합니다.

* **이전 글**: [1편: 데이터 엔지니어링의 진화 (온프레미스 EDW·하둡부터 AI 네이티브·온톨로지까지)](/data/2026/12/18/data-engineering-evolution-edw-to-ontology/)
* **다음 글**: [3편: 2026년 데이터 엔지니어 역량 로드맵과 도메인 참조 아키텍처 (AI 에이전트 & 실시간 분석)](/data/2026/12/18/data-engineering-roadmap-and-reference-architectures/)

---

## 참고 자료

* [Apache Iceberg Table Specification (v2/v3)](https://iceberg.apache.org/spec/)
* [Apache Polaris (Open Iceberg REST Catalog)](https://polaris.apache.org/)
* [Google Cloud BigLake (Lakehouse)](https://cloud.google.com/products/lakehouse)
* [Google Cloud Blog: How the Open Knowledge Format (OKF) can improve data sharing](https://cloud.google.com/blog/products/data-analytics/how-the-open-knowledge-format-can-improve-data-sharing)
* [Open Knowledge Format (OKF) Specification & GitHub](https://github.com/open-knowledge-format/open-knowledge-format)
* [dbt Labs & Fivetran: Agents Schema Specification (GitHub)](https://github.com/dbt-labs/agents_schema)
* [dbt Semantic Layer & MetricFlow (Apache 2.0)](https://github.com/dbt-labs/metricflow)
* [Palantir Foundry Ontology Overview](https://www.palantir.com/docs/foundry/ontology/overview/)
* [Neo4j: Relational to Graph Data Modeling](https://neo4j.com/docs/getting-started/data-modeling/relational-to-graph-modeling/)
* [MotherDuck Blog: Big Data is Dead (Jordan Tigani, 2023)](https://motherduck.com/blog/big-data-is-dead/)
* [DuckDB Official Documentation](https://duckdb.org/)
* [DuckLake: Open SQL-Catalog Lakehouse Format](https://ducklake.select/)
* [pg_duckdb: DuckDB-powered Postgres (GitHub)](https://github.com/duckdb/pg_duckdb)
* [Polars DataFrame Engine](https://pola.rs/)
