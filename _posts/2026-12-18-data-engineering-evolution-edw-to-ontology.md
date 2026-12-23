---
title: "데이터 엔지니어링의 진화: 온프레미스 EDW·하둡부터 AI 네이티브·온톨로지까지"
date: 2026-12-18 09:00:00 +0900
description: "1980년대 온프레미스 EDW와 하둡 에코시스템에서 시작해 클라우드 MDS, 오픈 테이블 포맷(Iceberg), 단일 노드 고성능 엔진(DuckDB·Polars), 2026년 AI 네이티브·온톨로지 시대까지 데이터 엔지니어링의 6세대 흐름과 조직 규모별 선택 기준을 정리했습니다."
categories: data
tags: ["Data Engineering", Lakehouse, Iceberg, Ontology, "Semantic Layer", DuckDB, "AI Agent", Architecture]
---

데이터 엔지니어링 생태계는 몇 년마다 주류 도구와 아키텍처 이름이 바뀌어 왔습니다. 과거 온프레미스 RDBMS와 하둡 클러스터를 관리하던 시절에서 클라우드 데이터 웨어하우스, 데이터 레이크하우스, 오픈 테이블 포맷을 거쳐 2026년 현재는 AI 에이전트와 온톨로지가 주요 화두로 떠올랐습니다.

도구 단위로만 쫓아가면 전체 맥락과 도입 경계를 놓치기 쉽습니다. 과거부터 현재까지의 흐름을 6개 세대로 나누어 아키텍처, 데이터 모델링, 기술 스택, 그리고 조직 규모별로 어디서 멈추어야 하는지까지 함께 정리했습니다.

<!--more-->

> **시리즈 구성: 현대 데이터 엔지니어링 총정리**
> 1. **1편 (현재 글)**: 데이터 엔지니어링의 진화: 온프레미스 EDW·하둡부터 AI 네이티브·온톨로지까지
> 2. **2편**: [현대 데이터 스택 핵심 계층 심화: Iceberg 오픈 카탈로그, 시맨틱 레이어 vs 온톨로지, DuckDB·Polars 경량 스택](/data/2026/12/18/data-engineering-deep-dive-iceberg-ontology-duckdb/)
> 3. **3편**: [2026년 데이터 엔지니어 역량 로드맵과 도메인 참조 아키텍처: AI 에이전트 & 실시간 분석](/data/2026/12/18/data-engineering-roadmap-and-reference-architectures/)
> 4. **보충 편**: [그래프 DB 없이 시작하는 AI 컨텍스트 표준(OKF · Agents Schema)과 온톨로지 vs 그래프 DB](/data/2026/12/18/data-engineering-lightweight-context-okf-agents-schema/)

---

## 1. 큰 흐름과 놓치기 쉬운 병렬 갈래

데이터 엔지니어링의 역사를 요약할 때 `온프레미스 EDW·하둡` → `클라우드 레이크하우스·Airflow·Spark` → `오픈 테이블 포맷(Iceberg·Delta·Hudi)` → `온톨로지`라는 직선 흐름으로 이해하는 경우가 많습니다.

이 큰 축은 기술 발전 방향을 잘 보여 주지만, 뒤에서 다루는 6개 세대와 1:1로 대응하는 단순 계단은 아닙니다. 3세대부터 6세대 전반을 가로지르며 동시에 전개된 여섯 가지 병렬 갈래를 함께 연결해야 실무 생태계가 입체적으로 보입니다.

