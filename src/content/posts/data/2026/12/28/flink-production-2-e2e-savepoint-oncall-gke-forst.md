---
title: '[Apache Flink 실전 2/2] E2E 2PC, Savepoint, 3 AM 런북과 GKE, ForSt'
pubDatetime: 2026-12-28T09:00:00+0900
description: Apache Flink 1.20 LTS 프로덕션 운영을 위한 Kafka 2PC와 BigLake Iceberg 체크포인트
  주기 분리, Savepoint와 State Schema Evolution 규율, 새벽 3시 Catch-up 백프레셔 온콜 런북, Prometheus
  알람 임계치, GKE Local NVMe SSD와 Flink 2.0 ForSt 전환 경계를 정리했습니다.
categories:
- data
tags:
- Apache Flink
- Exactly-Once
- Savepoint
- Google Cloud
- GKE
- GCS
- BigLake
- Iceberg
- ForSt
- On-Call
series: apache-flink
seriesOrder: 2
---

[1편](/data/2026/12/27/flink-production-3-failure-modes-break-and-fix/)에서는 로컬 Flink 클러스터에서 재현한 3대 장애와 TaskManager 메모리 모델, RocksDB OOM, Hot-Key Skew, Flink SQL 튜닝을 다루었습니다.

실제 대규모 서비스에서 스트리밍 파이프라인을 1년 이상 무중단으로 굴리다 보면, 엔진 내부 튜닝 못지않게 **외부 싱크와의 End-to-End Exactly-Once 커밋 충돌, 배포 시 Savepoint 스키마 깨짐, 장애 복구 직후 Catch-up 백프레셔 재시작 무한 루프**가 새벽 3시 온콜을 부릅니다. 2편에서는 Kafka 2PC와 BigLake Iceberg 커밋 설계, Savepoint 스키마 진화 규율, 3 AM 온콜 런북과 Prometheus 알람 임계치, 그리고 Google Cloud GKE 운영 아키텍처와 Flink 2.0 ForSt 전환 경계를 정리합니다.

<!--more-->

---

## 1. End-to-End Exactly-Once 함정: Kafka 2PC와 BigLake Iceberg 커밋

Flink 내부 체크포인트가 `EXACTLY_ONCE`로 동작해도, 외부 싱크와 커밋 경계를 맞추지 않으면 다운스트림에서는 중복 적재나 데이터 유실이 발생합니다.

### 1.1 Kafka 2PC(`KafkaSink`) 3대 설정 충돌

Flink의 `KafkaSink`를 `DeliveryGuarantee.EXACTLY_ONCE`로 구성하면 체크포인트마다 Kafka 트랜잭션을 열고 체크포인트 완료 시점에 커밋합니다. 운영에서 자주 발생하는 설정 충돌은 세 가지입니다.

1. **트랜잭션 타임아웃 불일치 기동 실패**: Flink Kafka 커넥터의 기본 `transaction.timeout.ms`는 **1시간**인 반면, Kafka 브로커의 기본 `transaction.max.timeout.ms`는 **15분**입니다. 이를 맞추지 않고 배포하면 잡이 기동 직후 `InvalidTxnTimeoutException`으로 실패합니다. 보통 프로덕션에서는 Flink 측 `transaction.timeout.ms`를 브로커 상한 이하(예: 10-15분)로 명시하고, 최소한 `checkpointInterval + maxCheckpointDuration + maxDowntime`보다 크게 잡습니다.
2. **체크포인트 지연 초과 및 `transactionalIdPrefix` 충돌로 인한 `ProducerFencedException`**: 장애 복구나 장시간 GC로 인해 이전 체크포인트의 미커밋 트랜잭션이 `transaction.timeout.ms`를 넘기면, Kafka 브로커가 해당 트랜잭션을 강제 중단(Abort)합니다. 또한 동일 Kafka 클러스터 내 여러 Flink 잡이나 싱크가 같은 `transactionalIdPrefix`를 공유해도 서로 펜싱(`ProducerFencedException`)되므로 잡마다 고유 prefix를 부여합니다.
3. **다운스트림 컨슈머 `isolation.level` 누락**: Flink가 2PC로 정확히 1회 커밋하더라도, 하류 Kafka 컨슈머 기본값은 `isolation.level=read_uncommitted`입니다. 하류 컨슈머에 `read_committed`를 명시하지 않으면 장애 전 롤백된 미커밋 레코드까지 그대로 읽어 중복 처리가 발생합니다. 또한 `read_committed`를 켜면 다음 체크포인트가 커밋될 때까지 하류 소비 지연이 최소 체크포인트 1주기만큼 늘어납니다.

