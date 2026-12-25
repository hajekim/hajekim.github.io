---
title: "[데이터 엔지니어링 실전] Apache Flink 운영 3대 장애 Break-and-Fix"
date: 2026-12-27 09:00:00 +0900
description: "Apache Flink 1.20.1 LTS, EmbeddedRocksDB, Google Cloud Storage(GCS) 환경에서 직접 재현한 프로덕션 3대 장애(유휴 파티션 워터마크 정체, 백프레셔 체크포인트 타임아웃, RocksDB 상태 폭주 및 컴팩션 쓰기 증폭)와 GKE Flink Kubernetes Operator, Flink 2.0 ForSt 진화 경로를 정리했습니다."
categories: data
tags: ["Apache Flink", Streaming, RocksDB, ForSt, Checkpoints, Watermark, "Google Cloud", GKE, GCS, BigLake]
---

전체 데이터 팀 기준으로 보면 Apache Flink는 대중적인 도구가 아닙니다. 대다수 기업은 15분-1시간 증분 배치(BigQuery, Snowflake, dbt)나 관리형 Cloud Dataflow, 단순 Kafka Consumer로 요구사항을 충족합니다. 그러나 초당 수만 건 이상의 이벤트에서 상태(State)를 유지하며 수 초 이내에 집계, 조인, 이상 탐지를 처리해야 하는 대규모 트래픽 환경에서는 이야기가 달라집니다.

국내에서도 네이버, 카카오, 쿠팡, 토스, 우아한형제들, 당근, 대형 게임사 등 실시간 정산, FDS(이상거래탐지), 광고 빈도 제한(Frequency Capping), 실시간 추천 피처 파이프라인을 운영하는 조직에서 Flink를 핵심 엔진으로 씁니다. 공개된 국내 기술 블로그와 컨퍼런스 사례를 보면, 토스는 Kafka와 Flink 단일 스택 위에 RocksDB 메모리, 컴팩션 튜닝을 적용해 며칠에서 일주일 단위 대규모 상태 집계를 운영했고, 당근은 Flink Kubernetes Operator 기반의 3분 이내 체크포인트 자동 복구와 Exponential Backoff 체계를 구축했으며, 카카오는 쿠버네티스 기반 Flink 플랫폼으로 멀티 팀 자원 격리를 해결했습니다.

현업 스트리밍 팀이 자주 부딪히는 병목은 크게 네 가지입니다. 상태 크기와 복구 시간의 결합, 백프레셔로 인한 체크포인트 연쇄 붕괴, RocksDB Native Off-Heap 메모리 OOMKilled(Exit 137), 그리고 배포, 스키마 변경 시 Savepoint 호환성 문제입니다. 2025년 3월 Apache Flink 2.0이 출시된 이후 2.x 생태계가 확산 중이지만, 2.0에서 구형 `SourceFunction`/`SinkFunction`이 제거되고 Java 17 이상이 강제되며 Savepoint 호환성이 단절된 탓에, 2026년 말 현재 대다수 프로덕션 자산은 여전히 **Flink 1.20 LTS** 위에서 운영됩니다.

앞선 [데이터 엔지니어링 3편](/data/2026/12/18/data-engineering-roadmap-and-reference-architectures/)에서 체크리스트로만 짚었던 Flink 프로덕션 3대 장애(1. 유휴 파티션 워터마크 정체, 2. 백프레셔 시 체크포인트 타임아웃, 3. RocksDB 상태 폭주와 지연 회수, 쓰기 증폭)를 **Apache Flink 1.20.1 실제 클러스터와 Google Cloud Storage(GCS) 환경에서 직접 재현하고 측정한 결과**와 GKE, Flink 2.0 ForSt 운영 설계를 정리했습니다.

<!--more-->

> **연계 시리즈**: [데이터 엔지니어링 1편](/data/2026/12/18/data-engineering-evolution-edw-to-ontology/), [2편](/data/2026/12/18/data-engineering-deep-dive-iceberg-ontology-duckdb/), [3편](/data/2026/12/18/data-engineering-roadmap-and-reference-architectures/), [4편](/data/2026/12/18/data-engineering-lightweight-context-okf-agents-schema/)

---

## 1. 실험 환경과 경계 조건, 3대 장애 요약

모든 수치는 로컬 Apache Flink `1.20.1` (`cb1e7b5`, `taskmanager.numberOfTaskSlots: 4`, `taskmanager.memory.process.size: 2048m`) 클러스터에서 별도 작성한 Java DataStream 테스트 잡(`FlinkOpsPlaybookJob`)에 `--scenario`와 `--fix` 플래그만 바꾸어 실행하고, Flink REST API(`/jobs/{id}/checkpoints`, `/vertices/{id}/metrics`, `/backpressure`)로 수집한 결과입니다. 용량 단위는 바이너리 기준인 **MiB**(`1024^2` 바이트)로 통일했습니다.