* **클라우드 DW와 모던 데이터 스택(MDS)**: 스토리지와 컴퓨팅이 분리되면서 ETL에서 ELT로 중심이 옮겨갔고, `dbt` 기반의 애널리틱스 엔지니어링이 분석 민주화를 이끌었습니다.
* **오픈 카탈로그의 Control Plane화**: Iceberg·Delta 같은 테이블 포맷 경쟁 이후, 여러 엔진이 동일 데이터를 복사 없이 공유하도록 권한과 메타데이터를 중재하는 오픈 카탈로그(Iceberg REST Catalog, Apache Polaris, Unity Catalog)가 핵심 계층으로 떠올랐습니다.
* **단일 노드 고성능 엔진의 복귀**: 분산 클러스터(Hadoop·Spark)의 운영 부담에 대한 반작용으로, Apache Arrow 기반의 DuckDB·Polars·DataFusion·ClickHouse가 중규모 이하 워크로드와 로컬 개발 흐름을 재편했습니다.
* **실시간 스트리밍과 운영-분석 통합**: 대다수 경영 리포팅과 BI는 여전히 증분 배치로 충분하지만, 이상 탐지·실시간 대응이 필요한 도메인에서는 CDC(Change Data Capture, Debezium)와 Apache Flink 기반 스트리밍이 표준 선택지로 자리 잡았고, Zero-ETL·HTAP·Lakebase/Unistore가 OLTP와 OLAP의 경계를 줄이고 있습니다.
* **신뢰·거버넌스 인프라의 코드화**: 데이터 메시 조직 모델이 실용화되면서 Data Contract, OpenLineage 기반 관측성, 자산 중심 오케스트레이션(Dagster)이 필수 인프라로 결합했습니다.
* **멀티모달 포맷과 컨텍스트 3층 구조**: AI 에이전트가 주요 데이터 소비자가 되면서 비정형·벡터용 포맷(Lance 등)이 등장했고, 온톨로지는 시맨틱 레이어·지식 그래프와 역할을 나누며 운영 실행 계층으로 구체화되었습니다.

![데이터 엔지니어링 6세대 진화 흐름](/assets/image/posts/data-engineering/01-evolution-6-eras.svg)

---

## 2. 시대별 아키텍처와 데이터 흐름의 변천

### 2.1 1세대: 온프레미스 EDW·RDBMS 시대 (1980-2000년대)

기업 내부의 ERP·CRM 등 정형 트랜잭션 데이터를 모아 경영진 리포팅과 정형 BI를 지원하던 시기였습니다.

* **데이터 흐름**: `Source(RDBMS/ERP) → ETL → ODS/Staging → Enterprise Data Warehouse(EDW) → Data Mart → BI`
* **핵심 기술**: Oracle, IBM DB2, Teradata, MS SQL Server, Informatica, IBM DataStage, SSIS
* **데이터 모델링**: 전사 통합 정규화(3NF)를 중시하는 **Inmon**(Top-Down, Corporate Information Factory) 방식과, 비즈니스 부서별 빠른 분석을 위해 팩트·차원 테이블(Star Schema)을 구성하는 **Kimball**(Bottom-Up, 차원 모델링) 방식이 양대 축을 이루었습니다.
* **구조적 한계**: 하드웨어 수직 확장(Scale-up) 비용이 높고 스키마가 경직되어 있으며, 로그·텍스트·이미지 같은 반정형·비정형 데이터를 수용하기 어려웠습니다.

### 2.2 2세대: 빅데이터·하둡 에코시스템과 NoSQL 시대 (2000년대 후반-2010년대 중반)

웹·모바일 트래픽과 로그 데이터가 폭증하면서 범용 서버를 수평 확장(Scale-out)해 대규모 데이터를 저장·처리하는 구조가 등장했습니다.

* **데이터 흐름**: `로그·NoSQL·RDBMS → 수집(Sqoop/Flume/Kafka) → HDFS(데이터 레이크, Schema-on-Read) → 분산 처리(MapReduce/Hive/Pig) → 서빙(HBase/RDBMS)`
* **핵심 기술**: Apache Hadoop(HDFS, YARN, MapReduce), Hive, Pig, HBase, Oozie, ZooKeeper, MongoDB, Cassandra, Redis, 초기 Apache Kafka·Storm
* **아키텍처 패턴**: 배치 계층과 실시간 계층을 병행하는 람다 아키텍처, 스트림 하나로 통합하는 카파 아키텍처가 논의되었습니다.
* **구조적 한계**: 클러스터 운영과 JVM 튜닝 부담이 크고, HDFS 위에서 ACID 트랜잭션과 행 단위 갱신·삭제가 어려웠습니다. 거버넌스 없이 원천 파일만 쌓이면서 Data Swamp 문제가 빈번히 발생했습니다.

