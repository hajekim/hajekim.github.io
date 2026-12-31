---
title: 'Iceberg v3 Deletion Vectors와 OCC 커밋 충돌: 읽기 개선, 쓰기 RMW, 동시성 한계 분리 테스트'
pubDatetime: 2027-01-02T09:00:00+0900
description: 'Docker Spark 3.5.4와 Iceberg 1.12.0 REST 카탈로그 환경에서 v2 MoR과 v3 Puffin Deletion Vectors의 읽기 단축, 쓰기 RMW 트레이드오프, 1.6.1 구버전 리더 실패, 그리고 ValidationException과 CommitFailedException의 차이를 분리 테스트한 결과입니다.'
categories:
  - data
tags:
  - Apache Iceberg
  - Deletion Vectors
  - Spark
  - Data Engineering
  - OCC
  - Compaction
  - Lakehouse
---

> 작성자의 개인적인 기술 견해이며 소속 기업의 공식 입장과 무관합니다.

Apache Iceberg Format Version 3가 주요 엔진으로 빠르게 퍼지면서, Merge-on-Read (MoR) 테이블의 운영 부담을 Deletion Vectors (DV) 하나로 해결할 수 있다는 기대도 함께 커지고 있습니다. 소규모 `UPDATE`와 `DELETE`가 잦은 테이블에서 v2 Positional Delete 파일이 수백 개씩 쌓여 읽기 성능이 무너지는 문제를 v3 DV가 크게 줄여 줍니다.

다만 v3 전환만으로 MoR 운영 과제가 모두 해소되지는 않습니다. v3 DV는 읽기 측 파일 분산과 머지 비용을 크게 낮추는 대신, 핫 데이터 파일에 삭제가 몰릴 때 기존 비트맵을 읽어 병합한 뒤 다시 쓰는 Read-Modify-Write (RMW) 쓰기 증폭을 수반합니다. 또한 스트리밍 적재와 백그라운드 컴팩션이 같은 데이터 파일을 건드릴 때 터지는 Optimistic Concurrency Control (OCC) `ValidationException`은 테이블 포맷 버전과 무관하게 v3에서도 그대로 발생합니다.

