---
title: "현대 데이터 스택 핵심 계층 심화: Iceberg 오픈 카탈로그, 시맨틱 레이어 vs 온톨로지, DuckDB·Polars 경량 스택"
date: 2026-12-18 10:00:00 +0900
description: "대규모 멀티 엔진 환경의 Apache Iceberg + 오픈 카탈로그, 시맨틱 레이어·지식 그래프·운영 온톨로지 구현 메커니즘, 그리고 대다수 중소규모 워크로드를 겨냥한 DuckDB·Polars·Arrow 경량 스택을 코드·스키마 예시와 도입 보류 기준(YAGNI Gate)으로 정리했습니다."
categories: data
tags: [Iceberg, "REST Catalog", Polaris, "Semantic Layer", Ontology, GraphRAG, DuckDB, Polars, DuckLake]
---

실제 데이터 플랫폼을 설계할 때는 두 가지 상반된 압력 사이에서 균형을 잡아야 합니다. 한편으로는 멀티 엔진 공유와 AI 에이전트 거버넌스를 위한 엔터프라이즈 계층(Iceberg 오픈 카탈로그, 시맨틱·온톨로지)이 필요하고, 다른 한편으로는 대다수 중소규모 워크로드에서 분산 클러스터 비용을 걷어내는 단일 노드 경량 스택(DuckDB·Polars)이 유리합니다.

이번 글에서는 이 세 가지 핵심 계층의 내부 메커니즘, 실전 코드·스키마, 그리고 각 계층을 건너뛰어도 되는 판단 기준을 의도적으로 대조해 정리합니다.

1. 대규모 멀티 엔진 저장소와 Control Plane: **Apache Iceberg v2/v3 + 오픈 카탈로그(REST Catalog)**
2. 의미·관계·실행 계층: **시맨틱 레이어 vs 지식 그래프 vs 운영 온톨로지** (별도 그래프 DB 없이 시작하는 OKF·Agents Schema는 [보충 편](/data/2026/12/18/data-engineering-lightweight-context-okf-agents-schema/)에서 분리해 다룹니다)
3. 단일 노드 고성능 처리: **DuckDB·Polars·Apache Arrow 기반 경량 스택**

<!--more-->

> **시리즈 구성: 현대 데이터 엔지니어링 총정리**
> 1. **1편**: [데이터 엔지니어링의 진화: 온프레미스 EDW·하둡부터 AI 네이티브·온톨로지까지](/data/2026/12/18/data-engineering-evolution-edw-to-ontology/)
> 2. **2편 (현재 글)**: 현대 데이터 스택 핵심 계층 심화: Iceberg 오픈 카탈로그, 시맨틱 레이어 vs 온톨로지, DuckDB·Polars 경량 스택
> 3. **3편**: [2026년 데이터 엔지니어 역량 로드맵과 도메인 참조 아키텍처: AI 에이전트 & 실시간 분석](/data/2026/12/18/data-engineering-roadmap-and-reference-architectures/)
> 4. **보충 편**: [그래프 DB 없이 시작하는 AI 컨텍스트 표준(OKF · Agents Schema)과 온톨로지 vs 그래프 DB](/data/2026/12/18/data-engineering-lightweight-context-okf-agents-schema/)

---

## 1. Apache Iceberg와 오픈 카탈로그 아키텍처

오픈 테이블 포맷 경쟁은 Apache Iceberg를 중심으로 수렴하고 있으며, 플랫폼 간 차별화 지점은 파일 포맷에서 메타데이터 Control Plane인 **Iceberg REST Catalog** 계층으로 이동했습니다. 단일 스토리지에 저장된 물리 테이블을 BigQuery, Spark, Flink, Trino, DuckDB, Snowflake가 복사 없이 공유하려면 메타데이터 구조, 카탈로그 프로토콜, Credential Vending, 유지보수 파이프라인을 함께 설계해야 합니다.

### 1.1 Iceberg v2/v3 메타데이터 계층과 스캔 프루닝

Iceberg는 디렉터리 리스팅에 의존하던 Hive 구조와 달리 불변 스냅샷 트리로 테이블 상태를 추적합니다.

![Apache Iceberg v2/v3 메타데이터 계층 및 스캔 프루닝](/assets/image/posts/data-engineering/02-iceberg-metadata-architecture.svg)