### 2.3 3세대: 클라우드 DW와 모던 데이터 스택(MDS) 시대 (2010년대 후반-2020년대 초)

퍼블릭 클라우드가 보편화하면서 **스토리지와 컴퓨팅의 분리**가 가능해졌고, 데이터를 먼저 적재한 뒤 클라우드 DW 안에서 SQL로 변환하는 **ELT**가 주류가 되었습니다.

* **데이터 흐름**: `SaaS·DB → 관리형 수집(Fivetran/Airbyte) → 클라우드 DW(BigQuery/Snowflake/Redshift) → SQL 변환(dbt) → BI(Looker/Tableau) 및 Reverse ETL`
* **핵심 기술**: BigQuery, Snowflake, Amazon Redshift, Apache Spark(인메모리 분산 처리로 MapReduce 대체), Apache Airflow(Python 기반 DAG 오케스트레이션), dbt, Fivetran, Airbyte, Census, Hightouch
* **데이터 모델링·역할 변화**: 원천 변경에 강하고 감사 이력을 보존하는 **Data Vault 2.0**(Hub·Link·Satellite)과, 컬럼형 스토리지 성능을 활용하는 **OBT**(One Big Table)가 확산했습니다. SQL과 소프트웨어 공학(Git, 테스트, CI/CD)을 결합한 애널리틱스 엔지니어 직군이 생겨나며 데이터 분석 민주화가 빨라졌습니다.
* **구조적 한계**: 전문 SaaS 도구를 수십 개씩 조합하면서 Tool Fatigue와 운영 비용이 커졌습니다. 또한 클라우드 DW 내부의 독점 스토리지 포맷으로 인한 벤더 락인과, ML/AI용 데이터 레이크와의 이중 관리 비용이 과제로 남았습니다. 다만 단일 클라우드 환경의 중소·중견 조직에서는 여전히 가장 안정적인 운영 기반입니다.

### 2.4 4세대: 데이터 레이크하우스와 오픈 테이블 포맷 시대 (2020년대 초-중반)

데이터 레이크의 저렴한 오브젝트 스토리지(GCS, S3, ADLS) 위에 데이터 웨어하우스 수준의 트랜잭션과 거버넌스를 얹는 **데이터 레이크하우스**가 대규모 멀티 엔진 환경의 핵심 아키텍처로 자리 잡았습니다.

* **데이터 흐름(메달리온 아키텍처)**: `Bronze(원천 불변 적재) → Silver(정제·중복 제거·통합, 3NF/Data Vault) → Gold(비즈니스 집계·Star Schema·피처 스토어)`
  * 과거의 `Raw → ODS/Staging → DW → Data Mart` 구조가 클라우드 오브젝트 스토리지와 오픈 포맷 위에서 현대적으로 재구성된 형태입니다.
* **오픈 테이블 포맷**: **Apache Iceberg**, **Delta Lake**, **Apache Hudi**가 Parquet 같은 컬럼 파일 위에 메타데이터 계층을 두어 ACID 트랜잭션, Time Travel(스냅샷 조회), Schema Evolution, Hidden Partitioning을 제공합니다. 주요 클라우드 엔진(BigQuery, Snowflake, Databricks, Trino, Spark, Flink)이 모두 Apache Iceberg를 네이티브로 지원하면서 상호운용성 표준으로 수렴하는 흐름이 뚜렷합니다.
* **오픈 카탈로그(Control Plane)**: 여러 쿼리 엔진이 같은 물리 테이블을 안전하게 읽고 쓰려면 메타데이터와 접근 권한을 중재할 Control Plane이 필요합니다. **Iceberg REST Catalog** 명세를 따르는 **Apache Polaris**, **Google Cloud BigLake**, **Unity Catalog**, **AWS Glue** 등이 이 역할을 담당하며 멀티 엔진·멀티 클라우드 거버넌스의 중심이 되었습니다.

### 2.5 5세대: 포스트 모던 스택, 실시간 스트리밍, 거버넌스 성숙기 (2024-2025년)

