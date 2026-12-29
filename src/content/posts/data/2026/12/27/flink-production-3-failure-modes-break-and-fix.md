---
title: '[Apache Flink 실전 1/2] 3대 장애 Break-and-Fix, 메모리 모델, Flink SQL 튜닝'
pubDatetime: 2026-12-27T09:00:00+0900
description: Apache Flink 1.20.1 LTS 실제 클러스터에서 재현한 프로덕션 3대 장애(유휴 파티션 워터마크 정체와 Late
  DLQ 150건 격리, 백프레셔 체크포인트 타임아웃, RocksDB 상태 폭주 및 컴팩션 3배 쓰기 증폭)와 TaskManager 6개 메모리
  영역, RocksDB Off-Heap OOM, Hot-Key Skew, Flink SQL 튜닝을 정리했습니다.
categories:
- data
tags:
- Apache Flink
- Streaming
- RocksDB
- Flink SQL
- Checkpoints
- Watermark
- OOM
- Data Skew
series: apache-flink
seriesOrder: 1
---

전체 데이터 팀 기준으로 보면 Apache Flink는 대중적인 도구가 아닙니다. 대다수 기업은 15분-1시간 증분 배치(BigQuery, Snowflake, dbt)나 관리형 Cloud Dataflow, 단순 Kafka Consumer로 요구사항을 충족합니다. 그러나 초당 수만 건 이상의 이벤트에서 상태(State)를 유지하며 수 초 이내에 집계, 조인, 이상 탐지를 처리해야 하는 환경에서는 기존 배치나 단순 컨슈머만으로 지연과 상태 일관성 요구를 맞추기 어렵습니다.

국내에서도 토스, 네이버, 카카오, 우아한형제들, 당근처럼 대규모 실시간 정산, CDC, 광고 빈도 제한(Frequency Capping), 실시간 추천과 이벤트 팬아웃 파이프라인을 운영하는 조직들이 공개 기술 블로그와 컨퍼런스를 통해 Flink 운영 사례를 공유하고 있습니다. 토스는 Kafka와 Flink 스택에 RocksDB 메모리, 컴팩션 튜닝을 적용해 광고 Frequency Capping 집계를 일주일 단위까지 확장했고, 네이버는 네이버페이의 대규모 DB CDC 복제 파이프라인과 실시간 광고 집계(Flink + Paimon)에 도입했습니다. 카카오는 Flink CDC와 Iceberg 적재 및 쿠버네티스 기반 실시간 로그 플랫폼을, 우아한형제들은 실시간 마케팅과 반응형 추천 파이프라인을 운영 사례로 공개했습니다. 당근 역시 하루 160억 건 규모의 실시간 Event Bus(`Broadcast State`)와 Flink Kubernetes Operator 기반의 MongoDB CDC 체크포인트 자동 복구 체계를 공유했습니다.

현업 스트리밍 팀이 자주 부딪히는 병목은 크게 네 가지입니다. 상태 크기와 복구 시간의 결합, 백프레셔로 인한 체크포인트 연쇄 붕괴, RocksDB Native Off-Heap 메모리 OOMKilled(Exit 137), 그리고 배포, 스키마 변경 시 Savepoint 호환성 문제입니다. 2025년 3월 Apache Flink 2.0이 출시된 이후 2.x 생태계가 확산 중이지만, 2.0에서 구형 `SourceFunction`/`SinkFunction`이 제거되고 Java 17 이상이 강제되며 Savepoint 호환성이 단절된 탓에, 2026년 말 현재 대다수 프로덕션 자산은 여전히 **Flink 1.20 LTS** 위에서 운영됩니다.

이번 2부작 시리즈는 앞선 [데이터 엔지니어링 3편](/data/2026/12/18/data-engineering-roadmap-and-reference-architectures/)에서 체크리스트로만 짚었던 Flink 운영 이슈를 실제 테스트와 프로덕션 설정 수준까지 풀어냅니다. 1편에서는 로컬 Flink 클러스터에서 재현한 3대 장애와 TaskManager 메모리 모델, RocksDB OOM, Hot-Key Skew, Flink SQL 튜닝을 다룹니다.

<!--more-->

---

## 1. 실험 환경과 경계 조건, 3대 장애 요약

모든 수치는 로컬 Apache Flink `1.20.1` (`cb1e7b5`, `taskmanager.numberOfTaskSlots: 4`, `taskmanager.memory.process.size: 2048m`) 클러스터에서 별도 작성한 Java DataStream 테스트 잡(`FlinkOpsPlaybookJob`)에 `--scenario`와 `--fix` 플래그만 바꾸어 실행하고, Flink REST API(`/jobs/{id}/checkpoints`, `/vertices/{id}/metrics`, `/backpressure`)로 수집한 결과입니다(프로덕션 신규 배포 시에는 2026년 12월 기준 최신 1.20 LTS 패치인 `1.20.4` 적용을 전제로 합니다). 용량 단위는 바이너리 기준인 **MiB**(`1024^2` 바이트)로 통일했습니다.

**실험 환경의 경계 조건**: 로컬 환경 제약으로 단일 TaskManager와 OpenJDK 11을 사용했습니다. 프로덕션 표준 런타임은 Java 17(G1GC/ZGC, Flink 2.0+ 필수)이며, 단일 TaskManager 환경은 멀티 노드 간 TCP/Netty 네트워크 셔플, 실제 Kafka 브로커 멀티 파티션 할당, 대용량 RocksDB Managed Memory 경합이 프로덕션과 다릅니다. 아래 수치는 장애 메커니즘과 상대적 패턴을 재현한 결과이며, 실제 절대 지연과 용량은 프로덕션 환경에서 별도로 측정합니다.