* **Hidden Partitioning**: 쿼리 `WHERE` 절에 별도 파티션 컬럼을 명시하지 않아도 `days(event_ts)`, `bucket(16, user_id)` 같은 변환 함수를 자동 적용해 프루닝합니다. 파티션 스펙이 바뀌어도 기존 파일을 재작성하지 않는 Partition Evolution을 지원합니다.
* **스냅샷 격리와 WAP (Write-Audit-Publish)**: 모든 쓰기는 새 스냅샷을 생성해 Time Travel 조회와 롤백을 보장합니다. 메타데이터 브랜치(`audit_branch`)에 먼저 적재해 품질 검증을 통과한 뒤 `main`으로 Fast-Forward 병합하는 패턴을 구현할 수 있습니다.
* **Iceberg v3 핵심 확장 (2025-2026)**: v2 Merge-on-Read의 읽기 조인 병목을 줄이기 위해 Roaring Bitmap 기반 **Deletion Vectors**와 고유값 수(NDV) 통계를 Puffin 파일에 저장합니다. 이 외에도 Row Lineage(`_row_id`), 반정형 `variant` 타입, Default Values, 나노초 타임스탬프와 공간 데이터 타입이 추가되었습니다.

| 구분 | Copy-on-Write (CoW) | Merge-on-Read (MoR, v2) | Merge-on-Read (MoR, v3 DV) |
| :--- | :--- | :--- | :--- |
| **쓰기 방식** | 수정·삭제 행이 속한 데이터 파일 전체 재작성 | Positional/Equality Delete 파일 추가 | Roaring Bitmap Deletion Vectors를 Puffin에 기록 |
| **쓰기 증폭** | 높음 (1행 수정 시 256MB 전체 재작성 가능) | 낮음 (변경 행 위치·키만 Small Files 기록) | 매우 낮음 (데이터 파일당 단일 비트맵 유지) |
| **읽기 성능** | 빠름 (추가 병합 연산 없음) | 저하 가능 (삭제 파일과 Sort-Merge Join) | 빠름 (파일 로컬 비트맵 필터링) |
| **적합 워크로드** | 읽기 집중형 BI·대시보드, 일괄 배치 | 고빈도 CDC 스트리밍, 잦은 Upsert | Positional Delete 비중이 높은 저지연 갱신·분석 |

> **v3 전환 주의사항**: v3 Deletion Vectors는 Positional Delete를 대체하는 구조이며, Flink CDC가 기본 키 기준으로 기록하는 Equality Delete는 여전히 주기적 컴팩션이나 변환 경로가 필요합니다. 또한 `format-version = 3` 업그레이드는 단방향이므로 테이블을 공유하는 모든 엔진의 v3 리더 지원 여부를 먼저 확인해야 합니다.

### 1.2 주요 Iceberg REST Catalog 구현체 비교

OpenAPI 기반 표준 프로토콜(`rest-catalog-open-api.yaml`) 덕분에 엔진과 메타데이터 저장소가 분리되었습니다. 하나의 물리 테이블에는 쓰기 커밋을 조정하는 카탈로그(Authoritative Write Catalog)를 1개만 지정해야 메타데이터 분기를 막을 수 있습니다.

| 구현체 | 운영 모델 | 핵심 강점 | 거버넌스·인증 방식 | 선택 기준 |
| :--- | :--- | :--- | :--- | :--- |
| **Apache Polaris** | 오픈소스 (Apache TLP) | 벤더 중립, 멀티 클라우드, REST 레퍼런스 구현 | OAuth2, 세분화 RBAC, Credential Vending | 자체 Kubernetes 기반 멀티 엔진 통합 제어 |
| **Google Cloud BigLake** | 클라우드 DW 네이티브 | BigQuery와 Spark·Trino 등 외부 엔진 간 무복제 공유 | WIF(OIDC), Dataplex 연동, Credential Vending | BigQuery·Google Cloud 중심 연합 구성 |
| **Snowflake Horizon / Open Catalog** | 클라우드 DW 네이티브 + 관리형 Polaris | Snowflake와 외부 엔진 간 양방향 공유 및 서버 측 정책 강제 | OAuth2, Horizon FGAC(세분화 접근 제어)·Scan Plan API, Credential Vending | Snowflake 중심 거버넌스 또는 관리형 Polaris 도입 |
| **Databricks Unity Catalog** | 관리형 SaaS + 오픈 코어 | Delta·Iceberg 통합 거버넌스, UniForm 및 Managed REST | Unity 권한 모델, OAuth/PAT, Credential Vending | Databricks 중심 거버넌스 확장 |
| **AWS Glue / S3 Tables** | AWS 완전 관리형 서버리스 | IAM·Lake Formation 네이티브 통합, 자동 컴팩션·만료 | SigV4, Lake Formation FGAC, Credential Vending | AWS 단일 클라우드 및 무운영 유지보수 우선 |
| **Project Nessie** | 오픈소스 | 카탈로그 전체 단위 Git형 브랜치·태그·머지(Nessie 확장) | OAuth2/OIDC, 자체 권한 모델 + REST | 멀티 테이블 원자적 CI/CD·격리 검증 |
| **Lakekeeper** | 오픈소스 (Rust 기반) | 낮은 메모리 점유율, 빠른 응답 속도, 경량 임베딩 | OAuth2/OIDC, OpenFGA 세분화 권한 | 경량 자체 호스팅·고속 메타데이터 처리 |