```java
// Flink Producer 측: 브로커 상한(15분) 이하 타임아웃 + 잡별 고유 transactionalIdPrefix
KafkaSink<String> sink = KafkaSink.<String>builder()
    .setBootstrapServers("kafka:9092")
    .setRecordSerializer(serializer)
    .setDeliveryGuarantee(DeliveryGuarantee.EXACTLY_ONCE)
    .setTransactionalIdPrefix("order-agg-prod-v1-") // 잡, 싱크별 고유 prefix 필수
    .setProperty(ProducerConfig.TRANSACTION_TIMEOUT_CONFIG, "600000") // 10분 (브로커 15분 이하)
    .build();
```

```properties
# 하류 Kafka Consumer 측 필수 설정 (미설정 시 미커밋/롤백 레코드 중복 읽기 발생)
isolation.level=read_committed
```

### 1.2 BigLake Iceberg 2PC 커밋과 체크포인트 주기 분리

Iceberg Flink 싱크는 체크포인트가 완료될 때마다 새로운 Iceberg 스냅샷과 Parquet 파일을 커밋합니다. 여기서 흔히 저지르는 아키텍처 모순이 **저지연 Hot 경로의 10초 체크포인트를 Iceberg Cold 싱크 잡에 그대로 적용하는 구성**입니다.

**10초 체크포인트 + Iceberg 싱크의 결과**

* 하루 `8,640개`의 Iceberg 스냅샷과 수만 개의 소형 Parquet 파일이 생성되어 카탈로그 OCC 커밋 경합, 메타데이터 플래닝 지연, BigQuery/Trino 조회 성능 붕괴로 이어집니다.

**권장 분리 구조**

* 1-3초 신선도가 필요한 실시간 OLAP(ClickHouse, BigQuery Storage Write API)용 **Hot Flink 잡**은 체크포인트 주기를 10초 이하로 두고 `At-Least-Once + 멱등 업서트`로 운영합니다(BigQuery Storage Write API 기본 스트림은 Append-Only이므로 멱등 업서트는 Primary Key 기반 CDC Upsert 모드 `_CHANGE_TYPE = 'UPSERT'`와 백그라운드 머지 비용을 전제로 합니다).
* 이력 적재용 **Cold Iceberg Flink 잡**은 Kafka 토픽을 경계로 독립 분리해 체크포인트 주기를 **1분-5분**(60-300초)으로 늘리고, 별도 Spark/Dataproc 컴팩션 파이프라인(`rewrite_data_files`, `expire_snapshots`)을 병행합니다.

---

## 2. Savepoint, State Schema Evolution과 무중단 배포 규율

대규모 상태(수십-수백 GiB)를 들고 있는 Flink 잡은 코드 수정이나 비즈니스 로직 추가 시 기존 상태를 잃지 않고 배포하는 규율이 핵심입니다.

### 2.1 상태 보존을 위한 2가지 코드 불변식

1. **모든 Stateful Operator에 `.uid()` 고정**: `.uid("order-dedup-v1")`를 지정하지 않으면 Flink가 토폴로지 구조 기반으로 해시 ID를 자동 생성합니다. 연산자 하나만 추가하거나 순서를 바꾸어도 자동 생성 ID가 달라져 Savepoint 복구가 실패합니다.
2. **Kryo 폴백 원천 차단 (`pipeline.generic-types: false`)**: Flink가 POJO 규칙을 만족하지 않는 Java/Scala 클래스를 만나면 자동으로 Kryo 직렬화기로 폴백합니다. Kryo는 성능이 낮고 필드 추가, 변경 시 **State Schema Evolution을 지원하지 않아** 배포 때마다 Savepoint가 깨집니다. `config.yaml`에 `pipeline.generic-types: false`를 켜 두면(기존 `env.getConfig().disableGenericTypes()`는 Flink 1.20에서 deprecated, 2.0 제거) Kryo 폴백이 발생하는 즉시 잡 기동 단계에서 실패하므로 배포 전에 결함을 차단할 수 있습니다.

```java
// Flink 1.20+ 권장: config.yaml 또는 Configuration에서 Kryo 폴백 원천 차단
conf.set(PipelineOptions.GENERIC_TYPES, false);

stream
    .keyBy(e -> e.orderId)
    .process(new OrderStateProcessFunction())
    .uid("order-state-proc-v1") // Savepoint 상태 매핑용 불변 ID
    .name("order-state-processor");
```

### 2.2 POJO vs Avro 스키마 진화 호환성 매트릭스