![Apache Flink 프로덕션 3대 장애 메커니즘과 트레이드오프](/assets/image/posts/data-engineering/flink-01-3-failure-modes-overview.svg)

| 장애 시나리오 | 장애 상태 (`fix=false`) | 처방 적용 후 (`fix=true`) | 운영 부작용 및 주의점 (Trade-off) |
| :--- | :--- | :--- | :--- |
| **Lab A: 유휴 파티션 워터마크 정체** | 21초 이상 윈도우 방출 `0건` 정체 후 재개 시 36개 일괄 폭주 | `withIdleness(5s)` 적용 후 유휴 정체 해소(누적 `16 → 36건`), 지연 이벤트 `150/150건` DLQ 격리 | 일시 지연 파티션의 Late Data 드롭 위험 및 `allowedLateness` 재방출 중복 위험(DLQ, 멱등 싱크 필수) |
| **Lab B: 백프레셔 체크포인트 타임아웃** | 종료 시점 완료 6건 중 성공 3 / 실패 3(실패율 50%, 진행 중 1건 제외), 완료 건도 `3,860-3,978ms` | Unaligned + Buffer Debloating 적용 후 `13/13` 완료(100%), `391-905ms` | 오퍼레이터 상태 `0.00 MiB`인데 인플라이트 버퍼 직렬화로 스냅샷 `1.21-1.45 MiB` 증가, 처리량 감소(`5,459 → 2,960`) |
| **Lab C: RocksDB 상태 폭주** | No TTL 기준 63초 만에 `8.99 MiB → 314.52 MiB` 선형 폭증 | 10s TTL + Compaction Filter 적용 후 `83.7-168.1 MiB` 톱니 상한 수렴 | 만료 즉시 삭제되지 않고 컴팩션 시점까지 지연 회수(피크 약 2배 디스크 여유), 컴팩션 직후 증분 업로드 크기 **3배 스파이크**(`28.0-28.4 → 83.8 MiB`) |