### 1.3 Credential Vending 보안과 테이블 유지보수

컴퓨팅 워커에 GCS/S3 버킷 전체의 장기 IAM 키를 부여하면 거버넌스를 우회할 수 있습니다. **Credential Vending**은 엔진이 카탈로그에 인증(`X-Iceberg-Access-Delegation: vended-credentials`)하면 카탈로그가 해당 테이블 프리픽스에만 유효한 단기 STS 토큰(15-60분)을 발급하는 방식입니다.

다만 파일 단위 자격 증명에는 두 가지 보안 경계가 존재합니다. 첫째, 엔진이 Parquet 파일을 직접 읽는 순간 행 수준 보안(RLS)과 컬럼 마스킹을 파일 권한만으로 강제할 수 없습니다. 메타데이터 프루닝용 Scan Plan API(`/plan`)만으로는 부족하므로, 관리형 엔진의 서버 측 FGAC 뷰·데이터 프록시 경유, 마스킹 완료 Gold 물리 테이블 분리(권한 조합이 많아지면 복제 폭발 주의), 또는 Parquet 컬럼 암호화(엔진 호환성 제약 및 RLS 미지원)로 보완해야 합니다. 둘째, 프리픽스 토큰은 만료 전 과거 스냅샷(Deletion Vector 적용 전 삭제 행 포함)이나 미승인 WAP 브랜치 파일까지 접근할 수 있으므로, 규제 파기(GDPR 등) 시 즉각적인 스냅샷 만료·프리픽스 격리가 필요하며 60분 초과 장기 잡은 토큰 갱신을 지원해야 합니다.

![Credential Vending 4단계 인증 시퀀스 및 RLS 보안 경계](/assets/image/posts/data-engineering/09-iceberg-credential-vending-rls.svg)

운영 단계에서는 Small Files 누적과 OCC(Optimistic Concurrency Control) 커밋 충돌을 줄이기 위해 **Apache Spark SQL**(카탈로그 별칭 `polaris`, 별도 유지보수 IAM 역할)에서 **컴팩션 → 매니페스트 병합 → 스냅샷 만료 → 저빈도 고아 파일 정리** 순으로 자동화합니다. 특히 실시간 스트리밍이 기록 중인 활성 파티션을 제외하고 닫힌 과거 파티션만 컴팩션해야 동시 쓰기와의 OCC 충돌을 피할 수 있으며, `where` 조건의 날짜는 Spark 프로시저 파서 안정성을 위해 오케스트레이터에서 리터럴 문자열로 치환해 전달합니다.

```sql
-- 실행 환경: Apache Spark SQL (Polaris REST Catalog 별칭 = polaris)
-- 날짜 리터럴은 Airflow/Dagster가 실행 시점에 치환해 전달

-- 1단계: 닫힌 과거 파티션 대상 256MB 목표 Bin-pack 컴팩션
-- MoR 테이블은 delete-file-threshold 및 필요 시 rewrite_position_delete_files 병행
CALL polaris.system.rewrite_data_files(
  table => 'analytics.orders',
  strategy => 'binpack',
  options => map(
    'target-file-size-bytes', '268435456',
    'min-input-files', '5',
    'delete-file-threshold', '5',
    'partial-progress.enabled', 'true'
  ),
  where => "order_date = DATE '2026-12-17'"
);

-- 2단계: 매니페스트 파일 병합
CALL polaris.system.rewrite_manifests('analytics.orders');

-- 3단계: 7일 이전 스냅샷 만료 (최근 10개 유지; WAP 브랜치 사용 시 max_ref_age_ms 만료 정책 병행)
CALL polaris.system.expire_snapshots(
  table => 'analytics.orders',
  older_than => TIMESTAMP '2026-12-11 00:00:00.000',
  retain_last => 10
);

-- 4단계: 주간 등 저빈도 별도 잡으로 3일 이상 경과한 Orphan Files 정리
-- 운영 환경에서는 반드시 dry_run => true로 대상 확인 후 false 전환
CALL polaris.system.remove_orphan_files(
  table => 'analytics.orders',
  older_than => TIMESTAMP '2026-12-15 00:00:00.000',
  dry_run => true
);
```