| 스키마 변경 유형 | Flink POJO (`PojoSerializer`) | Apache Avro (`AvroSerializer`) | 실무 대응 |
| :--- | :--- | :--- | :--- |
| **신규 필드 추가 (기본값 포함)** | 지원 (Java 기본값 초기화) | 지원 (`default` 값 필수) | 무중단 Savepoint 복구 가능 |
| **기존 필드 삭제** | 지원 (복구 시 기존 값 무시) | 지원 (`default`가 있던 필드) | 무중단 Savepoint 복구 가능 |
| **필드 타입 변경 (`int` → `long`)** | **불가** (직렬화기 비호환) | 제한적 지원 (Avro 프로모션 규칙 내) | 신규 필드 추가 후 이중 쓰기 마이그레이션 |
| **클래스명, 패키지명 변경** | **불가** | 네임스페이스 변경 시 **불가** | State Processor API로 오프라인 Savepoint 변환 |

### 2.3 `NATIVE` vs `CANONICAL` Savepoint, `upgradeMode`, Flink SQL 배포 전략

수백 GiB RocksDB 상태 잡에서 기본 `CANONICAL` Savepoint를 잡으면 모든 키를 정규화 직렬화하느라 수십 분이 걸려 타임아웃이 나는 경우가 잦습니다. 이때 **`NATIVE` Savepoint**(`bin/flink stop --type native <jobId>`, Flink Kubernetes Operator에서는 `kubernetes.operator.savepoint.format.type: NATIVE`)를 쓰면 RocksDB SST 파일을 포맷 변환 없이 바로 복사하므로 생성과 복구가 훨씬 빠릅니다(단, `CANONICAL`과 달리 Flink 상태 백엔드 교체나 메이저 버전 업그레이드에는 쓸 수 없습니다).

| 구분 | `upgradeMode: last-state` | `upgradeMode: savepoint` |
| :--- | :--- | :--- |
| **동작 방식** | 실행 중인 잡을 즉시 중지하고 마지막 완료된 Incremental Checkpoint에서 복구 | Savepoint(`CANONICAL` 또는 `NATIVE`)를 먼저 생성한 뒤 중지 및 복구 |
| **소요 시간** | 빠름 (수 초-수십 초) | `CANONICAL`은 상태 크기에 비례해 수 분 이상, `NATIVE`는 SST 복사 속도 수준 |
| **적합한 상황** | 단순 코드 버그 수정, 리소스 조정, Autoscaler 병렬도 변경 | **Flink 메이저, 마이너 버전 업그레이드(`CANONICAL`)**, 상태 스키마 변경, Unaligned Checkpoint 정리 |
| **`allowNonRestoredState`** | 삭제된 오퍼레이터 상태를 무시하고 강제 기동할 때만 일시 허용 | 기본 `false` 유지 (의도치 않은 `.uid()` 오타로 인한 상태 유실 방지) |

**Flink SQL 잡의 상태 유지 배포 (FLIP-190 Compiled Plan)**

* Flink SQL에서는 개발자가 개별 연산자에 `.uid()`를 직접 붙일 수 없어, Flink 버전을 업그레이드할 때 옵티마이저가 실행 계획을 바꾸면 Savepoint 복구가 깨집니다.
* 프로덕션 Flink SQL 잡은 `COMPILE PLAN '/path/plan.json' FOR INSERT INTO ...`로 실행 토폴로지와 연산자 ID를 JSON에 고정해 Git으로 관리하고, 배포 시 `EXECUTE PLAN '/path/plan.json'`으로 기동해 **동일한 SQL 쿼리의 패치, 마이너 버전 업그레이드**에서 상태 호환성을 유지합니다(필터, 조인, 컬럼 등 SQL 비즈니스 로직 자체를 변경하면 플랜을 재컴파일해야 하며, 연산자 토폴로지가 바뀌면 Savepoint 호환성은 여전히 단절됩니다).

---

## 3. 3 AM 온콜 런북과 Prometheus 핵심 알람 임계치

### 3.1 "Catch-up 백프레셔 재시작 무한 루프" 5단계 탈출 런북

새벽 3시에 다운스트림 DB 점검이나 네트워크 단절로 Flink 잡이 20분간 멈추면 Kafka에 수천만 건의 Lag이 쌓입니다. 장애가 풀려 잡이 재기동되는 순간 쌓인 Lag을 최대 속도로 빨아들이며 **Catch-up 백프레셔 → 체크포인트 타임아웃 → 잡 재시작 → 다시 Lag 읽기**의 무한 루프에 빠집니다. 다음 5단계로 루프를 끊습니다.