**실험 환경의 경계 조건**: 로컬 환경 제약으로 단일 TaskManager와 OpenJDK 11을 사용했습니다. 프로덕션 표준 런타임은 Java 17(G1GC/ZGC, Flink 2.0+ 필수)이며, 단일 TaskManager 환경은 멀티 노드 간 TCP/Netty 네트워크 셔플, 실제 Kafka 브로커 멀티 파티션 할당, 대용량 RocksDB Managed Memory 경합이 프로덕션과 다릅니다. 아래 수치는 장애 메커니즘과 상대적 패턴을 재현한 결과이며, 실제 절대 지연과 용량은 프로덕션 환경에서 별도로 측정합니다.

![Apache Flink 프로덕션 3대 장애 메커니즘과 트레이드오프](/assets/image/posts/data-engineering/flink-01-3-failure-modes-overview.svg)

| 장애 시나리오 | 장애 상태 (`fix=false`) | 처방 적용 후 (`fix=true`) | 운영 부작용 및 주의점 (Trade-off) |
| :--- | :--- | :--- | :--- |
| **Lab A: 유휴 파티션 워터마크 정체** | 21초 이상 윈도우 방출 `0건` 정체 후 재개 시 36개 일괄 폭주 | `withIdleness(5s)` 적용 후 `t=8s` 8건 → `t=20s` 30건 누적 방출 | 일시 지연 파티션의 Late Data 드롭 위험 및 `allowedLateness` 재방출 중복 위험(설계상 DLQ, 멱등 싱크 필수) |
| **Lab B: 백프레셔 체크포인트 타임아웃** | 종료 시점 완료 6건 중 성공 3 / 실패 3(실패율 50%, 진행 중 1건 제외), 완료 건도 `3,860-3,978ms` | Unaligned + Buffer Debloating 적용 후 `13/13` 완료(100%), `391-905ms` | 오퍼레이터 상태 `0.00 MiB`인데 인플라이트 버퍼 직렬화로 스냅샷 `1.21-1.45 MiB` 증가, 처리량 감소(`5,459 → 2,960`) |
| **Lab C: RocksDB 상태 폭주** | No TTL 기준 63초 만에 `8.99 MiB → 314.52 MiB` 선형 폭증 | 10s TTL + Compaction Filter 적용 후 `83.7-168.1 MiB` 톱니 상한 수렴 | 만료 즉시 삭제되지 않고 Compaction 시점까지 지연 회수(피크 약 2배 디스크 여유), 컴팩션 직후 증분 업로드 크기 **3배 스파이크**(`28.0-28.4 → 83.8 MiB`) |

---

## 2. Lab A: 유휴 파티션 워터마크 정체와 Late Data 방어

### 2.1 장애 메커니즘과 FLIP-27 KafkaSource의 차이

Flink의 이벤트 시간(Event Time) 윈도우는 업스트림에서 들어오는 워터마크 중 **최솟값(`min`)**을 기준으로 전진합니다. Kafka 토픽에 여러 파티션이 있고 트래픽이 적은 새벽 시간대나 특정 지역 파티션 하나에 메시지가 끊기면, 나머지 파티션에 초당 수천 건이 들어와도 전체 워터마크가 멈춥니다. 결과적으로 집계와 경보가 정지했다가, 유휴 파티션에 뒤늦게 메시지 1건이 들어오는 순간 쌓여 있던 수십 개의 윈도우가 한꺼번에 쏟아지며 다운스트림 DB에 스파이크를 일으킵니다.

실무에서 주의할 지점은 **워터마크 할당 위치**입니다. 보통 병렬도보다 Kafka 파티션 수가 많습니다(예: 파티션 32개, 병렬도 8 → 서브태스크당 4개 파티션). Flink 1.20의 FLIP-27 `KafkaSource`를 쓸 때 `env.fromSource(kafkaSource, strategy, ...)`로 `WatermarkStrategy`를 직접 넘기면 **개별 파티션(Split) 단위**로 워터마크와 idleness를 추적합니다. 반면 구형 `SourceFunction`이나 다운스트림 `.assignTimestampsAndWatermarks(strategy)`로 붙이면 **서브태스크 단위**로만 동작하므로, 같은 서브태스크 안의 4개 파티션 중 1개만 살아 있어도 나머지 유휴 파티션의 워터마크 정체를 감지하지 못하는 격차가 생깁니다.

### 2.2 처방 코드: `withIdleness`, `withWatermarkAlignment`, Late Data 방어

`withIdleness()`만 단독으로 쓰면 빠른 파티션이 앞서나가며 느린 파티션의 정상 데이터를 대량 Late Drop시키거나 윈도우 상태를 폭증시킬 수 있습니다. Flink 1.15+에서 도입된 **Watermark Alignment**(`withWatermarkAlignment`, FLIP-182/217)를 함께 두어 파티션 간 최대 워터마크 편차(Drift)를 제한합니다. `withIdleness` 임계치는 가장 한산한 파티션의 평시 메시지 간격(p99)보다 넉넉하게(예: 1-5분) 잡는 것이 실무 기준입니다.