> **이 계층을 건너뛰어도 되는 경우**: BigQuery나 Snowflake 같은 단일 클라우드 DW 안에서 분석·BI가 완결되고 Spark·Trino·Flink 등 외부 엔진과의 무복제 공유 요구가 없다면, 독립 REST Catalog와 상시 컴팩션 파이프라인은 운영 세금만 늘리므로 도입을 보류하는 편이 유리합니다.

---

## 2. 시맨틱 레이어 vs 지식 그래프 vs 운영 온톨로지

메달리온 레이크하우스(Bronze/Silver/Gold)만으로 BI 지표 일관성과 AI 에이전트 실행 정확도를 동시에 확보하기는 어렵습니다. Gold 테이블이 정제되어 있더라도 도구마다 조인 경로와 집계 기준이 달라지면 지표 불일치가 생기고, 비정형 문서에 흩어진 인과 관계와 운영 시스템 Write-Back는 SQL 테이블만으로 해결되지 않습니다.

![메달리온 레이크하우스 위 의미·관계·운영 온톨로지 3계층](/assets/image/posts/data-engineering/03-semantic-kg-ontology-layers.svg)

> **시나리오 전제**: 아래 도식과 스키마 예시는 글로벌 제조 기업의 공급망 차질 대응 시나리오를 기준으로 설명합니다. 2차 협력사(`SUP-0042`)의 납품이 지연될 때 영향받는 완제품 SKU·미납 주문·고객 계약서 위약금 조항을 추적하고, 5만 달러를 초과하는 대체 재고 재배치 요청은 플래너 승인(HITL) 후 SAP ERP에 반영하는 흐름입니다.

### 2.1 세 계층의 구현 메커니즘

1. **시맨틱 레이어**: LLM의 역할을 "자연어 의도를 지표·차원 요청으로 해석하는 단계"로 제한하고, 실제 SQL 생성은 규칙 기반 컴파일러에 위임합니다. dbt MetricFlow(Apache 2.0), Cube, LookML, Snowflake Semantic Views, Databricks Unity Catalog Metric Views가 대표적이며, 플랫폼 간 지표 정의를 교환하는 개방형 표준 **Open Semantic Interchange**(OSI, ASF 인큐베이터 기증 과정에서 **Apache Ossie** incubating으로 개명)로 수렴하고 있습니다.
2. **지식 그래프와 GraphRAG**: 정형 엔티티(공급사·부품·주문)와 비정형 문서(계약서 위약금 조항, 장애 티켓)를 하나의 그래프 구조로 통합합니다. 규제 산업의 형식 논리 추론에는 **RDF/OWL**, 저지연 멀티홉 탐색과 Text-to-Cypher 에이전트에는 **LPG**(Labeled Property Graph: Neo4j, Amazon Neptune)가 널리 쓰입니다. 구축 시 핵심 관문은 중복 노드를 막는 3단계 **Entity Resolution**(결정론적 키 매칭 → 임베딩 유사도 후보 생성 → WCC 약연결 요소 클러스터링 병합)입니다. 다만 유사도 기반 WCC 병합은 단일 오탐 엣지로 무관한 공급사들이 연쇄 병합되는 오염 위험이 있으므로 보수적 임계치와 사람 검수가 필요하며, LLM 기반 엔티티 추출·재색인 비용도 선제 산정해야 합니다.
3. **운영 온톨로지**: 온톨로지는 도메인의 개체·관계·규칙·행동을 정의하는 논리적 설계도이고, 그래프 DB는 이를 저장·탐색하는 물리 엔진입니다. Palantir Foundry/AIP Ontology가 제시한 **Semantic 계층**(Object·Property·Link·Interface) + **Kinetic 계층**(Action Type·Function·Write-Back·동적 보안) 구조가 대표적이며, Microsoft Fabric IQ(Ontology Preview) 등 레이크하우스 플랫폼으로 확산 중입니다. AI 에이전트가 임의 SQL이나 비정형 API 대신 사전 검증된 Action Type만 호출하고, 임계치 초과 건은 담당자 승인 큐(HITL)로 라우팅하도록 통제합니다.