1. **재시작 폭주 억제 (`exponential-delay`)**: 고정 지연 재시작(`fixed-delay`) 대신 `restart-strategy.type: exponential-delay`(초기 10초 → 최대 5분, backoff multiplier 2.0)를 적용해 복구 시마다 외부 DB와 GCS에 가해지는 재시도 폭주를 줄입니다.
2. **임시 `watermarkAlignment` 및 체크포인트 주기, 타임아웃 완화**: Lag 소화 구간에서는 파티션 간 워터마크 편차가 일시적으로 벌어지므로 외부 설정으로 주입한 `maxAllowedWatermarkDrift`를 일시 완화합니다. 동시에 `execution.checkpointing.timeout`을 평소 60초에서 5-10분으로 늘리고, 체크포인트 연속 적체를 막기 위해 `interval`과 `min-pause`도 함께 넓혀 잡습니다.
3. **Unaligned Checkpoints 전환 확인**: `aligned-checkpoint-timeout: 5s`가 켜져 있는지 확인해 Catch-up 백프레셔 구간에서 배리어가 버퍼에 갇히지 않도록 합니다.
4. **다운스트림 헬스 확인 후 병렬도 일시 확장**: 먼저 다운스트림 DB가 정상 회복되었는지와 Poison Pill 레코드에 의한 결정론적 크래시 루프가 아닌지 확인합니다. 순수 처리량 부족(Hot-Key Skew 제외)으로 확인된 경우에만 병렬도를 Kafka 파티션 수 한도까지 일시 확장합니다. 이때 `job.autoscaler.enabled: "true"`가 켜져 있으면 Autoscaler의 `pipeline.jobvertex-parallelism-overrides`가 수동 `spec.job.parallelism`을 무시하거나 덮어쓰므로, 먼저 Autoscaler를 끄거나 `vertex.min-parallelism`을 조정한 뒤 Lag 소진 후 원복합니다.
5. **최후 수단(긴급 오프셋 컷오버와 상태 초기화 트레이드오프)**: 실시간 대시보드처럼 최신성 복구가 과거 20분 누락보다 중요한 파이프라인이라면 현재 오프셋(`latest`)으로 컷오버하고 누락 구간은 배치 백필 잡으로 보정합니다. 단, 기존 `upgradeMode: last-state`나 `savepoint`로 재기동하면 `KafkaSource`는 코드의 `OffsetsInitializer.latest()`를 **완전히 무시**하고 Operator State의 이전 오프셋을 복원합니다. 실제로 `latest`로 넘기려면 **`upgradeMode: stateless`로 전환해 전체 RocksDB 상태(윈도우, 중복 제거, 조인 상태)를 폐기**하거나 State Processor API로 소스 상태만 재작성해야 합니다.

### 3.2 Prometheus / Grafana 핵심 알람 임계치 표

| 알람 항목 | PromQL / 관측 지표 | 경보 임계치 | 1차 진단 포인트 |
| :--- | :--- | :--- | :--- |
| **체크포인트 지연 위험** | `flink_jobmanager_job_lastCheckpointDuration / 60000` (60s 주기 기준, 단위 `ms`) | `> 0.7` (3회 연속) | 백프레셔 여부, 컴팩션 직후 SST 업로드 스파이크, GCS 지연 확인 (`lastCheckpointDuration`은 완료된 건 기준이므로 `increase(flink_jobmanager_job_numberOfCompletedCheckpoints[5m]) == 0` 정체나 아래 실패 카운터와 병행 감시) |
| **체크포인트 연속 실패** | `increase(flink_jobmanager_job_numberOfFailedCheckpoints[10m])` | `>= 2` | `Checkpoint expired` 여부, `tolerable-failed-checkpoints` 한계 임박 |
| **잡 재시작 루프** | `increase(flink_jobmanager_job_numRestarts[15m])` | `>= 3` | TaskManager 로그 `Exit 137`(OOMKilled), `DirectBufferMemory`, `ProducerFenced` 확인 |
| **백프레셔 포화** | `flink_taskmanager_job_task_backPressuredTimeMsPerSecond` | `> 500` (5분 지속) | 하위 오퍼레이터 `busyTimeMsPerSecond`와 Flame Graph 확인 (단일 서브태스크면 Hot-Key) |
| **Kafka Lag 발산** | Flink 내장: `deriv(flink_taskmanager_job_task_operator_KafkaSourceReader_KafkaConsumer_records_lag_max[10m])` <br> 외부 exporter: `deriv(kafka_consumergroup_lag[10m])` | `> 0` 기울기 (15분 지속) | 유입 속도 > 처리 속도. Autoscaler 상한(파티션 수) 도달 여부 확인 |
| **RocksDB Write Stall 위험** | `flink_taskmanager_job_task_operator_rocksdb_is_write_stopped` <br> 보조: `rocksdb_num_files_at_level0`, `rocksdb_compaction_pending` (`config.yaml` 활성화 필요) | `is_write_stopped > 0` 또는 `level0 >= 16` (5분 지속) | `compaction_pending` 단독 알람은 고빈도 쓰기 환경에서 오탐이 잦으므로 Write Stall, L0 파일 수와 조합 감시. `thread.num` 및 Local SSD IOPS 확인 |
| **로컬 SSD 용량 (`emptyDir` / PVC)** | `emptyDir`: `container_fs_usage_bytes` 또는 노드 `node_filesystem_avail_bytes` <br> PVC: `kubelet_volume_stats_used_bytes / kubelet_volume_stats_capacity_bytes` | `> 70%` | `kubelet_volume_stats_*`는 PVC 전용이므로 `emptyDir`에서는 별도 지표 필수. Lazy Compaction 피크(약 2배) 고려 시 70% 초과면 `DiskPressure` 직전 |