또한 `allowedLateness`를 켜면 이미 닫힌 윈도우에 지연 레코드가 도착할 때마다 윈도우가 **재방출(Late Firing)**됩니다. 다운스트림 싱크(ClickHouse, RDB, Kafka)가 멱등 Upsert나 Retraction을 지원하지 않으면 매출, 정산 수치가 중복 집계됩니다. 멱등 싱크가 없는 환경에서는 `allowedLateness` 대신 `sideOutputLateData` DLQ 격리와 `numLateRecordsDropped` 메트릭 알람으로 처리합니다.

```java
WatermarkStrategy<OrderEvent> strategy = WatermarkStrategy
    .<OrderEvent>forBoundedOutOfOrderness(Duration.ofSeconds(2))
    .withTimestampAssigner((event, ts) -> event.eventTimeMs)
    .withIdleness(Duration.ofSeconds(5)) // 프로덕션에서는 한산 파티션 p99 간격 이상(1-5분) 설정
    .withWatermarkAlignment("orders-group", Duration.ofSeconds(20), Duration.ofSeconds(1));

// 실무에서는 FLIP-27 KafkaSource에 strategy를 직접 전달해 Split(파티션) 단위 추적 활성화
DataStream<OrderEvent> stream = env.fromSource(kafkaSource, strategy, "kafka-orders");

SingleOutputStreamOperator<String> windowed = stream
    .keyBy(e -> e.orderId) // partitionId 키잉은 스큐 안티패턴이므로 비즈니스 키 사용
    .window(TumblingEventTimeWindows.of(Duration.ofSeconds(5)))
    .allowedLateness(Duration.ofSeconds(2)) // 재방출 시 다운스트림 멱등 Upsert 전제
    .sideOutputLateData(LATE_DLQ_TAG)       // 허용 지연 초과분은 DLQ로 격리
    .process(new WindowCountProcessFunction());
```

### 2.3 테스트 결과 비교

로컬 테스트 잡(4개 서브태스크가 각 1개 파티션에 1:1 매핑, 3번 파티션은 6초 후 18초간 유휴)에서 Flink REST API로 윈도우 누적 방출 건수를 수집했습니다.

**`fix=false` (기본 워터마크)**

* `t=4.0s`부터 `t=25.2s`까지 **21초 이상 `window_emitted = 0`**이 유지되며 워터마크가 정지했습니다.
* 3번 파티션이 재개된 `t=29.2s`에 누적된 윈도우 **36개가 단일 버스트로 한꺼번에 방출**되었습니다.

**`fix=true` (`withIdleness(5s)` 적용)**

* 3번 파티션이 멈춘 상태에서도 `t=8.0s`에 누적 `8개`, `t=20.1s`에 누적 `30개`로 유휴 정체를 빠져나와 방출되었습니다(로컬 폴링 구간과 5초 윈도우 경계 때문에 8 → 30 계단식 증가로 관측).
* 이번 32초 실행에서는 `t=24s` 재개 직후 발행된 지연 이벤트가 `t=28.1s` 마지막 폴링 시점까지 `late_dlq = 0`으로 기록되어 DLQ 라우팅 건수 자체는 별도 측정하지 못했습니다.
* 실제 브로커 지연 재개 시에는 과거 이벤트가 유입되므로 프로덕션에서는 `sideOutputLateData`와 `numLateRecordsDropped` 알람을 함께 구성합니다.

---

## 3. Lab B: 백프레셔 시 Aligned Checkpoint 타임아웃과 Unaligned Checkpoints

### 3.1 장애 메커니즘과 근본 원인 진단 순서

기본 Aligned Checkpoint는 데이터 스트림에 삽입된 체크포인트 배리어(Barrier)가 인플라이트(In-flight) 레코드 뒤를 따라 이동합니다. 다운스트림 싱크(ClickHouse, 외부 API, DB)가 느려져 네트워크 버퍼가 가득 차는 백프레셔(Backpressure)가 걸리면 배리어가 버퍼에 갇혀 오퍼레이터까지 도달하지 못합니다. 여기에 `execution.checkpointing.tolerable-failed-checkpoints` 기본값이 `0`이기 때문에, 백프레셔로 체크포인트가 1회만 타임아웃되어도 잡 전체가 재시작 루프에 빠집니다.

**Unaligned Checkpoints**는 느린 싱크나 병목 구간에서도 체크포인트를 완료시켜 대규모 리플레이 악순환을 막는 안전장치입니다. 백프레셔 자체를 줄이려면 먼저 `busyTimeMsPerSecond`, `backPressuredTimeMsPerSecond`, `outPoolUsage`와 Flink Web UI Flame Graph로 병목 오퍼레이터를 찾고, 외부 호출은 `AsyncDataStream.unorderedWait` 비동기 I/O, 싱크는 벌크 배치 플러시, 편향 키는 Salting이나 Local-Global Aggregation으로 원인을 해소합니다.