과도한 분산 인프라와 파편화된 SaaS 스택을 정리하고, **단순성·실시간성·신뢰 경계**를 강화하는 흐름이 뚜렷해졌습니다.

* **단일 노드 고성능 엔진(Scale-up 복귀)**: 대다수 기업의 분석 데이터는 수백 GB에서 수 TB 수준이며, 최신 단일 노드의 대용량 메모리와 멀티코어로 충분히 처리할 수 있습니다. **Apache Arrow** 인메모리 포맷을 기반으로 한 **DuckDB**, **Polars**, **Apache DataFusion**, 그리고 초고속 이벤트 집계 엔진 **ClickHouse**가 확산하며 무거운 분산 클러스터 의존도를 낮추었습니다.
* **실시간 스트리밍과 운영-분석 통합**: 사기 탐지·재고 경보처럼 즉각 반응이 필요한 도메인에서는 야간 배치 대신 **CDC**(Debezium)와 **Kafka/Redpanda**, 상태 기반 스트림 처리기 **Apache Flink**를 연결해 실시간으로 레이크하우스와 피처 스토어를 갱신하는 패턴이 확산했습니다. 나아가 **Zero-ETL**, **HTAP**, **Unistore/Lakebase**처럼 OLTP와 OLAP 사이의 복사 파이프라인을 줄이려는 시도도 늘고 있습니다(단, Zero-ETL은 추출·적재(EL)만 제거할 뿐 비즈니스 변환(T)과 PII 마스킹은 남으며, 원천 OLTP 부하 전이와 클라우드 벤더 종속을 함께 따져야 합니다).
* **자산 중심 오케스트레이션과 Shift-Left 거버넌스**: 작업 실행 순서만 관리하던 기존 방식에서 벗어나, 생성되는 데이터 자산(테이블, 모델, 피처)을 중심으로 의존성을 관리하는 **Dagster**와 멀티 환경·이벤트 기반 기능을 강화한 **Airflow 3**가 자리 잡았습니다. 이와 함께 **OpenLineage** 표준으로 파이프라인 전역의 리니지를 수집하고, 생산자-소비자 간 스키마·신선도 SLA를 CI/CD 단계에서 강제하는 **Data Contract**이 실무에 적용되고 있습니다.

### 2.6 6세대: AI 네이티브, 멀티모달, 컨텍스트·온톨로지 시대 (2025-2026년 현재)

생성형 AI와 자율 AI 에이전트가 기업 업무에 투입되면서 데이터 시스템의 주 소비자가 사람에서 **사람 + 자율 AI 에이전트**로 넓어졌습니다.

* **멀티모달 레이크하우스와 차세대 포맷**: 정형 집계 스캔에 최적화된 Parquet은 이미지·영상 프레임·오디오·고차원 벡터 임베딩의 Point Lookup에 약합니다. 이를 보완하기 위해 벡터·전문 검색 인덱스와 Zero-Copy Schema Evolution을 내장한 **Lance**, 압축과 연산 효율을 높인 컬럼 포맷 **Vortex**, 복잡한 파일 매니페스트 대신 표준 SQL DB를 메타데이터 카탈로그로 사용해 구조를 단순화한 **DuckLake** 등이 주목받고 있습니다.
* **파이프라인에서 컨텍스트 엔지니어링과 표준 도구 연동으로**: AI 에이전트는 암묵적 조직 지식이 없기 때문에 원천 테이블만 열어 주면 지표를 잘못 계산하거나 잘못된 업무 결정을 내립니다. 데이터 엔지니어링의 무게중심이 단순 적재에서 기계 판독 가능한 메타데이터·지표 정의·엔티티 관계·실행 권한을 설계하는 **컨텍스트 엔지니어링**과, 에이전트가 검증된 도구와 데이터에 표준 방식으로 접근하는 **MCP**(Model Context Protocol) 연동으로 확장하고 있습니다.

---

## 3. 시맨틱 레이어 vs 지식 그래프 vs 운영 온톨로지