> **별도 그래프 DB 없이 가볍게 시작하는 대안**: 온톨로지와 그래프 DB의 세부 차이, 그리고 전용 서버 없이 Git Markdown으로 지식을 관리하는 Google Cloud **OKF**(Open Knowledge Format) 및 DW 내부 SQL 테이블 기반 dbt·Fivetran **Agents Schema**(`AGENTS.*`) 비교는 [보충 편](/data/2026/12/18/data-engineering-lightweight-context-okf-agents-schema/)으로 분리해 정리했습니다.

![Entity Resolution 전후 대조 및 멀티홉 GraphRAG 탐색](/assets/image/posts/data-engineering/11-graphrag-entity-resolution-multihop.svg)

#### MetricFlow 시맨틱 모델 선언 예시 (dbt v1.12+ 인라인 스펙)

dbt v1.12+ 및 Fusion 엔진에서는 구형 `measures:` 계층이 폐기되고 모델 YAML 안에 `semantic_model:`·`columns:`·`metrics:`를 인라인으로 선언합니다. 할인 미적용 주문의 `discount_usd`가 `NULL`일 때 매출이 누락되지 않도록 `COALESCE`를 적용하고, 완료 상태 조건은 `filter:`로 분리해 프레디킷 푸시다운을 유지합니다.

```yaml
version: 2

models:
  - name: fct_orders
    description: "주문 단위 팩트 테이블"
    semantic_model:
      enabled: true
      name: orders
    agg_time_dimension: ordered_at
    columns:
      - name: order_id
        entity:
          type: primary
          name: order
      - name: customer_id
        entity:
          type: foreign
          name: customer
      - name: ordered_at
        granularity: day
        dimension:
          type: time
      - name: sales_region
        dimension:
          type: categorical
      - name: order_status
        dimension:
          type: categorical
    metrics:
      - name: net_revenue
        description: "취소·할인을 제외한 확정 순매출 (USD)"
        type: simple
        label: Net Revenue
        agg: sum
        expr: "COALESCE(order_amount_usd, 0) - COALESCE(discount_usd, 0)"
        filter: "{{ Dimension('order__order_status') }} = 'COMPLETED'"
```

#### 운영 온톨로지 Action Type 개념 스키마 예시 (재고 재배치 Write-Back)

![운영 온톨로지 Semantic + Kinetic Closed-Loop 실행 흐름](/assets/image/posts/data-engineering/10-ontology-semantic-kinetic-loop.svg)

아래 JSON은 특정 플랫폼 문법이 아닌 **개념적 의사 스키마**입니다. 공용 봇 계정에 직접 쓰기 권한을 주지 않고 호출자 OAuth 신원을 위임(`delegated_user_oauth_only`)하며, Ontology 선반영으로 인한 이중 쓰기 불일치를 피하기 위해 영속화된 Outbox 명령 ID(`${persisted_command_id}`)로 ERP 정본에 Write-Through 실행한 뒤 확정 결과를 온톨로지에 동기화합니다.

```json
{
  "apiName": "ReallocateInventory",
  "parameters": {
    "source_lot": "InventoryLot",
    "target_order": "CustomerOrder",
    "allocate_qty": "integer",
    "expected_lot_version": "integer"
  },
  "securityPolicy": {
    "allowedCallerRoles": ["supply_chain_planner"],
    "agentExecutionMode": "delegated_user_oauth_only",
    "objectScopeRule": "caller.authorized_warehouses.contains(source_lot.warehouse_id)",
    "humanApprovalRequiredWhen": "source_lot.unit_cost_usd == null || allocate_qty * source_lot.unit_cost_usd > 50000"
  },
  "validationRules": [
    "allocate_qty > 0",
    "allocate_qty <= source_lot.available_qty",
    "source_lot.sku_code == target_order.sku_code"
  ],
  "writeBackPolicy": {
    "mode": "write_through_outbox",
    "connector": "sap_s4hana_mm_api",
    "endpoint": "POST /api/v1/inventory/reservations",
    "idempotencyKey": "${persisted_command_id}"
  }
}
```

프로덕션에서는 단건 임계치 분할 우회(Smurfing)를 막기 위한 24시간 누적 금액·호출 빈도 제한, 단가 누락 시 Fail-Closed 승인 전환, 그리고 HITL 승인 대기 중 재고 변동에 대비한 실행 직전 낙관적 락(`expected_lot_version`) 재검증이 필수입니다.

### 2.2 엔터프라이즈 조합 사례와 단계별 도입 기준