### 3.2 처방 코드 (Flink 1.20 설정 기준)와 Buffer Debloating

Flink 1.20에서는 구형 `org.apache.flink.streaming.api.CheckpointingMode`와 `enableUnalignedCheckpoints()`가 deprecated되고 `org.apache.flink.core.execution.CheckpointingMode` 및 `CheckpointingOptions` 기반 설정으로 전환되었습니다. 백프레셔 시 버퍼 크기를 동적으로 줄이는 Buffer Debloating(`taskmanager.network.memory.buffer-debloat.*`)은 `config.yaml` 또는 `Configuration`에서 함께 설정합니다.

```java
// Flink 1.20+ 권장 설정 방식 (Configuration / config.yaml 기준)
Configuration conf = new Configuration();
conf.set(CheckpointingOptions.CHECKPOINTING_INTERVAL, Duration.ofSeconds(2));
conf.set(CheckpointingOptions.CHECKPOINTING_CONSISTENCY_MODE, CheckpointingMode.EXACTLY_ONCE);
conf.set(CheckpointingOptions.CHECKPOINTING_TIMEOUT, Duration.ofSeconds(4));
conf.set(CheckpointingOptions.TOLERABLE_FAILURE_NUMBER, 3); // 1회 실패로 즉시 재시작 루프 방지
conf.set(CheckpointingOptions.ENABLE_UNALIGNED, true);
// 실험에서는 0ms 즉시 전환; 프로덕션에서는 timeout 60s+, aligned-timeout 5-10s 하이브리드 구성
conf.set(CheckpointingOptions.ALIGNED_CHECKPOINT_TIMEOUT, Duration.ofMillis(0));

// Buffer Debloating (인플라이트 버퍼 축소로 스냅샷 팽창 완화)
conf.setString("taskmanager.network.memory.buffer-debloat.enabled", "true");
conf.setString("taskmanager.network.memory.buffer-debloat.target", "500ms");
conf.setString("taskmanager.network.memory.buffer-debloat.samples", "20");
conf.setString("taskmanager.network.memory.buffer-debloat.threshold-percentages", "25");
```

### 3.3 테스트 결과와 프로덕션 4대 제약

`rebalance()` 뒤에 레코드당 `15ms` 지연을 건 느린 싱크를 연결해 소스 백프레셔를 `high`로 만들었습니다(체크포인트 주기 2초, 타임아웃 4초).

| 측정 항목 | Aligned (`fix=false`) | Unaligned + Debloat (`fix=true`) |
| :--- | :--- | :--- |
| **소스 백프레셔 수준** | `high` | `high` (백프레셔 자체는 동일 유지) |
| **체크포인트 성공 / 실패** | 완료 6건 중 성공 3 / 실패 3 (실패율 **50%**, 진행 중 1건 제외) | 성공 13 / 실패 0 (완료율 **100%**) |
| **실패 사유** | `Checkpoint expired before completing.` | 없음 |
| **완료 체크포인트 소요 시간** | `3,860 - 3,978 ms` (4초 타임아웃 직전) | `391 - 905 ms` (**4-10배 단축**) |
| **체크포인트 크기 (`state_size`)** | `0.00 MiB` | **`1.21 - 1.45 MiB`** (인플라이트 버퍼 직렬화) |
| **종료 시점 누적 처리 건수** | `5,459건` (`t=24.2s`) | `2,960건` (`t=24.1s`, 버퍼 축소, 스냅샷 I/O 영향) |

표에서 보듯 `fix=true` 적용 후에도 소스 백프레셔는 여전히 `high`이며, Buffer Debloating(`target=500ms`)에 의한 네트워크 버퍼 축소와 2초 주기 인플라이트 스냅샷 I/O가 겹치며 누적 처리량도 `5,459건 → 2,960건`으로 줄었습니다. 대규모 병렬도(수십-수백) 환경에서는 인플라이트 스냅샷이 수백 MiB-수 GiB까지 커질 수 있으며, 다음 4가지 제약을 함께 관리합니다.

1. **`EXACTLY_ONCE` 모드 전용**: `AT_LEAST_ONCE`에서는 동작하지 않습니다.
2. **버전 업그레이드 복구 불가**: Flink 메이저, 마이너 버전 업그레이드 시 Unaligned Checkpoint에서는 복구할 수 없으며 반드시 Aligned Canonical Savepoint를 거쳐야 합니다.
3. **복구, 리스케일링 지연 및 비-2PC 싱크 중복 호출**: Flink 1.13+에서 Unaligned 기반 리스케일링 자체는 지원되지만, 인플라이트 채널 상태 재분배로 복구 시간이 길어지며 2PC를 지원하지 않는 외부 API, 싱크는 재처리 시 중복 호출이 발생합니다.
4. **Canonical Savepoint는 여전히 Aligned 동작**: 무중단 배포 전 수동 Savepoint를 잡을 때 심한 백프레셔가 걸려 있으면 여전히 타임아웃이 날 수 있어, 평상시에는 `aligned-checkpoint-timeout`(5-10초)을 두는 하이브리드 설정이 표준입니다.