---

## 4. Google Cloud 운영 아키텍처: GKE, Local NVMe SSD, GCS, FLIP-306

### 4.1 GCS Checkpointing 연동 확인과 FLIP-306 File Merging

로컬 Flink 1.20.1의 `plugins/gs-fs-hadoop/` 디렉터리에 공식 `flink-gs-fs-hadoop-1.20.1.jar`를 배치하고, `fs.gs.auth.type: APPLICATION_DEFAULT`로 실제 Google Cloud Storage(`gs://<YOUR_BUCKET>/flink-ops-lab/checkpoints`)에 체크포인트 기록을 확인했습니다.

* **로컬 NVMe (`file://`)**: `0.12 MiB` 체크포인트 `12-30ms`
* **원격 GCS (`gs://`, 로컬 WAN `chk-1` 콜드스타트)**: 동일 `0.12 MiB` 체크포인트 **`3,282ms`**

이 수치는 로컬 PC(WAN)에서 인증, 커넥션 초기화가 포함된 첫 체크포인트(`chk-1`) 1회 측정이므로, 동일 리전 GKE → GCS의 정상 상태(Steady-State) 절대 지연으로 일반화할 수는 없습니다. 다만 동일 리전 GKE 환경에서도 GCS 오브젝트 메타데이터 커밋 비용, API 스로틀링, 그리고 1편 4.2절에서 확인한 컴팩션 직후 SST 3배 재업로드 스파이크가 존재합니다.

Flink 1.20에서는 **FLIP-306 Checkpoint File Merging**(`execution.checkpointing.file-merging.enabled: true`)으로 소형 체크포인트 파일 폭증과 GCS Class A/B API 호출 비용을 줄일 수 있습니다. 다만 Flink 1.20 기준 FLIP-306은 아직 `@Experimental` 단계이며 공간 증폭(`max-space-amplification`)과 Unaligned Checkpoint 조합 시 운영 리스크가 있으므로 스테이징 테스트 후 옵트인으로 활성화합니다. 강제 종료 시 남는 고아 파일을 정리하도록 **GCS Bucket Lifecycle 정책**(예: 7-14일 경과 미참조 경로 삭제)도 함께 설정합니다.

### 4.2 Google Cloud 프로덕션 구성 (GKE + Local SSD + Flink Operator + BigLake)

![Google Cloud 기반 Apache Flink 운영 아키텍처](/assets/image/posts/data-engineering/flink-03-google-cloud-gke-flink-arch.svg)

Google Cloud에서 Flink를 안정적으로 운영할 때는 다음 5가지 구성을 표준 패턴으로 둡니다.