* **글로벌 제조·공급망 차질 대응**: 시맨틱 레이어로 `OTIF`와 `revenue_at_risk_usd` 수치를 통일하고, Neo4j GraphRAG로 `Supplier(SUP-0042) → Component(핵심 부품) → SKU(완제품·BOM) → CustomerOrder(미납 주문) → Contract(고객 계약서) → Clause(지연 위약금 조항)` 경로를 멀티홉 추적한 뒤, 운영 온톨로지 `ReallocateInventory` 액션으로 5만 달러 초과 건은 플래너 승인 후 SAP ERP에 반영합니다.
* **금융 Customer 360 및 AML 에이전트**: Snowflake Semantic Views로 순이자마진(NIM)·연체율 수치를 고정하고, 지식 그래프로 실소유주·동일 기기 접속 관계를 탐지한 뒤, 온톨로지 `FlagComplianceCase`·`AdjustCreditLimit` 액션으로 심사역 2차 승인을 거쳐 코어 뱅킹에 반영합니다.

| 판단 기준 | 시맨틱 레이어에서 종료 | 지식 그래프 / GraphRAG 추가 | 운영 온톨로지 구축 |
| :--- | :--- | :--- | :--- |
| **주요 질의 패턴** | KPI 집계, 기간 비교, 차원별 드릴다운 | 3홉 이상 관계 추적, 비정형 문서 결합 | 분석 직후 상태 변경, 승인, 운영 반영 |
| **Write-Back 요구** | 없음 (읽기 전용) | 없음 또는 파이프라인 배치 갱신 | 필수 (ERP·CRM·MES 트랜잭션 및 감사) |
| **AI 에이전트 역할** | 지표 조회, 리포트 요약 (Text-to-SQL) | 원인 분석, 영향도 조사, 복합 질의응답 | 도구 호출 기반 업무 실행·오케스트레이션 |
| **주의할 실패 패턴** | Metric Drift (BI·dbt·프롬프트 중복 정의) | Entity Resolution 누락·WCC 연쇄 오염 | Modeling Bloat, 이중 쓰기 불일치, Confused Deputy(대리인 혼동) |

> **이 계층을 건너뛰어도 되는 경우**: 핵심 지표가 20개 이하이고 읽기 전용 질의·리포트 요약이 전부라면 별도 그래프 DB나 운영 온톨로지 대신 [보충 편](/data/2026/12/18/data-engineering-lightweight-context-okf-agents-schema/)의 `OKF`·`Agents Schema` 또는 DW 내장 시맨틱 뷰에서 멈추는 편이 현실적입니다.

---

## 3. DuckDB·Polars·Apache Arrow 기반 경량 데이터 스택

Jordan Tigani가 2023년 "Big Data is Dead"에서 분석한 BigQuery 텔레메트리에 따르면, 핵심 고객의 중앙값 데이터 크기는 100 GB 미만이고 연 1,000달러 이상 지출 고객 쿼리의 90%가 100 MB 미만(대다수 워크로드 10 GB 미만)만 스캔했습니다. 이어 2024년 AWS Redset 기반 후속 분석("Redshift Files: The Hunt for Big Data")에서도 10 TB를 넘는 대형 테이블 대상 쿼리의 90%가 전체의 8% 미만만 스캔하고, 10 TB 초과 스캔 비중은 0.03%에 불과함을 확인했습니다.

반면 최신 단일 노드는 수십-192 vCPU, 수백 GB-수 TB RAM, 초당 수 GB NVMe 대역폭을 제공합니다. 단일 노드로 충분한 워크로드에 분산 클러스터를 쓰면 네트워크 셔플, JVM 콜드 스타트, 파티션 스큐 튜닝 비용만 불어납니다.

### 3.1 Apache Arrow Zero-Copy와 DuckDB·Polars·DuckLake 생태계

* **Apache Arrow Zero-Copy**: DuckDB와 Polars가 모두 Arrow C Data Interface(`__arrow_c_stream__`)를 지원하므로, 메모리 복사 없이 포인터만 넘겨 두 엔진을 밀리초 단위로 연결합니다.
* **DuckDB (2.0 LTS) & DuckLake**: 벡터화 실행과 Out-of-Core(Disk Spill)로 RAM보다 큰 Parquet·Iceberg 파일을 처리합니다(1.4 LTS는 2026년 11월 지원 종료, 2.0 LTS가 현행 기준). 2026년 1.0이 정식 출시된 **DuckLake**는 데이터는 GCS/S3 Parquet에 두되 카탈로그(스키마·스냅샷·파일 매핑)를 표준 SQL DB(PostgreSQL 등)에 저장해 Iceberg의 다단계 매니페스트 탐색과 Small Files 경합을 단순화합니다. 다만 별도 카탈로그 서버가 없는 대신 Iceberg 수준의 멀티 엔진 쓰기 호환성과 Credential Vending을 포기하게 되며, 메타데이터 부하가 집중되는 PostgreSQL의 고가용성·Vacuum 관리를 직접 챙겨야 합니다. 하이브리드 클라우드 **MotherDuck**과 Postgres 내장 분석 확장 **`pg_duckdb`**가 클라우드·운영 DB 연계를 보완합니다.
* **Polars (2.0 스트리밍 엔진)**: Rust 기반 멀티코어 실행과 Lazy 옵티마이저를 제공하며, Polars 2.0부터는 Morsel-Driven Parallelism 스트리밍 엔진이 `.collect()` 기본값으로 동작하고, 결과 자체가 RAM을 초과할 때는 `.sink_parquet()`으로 디스크에 바로 출력합니다.