Docker 기반 단일 로컬 스택(`apache/iceberg-rest-fixture:1.10.1` + `apache/spark:3.5.4` + Iceberg `1.12.0` / `1.6.1`)에서 v2 MoR과 v3 DV를 동일 조건으로 실행해 읽기 개선 폭, 쓰기 지연 추이, 구버전 리더 호환성 실패 원문, 그리고 `ValidationException`과 `CommitFailedException`의 차이를 분리해 살펴보았습니다. 테스트 스크립트와 결과 JSON은 [`blog-labs/iceberg-v3-dv-occ`](https://github.com/hajekim/blog-labs/tree/main/iceberg-v3-dv-occ) 저장소에서 재현할 수 있습니다.

<!--more-->

---

## 1. v2 Positional Delete와 v3 Deletion Vectors의 구조 차이

Iceberg v2의 MoR 삭제는 변경된 행의 `(file_path, pos)` 쌍을 별도의 Parquet (또는 Avro, ORC) Positional Delete 파일에 append하는 방식입니다. 쓰기 시점에는 기존 삭제 파일을 열지 않고 작은 파일 하나만 새로 쓰면 되므로 쓰기 경로가 단순합니다. 대신 배치가 누적될수록 동일 데이터 파일을 참조하는 Positional Delete 파일이 수십, 수백 개로 늘어나고, 쿼리 엔진은 읽기 시점에 이 파일들을 전부 열어 정렬 병합해야 합니다.

Iceberg v3는 이 구조 대신 **데이터 파일 1개당 최대 1개의 활성 Deletion Vector**를 유지하는 모델을 도입했습니다. 스펙(`deletion-vector-v1`)상 DV는 Puffin 파일 내부의 바이너리 블롭으로 저장됩니다. 64비트 행 위치를 상위 32비트 키와 하위 32비트 오프셋으로 분할해 32비트 Roaring Bitmap 컬렉션으로 인코딩합니다. 하나의 Puffin 파일 안에 여러 데이터 파일의 DV 블롭을 함께 패킹할 수 있으며, 삭제 매니페스트는 각 DV를 개별 파일 경로가 아닌 `content_offset`, `content_size_in_bytes`, `referenced_data_file` 메타데이터로 추적합니다.

| 구분 | Iceberg v2 MoR (Positional Delete) | Iceberg v3 MoR (Deletion Vectors) |
| :--- | :--- | :--- |
| **저장 포맷** | Parquet / Avro / ORC 파일 | Puffin 파일 내 `deletion-vector-v1` Roaring Bitmap 블롭 |
| **데이터 파일당 삭제 파일 수** | 쓰기 배치마다 누적 (1:N) | 스냅샷 기준 데이터 파일당 최대 1개 (1:1) |
| **쓰기 경로 특성** | Append-only (이전 삭제 파일 미조회) | 이전 DV 로드, 비트맵 병합, 새 Puffin 기록 (RMW) |
| **읽기 경로 특성** | 다중 삭제 파일 오픈 및 정렬 병합 | 단일 비트맵 로드 후 O(1) 비트 체크 |
| **`delete_files` 메타데이터** | `content = 1`, `file_format = 'PARQUET'`, `content_offset = null` | `content = 1`, `file_format = 'PUFFIN'`, `offset`/`size`/`referenced_data_file` 기록 |
| **컴팩션 시 삭제 파일 정리** | `rewrite_data_files` 후 별도 `rewrite_position_delete_files` 필요 | `rewrite_data_files`가 바인딩된 DV를 함께 제거 |

### 1.1 운영 모니터링에서 자주 놓치는 두 가지 스펙 주의사항

첫째, `delete_files` 메타데이터 테이블에서 v2 Positional Delete와 v3 Puffin DV는 둘 다 `content = 1` (`POSITION_DELETES`) 값을 공유합니다. v3 전환 여부를 확인하려고 `SELECT content, count(*) FROM ...delete_files GROUP BY content`만 실행하면 v2와 v3가 구분되지 않습니다. 반드시 `file_format` 컬럼을 함께 집계해야 `PARQUET`과 `PUFFIN`이 분리됩니다.

둘째, DDL에서 `'write.delete.mode' = 'merge-on-read'`와 `'write.update.mode' = 'merge-on-read'`만 지정하고 `'write.merge.mode'`를 빼먹는 경우가 많습니다. Iceberg의 `write.merge.mode` 기본값은 `copy-on-write`입니다. 이 속성을 명시하지 않으면 `MERGE INTO` 파이프라인이 MoR이 아닌 Copy-on-Write (CoW)로 동작해 데이터 파일 전체를 매번 재작성하게 됩니다.

---

## 2. 로컬 Docker 스택 구성과 실행 환경

모든 테스트는 로컬 Docker 환경(Colima `4 CPU / 8 GB RAM`, `linux/arm64`)에서 외부 클라우드 과금 없이 실행했습니다. 커뮤니티 `minio/minio` Docker Hub 업데이트가 2025년 말 중단된 점을 고려해, 별도 S3 에뮬레이터 대신 `apache/iceberg-rest-fixture:1.10.1`과 공유 볼륨(`/warehouse`) 조합을 사용했습니다.

```mermaid
flowchart LR
    subgraph Spark["Spark 3.5.4 (Java 17)"]
        V3["Iceberg 1.12.0<br/>Lab A & Lab B"]
        Legacy["Iceberg 1.6.1<br/>구버전 리더 재현"]
        Worker["동시 라이터 JVM<br/>Lab B OCC 워커"]
    end

    REST["apache/iceberg-rest-fixture:1.10.1<br/>REST Catalog (:8181)"]
    Vol[("Shared Volume<br/>/warehouse<br/>Parquet + Puffin DVs")]

    V3 --> REST
    Legacy --> REST
    Worker --> REST
    REST --> Vol
    V3 --> Vol
    Worker --> Vol
```

스택 구성 단계에서 바로 확인된 런타임 제약이 하나 있습니다. 기본 `apache/spark:3.5.4` 이미지는 **Java 11** (클래스 파일 버전 55.0)을 포함하고 있어 Iceberg `1.12.0` JAR을 로드하면 즉시 다음 예외로 실패합니다.

```text
java.lang.UnsupportedClassVersionError: org/apache/iceberg/spark/ExtendedParser has been compiled by a more recent version of the Java Runtime (class file version 61.0), this version of the Java Runtime only recognizes class file versions up to 55.0
```

Iceberg `1.12.0`은 Java 17 (버전 61.0) 이상을 요구하므로 Spark 컨테이너 이미지를 `apache/spark:3.5.4-scala2.12-java17-python3-ubuntu`로 고정했습니다. 로컬에서 전체 테스트를 재현하는 명령은 다음과 같습니다.

```bash
git clone https://github.com/hajekim/blog-labs.git
cd blog-labs/iceberg-v3-dv-occ

# 오프라인 결과 검증 ($0, Docker 불필요)
uv run pytest -v

# 전체 Docker 컨테이너 Lab A, 구버전 리더, Lab B 재실행 ($0)
./scripts/run_all.sh
```

---

## 3. Lab A: v2 MoR vs v3 DV 읽기 개선, 쓰기 트레이드오프, 구버전 리더 실패

동일한 스키마(`order_id`, `customer_id`, `status`, `amount`, `order_ts`)와 일별 파티션(`days(order_ts)`, 3일치 300,000행)으로 `orders_v2` (`format-version=2`)와 `orders_v3` (`format-version=3`) 테이블을 생성했습니다. 두 테이블 모두 `delete`, `update`, `merge` 모드를 `merge-on-read`로 통일한 뒤, 최신 파티션(`2026-12-30`)의 동일 핫 구간을 건드리는 `MERGE INTO` 배치(회당 250행 업데이트 + 50행 삭제)를 40회 연속 실행했습니다.

### 3.1 `delete_files` 메타데이터 대조 (`PARQUET` vs `PUFFIN`)

40회 `MERGE INTO`가 끝난 직후 두 테이블의 `delete_files` 메타데이터를 조회한 결과입니다.

```sql
SELECT
    content,
    file_format,
    count(*) AS entries,
    count(DISTINCT file_path) AS physical_files,
    sum(record_count) AS deleted_rows
FROM rest.analytics.orders_v3.delete_files
GROUP BY content, file_format;
```

| 테이블 | `content` | `file_format` | `entries` | `physical_files` | `deleted_rows` | `content_offset` / `size` / `referenced_data_file` |
| :--- | :---: | :--- | :---: | :---: | :---: | :--- |
| `orders_v2` | `1` | `PARQUET` | `40` | `40` | `12,000` | 모두 `null` |
| `orders_v3` | `1` | `PUFFIN` | `40` | `39` | `12,000` | `offset=4` (또는 `53`), `size=43 B`, 대상 Parquet 경로 기록 |

`orders_v3`에서는 `entries=40`인데 `physical_files=39`로 집계되었습니다. 단일 Puffin 파일 안에 서로 다른 오프셋(예: `4`, `53`)으로 두 개의 DV 블롭이 함께 패킹되었기 때문입니다. 또한 각 배치가 업데이트된 250행을 새 데이터 파일에 기록하고 다음 배치가 직전 데이터 파일의 행을 다시 갱신하면서, 총 데이터 파일 수는 두 테이블 모두 초기 3개에서 43개로 늘었습니다.

### 3.2 읽기 성능과 쓰기 지연 비교

읽기 테스트는 워밍업 1회 후 v2와 v3 순서를 번갈아 바꾸는 interleaved A/B 7라운드로 측정했습니다. 두 테이블의 집계 결과(핫 파티션 `98,000행`, 합계 `30,737,368.75`)는 완전히 일치했습니다.

| 지표 | `orders_v2` (`PARQUET`) | `orders_v3` (`PUFFIN` DV) | 변화 |
| :--- | :--- | :--- | :--- |
| **전체 스캔 집계 중앙값 (7회, 범위)** | `491.83 ms` (`472.68-545.38 ms`) | `221.50 ms` (`204.82-256.92 ms`) | **-55.0%** (`2.22배` 빠름) |
| **전체 스캔 집계 p95** | `545.38 ms` | `256.92 ms` | **-52.9%** |
| **핫 파티션 집계 중앙값 (7회, 범위)** | `421.51 ms` (`395.18-698.11 ms`) | `166.11 ms` (`157.83-189.99 ms`) | **-60.6%** (`2.54배` 빠름) |
| **핫 파티션 집계 p95** | `698.11 ms` | `189.99 ms` | **-72.8%** |
| **`MERGE INTO` 배치 쓰기 중앙값 (40회)** | `456.06 ms` (`350.11-1,055.29 ms`) | `288.18 ms` (`216.95-369.10 ms`) | **-36.8%** |
| **`MERGE INTO` 초반 10회 → 후반 10회 중앙값** | `382.29 ms` → `575.79 ms` (+50.6%) | `230.86 ms` → `320.46 ms` (+38.8%) | 양쪽 모두 누적 증가 |

`MERGE INTO`는 대상 파티션을 먼저 스캔해 조인 키를 매칭한 뒤 삭제와 삽입을 수행합니다. 이번 40회 배치 테스트에서는 데이터 파일당 삭제 크기가 작아(샘플 기준 43바이트 DV) 로컬 디스크 기반 DV RMW 비용보다 v2의 40개 Positional Delete 파일 스캔 비용이 훨씬 컸습니다. 그 결과 `MERGE INTO` 전체 시간도 v3가 더 빨랐습니다.

다만 이 결과를 모든 쓰기 워크로드로 일반화하기는 어렵습니다. 단일 데이터 파일이 512 MB-1 GB 규모이고 수백만 행 중 수십만 건이 원격 오브젝트 스토리지(S3, GCS) 위에서 소규모 스트리밍 `DELETE`로 반복 수정되는 OLTP CDC 패턴에서는 상황이 달라집니다. v2는 매 커밋마다 작은 Parquet 삭제 파일 하나를 `PUT`하면 끝나지만, v3는 커밋마다 기존 Puffin DV 블롭을 `GET`해 역직렬화하고 새 비트를 합친 뒤 전체 블롭을 다시 `PUT`해야 합니다. 로컬 테스트에서도 v3 배치 지연이 초반 10회 `230.86 ms`에서 후반 10회 `320.46 ms`로 38.8% 상승했습니다. 핫 파일당 누적 삭제 비율이 높아질수록 주기적인 컴팩션으로 DV를 물리 반영하지 않으면 RMW 비용이 커질 수밖에 없는 구조입니다.

### 3.3 단방향 v3 업그레이드와 구버전 `1.6.1` 리더 실패 재현

v2에서 v3로의 전환은 되돌릴 수 없는 단방향 작업입니다. `orders_v2`에 아래 DDL을 실행해 `format-version=3`으로 승격한 뒤, 동일 Spark 3.5.4 환경에서 `iceberg-spark-runtime-3.5_2.12:1.6.1` JAR로 `orders_v2`와 `orders_v3` 조회를 시도했습니다.

```sql
ALTER TABLE rest.analytics.orders_v2 SET TBLPROPERTIES ('format-version' = '3');
```

구버전 `1.6.1` 리더는 승격된 `orders_v2`와 네이티브 `orders_v3` 모두에서 쿼리 실행 단계에 들어가기도 전에 REST 카탈로그 메타데이터 역직렬화 단계에서 즉시 실패했습니다.

```text
org.apache.iceberg.exceptions.RESTException: Received a success response code of 200, but failed to parse response body into LoadTableResponse
  at org.apache.iceberg.rest.HTTPClient.execute(HTTPClient.java:339)
  ...
  at org.apache.iceberg.rest.RESTSessionCatalog.loadInternal(RESTSessionCatalog.java:386)
  at org.apache.iceberg.rest.RESTSessionCatalog.loadTable(RESTSessionCatalog.java:402)
```

REST 카탈로그 서버는 HTTP 200으로 정상 응답을 내려주지만, `1.6.1` 클라이언트의 `TableMetadataParser`가 `format-version: 3` 스펙 필드를 해석하지 못해 `LoadTableResponse` 파싱 실패를 던집니다. 운영 환경에서 다운스트림 BI나 배치 클러스터 중 하나라도 구버전 Iceberg 런타임을 쓰고 있다면, `ALTER TABLE` 한 줄로 해당 파이프라인 전체가 멈추게 됩니다.

---

## 4. Lab B: OCC 커밋 충돌 분리 (`ValidationException` vs `CommitFailedException`)

Iceberg의 동시성 제어 방식은 OCC입니다. 많은 장애 회고에서 컴팩션 실패와 동시 쓰기 충돌을 모두 "OCC 충돌" 하나로 뭉뚱그려 부르지만, Iceberg 내부 구현(`SnapshotProducer.commit`)을 보면 재시도 가능 여부가 완전히 다른 두 예외가 존재합니다.

**`CommitFailedException` (재시도 가능)**

- 서로 다른 파티션이나 데이터 파일을 수정하는 두 라이터가 카탈로그 메타데이터 포인터를 동시에 갱신(Compare-and-Swap)하려다 부딪힐 때 발생합니다.
- Iceberg 커밋 루프는 `Tasks.foreach(...).onlyRetryOn(CommitFailedException.class)`로 이 예외만 자동 재시도합니다.

**`ValidationException` (재시도 불가)**

- 백그라운드 컴팩션(`rewrite_data_files`)이 데이터 파일을 재작성해 교체하는 동안, 동시 `MERGE INTO`나 `DELETE` 트랜잭션이 이미 교체된 동일 데이터 파일을 참조해 커밋하려 할 때 발생합니다.
- `commit.retry.num-retries`를 아무리 높여도 재시도하지 않고 즉시 실패합니다.

### 4.1 동일 파일 경합: v2와 v3 모두에서 `ValidationException` 발생

독립된 두 Spark JVM을 동시에 띄워 한쪽에서는 활성 파티션(`2026-12-30`)에 `DELETE` 14회를 연속 실행하고, 다른 한쪽에서는 전체 테이블 대상 `rewrite_data_files`를 실행했습니다. `commit.retry.num-retries=4`가 설정된 상태였지만 v2(`occ_v2`, 14회 중 3회 실패)와 v3(`occ_v3`, 14회 중 2회 실패) **모두에서 동일한 `ValidationException`이 발생**했습니다.

```text
org.apache.iceberg.exceptions.ValidationException: Cannot commit, missing data files: [file:/warehouse/analytics/occ_v3/data/order_ts_day=2026-12-30/00000-17-b09cfd1f-c2c2-44c3-903a-2f5df249d395-0-00002.parquet]
  at org.apache.iceberg.MergingSnapshotProducer.validateDataFilesExist(MergingSnapshotProducer.java:859)
  at org.apache.iceberg.BaseRowDelta.validate(BaseRowDelta.java:142)
  at org.apache.iceberg.SnapshotProducer.runValidations(SnapshotProducer.java:376)
```

v3 DV는 삭제 표현 포맷만 바꿀 뿐, 데이터 파일 교체와 동시 행 삭제 사이의 스냅샷 격리 검증(`validateDataFilesExist`) 규칙은 바꾸지 않습니다.

### 4.2 비중첩 카탈로그 CAS 경합: `CommitFailedException`과 재시도 복구

반대로 3개의 독립 Spark JVM이 서로 겹치지 않는 3개 파티션(`2026-12-25`, `2026-12-26`, `2026-12-27`)에 각각 6회씩(총 18회) 동시 `APPEND`를 실행하는 테스트를 `cas_test` 테이블에서 진행했습니다.

- **`commit.retry.num-retries = 0`**: 18회 중 11회 성공, **7회 실패 (실패율 38.9%)**. 캡처된 원문은 다음과 같습니다.

```text
org.apache.iceberg.exceptions.CommitFailedException: Commit failed: Requirement failed: branch main was created concurrently
  at org.apache.iceberg.rest.ErrorHandlers$CommitErrorHandler.accept(ErrorHandlers.java:128)
```

- **`commit.retry.num-retries = 10` (`commit.retry.min-wait-ms = 50`)**: 동일 3-way 동시 `APPEND` 18회 중 **18회 성공, 0회 실패 (성공률 100%)**.

| 충돌 시나리오 | 발생 예외 | `commit.retry` 효과 | 테스트 결과 |
| :--- | :--- | :--- | :--- |
| **동일 파일 컴팩션 + `DELETE` (v2)** | `ValidationException` | 재시도 안 함 | 3/14 실패 (`retries=4`) |
| **동일 파일 컴팩션 + `DELETE` (v3)** | `ValidationException` | 재시도 안 함 | 2/14 실패 (`retries=4`) |
| **비중첩 3-way 동시 `APPEND` (`retries=0`)** | `CommitFailedException` | 비활성화 | 7/18 실패 |
| **비중첩 3-way 동시 `APPEND` (`retries=10`)** | 자동 재시도 해소 | 정상 해소 | **18/18 성공 (0 실패)** |

### 4.3 닫힌 과거 파티션 격리와 v2/v3 유지보수 프로시저 차이

동시 쓰기와 컴팩션의 `ValidationException`을 막는 가장 현실적인 방법은 컴팩션 범위를 활성 파티션에서 분리하는 것입니다. 활성 파티션(`2026-12-30`)에 8회의 `MERGE INTO`가 동시에 도는 동안, 닫힌 과거 파티션(`order_ts < timestamp '2026-12-30 00:00:00'`)만 지정해 컴팩션을 실행했습니다.

```sql
-- 닫힌 과거 파티션 격리 + partial-progress 활성화
CALL rest.system.rewrite_data_files(
    table => 'analytics.occ_v3',
    where => "order_ts < timestamp '2026-12-30 00:00:00'",
    options => map(
        'rewrite-all', 'true',
        'partial-progress.enabled', 'true'
    )
);

-- v2 전용: 고아 Positional Delete 파일 별도 정리
CALL rest.system.rewrite_position_delete_files(
    table => 'analytics.occ_v2',
    where => "order_ts < timestamp '2026-12-30 00:00:00'",
    options => map('rewrite-all', 'true')
);

CALL rest.system.rewrite_manifests('analytics.occ_v3');
```

| 유지보수 결과 항목 | `occ_v2` (Format v2) | `occ_v3` (Format v3) |
| :--- | :--- | :--- |
| **`rewrite_data_files` 성공 / 실패 파일** | `4 -> 2` 파일 / `0` 실패 | `4 -> 2` 파일 / `0` 실패 |
| **`rewrite_data_files` 내 `removed_delete_files_count`** | **`0`개** (별도 정리 필요) | **`2`개** (DV 자동 제거) |
| **`rewrite_position_delete_files`** | `2 -> 0` 파일 정리 | 불필요 (v3 DV는 데이터 파일에 1:1 바인딩) |
| **`rewrite_manifests`** | `6 -> 1` 매니페스트 통합 | `6 -> 1` 매니페스트 통합 |
| **동시 활성 파티션 `MERGE INTO` 결과** | **8/8 성공 (0 실패)** | **8/8 성공 (0 실패)** |

v2와 v3의 운영 절차 차이가 수치에서 바로 확인됩니다. v2에서는 `rewrite_data_files`를 돌려도 `removed_delete_files_count`가 `0`이라 별도로 `rewrite_position_delete_files`를 호출해야 과거 삭제 파일이 정리되었습니다. 반면 v3에서는 각 DV가 `referenced_data_file`로 데이터 파일에 1:1 바인딩되어 있어 `rewrite_data_files` 한 번에 삭제 파일 2개가 함께 제거되었습니다.

다만 이 100% 격리 복구에는 중요한 전제가 있습니다. **컴팩션이 도는 동안 과거 파티션으로 Late Update/Delete가 유입되지 않아야 합니다.** 만약 3일 전 주문 상태가 뒤늦게 수정되는 도메인이라면 `partial-progress.enabled=true`로 실패 반경을 파일 그룹 단위로 줄이거나, 오케스트레이터 수준에서 스트리밍 쓰기와 컴팩션 실행 시간대를 분리하는 설계가 필요합니다.

---

## 5. 다중 엔진 생태계 현황과 v3 전환 판단 기준

2026년 12월 기준 주요 엔진의 Iceberg v3 지원 현황은 빠르게 수렴하고 있지만, 컴포넌트별 지원 범위에는 여전히 경계가 남아 있습니다.

- **Spark / Flink (Apache Iceberg Java `1.12.0`)**: v3 Puffin DV 읽기, 쓰기, `rewrite_data_files` 기반 DV 정리, 그리고 Equality Delete를 Positional Delete나 DV로 변환하는 `ConvertEqualityDeletes` 기능을 제공합니다.
- **ClickHouse `26.12`**: Iceberg v3 Deletion Vectors 읽기를 지원하고 REST, Unity, Glue 카탈로그 연동이 GA로 승격되었으며, v3 대상 `UPDATE`/`DELETE` 쓰기는 실험적 기능으로 제공됩니다.
- **Apache Iceberg C++ (`iceberg-cpp 0.5.0`)**: 네이티브 C++ 엔진들이 REST 카탈로그와 Iceberg 포맷을 직접 다루기 위한 기반 릴리스로, Java/Flink 측 유지보수 액션과는 역할과 범위가 다릅니다.
- **BigQuery / BigLake**: Iceberg v3 테이블 생성(`table_format_version = '3'`)과 `GEOGRAPHY` 타입, 일부 v3 기능은 Preview 경계와 CoW 중심 제약이 섞여 있으므로, 외부 Spark 라이터가 v3 MoR DV를 쓰는 테이블을 BigLake에서 바로 읽거나 쓸 때는 대상 리전과 엔진 조합의 현재 지원 문서를 먼저 확인하는 편이 적절해 보입니다.

운영 환경에서 v2 → v3 단방향 전환을 검토할 때는 다음 세 가지 경계가 핵심입니다.

1. **구버전 리더 전수 제거 확인**: 카탈로그에 연결된 모든 Spark, Trino, ClickHouse, Flink, 관리형 쿼리 엔진의 최소 런타임이 v3 `LoadTableResponse`와 Puffin DV를 읽을 수 있는지 확인한 뒤 `format-version=3`으로 전환하는 편이 안전합니다. 하나라도 `1.6.x` 같은 구버전 리더가 남아 있으면 전환 즉시 읽기 장애로 이어집니다.
2. **쓰기 패턴별 RMW vs 컴팩션 주기 균형**: `MERGE INTO`처럼 읽기 비중이 큰 배치 워크로드는 v3 전환만으로도 읽기, 쓰기 양쪽에서 이득을 볼 가능성이 높습니다. 반대로 대용량 핫 데이터 파일에 초당 수십 건의 소규모 `DELETE`가 집중되는 스트리밍 테이블이라면, v3 전환과 함께 파일 크기 상한 조정과 닫힌 파티션 기준 컴팩션 주기를 함께 잡아야 RMW 쓰기 증폭을 통제할 수 있습니다.
3. **OCC 충돌 유형별 대응 분리**: `CommitFailedException`은 `commit.retry.num-retries`와 백오프 튜닝으로 조정하고, `ValidationException`은 파티션 격리(`where` 필터), `partial-progress.enabled=true`, 그리고 Late Update 차단 또는 실행 시간대 분리로 대응하는 편이 맞습니다. v3 DV 전환 자체는 `ValidationException`의 해결책이 아닙니다.

---

## 참고 자료

- [Apache Iceberg Table Specification (Format v3 & Deletion Vectors)](https://iceberg.apache.org/spec/)
- [Apache Iceberg Puffin File Format Specification](https://iceberg.apache.org/puffin-spec/)
- [Apache Iceberg Spark Procedures (`rewrite_data_files`, `rewrite_position_delete_files`)](https://iceberg.apache.org/docs/latest/spark-procedures/)
- [Apache Iceberg Table Configuration (`write.merge.mode`, `commit.retry.*`)](https://iceberg.apache.org/docs/latest/configuration/)
- [Apache Iceberg Releases](https://iceberg.apache.org/releases/)
- [Apache Iceberg C++ (`iceberg-cpp`)](https://cpp.iceberg.apache.org/)
- [ClickHouse Changelog & Iceberg Integration Docs](https://clickhouse.com/docs/engines/table-engines/integrations/iceberg)
- [Google Cloud BigQuery Apache Iceberg Tables](https://cloud.google.com/bigquery/docs/iceberg-tables)
- [재현 랩 저장소 (`blog-labs/iceberg-v3-dv-occ`)](https://github.com/hajekim/blog-labs/tree/main/iceberg-v3-dv-occ)