---

## 4. Lab C: RocksDB 상태 폭주, 컴팩션 쓰기 증폭, 그리고 Off-Heap OOM

### 4.1 장애 메커니즘과 `StateTtlConfig` 설정 정밀화

대규모 사용자 세션, 주문 중복 제거, 광고 빈도 제한처럼 키 카디널리티가 끝없이 늘어나는 파이프라인에서 `EmbeddedRocksDBStateBackend`에 TTL을 두지 않으면 로컬 디스크와 원격 증분 체크포인트가 선형으로 폭증합니다.

Flink 1.10 이후 구형 `state.backend.rocksdb.ttl.compaction.filter.enabled` 설정은 deprecated되었으며, 코드에서 `StateTtlConfig` 빌더의 `.cleanupInRocksdbCompactFilter(queryTimeAfterNumEntries, periodicCompactionTime)`을 명시하는 것이 표준입니다. 첫 번째 인자 `1000L`은 컴팩션 도중 **1,000개 엔트리마다** 현재 시각을 재조회해 만료 여부를 판단한다는 뜻입니다(너무 작으면 시스템 콜 오버헤드, 너무 크면 만료 정밀도 저하). 두 번째 인자 `periodicCompactionTime`(Flink 1.18+)은 쓰기가 뜸한 파티션이나 L2/L3 하위 레벨에 머무는 만료 키가 일반 컴팩션 없이 영구 잔류하는 문제를 막기 위해 주기적으로 강제 컴팩션을 유도합니다.

```java
StateTtlConfig ttlConfig = StateTtlConfig.newBuilder(Duration.ofSeconds(10))
    .setUpdateType(StateTtlConfig.UpdateType.OnCreateAndWrite)
    .setStateVisibility(StateTtlConfig.StateVisibility.NeverReturnExpired)
    // 컴팩션 중 1,000개 엔트리마다 시각 재조회 + 쓰기가 뜸한 하위 레벨도 주기적 정리(1.18+)
    .cleanupInRocksdbCompactFilter(1000L, Duration.ofHours(6))
    .build();
desc.enableTimeToLive(ttlConfig);
```

### 4.2 테스트 결과: 톱니 수렴, 지연 회수, 그리고 컴팩션 직후 3배 쓰기 증폭

초당 수천 개의 신규 1KB UUID 키를 65초간 연속 유입시키며 5초마다 증분 체크포인트의 전체 상태 크기(`state_size`)와 실제 원격 업로드 크기(`checkpointed_size`)를 측정했습니다. 로컬 REST 폴링에서는 RocksDB 내부 메트릭이 노출되지 않아 체크포인트 크기 지표로 관측했으며, 프로덕션에서는 `state.backend.rocksdb.metrics.estimate-live-data-size: true`를 켜고 Prometheus 리포터로 로컬 디스크 점유를 병행 관측합니다.

![측정 결과: EmbeddedRocksDB 증분 체크포인트 크기 변화](/assets/image/posts/data-engineering/flink-02-rocksdb-sawtooth-benchmark.svg)

* **No TTL (`fix=false`)**: `8.99 MiB` (`t=0s`) → `120.83 MiB` (`t=20s`) → `204.97 MiB` (`t=35s`) → **`314.52 MiB`** (`t=63s`, 253,869건 갱신)로 상한 없이 직선 증가했습니다.
* **10s TTL + Compaction Filter (`fix=true`)**: 더 많은 갱신(281,807건)을 처리하면서도 `11.63 MiB` → `96.40 MiB` (`t=20s`) → **1차 컴팩션 `83.75 MiB` (`t=25.1s`)** → `168.05 MiB` (`t=40.1s`) → **2차 컴팩션 `83.65 MiB` (`t=45.1s`)** → `167.95 MiB` (`t=60.1s`)로 상한에 수렴했습니다(`fix=false` 최종치 `314.52 MiB` 대비 컴팩션 직후 기준 **73.4% 감소**).

테스트 결과에는 대규모 운영에서 자주 놓치는 **세 가지 함정**이 드러납니다.