![메타데이터 조회 경로 비교: Apache Iceberg vs DuckLake](/assets/image/posts/data-engineering/12-ducklake-vs-iceberg-metadata.svg)

| 비교 항목 | Pandas (2.x) | Polars (2.0 기준) | DuckDB (2.0 LTS 기준) | Apache Spark |
| :--- | :--- | :--- | :--- | :--- |
| **구현·실행 모델** | Python/C, Eager | Rust, Lazy + 기본 스트리밍 | C++, 비용 기반 SQL + 벡터화 | Scala/JVM, 분산 DAG |
| **병렬 처리** | 단일 스레드 기본 | 멀티 코어 자동 병렬화 | 멀티 코어 자동 병렬화 | 다중 노드 분산 병렬화 |
| **Out-of-Core 처리** | 제한적 (OOM 빈번) | 지원 (스트리밍·`sink_*`) | 지원 (Disk Spill) | 지원 (디스크 셔플·분산) |
| **적합 워크로드** | 소규모 탐색(1 GB 미만) | 복잡한 Python ETL·피처 생성 | SQL 집계, 다중 조인, 레이크 조회 | 수 TB 이상 단일 잡, 페타바이트 ETL |

### 3.2 경량 스택 청사진과 Polars·DuckDB Arrow Zero-Copy 연동 예시

![DuckDB·Polars·Apache Arrow 기반 End-to-End 경량 데이터 스택](/assets/image/posts/data-engineering/04-duckdb-polars-lean-stack.svg)

위 청사진에서는 `dlt`(Python 경량 수집)로 원천 데이터를 GCS/S3/R2 Parquet에 적재하고, Polars와 `dbt-duckdb`로 변환한 뒤 Dagster로 자산 리니지를 제어하며 MotherDuck·Evidence·Superset·FastAPI로 서빙합니다.

아래 코드는 `pip install polars duckdb` 환경에서 필터·투영 후 메모리에 수용 가능한 중간 결과를 Arrow Zero-Copy로 DuckDB에 넘겨 SQL 윈도우 집계를 수행하는 예시입니다(`gs://...` 접근 시 Google Cloud 인증 설정이 필요하며, 필터 후 중간 결과까지 RAM을 초과한다면 `.collect()` 대신 `.sink_parquet()`으로 출력한 뒤 DuckDB가 파일을 직접 스캔하도록 구성합니다). Cloud Run Jobs의 `/tmp`는 인메모리 `tmpfs`이므로 대용량 Disk Spill이 필요하면 NVMe 로컬 디스크가 연결된 워커 경로를 `temp_directory`로 지정해야 합니다.

```python
import duckdb
import polars as pl

cleaned_df = (
    pl.scan_parquet("gs://analytics-lake/raw/orders/*.parquet")
    .filter((pl.col("status") == "paid") & (pl.col("amount_usd") > 0))
    .with_columns(
        pl.col("order_date").str.to_date("%Y-%m-%d").alias("order_dt"),
        (pl.col("amount_usd") * 1.1).round(2).alias("gross_usd"),
    )
    .select(["order_dt", "category", "gross_usd"])
    .collect()
)

with duckdb.connect() as con:
    con.execute("SET temp_directory = '/var/tmp/duckdb_spill'")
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
```

### 3.3 사이징 임계치와 스케일아웃 전환 가이드

경량 스택을 오브젝트 스토리지(Parquet/Iceberg) + ANSI SQL 중심 `dbt` 모델 + Dagster 구조로 잡아 두면, 아래 임계치를 넘을 때 비즈니스 SQL 로직을 재사용하며 병목 워크로드부터 분산 엔진으로 분리할 수 있습니다. 다만 DuckDB 고유 SQL 방언, 엔진별 물리 모델(파티션·정렬 키), Polars Python 전처리 계층은 단순 어댑터 교체만으로 이식되지 않으므로 별도 전환 설계가 필요합니다. 또한 Parquet 100-500 GB(압축)는 메모리 해제 시 4-8배(400 GB-3 TB 이상)로 팽창할 수 있어 노드 메모리와 네트워크 대역폭을 함께 계산해야 합니다.