최근 데이터 엔지니어링에서 '온톨로지'가 자주 언급되지만, 실무에서는 **시맨틱 레이어**, **지식 그래프**, **운영 온톨로지**가 혼용되는 경우가 많습니다. 세 계층은 대체 관계가 아니라 서로 다른 문제를 해결하는 보완 관계입니다.

| 구분 | 시맨틱 레이어 | 지식 그래프 | 운영 온톨로지 |
| :--- | :--- | :--- | :--- |
| **핵심 목적** | 비즈니스 지표·차원 계산의 SSOT(Single Source of Truth) 확보 | 복잡한 엔티티 간 다중 홉(Multi-hop) 관계 탐색과 추론 | 기업 운영 상태의 디지털 트윈 모델링 및 Closed-Loop 실행 |
| **핵심 구조** | 논리 테이블, 차원, 지표 수식(SQL/YAML 기반) | 노드(엔티티), 엣지(관계), 시맨틱 트리플(RDF/OWL, Property Graph) | 시맨틱(Object·Property·Link) + 키네틱(Action Type·Function·권한) |
| **읽기·쓰기 특성** | 읽기 전용(결정론적 SQL 컴파일) | 주로 읽기·탐색 중심(그래프 순회·GraphRAG) | 읽기 + 쓰기(운영 시스템 Write-back 및 워크플로우 실행) |
| **대표 도구·표준** | dbt MetricFlow, Cube, LookML, Snowflake Semantic Views | Neo4j, Amazon Neptune, RDF/OWL, SPARQL | Palantir Foundry/AIP Ontology, Microsoft Fabric IQ (Ontology Preview) |
| **AI 에이전트 관점 역할** | 수치 환각을 막는 **결정론적 계산기** | 비정형·다중 시스템 맥락을 잇는 **관계 지도** | 권한 가드레일 안에서 업무를 수행하는 **실행 운영체제** |

---

## 4. 영역별 기술·도구 생태계 매트릭스

과거부터 현재까지 데이터 엔지니어링 각 계층을 대표하는 기술과 도구의 변화를 정리하면 다음과 같습니다.

| 계층 | 과거 (EDW·하둡 시대) | 과도기 (MDS·초기 레이크하우스) | 현재 (2025-2026년 AI 네이티브) |
| :--- | :--- | :--- | :--- |
| **수집·통합** | Informatica, SSIS, Sqoop, Flume | Fivetran, Airbyte, Kafka | CDC(Debezium), Flink, Kafka/Redpanda, Zero-ETL, 비정형 파서 |
| **저장·포맷** | RDBMS 디스크, HDFS, CSV/Avro/ORC | 클라우드 DW 독점 포맷, Parquet | GCS/S3 + Iceberg/Delta/Hudi, 멀티모달(Lance), Vortex, 벡터 DB |
| **카탈로그·거버넌스** | Hive Metastore, 수동 문서화·엑셀 | Dataplex·AWS Glue, 초기 카탈로그(Alation·Collibra) | Iceberg REST Catalog(Polaris), BigLake, Unity Catalog, DataHub, Data Contract |
| **연산·변환** | MapReduce, Hive, Pig, 스토어드 프로시저 | Apache Spark, dbt, 클라우드 DW SQL | Spark, Trino, DuckDB, Polars, DataFusion, ClickHouse, Flink, dbt |
| **오케스트레이션** | Cron, Oozie, Control-M | Apache Airflow(태스크 중심 DAG) | Airflow 3, Dagster(자산 중심), Prefect, Kestra, 에이전트 연동 |
| **관측성·품질** | 사후 장애 알림, 수동 SQL 검증 | Great Expectations, Monte Carlo, Elementary | OpenLineage 기반 영향도 분석, 자동 이상 격리(Quarantine/DLQ) 및 알림 |
| **서빙·소비** | 정형 리포트, OLAP 큐브, BI 대시보드 | 셀프서비스 BI, Reverse ETL, ML 피처 스토어 | 시맨틱 레이어, 지식 그래프(GraphRAG), 운영 온톨로지, MCP |