1. **쓰기량 기반 지연 회수(Lazy Compaction Reclamation)**: 그래프의 톱니는 20초 타이머가 아니라 **RocksDB L0 SST 파일 개수 임계치(쓰기량)**가 찼을 때 컴팩션이 발동해 만들어진 결과입니다. 피크(`168.1 MiB`)가 바닥(`83.7 MiB`)의 약 2배까지 치솟으므로 로컬 SSD는 정상 상태의 2-2.5배 여유가 필요하며, 트래픽이 끊기는 야간에는 쓰기가 없어 만료된 상태가 수 시간 동안 디스크에 남을 수 있어 `periodicCompactionTime` 설정이 중요합니다.
2. **컴팩션 직후 증분 체크포인트 3배 쓰기 증폭(Write Amplification)**: `fix=true`의 원본 측정 로그에서 평상시 체크포인트당 원격 업로드 크기(`checkpointed_size`)는 **`28.0-28.4 MiB`**였으나, 1차, 2차 컴팩션 직후인 `chk-5`(`t=25.1s`)와 `chk-9`(`t=45.1s`)에서는 **`83.8 MiB`와 `83.7 MiB`로 3배 급증**했습니다. 컴팩션으로 기존 SST 파일이 새로운 L1 SST 파일로 재작성되면서 Flink가 새 파일 전체를 원격 스토리지(GCS/S3)에 재업로드하기 때문입니다. 대규모 상태 잡에서 컴팩션과 체크포인트가 겹치면 네트워크 대역폭과 GCS PUT 트래픽이 순간 폭증합니다.
3. **Processing Time 전용 제약과 Timer Coalescing**: `StateTtlConfig`는 Processing Time만 지원합니다. 장애 복구로 Kafka 과거 오프셋을 대량 리플레이하면 이미 지난 이벤트가 현재 시각으로 다시 쓰이며 TTL이 연장됩니다. Event Time 기준 정밀 만료가 필요해 `KeyedProcessFunction`의 `registerEventTimeTimer()`를 쓸 때는, 수천만 키마다 개별 타이머를 등록하면 Timer State 폭주와 동시 Firing 스파이크가 생기므로 **Timer Coalescing**(예: 1분, 5분 버킷으로 반올림해 묶기)을 적용합니다.

### 4.3 RocksDB 프로덕션 1순위 장애: K8s Off-Heap OOMKilled (Exit 137)

토스, 쿠팡, 네이버 같은 대규모 Flink 운영팀이 디스크 용량보다 더 자주 겪는 장애는 쿠버네티스 컨테이너의 **`OOMKilled (Exit 137)`**입니다. JVM Heap이 아니라 RocksDB의 C++ Native Off-Heap 메모리(Block Cache, Write Buffer/MemTable, Index/Filter Blocks)와 `glibc malloc` 메모리 단편화(Arena 누수)로 프로세스 RSS가 컨테이너 리밋을 넘기며 발생합니다.

**Managed Memory 통제**

* `state.backend.rocksdb.memory.managed: true`(기본값)로 모든 Column Family의 메모리를 Flink Managed Memory 상한 안에 묶습니다.
* 쓰기 버퍼 비중(`write-buffer-ratio`, 기본 0.5)과 인덱스, 필터 우선 풀(`high-prio-pool-ratio`, 기본 0.1)을 워크로드에 맞게 조정합니다.

**`jemalloc` 유지와 JVM Overhead 여유**

* 공식 Flink 이미지는 `glibc malloc` 단편화를 막기 위해 `jemalloc`을 기본 활성화하므로, 커스텀 이미지 빌드 시 `LD_PRELOAD`의 `jemalloc` 설정이 유지되는지 확인합니다.
* `taskmanager.memory.jvm-overhead.fraction`을 기본 0.1에서 0.15-0.2로 넉넉히 두어 Native RSS 스파이크를 흡수합니다.

---

## 5. Google Cloud 운영 아키텍처와 Flink 2.0 ForSt 진화

### 5.1 GCS Checkpointing 연동 확인과 FLIP-306 File Merging

로컬 Flink 1.20.1의 `plugins/gs-fs-hadoop/` 디렉터리에 공식 `flink-gs-fs-hadoop-1.20.1.jar`를 배치하고, `fs.gs.auth.type: APPLICATION_DEFAULT`로 실제 Google Cloud Storage(`gs://<YOUR_BUCKET>/flink-ops-lab/checkpoints`)에 체크포인트 기록을 확인했습니다.

* **로컬 NVMe (`file://`)**: `0.12 MiB` 체크포인트 `12 - 30 ms`
* **원격 GCS (`gs://`, 로컬 WAN `chk-1` 콜드스타트)**: 동일 `0.12 MiB` 체크포인트 **`3,282 ms`**

이 수치는 로컬 PC(WAN)에서 인증, 커넥션 초기화가 포함된 첫 체크포인트(`chk-1`) 1회 측정이므로, 동일 리전 GKE → GCS의 정상 상태(Steady-State) 절대 지연으로 일반화할 수는 없습니다. 다만 동일 리전 GKE 환경에서도 GCS 오브젝트 메타데이터 커밋 비용, API 스로틀링, 그리고 4.2절에서 확인한 컴팩션 직후 SST 재업로드 스파이크가 존재하기 때문에 체크포인트 주기는 대개 **10초-60초**로 두고 `min-pause`를 병행합니다. 또한 Flink 1.20에서는 **FLIP-306 Checkpoint File Merging**(`execution.checkpointing.file-merging.enabled: true`)으로 소형 체크포인트 파일 폭증과 GCS Class A/B API 호출 비용을 줄일 수 있으며, 강제 종료 시 남는 고아 파일을 정리하도록 **GCS Bucket Lifecycle 정책**을 함께 설정합니다.