1. **이벤트 백본**: `Google Cloud Managed Service for Apache Kafka` 또는 `Datastream` CDC로 이벤트를 수집합니다.
2. **GKE Local NVMe SSD와 노드풀 선택**: 기본 컨테이너 Overlay FS에 RocksDB를 쓰면 I/O 병목과 `DiskPressure` Eviction이 발생합니다. GKE 노드풀에 Local NVMe SSD 기반 `ephemeral-storage`를 붙이고 `emptyDir` 볼륨을 `state.backend.rocksdb.localdir`로 마운트합니다(영구 디스크 PD 대비 IOPS가 높고 비용이 낮은 대신, 파드 재스케줄링 시 GCS에서 상태를 다시 내려받는 리하이드레이션 시간이 소요됩니다). 대규모 Stateful RocksDB TaskManager에 GKE Spot VM을 쓰면 선점(Preemption) 시마다 수십-수백 GiB SST 재다운로드 폭풍이 발생하므로 On-Demand 또는 CUD 노드풀을 쓰고, Spot VM은 Stateless 잡이나 향후 ForSt 환경으로 한정합니다.
3. **GKE Workload Identity와 K8s HA RBAC**: GCS, BigLake 접근 인증은 정적 JSON 키 없이 **GKE Workload Identity**로 위임합니다. 추가로 `high-availability.type: kubernetes`를 쓸 때는 해당 ServiceAccount(`flink-workload-sa`)에 HA ConfigMap CRUD 권한을 주는 K8s `Role`과 `RoleBinding`이 필수입니다.
4. **Operator Autoscaler**: `job.autoscaler.enabled: "true"`와 `jobmanager.scheduler: adaptive`로 부하에 맞춰 병렬도를 조정하되, 잦은 스케일링(Flapping)을 막기 위해 `stabilization.interval`, `metrics.window`, `scale-down.interval`을 명시합니다(소스 병렬도는 Kafka 토픽 파티션 수를 넘을 수 없습니다).
5. **이중 서빙 분리**: 1.2절 기준에 따라 Hot OLAP(ClickHouse, BigQuery) 잡은 10초 체크포인트로 별도 운영합니다. Cold `BigLake Iceberg REST Catalog` 잡은 `GCSFileIO`와 테이블 단위 단기 임시 자격증명(`vended-credentials`), 체크포인트 기반 Iceberg 스냅샷 2PC 커밋을 조합해 120-300초 체크포인트의 독립 `FlinkDeployment`로 분리합니다.

```yaml
apiVersion: flink.apache.org/v1beta1
kind: FlinkDeployment
metadata:
  name: flink-ops-cold-iceberg-pipeline
  namespace: flink-ops
spec:
  image: us-central1-docker.pkg.dev/YOUR_PROJECT/flink-ops/flink-1.20.4-gcs:1.20.4-r1
  flinkVersion: v1_20
  serviceAccount: flink-workload-sa # GKE Workload Identity + K8s HA ConfigMap CRUD RoleBinding 필수
  flinkConfiguration:
    # RocksDB & Local NVMe SSD + 메모리 안전장치 (1편 5절 선언적 설정 및 Kryo 차단 연계)
    pipeline.generic-types: "false"
    taskmanager.numberOfTaskSlots: "2"
    state.backend.type: rocksdb
    state.backend.rocksdb.localdir: /var/lib/flink/rocksdb
    state.backend.rocksdb.predefined-options: FLASH_SSD_OPTIMIZED
    state.backend.rocksdb.memory.managed: "true"
    state.backend.rocksdb.thread.num: "4"
    state.backend.rocksdb.files.open: "2000"
    state.backend.rocksdb.use-bloom-filter: "true"
    state.backend.rocksdb.metrics.estimate-live-data-size: "true"
    state.backend.rocksdb.metrics.cur-size-all-mem-tables: "true"
    state.backend.rocksdb.metrics.compaction-pending: "true"
    state.backend.rocksdb.metrics.num-files-at-level0: "true"
    state.backend.rocksdb.metrics.is-write-stopped: "true"
    state.backend.rocksdb.metrics.block-cache-capacity: "true"
    state.backend.rocksdb.metrics.block-cache-usage: "true"
    state.backend.rocksdb.metrics.block-cache-pinned-usage: "true"
    taskmanager.memory.jvm-overhead.fraction: "0.15"
    taskmanager.memory.jvm-overhead.max: "2g" # 8 GiB 이상 TM에서 기본 상한(1g) 클램핑 방지
    taskmanager.memory.network.fraction: "0.15"
    taskmanager.memory.network.max: "2g"
    taskmanager.memory.task.off-heap.size: "256m" # GCS/Kafka/Iceberg DirectBufferMemory OOM 방어

    # GCS Checkpointing + K8s HA (Flink 1.20 신규 키 기준; Cold Iceberg 2PC 120s)
    execution.checkpointing.incremental: "true"
    execution.checkpointing.interval: 120s
    execution.checkpointing.min-pause: 30s
    execution.checkpointing.timeout: 300s
    execution.checkpointing.tolerable-failed-checkpoints: "3"
    execution.checkpointing.externalized-checkpoint-retention: RETAIN_ON_CANCELLATION
    execution.checkpointing.unaligned.enabled: "true"
    execution.checkpointing.aligned-checkpoint-timeout: 15s
    execution.checkpointing.dir: gs://<YOUR_BUCKET>/flink-ops/checkpoints
    execution.checkpointing.savepoint-dir: gs://<YOUR_BUCKET>/flink-ops/savepoints
    kubernetes.operator.savepoint.format.type: NATIVE # 메이저 버전 업그레이드 시 CANONICAL로 전환
    # Flink 1.20에서 FLIP-306은 @Experimental 단계; 스테이징 테스트 및 max-space-amplification 모니터링 후 활성화
    # execution.checkpointing.file-merging.enabled: "true"
    taskmanager.network.memory.buffer-debloat.enabled: "true"
    restart-strategy.type: exponential-delay
    restart-strategy.exponential-delay.initial-backoff: 10s
    restart-strategy.exponential-delay.max-backoff: 5min
    restart-strategy.exponential-delay.backoff-multiplier: "2.0"
    high-availability.type: kubernetes
    high-availability.storageDir: gs://<YOUR_BUCKET>/flink-ops/ha

    # Operator Autoscaler (Flapping 방지 및 Hot-Key 폭주 상한 포함)
    jobmanager.scheduler: adaptive
    job.autoscaler.enabled: "true"
    job.autoscaler.stabilization.interval: 2m
    job.autoscaler.metrics.window: 10m
    job.autoscaler.utilization.target: "0.7"
    job.autoscaler.vertex.max-parallelism: "32"
    job.autoscaler.scale-down.interval: 15m
  jobManager:
    resource: { memory: "2048m", cpu: 1 }
  taskManager:
    resource: { memory: "8192m", cpu: 4 } # RocksDB + Iceberg Parquet Writer 버퍼 및 4 스레드 기준
    podTemplate:
      spec:
        nodeSelector:
          cloud.google.com/gke-ephemeral-storage-local-ssd: "true"
        containers:
          - name: flink-main-container
            resources:
              requests:
                ephemeral-storage: 100Gi # kube-scheduler 과밀 배치 방지 (노드당 Local SSD 용량 기준)
            volumeMounts:
              - name: rocksdb-local-ssd
                mountPath: /var/lib/flink/rocksdb
        volumes:
          - name: rocksdb-local-ssd
            emptyDir:
              sizeLimit: 100Gi # kubelet DiskPressure Eviction 방어용 상한 지정
  job:
    jarURI: local:///opt/flink/usrlib/flink-ops-playbook.jar
    parallelism: 4
    upgradeMode: last-state # 빠른 복구 우선; 버전 업그레이드, 상태 스키마 변경 시 savepoint 사용
    state: running
```