| 판단 지표 | 경량 스택 적합 구간 (DuckDB / Polars) | 하이브리드·단일 노드 확장 구간 (MotherDuck / DuckLake) | 분산·전용 엔진 전환 구간 (Spark / Trino / ClickHouse / DW) |
| :--- | :--- | :--- | :--- |
| **단일 쿼리 활성 스캔량 (압축 기준)** | 100 GB 미만 | 100 - 500 GB (비압축 4-8배 RAM 고려) | 500 GB - 수 TB 이상 단일 셔플·조인 |
| **동시 읽기 QPS** | 1 - 10 QPS (배치·소수 분석가) | 10 - 50 QPS (MotherDuck 사용자별 격리) | 50 - 1,000+ QPS (고객 대면 대시보드·API) |
| **동시 쓰기 패턴** | 단일 배치 라이터 (SQLite 포함) | 다수 배치 라이터 (PostgreSQL/MySQL 기반 DuckLake) | 초당 수만 건 스트리밍 인서트·실시간 CDC |
| **병목별 전환 대상** | 유지 | MotherDuck / DuckLake 확장 | 대형 셔플 → Spark, 고동시성 BI → ClickHouse/Pinot, 전사 DW → BigQuery/Snowflake |

> **이 계층을 건너뛰어도 되는 경우**: 이미 조직 전체가 BigQuery나 Snowflake 단일 관리형 DW에서 수십 명의 분석가·BI 도구와 거버넌스(IAM·감사 로그·RLS)를 통합 운영 중이라면, 로컬 탐색·CI 테스트 외 프로덕션 파이프라인을 굳이 DuckDB 단일 노드로 쪼갤 필요는 없습니다.

마지막 3편에서는 이 기술 계층들을 다루기 위한 2026년 데이터 엔지니어 역량 트랙과, 소규모 팀 기본형(`Phase 0`)에서 엔터프라이즈 AI 에이전트·실시간 분석 참조 아키텍처로 확장하는 단계적 설계를 정리합니다.

* **이전 글**: [1편: 데이터 엔지니어링의 진화 (온프레미스 EDW·하둡부터 AI 네이티브·온톨로지까지)](/data/2026/12/18/data-engineering-evolution-edw-to-ontology/)
* **다음 글**: [3편: 2026년 데이터 엔지니어 역량 로드맵과 도메인 참조 아키텍처 (AI 에이전트 & 실시간 분석)](/data/2026/12/18/data-engineering-roadmap-and-reference-architectures/)
* **보충 글**: [그래프 DB 없이 시작하는 AI 컨텍스트 표준(OKF · Agents Schema)과 온톨로지 vs 그래프 DB](/data/2026/12/18/data-engineering-lightweight-context-okf-agents-schema/)

---

## 참고 자료

* [Apache Iceberg Table Specification (v2/v3)](https://iceberg.apache.org/spec/)
* [Apache Polaris (Open Iceberg REST Catalog)](https://polaris.apache.org/)
* [Google Cloud BigLake (Lakehouse)](https://cloud.google.com/products/lakehouse)
* [dbt Semantic Layer & MetricFlow (Apache 2.0)](https://github.com/dbt-labs/metricflow)
* [dbt Official Docs: Semantic Models](https://docs.getdbt.com/docs/build/semantic-models)
* [Palantir Foundry Ontology Overview](https://www.palantir.com/docs/foundry/ontology/overview/)
* [Neo4j: Relational to Graph Data Modeling](https://neo4j.com/docs/getting-started/data-modeling/relational-to-graph-modeling/)
* [MotherDuck Blog: Big Data is Dead (Jordan Tigani, 2023)](https://motherduck.com/blog/big-data-is-dead/)
* [MotherDuck Blog: Redshift Files - The Hunt for Big Data (Jordan Tigani, 2024)](https://motherduck.com/blog/redshift-files-hunt-for-big-data/)
* [DuckDB Official Documentation](https://duckdb.org/)
* [DuckLake: Open SQL-Catalog Lakehouse Format](https://ducklake.select/)
* [pg_duckdb: DuckDB-powered Postgres (GitHub)](https://github.com/duckdb/pg_duckdb)
* [Polars DataFrame Engine](https://pola.rs/)