### 5.2 Google Cloud 프로덕션 구성 (GKE + Local SSD + Flink Operator + BigLake)

![Google Cloud 기반 Apache Flink 운영 아키텍처](/assets/image/posts/data-engineering/flink-03-google-cloud-gke-flink-arch.svg)

Google Cloud에서 Flink를 안정적으로 운영할 때는 다음 4가지 조합이 표준 패턴입니다.

1. **이벤트 백본**: `Google Cloud Managed Service for Apache Kafka` 또는 `Datastream` CDC로 이벤트를 수집합니다.
2. **GKE + Local NVMe SSD + Workload Identity**: 기본 컨테이너 Overlay FS에 RocksDB를 쓰면 I/O 병목과 `DiskPressure` Eviction이 발생합니다. GKE 노드풀에 Local NVMe SSD 기반 `ephemeral-storage`를 붙이고 `emptyDir` 볼륨을 `state.backend.rocksdb.localdir`로 마운트합니다(영구 디스크 PD 대비 IOPS가 높고 비용이 낮은 대신, 파드 재스케줄링 시 GCS에서 상태를 다시 내려받는 리하이드레이션 시간이 소요됩니다). 인증은 정적 JSON 키 없이 **GKE Workload Identity**로 위임합니다.
3. **Operator Autoscaler**: `job.autoscaler.enabled: "true"`와 `jobmanager.scheduler: adaptive`로 부하에 맞춰 병렬도를 조정하되, 잦은 스케일링(Flapping)을 막기 위해 `stabilization.interval`, `metrics.window`, `scale-down.interval`을 명시합니다(소스 병렬도는 Kafka 토픽 파티션 수를 넘을 수 없습니다).
4. **이중 서빙**: Cold 이력 저장은 `BigLake Iceberg REST Catalog`(`GCSFileIO` + 테이블 단위 단기 임시 자격증명인 `vended-credentials`, 체크포인트 완료 시점에 맞춘 Iceberg 스냅샷 2PC 원자적 커밋)로 적재하고, 초저지연 대시보드는 ClickHouse나 BigQuery로 분기합니다.

```yaml
apiVersion: flink.apache.org/v1beta1
kind: FlinkDeployment
metadata:
  name: flink-ops-streaming-pipeline
  namespace: flink-ops
spec:
  image: us-central1-docker.pkg.dev/YOUR_PROJECT/flink-ops/flink-1.20.1-gcs:latest
  flinkVersion: v1_20
  serviceAccount: flink-workload-sa # GKE Workload Identity 바인딩
  flinkConfiguration:
    # RocksDB & Local NVMe SSD + 메모리 안전장치
    state.backend.type: rocksdb
    state.backend.rocksdb.localdir: /var/lib/flink/rocksdb
    state.backend.rocksdb.memory.managed: "true"
    state.backend.rocksdb.metrics.estimate-live-data-size: "true"
    taskmanager.memory.jvm-overhead.fraction: "0.15"

    # GCS Checkpointing + FLIP-306 File Merging + K8s HA
    execution.checkpointing.incremental: "true"
    execution.checkpointing.interval: 10s
    execution.checkpointing.min-pause: 5s
    execution.checkpointing.timeout: 60s
    execution.checkpointing.tolerable-failed-checkpoints: "3"
    execution.checkpointing.externalized-checkpoint-retention: RETAIN_ON_CANCELLATION
    execution.checkpointing.unaligned.enabled: "true"
    execution.checkpointing.aligned-checkpoint-timeout: 5s
    execution.checkpointing.file-merging.enabled: "true"
    taskmanager.network.memory.buffer-debloat.enabled: "true"
    state.checkpoints.dir: gs://YOUR_BUCKET/flink-ops/checkpoints
    state.savepoints.dir: gs://YOUR_BUCKET/flink-ops/savepoints
    high-availability.type: kubernetes
    high-availability.storageDir: gs://YOUR_BUCKET/flink-ops/ha

    # Operator Autoscaler (플랩핑 방지 설정 포함)
    jobmanager.scheduler: adaptive
    job.autoscaler.enabled: "true"
    job.autoscaler.stabilization.interval: 2m
    job.autoscaler.metrics.window: 10m
    job.autoscaler.target.utilization: "0.7"
    job.autoscaler.scale-down.interval: 15m
  jobManager:
    resource: { memory: "2048m", cpu: 1 }
  taskManager:
    resource: { memory: "4096m", cpu: 2 }
    podTemplate:
      spec:
        nodeSelector:
          cloud.google.com/gke-ephemeral-storage-local-ssd: "true"
        containers:
          - name: flink-main-container
            volumeMounts:
              - name: rocksdb-local-ssd
                mountPath: /var/lib/flink/rocksdb
        volumes:
          - name: rocksdb-local-ssd
            emptyDir:
              sizeLimit: 100Gi # DiskPressure Eviction 방어용 상한 지정
  job:
    jarURI: local:///opt/flink/usrlib/flink-ops-playbook.jar
    parallelism: 4
    upgradeMode: last-state # 빠른 복구 우선; 버전 업그레이드, 상태 스키마 변경 시 savepoint 사용
    state: running
```