`FlinkOpsPlaybookJob` 전체 Java 소스, `pom.xml`, Maven 미설치 환경용 빌드 스크립트(`scripts/build_jar.sh`), REST API 메트릭 수집 하네스(`scripts/run_benchmarks.py`)는 [hajekim/blog-labs/apache-flink-production](https://github.com/hajekim/blog-labs/tree/main/apache-flink-production)에 공개해 두었습니다.

```bash
git clone https://github.com/hajekim/blog-labs.git
cd blog-labs/apache-flink-production
uv run pytest -v

# 로컬 Flink 1.20.x 클러스터에서 Lab A/B/C 재현
export FLINK_HOME="/path/to/flink-1.20.4"
bash scripts/build_jar.sh # 또는 mvn clean package
uv run python scripts/run_benchmarks.py --scenarios idle,backpressure,state-ttl
```

---

## 2. Lab A: 유휴 파티션 워터마크 정체와 Late Data DLQ

### 2.1 장애 메커니즘과 FLIP-27 KafkaSource의 차이

Flink의 이벤트 시간(Event Time) 윈도우는 업스트림에서 들어오는 워터마크 중 **최솟값**(`min`)을 기준으로 전진합니다. Kafka 토픽에 여러 파티션이 있고 트래픽이 적은 새벽 시간대나 특정 지역 파티션 하나에 메시지가 끊기면, 나머지 파티션에 초당 수천 건이 들어와도 전체 워터마크가 멈춥니다. 결과적으로 집계와 경보가 정지했다가, 유휴 파티션에 뒤늦게 메시지 1건이 들어오는 순간 쌓여 있던 수십 개의 윈도우가 한꺼번에 쏟아지며 다운스트림 DB에 스파이크를 일으킵니다.

실무에서 주의할 지점은 **워터마크 할당 위치**입니다. 보통 병렬도보다 Kafka 파티션 수가 많습니다(예: 파티션 32개, 병렬도 8 → 서브태스크당 4개 파티션). Flink 1.20의 FLIP-27 `KafkaSource`를 쓸 때 `env.fromSource(kafkaSource, strategy, ...)`로 `WatermarkStrategy`를 직접 넘기면 **개별 파티션(Split) 단위**로 워터마크와 idleness를 추적합니다. 반면 구형 `SourceFunction`이나 다운스트림 `.assignTimestampsAndWatermarks(strategy)`로 붙이면 **서브태스크 단위**로만 동작하므로, 같은 서브태스크 안의 4개 파티션 중 1개만 살아 있어도 나머지 유휴 파티션의 워터마크 정체를 감지하지 못합니다.

### 2.2 처방 코드: `withIdleness`, `withWatermarkAlignment`, Late Data 방어

`withIdleness()`만 단독으로 쓰면 빠른 파티션이 앞서나가며 느린 파티션의 정상 데이터를 대량 Late Drop시키거나 윈도우 상태를 폭증시킬 수 있습니다. Flink 1.15+에서 도입된 **Watermark Alignment**(`withWatermarkAlignment`, FLIP-182/217)를 함께 두어 파티션 간 최대 워터마크 편차(Drift)를 제한합니다. 다만 단일 파티션에 과거 타임스탬프가 오염되어 있거나 장시간 지연이 걸리면 정상 파티션 소비까지 함께 일시 정지될 수 있습니다. 장애 복구 시 완화할 수 있도록 `maxAllowedWatermarkDrift`는 코드에 하드코딩하지 않고 외부 설정 파라미터로 주입합니다. `withIdleness` 임계치는 가장 한산한 파티션의 평시 메시지 간격(p99)보다 넉넉하게(예: 1-5분) 잡는 것이 실무 기준입니다.

또한 `allowedLateness`를 켜면 이미 닫힌 윈도우에 지연 레코드가 도착할 때마다 윈도우가 **재방출**(Late Firing)됩니다. 다운스트림 싱크(ClickHouse, RDB, Kafka)가 멱등 Upsert나 Retraction을 지원하지 않으면 매출, 정산 수치가 중복 집계됩니다. 멱등 싱크가 없는 환경에서는 `allowedLateness` 대신 `sideOutputLateData`로 지연 레코드를 DLQ 토픽에 격리합니다. 주의할 점은 `WindowOperator` 내부 구현상 `sideOutputLateData`를 설정하면 지연 레코드가 Side Output으로 라우팅되면서 기본 `numLateRecordsDropped` 메트릭은 `0`으로 유지된다는 사실입니다. 따라서 DLQ를 쓸 때는 DLQ 싱크 출력량이나 커스텀 카운터(예: Lab A의 `late_dlq`)에 알람을 걸고, `numLateRecordsDropped`는 Side Output 없이 지연 레코드를 폐기하는 파이프라인에서만 알람 지표로 씁니다.

```java
WatermarkStrategy<OrderEvent> strategy = WatermarkStrategy
    .<OrderEvent>forBoundedOutOfOrderness(Duration.ofSeconds(2))
    .withTimestampAssigner((event, ts) -> event.eventTimeMs)
    .withIdleness(Duration.ofSeconds(5)) // 프로덕션에서는 한산 파티션 p99 간격 이상(1-5분) 설정
    .withWatermarkAlignment("orders-group", Duration.ofSeconds(params.getLong("watermark.max-drift-sec", 20L)), Duration.ofSeconds(1));

// 실무에서는 FLIP-27 KafkaSource에 strategy를 직접 전달해 Split(파티션) 단위 추적 활성화
DataStream<OrderEvent> stream = env.fromSource(kafkaSource, strategy, "kafka-orders");

SingleOutputStreamOperator<String> windowed = stream
    .keyBy(e -> e.orderId) // partitionId 키잉은 스큐 안티패턴이므로 비즈니스 키 사용
    .window(TumblingEventTimeWindows.of(Duration.ofSeconds(5)))
    .allowedLateness(Duration.ofSeconds(2)) // 재방출 시 다운스트림 멱등 Upsert 전제
    .sideOutputLateData(LATE_DLQ_TAG)       // 허용 지연 초과분은 DLQ로 격리
    .process(new WindowCountProcessFunction());
```

### 2.3 테스트 결과 비교 (DLQ 150건 격리 확인)

로컬 테스트 잡(4개 서브태스크가 각 1개 파티션에 1:1 매핑)에서 3번 파티션을 유휴 상태로 멈춘 뒤, 재개 시점에 과거 타임스탬프(`now - 16s`) 지연 이벤트 150건을 주입해 윈도우 방출과 Side Output DLQ 카운터를 수집했습니다.

**`fix=false` (기본 워터마크)**

* `t=4.0s`부터 `t=25.2s`까지 **21초 이상** `window_emitted = 0`이 유지되며 워터마크가 정지했습니다.
* 3번 파티션이 재개된 `t=29.2s`에 누적된 윈도우 **36개가 단일 버스트로 한꺼번에 방출**되었습니다.

**`fix=true` (`withIdleness(5s)` + `allowedLateness(2s)` + `sideOutputLateData`)**

* 3번 파티션이 5초 시점부터 18초까지 유휴 상태인 동안에도 나머지 파티션의 워터마크가 전진하며 `t=15.1s`에 누적 `16개`, `t=27.2s`에 누적 `36개` 윈도우가 정상 방출되었습니다.
* `t=18s` 재개 시점에 주입된 `now - 16s` 지연 이벤트 150건은 이미 닫힌 윈도우와 `allowedLateness(2s)` 경계를 넘어섰기 때문에 유실되지 않고 **`late_dlq = 150`건 전량이 Side Output DLQ로 격리**되었습니다.

---

## 3. Lab B: 백프레셔 시 Aligned Checkpoint 타임아웃과 Unaligned Checkpoints

### 3.1 장애 메커니즘과 근본 원인 진단 순서

기본 Aligned Checkpoint는 데이터 스트림에 삽입된 체크포인트 배리어(Barrier)가 인플라이트(In-flight) 레코드 뒤를 따라 이동합니다. 다운스트림 싱크(ClickHouse, 외부 API, DB)가 느려져 네트워크 버퍼가 가득 차는 백프레셔(Backpressure)가 걸리면 배리어가 버퍼에 갇혀 오퍼레이터까지 도달하지 못합니다. 여기에 `execution.checkpointing.tolerable-failed-checkpoints` 기본값이 `0`이기 때문에, 백프레셔로 체크포인트가 1회만 타임아웃되어도 잡 전체가 재시작 루프에 빠집니다.

**Unaligned Checkpoints**는 느린 싱크나 병목 구간에서도 체크포인트를 완료시켜 대규모 리플레이 악순환을 막는 안전장치입니다. 백프레셔 자체를 줄이려면 먼저 `busyTimeMsPerSecond`, `backPressuredTimeMsPerSecond`, `outPoolUsage`와 Flink Web UI Flame Graph로 병목 오퍼레이터를 찾고, 외부 호출은 `AsyncDataStream.unorderedWait` 비동기 I/O, 싱크는 벌크 배치 플러시, 편향 키는 Salting이나 Local-Global Aggregation으로 원인을 해소합니다.

### 3.2 처방 코드 (Flink 1.20 설정 기준)와 Buffer Debloating

Flink 1.20에서는 구형 `org.apache.flink.streaming.api.CheckpointingMode`와 `enableUnalignedCheckpoints()`가 deprecated되고 `org.apache.flink.core.execution.CheckpointingMode` 및 `CheckpointingOptions` 기반 설정으로 전환되었습니다. 잡 코드에서 `Configuration`을 생성한 경우 반드시 `StreamExecutionEnvironment.getExecutionEnvironment(conf)`로 넘겨 바인딩해야 적용됩니다. 백프레셔 시 버퍼 크기를 동적으로 줄이는 Buffer Debloating(`taskmanager.network.memory.buffer-debloat.*`)은 TaskManager 기동 옵션이므로, Session 클러스터에서는 잡 코드가 아니라 `config.yaml`이나 `FlinkDeployment` 레벨에서 설정해야 반영됩니다.

```java
// 1. 잡 레벨 체크포인트 설정 (Flink 1.20+ CheckpointingOptions 기준)
Configuration conf = new Configuration();
conf.set(CheckpointingOptions.CHECKPOINTING_INTERVAL, Duration.ofSeconds(2));
conf.set(CheckpointingOptions.CHECKPOINTING_CONSISTENCY_MODE, CheckpointingMode.EXACTLY_ONCE);
conf.set(CheckpointingOptions.CHECKPOINTING_TIMEOUT, Duration.ofSeconds(4));
conf.set(CheckpointingOptions.TOLERABLE_FAILURE_NUMBER, 3); // 1회 실패로 즉시 재시작 루프 방지
conf.set(CheckpointingOptions.ENABLE_UNALIGNED, true);
// 실험에서는 0ms 즉시 전환; 프로덕션에서는 timeout 60s+, aligned-timeout 5-10s 하이브리드 구성
conf.set(CheckpointingOptions.ALIGNED_CHECKPOINT_TIMEOUT, Duration.ofMillis(0));

StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment(conf);
```

```yaml
# 2. TaskManager 기동 설정 (config.yaml / FlinkDeployment)
# Buffer Debloating: 인플라이트 버퍼 축소로 Unaligned 스냅샷 팽창 완화
taskmanager.network.memory.buffer-debloat.enabled: "true"
taskmanager.network.memory.buffer-debloat.target: 500ms
taskmanager.network.memory.buffer-debloat.samples: "20"
taskmanager.network.memory.buffer-debloat.threshold-percentages: "25"
```

### 3.3 테스트 결과와 프로덕션 4대 제약

`rebalance()` 뒤에 레코드당 `15ms` 지연을 건 느린 싱크를 연결해 소스 백프레셔를 `high`로 만들었습니다(체크포인트 주기 2초, 타임아웃 4초).

| 측정 항목 | Aligned (`fix=false`) | Unaligned + Debloat (`fix=true`) |
| :--- | :--- | :--- |
| **소스 백프레셔 수준** | `high` | `high` (백프레셔 자체는 동일 유지) |
| **체크포인트 성공 / 실패** | 완료 6건 중 성공 3 / 실패 3 (실패율 **50%**, 진행 중 1건 제외) | 성공 13 / 실패 0 (완료율 **100%**) |
| **실패 사유** | `Checkpoint expired before completing.` | 없음 |
| **완료 체크포인트 소요 시간** | `3,860-3,978ms` (4초 타임아웃 직전) | `391-905ms` (**4-10배 단축**) |
| **체크포인트 크기 (`state_size`)** | `0.00 MiB` | **`1.21-1.45 MiB`** (인플라이트 버퍼 직렬화) |
| **종료 시점 누적 처리 건수** | `5,459건` (`t=24.2s`) | `2,960건` (`t=24.1s`, 버퍼 축소, 스냅샷 I/O 영향) |

표에서 보듯 `fix=true` 적용 후에도 소스 백프레셔는 여전히 `high`이며, Buffer Debloating(`target=500ms`)에 의한 네트워크 버퍼 축소와 2초 주기 인플라이트 스냅샷 I/O가 겹치며 누적 처리량도 `5,459건 → 2,960건`으로 줄었습니다. 대규모 병렬도(수십-수백) 환경에서는 인플라이트 스냅샷이 수백 MiB-수 GiB까지 커질 수 있으며, 다음 4가지 제약을 함께 관리합니다.

1. **`EXACTLY_ONCE` 모드 전용**: `AT_LEAST_ONCE`에서는 동작하지 않습니다.
2. **버전 업그레이드 복구 불가**: Flink 메이저, 마이너 버전 업그레이드 시 Unaligned Checkpoint에서는 복구할 수 없으며 반드시 Aligned Canonical Savepoint를 거쳐야 합니다.
3. **복구, 리스케일링 지연 및 2PC 미지원 싱크 중복 호출**: Flink 1.13+에서 Unaligned 기반 리스케일링 자체는 지원되지만, 인플라이트 채널 상태 재분배로 복구 시간이 길어지며 2PC를 지원하지 않는 외부 API, 싱크는 재처리 시 중복 호출이 발생합니다.
4. **Canonical Savepoint는 여전히 Aligned 동작**: 무중단 배포 전 수동 Savepoint를 잡을 때 심한 백프레셔가 걸려 있으면 여전히 타임아웃이 날 수 있어, 평상시에는 `aligned-checkpoint-timeout`(5-10초)을 두는 하이브리드 설정이 표준입니다.

---

## 4. Lab C: RocksDB 상태 폭주, 지연 회수, 컴팩션 3배 쓰기 증폭

### 4.1 장애 메커니즘과 `StateTtlConfig` 세부 설정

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

테스트 결과에는 대규모 운영에서 자주 놓치는 **네 가지 함정**이 드러납니다.

1. **쓰기량 기반 지연 회수(Lazy Compaction Reclamation)**: 그래프의 톱니는 고정 시간(20초) 타이머가 아닌 쓰기량 기준입니다. **RocksDB L0 SST 파일 개수 임계치**가 찰 때마다 컴팩션이 발동하며 나타난 패턴입니다. 피크(`168.1 MiB`)가 바닥(`83.7 MiB`)의 약 2배까지 치솟으므로 로컬 SSD는 정상 상태의 2-2.5배 여유가 필요하며, 트래픽이 끊기는 야간에는 쓰기가 없어 만료된 상태가 수 시간 동안 디스크에 남을 수 있어 `periodicCompactionTime` 설정이 중요합니다.
2. **컴팩션 직후 증분 체크포인트 3배 쓰기 증폭(Write Amplification)**: `fix=true`의 원본 측정 로그에서 평상시 체크포인트당 원격 업로드 크기(`checkpointed_size`)는 `28.0-28.4 MiB`였으나, 1차, 2차 컴팩션 직후인 `chk-5`(`t=25.1s`)와 `chk-9`(`t=45.1s`)에서는 **`83.8 MiB`와 `83.7 MiB`로 3배 급증**했습니다. 컴팩션으로 기존 SST 파일이 새로운 L1 SST 파일로 재작성되면서 Flink가 새 파일 전체를 원격 스토리지(GCS/S3)에 재업로드하기 때문입니다. 대규모 상태 잡에서 컴팩션과 체크포인트가 겹치면 네트워크 대역폭과 GCS PUT 트래픽이 순간 폭증합니다.
3. **Processing Time 전용 제약**: `StateTtlConfig`는 Processing Time만 지원합니다. 장애 복구로 Kafka 과거 오프셋을 대량 리플레이하면 이미 지난 이벤트가 현재 시각으로 다시 쓰이며 TTL이 연장됩니다.
4. **Event Time 타이머 폭주 방어 (`Timer Coalescing`과 `Timer Service`)**: Event Time 기준 정밀 만료가 필요해 `KeyedProcessFunction`의 `registerEventTimeTimer()`를 쓸 때는, 수천만 키마다 개별 타이머를 등록하면 Timer State 폭주와 동시 Firing 스파이크가 생깁니다. 이때 `long bucketTs = ((eventTs / 60_000L) + 1) * 60_000L;`처럼 1분, 5분 버킷으로 반올림해 묶는 **Timer Coalescing**을 적용합니다. 또한 `state.backend.rocksdb.timer-service.factory` 기본값인 `ROCKSDB`는 디스크 I/O가 증가하는 대신 메모리가 안전하고, `HEAP`으로 바꾸면 Firing이 빨라지지만 수천만 타이머가 쌓일 때 JVM Heap OOM 위험이 생깁니다.

---

## 5. TaskManager 6개 메모리 영역과 RocksDB, DirectBuffer OOM 튜닝

대규모 Flink 운영 환경에서 디스크 용량과 함께 자주 발생하는 장애는 쿠버네티스 컨테이너의 `OOMKilled (Exit 137)`과 Netty 셔플 구간의 `OutOfMemoryError: Direct buffer memory`입니다. JVM Heap만 보면 문제가 없어 보이는데 파드가 계속 죽는 이유는 Flink TaskManager 프로세스 메모리가 6개 영역으로 나뉘며 Off-Heap 비중이 매우 크기 때문입니다.

![Flink TaskManager 6개 메모리 영역과 OOM 장애 지점](/assets/image/posts/data-engineering/flink-04-taskmanager-memory-model.svg)

### 5.1 TaskManager 6개 메모리 영역 분해

| 메모리 영역 | 설정 키 | 기본 비중/크기 | 주요 용도 및 OOM 증상 |
| :--- | :--- | :--- | :--- |
| **1. Task + Framework Heap** | `taskmanager.memory.task.heap.size` | 잔여분 (약 25-30%) | 사용자 객체, 윈도우 컬렉션, HashMap 상태 백엔드. 부족 시 `Java heap space` 및 GC Pause 폭증 |
| **2. Managed Memory** | `taskmanager.memory.managed.fraction` | 기본 `0.4` (40%) | RocksDB Block Cache, Write Buffer(MemTable), Index/Filter Blocks 할당 풀 (Native Off-Heap) |
| **3. Network Memory** | `taskmanager.memory.network.fraction` | 기본 `0.1` (min 64m, max 1g) | `keyBy`, `rebalance` 셔플용 Netty 버퍼 풀. 병렬도 상승 시 `Insufficient number of network buffers` 주원인 |
| **4. Task / Framework Off-Heap** | `taskmanager.memory.task.off-heap.size` | Task `0m` / Framework `128m` | 외부 커넥터(Kafka, GCS, ClickHouse)와 Netty Direct ByteBuffer 풀. 한도 초과 시 `DirectBufferMemory OOM` |
| **5. JVM Metaspace** | `taskmanager.memory.jvm-metaspace.size` | 기본 `256m` | 로드된 클래스 메타데이터. Flink SQL 동적 코드 생성(Janino)이 많으면 `384m-512m` 상향 필요 |
| **6. JVM Overhead** | `taskmanager.memory.jvm-overhead.fraction` | 기본 `0.1` (min 192m, max 1g) | 스레드 스택, JNI, Native allocator 단편화 완충 영역. 부족 시 **`OOMKilled (Exit 137)`** |

### 5.2 Exit 137(RocksDB Native RSS) vs DirectBufferMemory OOM 대응

**Case A: K8s OOMKilled (Exit Code 137) 대응**

* `state.backend.rocksdb.memory.managed: true`(기본값)를 유지해 모든 Column Family의 메모리를 Managed Memory 상한 안에 묶습니다.
* 공식 Flink 이미지는 `glibc malloc`의 멀티스레드 Arena 누수(메모리 단편화)를 막기 위해 `jemalloc`을 `LD_PRELOAD`로 활성화합니다. 커스텀 이미지를 만들 때 `jemalloc`이 빠지지 않도록 확인하고, `glibc`를 써야 하는 환경이라면 `MALLOC_ARENA_MAX=2`를 환경 변수로 제한합니다.
* `taskmanager.memory.jvm-overhead.fraction`을 `0.15-0.20`으로 늘리고 `jvm-overhead.max` 상한도 함께 올려 Native RSS 스파이크를 흡수합니다.

**Case B: Network Buffer 부족 vs `DirectBufferMemory OOM` 구분 대응**

* 병렬도가 64-256 이상으로 커지며 태스크 간 네트워크 채널 수가 급증하면 `IOException: Insufficient number of network buffers`가 발생합니다. 이 경우 `taskmanager.memory.network.fraction`을 `0.15-0.20`으로, `taskmanager.memory.network.max`를 `2g` 이상으로 상향하고 `buffer-debloat.enabled: true`를 병행합니다.
* 반면 `java.lang.OutOfMemoryError: Direct buffer memory`는 외부 커넥터(Kafka, GCS, ClickHouse 등)나 Netty가 JVM `-XX:MaxDirectMemorySize`(`framework.off-heap + task.off-heap + network`) 한도를 초과해 Direct ByteBuffer를 할당할 때 발생합니다. 기본 `task.off-heap.size`가 `0m`이므로 해당 값을 `256m-512m` 이상으로 증설하거나 `framework.off-heap.size`를 늘려 해결합니다.

### 5.3 RocksDB 실전 튜닝: 선언적 `config.yaml` 우선과 커스텀 팩토리

Flink 1.20에서는 `state.backend.rocksdb.memory.managed: "true"`가 켜져 있으면 `cacheIndexAndFilterBlocks(true)`와 `pinL0FilterAndIndexBlocksInCache(true)`가 자동 활성화되며, 스레드 수, 열린 파일 상한, 컴팩션 스타일, Bloom Filter까지 대부분 `config.yaml` 선언적 키만으로 제어할 수 있습니다.

특히 `state.backend.rocksdb.files.open` 기본값인 `-1`(무제한)은 파일 열기, 닫기 오버헤드를 줄여 주지만, 수만 개의 SST 파일이 쌓이는 대규모 상태 잡에서는 Block Cache 바깥 Native 메모리에 각 SST의 `TableReader` 메타데이터가 누적되어 Exit 137(Native RSS OOM)의 원인이 됩니다. OOM 방어가 필요한 프로덕션 환경에서는 `-1` 대신 상한(`1000-5000` 수준)을 명시하는 편이 안전합니다.

```yaml
# config.yaml (1차 권장: Flink 1.20 선언적 RocksDB 튜닝 및 선택적 메트릭)
state.backend.type: rocksdb
state.backend.rocksdb.predefined-options: FLASH_SSD_OPTIMIZED
state.backend.rocksdb.memory.managed: "true"
state.backend.rocksdb.memory.write-buffer-ratio: "0.5"
state.backend.rocksdb.memory.high-prio-pool-ratio: "0.1"
state.backend.rocksdb.thread.num: "4"           # TM vCPU 수에 맞춰 조정
state.backend.rocksdb.files.open: "2000"        # -1(무제한) 대신 상한을 두어 TableReader Native RSS 방어
state.backend.rocksdb.compaction.style: LEVEL   # 읽기 균형형 LEVEL, 쓰기 집중형은 UNIVERSAL 검토
state.backend.rocksdb.use-bloom-filter: "true"  # 포인트 조회 SST I/O 절감

# RocksDB 내부 메트릭은 기본 비활성(OFF)이므로 필요한 DB Property만 선택 활성화 (JNI 오버헤드 주의)
state.backend.rocksdb.metrics.estimate-live-data-size: "true"
state.backend.rocksdb.metrics.cur-size-all-mem-tables: "true"
state.backend.rocksdb.metrics.compaction-pending: "true"
state.backend.rocksdb.metrics.num-files-at-level0: "true"
state.backend.rocksdb.metrics.is-write-stopped: "true"
state.backend.rocksdb.metrics.block-cache-capacity: "true"
state.backend.rocksdb.metrics.block-cache-usage: "true"
state.backend.rocksdb.metrics.block-cache-pinned-usage: "true"
```

위 옵션을 켠 항목은 Prometheus에 `flink_taskmanager_job_task_operator_rocksdb_*` 접두사로 노출됩니다. `cur_size_all_mem_tables`(쓰기 버퍼 점유), `block_cache_usage` / `block_cache_pinned_usage`(캐시 사용량 및 고정 비율), `num_files_at_level0`과 `is_write_stopped`(Write Stall 임박 여부)를 기준으로 `write-buffer-ratio`와 `high-prio-pool-ratio`를 조정합니다.

선언적 키로 노출되지 않는 L0 Write Stall 임계치 상향(`setLevel0SlowdownWritesTrigger`)이나 커스텀 `BloomFilter` 비트 수 조정이 필요할 때만 `ConfigurableRocksDBOptionsFactory`를 구현해 `state.backend.rocksdb.options-factory`에 바인딩합니다. 이때 JNI Native 객체는 반드시 `handlesToClose`에 등록해 태스크 재시작 시 메모리 누수를 막고, `currentOptions.tableFormatConfig()`를 재사용해 `PredefinedOptions` 설정을 덮어쓰지 않도록 합니다.

```java
public class ProductionRocksDBOptionsFactory implements ConfigurableRocksDBOptionsFactory {
    @Override
    public DBOptions createDBOptions(DBOptions currentOptions, Collection<AutoCloseable> handlesToClose) {
        return currentOptions.setMaxOpenFiles(2000); // TableReader Native RSS 상한 유지
    }

    @Override
    public ColumnFamilyOptions createColumnOptions(
            ColumnFamilyOptions currentOptions, Collection<AutoCloseable> handlesToClose) {
        BloomFilter bloomFilter = new BloomFilter(10, false);
        handlesToClose.add(bloomFilter); // JNI Native 객체 누수 방지 (태스크 재시작 시 해제 필수)

        BlockBasedTableConfig tableConfig =
            (currentOptions.tableFormatConfig() instanceof BlockBasedTableConfig)
                ? (BlockBasedTableConfig) currentOptions.tableFormatConfig()
                : new BlockBasedTableConfig();
        tableConfig.setFilterPolicy(bloomFilter);

        return currentOptions
            .setTableFormatConfig(tableConfig)
            .setLevel0SlowdownWritesTrigger(28) // 쓰기 폭주 워크로드에서 기본값(20/36) 대비 상향 조정 예시
            .setLevel0StopWritesTrigger(48);
    }

    @Override
    public ConfigurableRocksDBOptionsFactory configure(ReadableConfig configuration) {
        return this;
    }
}
```

---

## 6. Hot-Key Data Skew와 Flink SQL 프로덕션 튜닝

### 6.1 Hot-Key Skew가 Autoscaler를 망가뜨리는 구조

타임딜, 라이브커머스, 인기 게임 이벤트, 대형 가맹점 정산처럼 트래픽의 30-50%가 특정 키(예: 특정 `merchant_id`, `product_id`, `null` 키)에 몰리면 `keyBy` 이후 **단일 서브태스크 1개만 `busyTimeMsPerSecond = 1000ms` 포화** 상태에 빠지고 나머지 31개 서브태스크는 유휴 상태로 남습니다.

이 상태에서 Flink Kubernetes Operator Autoscaler를 켜 두면 비용만 늘고 병목은 그대로 남는 역효과가 발생합니다. Autoscaler는 병목 버텍스의 최대 부하를 보고 전체 병렬도를 32 → 64 → 128로 끝없이 늘리지만, 해시 파티셔닝 구조상 해당 핫 키는 여전히 **단일 서브태스크 1개**로만 라우팅되므로 병목은 전혀 풀리지 않고 클러스터 비용만 수 배로 늘어납니다.

DataStream에서는 핫 키에 랜덤 접두사(`0..N-1`)를 붙여 1차 부분 집계를 분산한 뒤 접두사를 떼고 2차 최종 집계를 수행하는 **2단계 Salting**(Local-Global Aggregation)으로 단일 서브태스크 병목을 분산합니다.

### 6.2 Flink SQL 프로덕션 필수 튜닝 4가지

국내 커머스, 핀테크, 게임사의 실시간 파이프라인 상당수는 DataStream 대신 **Flink SQL**로 작성됩니다. 선언적 쿼리 내부에서 상태와 셔플이 자동 생성되므로, 아래 4가지 옵션으로 상태 크기와 셔플 비용을 명시적으로 제한합니다.

```sql
-- 1. Unbounded Regular Join 및 Group By 상태 폭주 차단 (필수)
SET 'table.exec.state.ttl' = '24 h';

-- 2. Mini-Batch 활성화: 레코드 1건당 RocksDB 읽기/쓰기를 배치로 묶어 I/O 횟수 절감
SET 'table.exec.mini-batch.enabled' = 'true';
SET 'table.exec.mini-batch.allow-latency' = '2 s';
SET 'table.exec.mini-batch.size' = '5000';

-- 3. Local-Global Two-Phase Aggregation: 셔플 전 로컬 사전 집계로 Hot-Key Skew 완화
-- 주의: 반드시 table.exec.mini-batch.enabled = 'true'가 켜져 있어야 실제로 활성화됩니다
SET 'table.optimizer.agg-phase-strategy' = 'TWO_PHASE';

-- 4. COUNT(DISTINCT user_id) 편향 해소를 위한 Partial-Final 2단계 분할
-- 주의: unbounded GROUP BY 내장 집계 전용(Window TVF, UDAF 미지원). 저카디널리티 키는 bucket-num 과다 설정 시 상태 팽창 주의
SET 'table.optimizer.distinct-agg.split.enabled' = 'true';
SET 'table.optimizer.distinct-agg.split.bucket-num' = '1024';
```

**Unbounded Regular Join 상태 영구 누적과 Interval Join, `STATE_TTL` 힌트**

* 시간 경계 없는 일반 조인은 양쪽 테이블의 모든 이력을 RocksDB에 영구 보관합니다. 시간 범위가 명확하면 **Interval Join**으로 작성하고, 일반 조인이 불가피하면 Flink 1.18+의 오퍼레이터별 `STATE_TTL` 힌트로 양쪽 테이블의 보존 기간을 다르게 지정합니다.

```sql
-- 권장 1: 시간 경계가 명확한 Interval Join (워터마크 기준 만료 상태 자동 정리)
SELECT o.order_id, o.amount, p.paid_at
FROM orders o
JOIN payments p
  ON o.order_id = p.order_id
 AND p.event_time BETWEEN o.event_time AND o.event_time + INTERVAL '10' MINUTE;

-- 권장 2: 일반 조인이 불가피할 때 오퍼레이터별 차등 TTL 힌트 (Flink 1.18+)
SELECT /*+ STATE_TTL('o' = '1h', 'p' = '24h') */
  o.order_id, o.amount, p.status
FROM orders o
JOIN payments p ON o.order_id = p.order_id;
```

**Changelog Normalize 숨겨진 상태 비용 (`upsert-kafka` vs `kafka`)**

* `connector = 'upsert-kafka'` 소스를 읽을 때 Flink SQL은 이전 값(`UPDATE_BEFORE`)을 복원하기 위해 `EXPLAIN` 플랜에 `ChangelogNormalize` 오퍼레이터를 자동 삽입해 전체 키의 최신 행을 RocksDB에 저장합니다.
* 단순 추가(Append-Only) 이벤트라면 `connector = 'kafka'`를 써야 `ChangelogNormalize`의 상태 복제와 메모리 소모를 피할 수 있습니다.

```sql
-- Append-Only 이벤트는 'kafka' 커넥터 사용 (ChangelogNormalize 미생성)
CREATE TABLE order_events (
  order_id STRING,
  amount DECIMAL(12, 2),
  event_time TIMESTAMP_LTZ(3),
  WATERMARK FOR event_time AS event_time - INTERVAL '5' SECOND
) WITH (
  'connector' = 'kafka',
  'topic' = 'orders.raw',
  'properties.bootstrap.servers' = 'kafka:9092',
  'properties.group.id' = 'order-events-consumer',
  'scan.startup.mode' = 'group-offsets',
  'properties.auto.offset.reset' = 'earliest',
  'format' = 'json'
);
```

2편에서는 Kafka 2PC와 BigLake Iceberg 체크포인트 분리, Savepoint와 State Schema Evolution 규율, 새벽 3시 온콜 런북, 그리고 GKE와 Flink 2.0 ForSt 운영 아키텍처를 이어서 다룹니다.

* **다음 글**: [2편: E2E 2PC, Savepoint, 3 AM 런북과 GKE, ForSt](/data/2026/12/28/flink-production-2-e2e-savepoint-oncall-gke-forst/)

---

## 참고 자료

* [실습 및 재현 코드: hajekim/blog-labs/apache-flink-production](https://github.com/hajekim/blog-labs/tree/main/apache-flink-production)
* [Apache Flink 1.20 Docs: Generating Watermarks, Idleness & Watermark Alignment](https://nightlies.apache.org/flink/flink-docs-release-1.20/docs/dev/datastream/event-time/generating_watermarks/)
* [Apache Flink 1.20 Docs: Checkpointing under Backpressure (Unaligned Checkpoints & Buffer Debloating)](https://nightlies.apache.org/flink/flink-docs-release-1.20/docs/ops/state/checkpointing_under_backpressure/)
* [Apache Flink 1.20 Docs: Working with State & State TTL](https://nightlies.apache.org/flink/flink-docs-release-1.20/docs/dev/datastream/fault-tolerance/state/)
* [Apache Flink 1.20 Docs: TaskManager Memory Configuration](https://nightlies.apache.org/flink/flink-docs-release-1.20/docs/deployment/memory/mem_setup_tm/)
* [Apache Flink 1.20 Docs: State Backends (EmbeddedRocksDB Tuning)](https://nightlies.apache.org/flink/flink-docs-release-1.20/docs/ops/state/state_backends/)
* [Apache Flink 1.20 Docs: Flink SQL Performance Tuning (Mini-Batch, Local-Global, Skew)](https://nightlies.apache.org/flink/flink-docs-release-1.20/docs/dev/table/tuning/)
* [토스 기술 블로그: Apache Flink + RocksDB 튜닝으로 광고 Frequency Capping 실시간 집계를 일주일까지 확장하기](https://toss.tech/article/flink-realtime-frequency-capping)
* [NAVER D2: 6개월 만에 연간 수십조를 처리하는 DB CDC 복제 도구 무중단/무장애 교체하기](https://d2.naver.com/helloworld/6388660)
* [NAVER D2: 실시간 유효 광고 선정을 위한 Flink에서 Apache Paimon 도입기](https://d2.naver.com/helloworld/2766731)
* [카카오 테크 블로그: 아파치 플링크와 CDC의 만남. 플링크 CDC 맛보기](https://tech.kakao.com/posts/632)
* [우아한형제들 기술 블로그: 실시간 마케팅을 위한 PoC 개발기](https://techblog.woowahan.com/22043/)
* [당근 기술 블로그: 하루 160억 건의 이벤트를 필요한 팀에 실시간으로: Event Bus](https://medium.com/daangn/%ED%95%98%EB%A3%A8-160%EC%96%B5-%EA%B1%B4%EC%9D%98-%EC%9D%B4%EB%B2%A4%ED%8A%B8%EB%A5%BC-%ED%95%84%EC%9A%94%ED%95%9C-%ED%8C%80%EC%97%90-%EC%8B%A4%EC%8B%9C%EA%B0%84%EC%9C%BC%EB%A1%9C-event-bus-56851bab985a)
* [당근 기술 블로그: 매번 다 퍼올 필요 없잖아? 당근의 MongoDB CDC 구축기](https://medium.com/daangn/%EB%A7%A4%EB%B2%88-%EB%8B%A4-%ED%8D%BC%EC%98%AC-%ED%95%84%EC%9A%94-%EC%97%86%EC%9E%96%EC%95%84-%EB%8B%B9%EA%B7%BC%EC%9D%98-mongodb-cdc-%EA%B5%AC%EC%B6%95%EA%B8%B0-302ae8a0dc23)