> **성숙도 구분**: 현재 열의 기술이 모두 동일한 도입 단계에 있지는 않습니다. Apache Iceberg, dbt, Debezium CDC, 시맨틱 레이어, OpenLineage는 2026년 프로덕션 주류로 자리 잡은 반면, Vortex, DuckLake, 운영 온톨로지 전사 확산, Flink Agents는 초기 도입·검증 단계이므로 핵심 원장 시스템 적용 전 성숙도와 생태계 호환성을 확인해야 합니다.

---

## 5. 규모·성숙도별 선택 기준과 정리

새 도구가 빠르게 등장하고 사라지는 생태계에서는 **변하지 않는 원리**와 **빠르게 전환되는 구현 계층**을 구분하고, 무엇보다 **우리 조직이 어느 세대에서 멈추어야 하는지**를 먼저 판단해야 합니다.

> **현실 점검: 6세대가 3세대를 폐기한 것이 아닙니다**
> 6세대 타임라인은 생태계 확장의 지도이지 모든 기업이 밟아야 할 필수 승급 사다리가 아닙니다. 총 데이터 50 TB 미만·엔지니어 15명 미만 조직의 다수는 3세대 단일 관리형 클라우드 DW(BigQuery·Snowflake 등, 내장 거버넌스·시맨틱 뷰·배치 ELT 포함) 또는 5세대 경량 단일 노드(DuckDB·dbt)에서 멈추는 편이 TCO, 채용 난이도, 장애율 모든 면에서 유리합니다. 4세대 멀티 엔진 오픈 레이크하우스와 6세대 운영 온톨로지는 이기종 엔진 공유나 승인 기반 Write-Back 요구가 검증될 때 진입하는 상한선으로 보는 편이 안전합니다.

1. **변하지 않는 4가지 본질**: 데이터 모델링(의미와 이력 보존), 스토리지·연산 트레이드오프(지연 시간·처리량·비용), 데이터 품질과 정합성(신뢰 경계), 비즈니스 가치 연결(의사결정과 실행).
2. **현재 전환이 가장 빠른 4가지 경계**:
   * **물리 계층**: Iceberg 기반 오픈 카탈로그 표준화 + 멀티모달 포맷(Lance 등) 분화
   * **처리 계층**: Scale-out 분산 처리와 Scale-up 단일 노드 엔진(DuckDB·Polars)의 적재적소 공존
   * **통합 계층**: 증분 배치 기반 위에 실시간 CDC·Flink·Zero-ETL·HTAP을 선택 결합
   * **의미·실행 계층**: 정적 BI 대시보드에서 시맨틱 레이어·지식 그래프·운영 온톨로지 기반 AI 에이전트 서빙으로의 확장

다음 편에서는 실무 아키텍처 설계에서 가장 자주 대조하게 되는 대규모 멀티 엔진 계층(Iceberg 오픈 카탈로그, 시맨틱·온톨로지)과 95% 현실을 겨냥한 단일 노드 경량 스택(DuckDB·Polars)을 코드·스키마 예시 및 도입 보류 기준과 함께 비교합니다.

* **다음 글**: [2편: 현대 데이터 스택 핵심 계층 심화 (Iceberg 오픈 카탈로그, 시맨틱 레이어 vs 온톨로지, DuckDB·Polars 경량 스택)](/data/2026/12/18/data-engineering-deep-dive-iceberg-ontology-duckdb/)
* **보충 글**: [그래프 DB 없이 시작하는 AI 컨텍스트 표준(OKF · Agents Schema)과 온톨로지 vs 그래프 DB](/data/2026/12/18/data-engineering-lightweight-context-okf-agents-schema/)

---

## 참고 자료

* [Apache Iceberg Table Specification](https://iceberg.apache.org/spec/)
* [Apache Polaris (Open Iceberg REST Catalog)](https://polaris.apache.org/)
* [Google Cloud BigLake (Lakehouse)](https://cloud.google.com/products/lakehouse)
* [Apache Arrow (Columnar In-Memory Format)](https://arrow.apache.org/)
* [OpenLineage (Open Framework for Data Lineage)](https://openlineage.io/)
* [Model Context Protocol (MCP) Documentation](https://modelcontextprotocol.io/)
* [Lance Columnar Format for AI](https://lance.org/)