위 `FlinkDeployment` 전체 매니페스트(`k8s/flink-gke-production.yaml`), Kubernetes HA ConfigMap 권한용 RBAC(`k8s/flink-ha-rbac.yaml`), `flink-gs-fs-hadoop` 플러그인 포함 `Dockerfile`, 그리고 옵트인 GCS 체크포인트 검증 스크립트는 [hajekim/blog-labs/apache-flink-production](https://github.com/hajekim/blog-labs/tree/main/apache-flink-production)에서 바로 내려받을 수 있습니다.

```bash
git clone https://github.com/hajekim/blog-labs.git
cd blog-labs/apache-flink-production
uv run pytest -v

# 선택: 로컬 Flink에서 GCS Checkpointing 검증 (ADC 및 flink-gs-fs-hadoop 플러그인 필요)
export GOOGLE_CLOUD_PROJECT="[YOUR_PROJECT_ID]"
uv run python scripts/run_benchmarks.py --scenarios idle --gcs-checkpoint-dir "gs://[YOUR_BUCKET]/flink-ops-lab/checkpoints"
```

---

## 5. Flink 2.0+ ForSt 분리형 상태 백엔드의 제약과 1.20 LTS 전환 경계

1편에서 확인했듯 Flink 1.x의 `EmbeddedRocksDBStateBackend`는 상태가 TaskManager 로컬 SSD에 묶여 있어, 수백 GiB-수 TiB 상태 잡에서는 Local SSD 과다 프로비저닝과 리스케일링 시 대규모 SST 다운로드 지연을 피할 수 없습니다.

2025년 3월 출시된 **Apache Flink 2.0**(`FLIP-423-428`)과 후속 2.x 릴리스는 **ForSt(For Streaming)** 분리형 상태 백엔드를 도입해 기본 상태 저장소를 GCS, S3에 직접 두고 로컬 디스크는 캐시로만 쓰는 구조로 전환했습니다. ForSt는 세 가지 구조적 제약 위에서 동작합니다.

1. **Async State API v2 (`StateFuture`) 필수**: ForSt의 비동기 원격 I/O 이점은 내부 연산자가 단계적으로 비동기 전환 중인 Flink SQL이나, 신규 **Asynchronous State API**(FLIP-424/425)로 재작성한 DataStream 잡에서만 발휘됩니다. 기존 동기식 DataStream State API 그대로 ForSt를 쓰면 원격 읽기마다 스레드가 블로킹되어 오히려 레이턴시가 악화될 수 있습니다.
2. **새로운 병목: 원격 스토리지 API 비용과 Tail Latency**: 로컬 디스크 의존성은 줄지만, 로컬 캐시 미스 시 GCS/S3 GET, PUT, LIST 호출 비용과 Tail Latency가 새 병목이 되므로 `state.backend.forst.cache.*` 계층 튜닝이 필수입니다.
3. **2.0 Breaking Changes**: Legacy `SourceFunction`/`SinkFunction` 완전 제거, Java 17+ 필수(Java 11 드롭), 기존 1.x Savepoint 호환성 단절 등 마이그레이션 비용이 큽니다.

**현실적 도입 경계**: Flink 2.0.0 시점의 ForSt는 초기 검증 단계였고, 2.1-2.2를 거쳐 2026년 12월 기준 `2.3.x`와 `2.4.0`까지 릴리스되며 SQL 지원 범위가 넓어졌습니다. 다만 상태 크기가 TaskManager당 수십 GiB 이하이고 리스케일링 빈도가 낮다면 검증된 **1.20 LTS + GKE Local SSD** 조합이 여전히 마이그레이션 부담이 적습니다. 수백 GiB-수 TiB 상태에 잦은 오토스케일링이 필요한 신규 Flink SQL 파이프라인부터 2.x ForSt를 파일럿하는 전략이 현실적입니다.

| 비교 항목 | EmbeddedRocksDB (Flink 1.20 LTS) | ForSt 분리형 상태 백엔드 (Flink 2.x) |
| :--- | :--- | :--- |
| **기본 상태 저장 위치** | TaskManager 로컬 NVMe SSD (체크포인트 시 GCS 복사) | GCS, S3 원격 오브젝트 스토리지 직접 저장 + 로컬 캐시 |
| **리스케일링, 복구 속도** | 대용량 SST 재다운로드 시간 비례 증가 | SST 전체 재다운로드 생략으로 복구 시간 단축 |
| **로컬 디스크 요구사항** | 정상 상태의 2-2.5배 Local SSD 필수 (Spot VM 부적합) | 경량 캐시 용량만 필요 (컨테이너 디스크 의존성 낮음) |
| **핵심 운영 병목** | Local SSD IOPS, 컴팩션 3배 업로드 스파이크, Off-Heap OOM | 원격 GCS/S3 GET, PUT API 비용 및 Tail Latency (`forst.cache.*`) |
| **요구 API 및 적용 대상** | 기존 동기식 DataStream, Flink SQL 전량 호환 | Async State API v2 (`StateFuture`) 또는 Flink SQL |

* **이전 글**: [1편: 3대 장애 Break-and-Fix, 메모리 모델, Flink SQL 튜닝](/data/2026/12/27/flink-production-3-failure-modes-break-and-fix/)

---

## 참고 자료

* [실습 및 배포 매니페스트: hajekim/blog-labs/apache-flink-production](https://github.com/hajekim/blog-labs/tree/main/apache-flink-production)
* [Apache Flink 1.20 Docs: End-to-End Exactly-Once Kafka Connector](https://nightlies.apache.org/flink/flink-docs-release-1.20/docs/connectors/datastream/kafka/)
* [Apache Flink 1.20 Docs: State Schema Evolution](https://nightlies.apache.org/flink/flink-docs-release-1.20/docs/dev/datastream/fault-tolerance/serialization/schema_evolution/)
* [Apache Flink 1.20 Docs: Savepoints & Upgrading Applications](https://nightlies.apache.org/flink/flink-docs-release-1.20/docs/ops/state/savepoints/)
* [Apache Flink 1.20 Docs: Google Cloud Storage FileSystem (`flink-gs-fs-hadoop`)](https://nightlies.apache.org/flink/flink-docs-release-1.20/docs/deployment/filesystems/gcs/)
* [Apache Flink Kubernetes Operator Docs: Autoscaler](https://nightlies.apache.org/flink/flink-kubernetes-operator-docs-main/docs/custom-resource/autoscaler/)
* [Apache Flink Blog: Apache Flink 2.0.0: A New Era of Real-Time Data Processing (ForSt)](https://flink.apache.org/2025/03/24/apache-flink-2.0.0-a-new-era-of-real-time-data-processing/)
* [Apache Flink Official Downloads & Release Archive](https://flink.apache.org/downloads/)
* [Google Cloud Docs: Managed Service for Apache Kafka Overview](https://cloud.google.com/managed-service-for-apache-kafka/docs/overview)
* [Google Cloud BigLake (Lakehouse)](https://cloud.google.com/products/lakehouse)