### 5.3 Flink 2.0+ ForSt 분리형 상태 백엔드의 기술 제약과 도입 경계

Lab C에서 확인했듯 Flink 1.x의 `EmbeddedRocksDBStateBackend`는 상태가 TaskManager 로컬 SSD에 묶여 있어, 수백 GiB-수 TiB 상태 잡에서는 Local SSD 과다 프로비저닝과 리스케일링 시 대규모 SST 다운로드 지연이 피할 수 없습니다.

2025년 3월 출시된 **Apache Flink 2.0**(FLIP-423-428)과 후속 2.x 릴리스는 **ForSt(For Streaming)** 분리형 상태 백엔드를 도입해 기본 상태 저장소를 GCS, S3에 직접 두고 로컬 디스크는 캐시로만 쓰는 구조로 전환했습니다. ForSt는 네 가지 구조적 제약 위에서 동작합니다.

1. **Async State API v2 (`StateFuture`) 필수**: ForSt의 비동기 원격 I/O 이점은 내부 연산자가 단계적으로 비동기 전환 중인 Flink SQL이나, 신규 **Asynchronous State API(FLIP-424/425)**로 재작성한 DataStream 잡에서만 발휘됩니다. 기존 동기식 DataStream State API 그대로 ForSt를 쓰면 원격 읽기마다 스레드가 블로킹되어 오히려 레이턴시가 악화될 수 있습니다.
2. **새로운 병목: 원격 스토리지 API 비용과 Tail Latency**: 로컬 디스크 의존성은 줄지만, 로컬 캐시 미스 시 GCS/S3 GET, PUT, LIST 호출 비용과 Tail Latency가 새 병목이 되므로 `state.backend.forst.cache.*` 계층 튜닝이 필수입니다.
3. **2.0 Breaking Changes**: Legacy `SourceFunction`/`SinkFunction` 완전 제거, Java 17+ 필수(Java 11 드롭), 기존 1.x Savepoint 호환성 단절 등 마이그레이션 비용이 큽니다.
4. **현실적 도입 경계**: Flink 2.0.0 시점의 ForSt는 초기 검증 단계였고 2.1-2.2를 거치며 SQL 커버리지와 안정성이 확장되는 과도기입니다. 상태 크기가 TaskManager당 수십 GiB 이하이고 리스케일링 빈도가 낮다면 검증된 **1.20 LTS + GKE Local SSD** 조합이 운영 부담이 적고, 수백 GiB-수 TiB 상태에 잦은 오토스케일링이 필요한 신규 Flink SQL 파이프라인부터 2.x ForSt를 파일럿하는 전략이 현실적입니다.

---

## 참고 자료

* [Apache Flink 1.20 Docs: Generating Watermarks & Idleness](https://nightlies.apache.org/flink/flink-docs-release-1.20/docs/dev/datastream/event-time/generating_watermarks/)
* [Apache Flink 1.20 Docs: Checkpointing under Backpressure (Unaligned Checkpoints & Buffer Debloating)](https://nightlies.apache.org/flink/flink-docs-release-1.20/docs/ops/state/checkpointing_under_backpressure/)
* [Apache Flink 1.20 Docs: Working with State & State TTL](https://nightlies.apache.org/flink/flink-docs-release-1.20/docs/dev/datastream/fault-tolerance/state/)
* [Apache Flink 1.20 Docs: State Backends (EmbeddedRocksDB)](https://nightlies.apache.org/flink/flink-docs-release-1.20/docs/ops/state/state_backends/)
* [Apache Flink 1.20 Docs: Google Cloud Storage FileSystem (`flink-gs-fs-hadoop`)](https://nightlies.apache.org/flink/flink-docs-release-1.20/docs/deployment/filesystems/gcs/)
* [Apache Flink Kubernetes Operator Docs: Autoscaler](https://nightlies.apache.org/flink/flink-kubernetes-operator-docs-main/docs/custom-resource/autoscaler/)
* [Apache Flink Blog: Apache Flink 2.0.0: A New Era of Real-Time Data Processing (ForSt)](https://flink.apache.org/2025/03/24/apache-flink-2.0.0-a-new-era-of-real-time-data-processing/)
* [Google Cloud Docs: Managed Service for Apache Kafka Overview](https://cloud.google.com/managed-service-for-apache-kafka/docs/overview)
* [Google Cloud BigLake (Lakehouse)](https://cloud.google.com/products/lakehouse)
