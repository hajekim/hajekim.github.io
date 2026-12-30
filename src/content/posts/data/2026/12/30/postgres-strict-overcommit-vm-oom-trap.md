---
title: 'PostgreSQL vm.overcommit_memory=2가 오히려 신규 연결을 막을 때: 커넥션 폭증과 사이드카 mmap의 커널 커밋 회계'
pubDatetime: 2026-12-30T09:00:00+0900
description: 'Linux OOM Killer를 피하려 설정한 PostgreSQL vm.overcommit_memory=2 환경에서 Ruby 3.3.8 사이드카 mmap 예약과 pg_tokenizer 프리로드 fork COW 회계가 CommitLimit을 소진하는 메커니즘과 VM, 컨테이너, 관리형 DB별 대응 기준을 정리했습니다.'
categories:
- data
tags:
- PostgreSQL
- Linux
- Memory Overcommit
- OOM
- SRE
- Cloud SQL
- Database
---

> 작성자의 개인적인 기술 견해이며 소속 기업의 공식 입장과 무관합니다.

PostgreSQL을 자체 VM이나 베어메탈에서 운영하면 공식 문서의 권고에 따라 리눅스 커널 파라미터 `vm.overcommit_memory=2`를 켜는 경우가 많습니다. 기본 오버커밋 정책(`0`)에서 리눅스 OOM Killer가 PostgreSQL 백엔드 프로세스 하나를 `SIGKILL`로 종료하면, 공유 메모리 오염 가능성 때문에 `postmaster`가 나머지 모든 정상 연결까지 끊고 전체 Crash Recovery에 들어가기 때문입니다.

그런데 OOM Killer를 막으려고 켠 `vm.overcommit_memory=2`가 최근 예상치 못한 방식으로 신규 DB 연결과 운영 SSH 접속까지 통째로 막아 버리는 사례가 잇따르고 있습니다. 2026년 12월 22일 ClickHouse Managed Postgres 팀이 공개한 두 건의 프로덕션 장애 분석이 대표적입니다. 물리 RAM이 4.5 GiB나 남아 있는데도 신규 커넥션 `fork()`와 `sudo`가 `Cannot allocate memory`로 실패했습니다.

리눅스 커널의 `CommitLimit` 회계 규칙, PostgreSQL 프로세스 모델과 사이드카 `mmap`이 충돌하는 지점, 그리고 자체 VM과 Kubernetes, 관리형 클라우드 DB 환경별 대응 기준을 정리했습니다.

<!--more-->

---

## 1. 왜 PostgreSQL은 `vm.overcommit_memory=2`를 권고하는가

PostgreSQL은 멀티프로세스 구조로 동작합니다. 모든 백엔드 프로세스가 `shared_buffers`, WAL 버퍼, 락 테이블을 담은 단일 공유 메모리 세그먼트를 함께 참조합니다. 기본 오버커밋 정책(`vm.overcommit_memory=0`)에서는 커널이 메모리를 낙관적으로 할당해 주다가 실제 물리 페이지가 바닥나는 순간 OOM Killer를 호출합니다. 이때 백엔드 프로세스 하나가 `SIGKILL`을 맞으면 공유 메모리 내부 상태의 무결성을 보장할 수 없으므로, `postmaster`는 실행 중인 모든 백엔드를 강제 종료하고 WAL redo와 체크포인트를 거쳐 인스턴스 전체를 복구합니다.

ClickHouse 팀이 2026년 7월 공개한 EC2 `m7i.2xlarge`(30.8 GiB RAM, PostgreSQL 16, `shared_buffers=6864MB`, 7.7 GiB HugePages) 부하 테스트 결과가 이 차이를 수치로 보여 줍니다. 20개의 유휴 세션을 열어 둔 채 2 GB씩 메모리를 요구하는 쿼리를 순차 투입했을 때 두 정책의 거동이 완전히 갈렸습니다.

| 항목 | 기본 정책 (`vm.overcommit_memory=0`) | 엄격 정책 (`vm.overcommit_memory=2`) |
| :--- | :--- | :--- |
| **강제 기준 (`CommitLimit`)** | 11.6 GiB (기본 `ratio=50`, 미강제) | 20.5 GiB (`vm.overcommit_kbytes` 상향, 커널 강제) |
| **장애 발생 시점** | 24초, 12번째 세션에서 OOM Killer 발동 | 20.4초, 10번째 세션 500 MB 요청 거절 (`ENOMEM`) |
| **영향 범위** | 백엔드 `SIGKILL`, `systemd` 종료로 SSH 단절 | 초과 쿼리 1건만 `ERROR: out of memory` 실패 |
| **유휴 세션 20개 상태** | 전원 강제 단절 | 0건 단절 (전원 유지) |
| **신규 연결 불가 시간** | **30.2초** (1.9 GB WAL redo, 체크포인트) | **0초** |
| **정상 구간 TPS 차이** | Select-only 216,606 / RW 15,790 TPS | Select-only 211,882 / RW 15,878 TPS (실행 편차 이내) |

PostgreSQL 17, 18, 19 공식 문서(`18.4.4. Linux Memory Overcommit`)도 같은 이유로 `vm.overcommit_memory=2`를 권고합니다. 함께 안내하는 `PG_OOM_ADJUST_FILE`과 `PG_OOM_ADJUST_VALUE` 설정(`postmaster`는 `-1000`, 자식 백엔드는 `0`)은 `postmaster` 자체가 종료되는 상황은 막아 주지만, 자식 백엔드가 `SIGKILL`을 맞을 때 벌어지는 전체 연결 종료와 Crash Recovery까지 막아 주지는 못합니다.

---

## 2. 여유 RAM이 남아도 `ENOMEM`이 나는 이유: 리눅스 커널의 커밋 계산 방식

`vm.overcommit_memory=2`를 켜면 커널은 시스템 전체의 가상 메모리 예약 합계(`Committed_AS`)가 `CommitLimit`을 넘지 못하도록 통제합니다. 리눅스 커널 문서(`mm/overcommit-accounting`, `admin-guide/sysctl/vm`) 기준 계산식은 다음과 같습니다.

```text
# vm.overcommit_ratio 사용 시 (기본값 50, HugePages는 산정과 Committed_AS 모두에서 제외)
CommitLimit = (MemTotal - HugePages_Total * Hugepagesize) * (vm.overcommit_ratio / 100) + SwapTotal

# vm.overcommit_kbytes 사용 시 (overcommit_ratio와 상호 배타적, 한쪽 설정 시 다른 쪽은 0)
CommitLimit = SwapTotal + vm.overcommit_kbytes
```

문제는 `Committed_AS`가 실제 사용 중인 물리 메모리가 아니라 **가상 주소 공간의 최악 커밋 예약량**을 합산한다는 점입니다. 운영 현장에서 자주 밟는 네 가지 커널 규칙이 여기에 걸립니다.

* **Private Writable `mmap` 전액 과금**: `PROT_READ | PROT_WRITE`와 `MAP_PRIVATE | MAP_ANONYMOUS` 조합으로 매핑한 메모리는 실제 물리 페이지를 1바이트도 건드리지 않아도 요청 크기 전체가 즉시 `Committed_AS`에 합산
* **`MAP_NORESERVE` 플래그 무시**: 런타임이나 라이브러리가 예약 없이 가상 공간만 잡으려 `MAP_NORESERVE`를 넘겨도 `vm.overcommit_memory=2` 모드에서는 커널이 해당 플래그를 무시하고 전액 회계
* **`fork()` 시 COW 페이지별 재회계**: PostgreSQL이 신규 커넥션마다 부모 프로세스를 `fork()`할 때, 물리적으로는 Copy-on-Write(COW)로 공유되더라도 커널은 자식 프로세스가 쓰기를 일으킬 최악의 경우를 가정해 부모의 private writable 크기만큼 자식마다 별도 예약
* **`vm.admin_reserve_kbytes` 기본값 8 MiB의 한계**: 커널 문서가 명시하듯 기본 8 MiB 예약은 모드 0(RSS 기준) 복구용이며, 모드 2에서는 `sshd`, `bash`, `top`, `kill`의 전체 가상 주소 공간을 감당할 **128 MiB 이상**으로 올리지 않으면 root 계정조차 SSH 로그인이나 `sudo`로 장애에 개입 불가

---

## 3. 실제 운영 장애 2건: Ruby 사이드카 `mmap`과 `pg_tokenizer` 프리로드

2026년 12월 22일 ClickHouse 엔지니어링 블로그가 공개한 두 장애는 위 네 가지 커널 규칙이 실제 운영 서버에서 어떻게 겹쳐 장애로 이어졌는지 잘 드러납니다.

### 3.1 Ubuntu 26.04 업그레이드와 Ruby 3.3.8의 384 MiB `mmap`

소형 Postgres VM을 Ubuntu 22.04에서 26.04로 올리면서 메트릭 수집용 Ruby 런타임이 `3.0.2`에서 `3.3.8`로 바뀌었습니다. `ruby -e 1` 실행 시 물리 RSS는 두 버전 모두 약 **11 MB**에 불과했습니다. 그러나 `strace -e trace=mmap ruby -e 'exit'`로 추적하자 Ruby 3.3.8은 시작 직후 `shape.c`의 red-black tree 캐시용으로 **단일 384 MiB**(`MAP_PRIVATE | MAP_ANONYMOUS`, 쓰기 가능) `mmap`을 요청하고 있었습니다.

`MALLOC_ARENA_MAX` 축소, `jemalloc` 교체(오히려 464 MiB → 480 MiB 증가), GC 튜닝 모두 소용이 없었습니다. 여기에 할당 실패 시 VM 락 해제 과정에서 무한 루프에 빠지는 Ruby 버그(`#20942`)까지 겹쳐 15초 주기 수집기가 15분 이상 멈췄습니다. ClickHouse 팀은 초기 우회로 런처 시작 구간에만 주소 공간을 256 MiB로 제한해 캐시 매핑을 건너뛰게 했고, 이후 업스트림 기여(Ruby Feature `#22466`, PR `#19499`, 2026년 12월 7일 머지)로 `RUBY_SHAPE_REDBLACK_CACHE=disable` 환경변수가 추가되었습니다.

### 3.2 `pg_tokenizer` 프리로드와 `fork()`당 276 MiB COW 폭증

2026년 12월 7.5 GiB RAM VM의 내부 Postgres 인스턴스에 검색 및 AI용 확장 `pg_tokenizer`(`pg_tokenizer.rs` v0.1.1)를 `shared_preload_libraries`로 올렸을 때 더 빠른 장애가 터졌습니다. 재시작 몇 초 만에 신규 연결이 모두 끊어졌습니다.

```text
could not fork new process for connection: Cannot allocate memory
```

`pg_tokenizer`는 기본 설정으로 시작 시 `llmlingua2` 모델과 `Jieba` 사전을 부모 `postgres` 프로세스에 프리로드합니다. 단일 `fork()`마다 커널이 **276 MiB**의 private COW 커밋을 추가 예약하면서 `Committed_AS`가 수 초 만에 **1.9 GiB에서 6.5 GiB**(`CommitLimit`)까지 치솟았습니다. 20개 연결만 붙어도 약 **5.4 GiB**(5,520 MiB)의 커밋 예산이 사라지는 구조입니다. 서버에 물리 RAM이 **4.5 GiB 남아 있었지만** 신규 DB 연결은 물론 `SSH`와 `sudo`까지 차단되었습니다.

긴급 복구 후 ClickHouse 팀은 해당 인스턴스를 16 GiB(원문 표기 16 GB) VM으로 증설했고, `llmlingua2` 호출 빈도가 낮은 환경이라면 프리로드를 끄고 재시작하는 우회 쿼리를 안내했습니다.

```sql
SELECT tokenizer_catalog.remove_preload_model('llmlingua2');
```

---

## 4. 컨테이너, Kubernetes, 관리형 DB에서의 경계와 오해

실무에서 `vm.overcommit_memory=2`를 두고 가장 흔히 나오는 오해는 "컨테이너나 cgroup v2로 격리하면 되지 않느냐"는 질문입니다.

**컨테이너 네임스페이스 미지원**
* Kubernetes 공식 `sysctl` 문서 기준 `vm.*` 파라미터는 네임스페이스가 없는 **노드 전역 커널 설정**이므로 Pod `securityContext.sysctls`나 일반 Docker `--sysctl`로 격리 불가
* 멀티테넌트 Kubernetes 노드에 `vm.overcommit_memory=2`를 켜면 같은 노드의 `kubelet`, CNI, 로깅 DaemonSet, JVM/Go/Ruby 파드 전부가 하나의 `CommitLimit`을 공유해 연쇄 `ENOMEM` 유발

**cgroup v2 `memory.max`와의 동작 차이**
* cgroup v2의 `memory.max`는 가상 예약이 아니라 실제 물리 메모리 사용량(anon+file charge) 기준이며, 한도에 닿으면 `ENOMEM` 대신 해당 cgroup 내부에서 **OOM Killer**(`SIGKILL`) 호출
* PostgreSQL 컨테이너가 `memory.max`에 걸려 백엔드 하나가 `SIGKILL`을 맞으면 여전히 인스턴스 전체 Crash Recovery 발생

한편 관리형 클라우드 DB(Google Cloud SQL, AlloyDB, AWS RDS, Aurora)는 호스트 `sysctl` 변경을 허용하지 않습니다. 대신 커넥션 풀러로 `fork()` 수 자체를 제한하고 엔진 계층의 메모리 가드로 OOM Killer를 피합니다.

* **Google Cloud SQL 및 AlloyDB**: Managed Connection Pooling(AlloyDB는 PgBouncer 기반 네이티브 풀러, 기본 포트 `6432`)으로 서버리스 및 MSA의 연결 폭주를 흡수해 백엔드 프로세스 수와 커넥션당 RSS 폭증을 차단
* **AWS Aurora PostgreSQL**: `rds.enable_memory_management`(기본 활성화)로 OS OOM Killer가 백엔드를 죽이기 전에 메모리 임계치 초과 트랜잭션을 선제 취소하고 `ERROR: out of memory` 반환, 앞단에는 RDS Proxy 배치

---

## 5. 격리 리눅스 VM 검증 스크립트와 커밋 예산 점검

`vm.overcommit_memory`는 호스트 커널 전역 파라미터이므로, 운영 노드가 아닌 **격리된 테스트용 리눅스 VM**(Lima, QEMU, 임시 클라우드 VM)에서 `Committed_AS`와 `CommitLimit`의 여유 폭을 확인해야 합니다. 아래 스크립트는 현재 VM의 커밋 회계 상태, HugePages 제외 여부, `admin_reserve_kbytes` 설정, 그리고 프로세스별 `VSZ`/`RSS` 및 `oom_score_adj` 상위 목록을 점검합니다. (`VSZ`는 읽기 전용 공유 라이브러리, `MAP_SHARED`, `PROT_NONE`까지 포함하는 보수적 1차 스크리닝 상한이며, 정확한 private writable 예약량은 `/proc/<pid>/status`의 `VmData`와 `VmStk` 또는 `/proc/<pid>/maps`의 `rw-p` 영역으로 확인합니다.)

```bash
#!/usr/bin/env bash
set -euo pipefail

echo "=== 1. Kernel overcommit & reserve sysctls ==="
sysctl vm.overcommit_memory vm.overcommit_ratio vm.overcommit_kbytes vm.admin_reserve_kbytes

echo "=== 2. /proc/meminfo Commit accounting ==="
grep -E '^(MemTotal|MemAvailable|SwapTotal|HugePages_Total|Hugepagesize|CommitLimit|Committed_AS):' /proc/meminfo

echo "=== 3. Top 10 processes by VmSize (KiB) with VmRSS & oom_score_adj ==="
ps -eo pid=,vsz=,rss=,comm= --sort=-vsz | awk 'NR<=10 {
  pid=$1; vsz=$2; rss=$3;
  $1=""; $2=""; $3=""; sub(/^[ \t]+/, ""); comm=$0;
  adj="N/A";
  if ((getline adj < ("/proc/" pid "/oom_score_adj")) > 0) close("/proc/" pid "/oom_score_adj");
  printf "%-7s vsz=%-10s rss=%-10s oom_score_adj=%-5s comm=%s\n", pid, vsz, rss, adj, comm
}'
```

커밋 예산을 사전에 계산할 때는 물리 RAM만 보지 않고 `HugePages` 제외분, 사이드카 private writable 예약, 피크 커넥션 수에 따른 COW 예약을 함께 합산합니다. 16 GiB RAM VM(스왑 0, `shared_buffers` 4 GiB를 2 MiB HugePages로 고정, `vm.overcommit_kbytes=10485760`으로 10 GiB 상한 설정)을 기준으로 계산하면 다음과 같습니다.

* **사이드카 및 복구 예약 차감**: 보안 및 모니터링 에이전트의 private writable 예약 합계 `2.5 GiB`(2,560 MiB)와 `admin_reserve_kbytes` `128 MiB` 제외
* **PostgreSQL 백엔드 잔여 커밋 예산**: `10,240 - 2,560 - 128 = 7,552 MiB` (약 **7.4 GiB**)
* **`200 MiB` 프리로드 확장 추가 시 상한**: 단순 나눗셈 기준 **38번째** 프로세스에서 초과(`7,552 / 200 = 37.76`), `postmaster`와 기본 백그라운드 워커 5개를 감안하면 클라이언트 커넥션 **약 32-33개**만으로 물리 RAM 여유와 무관하게 `CommitLimit` 도달

---

## 6. 운영 환경별 의사결정 기준

기업과 금융권의 자체 IDC, 프라이빗 클라우드 VM은 구조적으로 `vm.overcommit_memory=2`의 부작용에 취약합니다. DB 서버 VM 한 대에 PostgreSQL 외에 EDR, 백신, DB 접근제어, 암호화, APM, 백업, 로그 수집 에이전트가 기본 탑재되기 때문입니다. 이 가운데 JVM이나 Ruby, Go 기반 에이전트 하나만 패치 후 대용량 `MAP_PRIVATE` 매핑을 잡기 시작해도 `Committed_AS`가 예고 없이 튀어 오릅니다.

| 운영 환경 | 권장 메모리 보호 전략 | 필수 선행 통제 |
| :--- | :--- | :--- |
| **자체 VM, IDC 기업 환경 Postgres** | `vm.overcommit_memory=2` + `HugePages`(`shared_buffers`) + `vm.overcommit_kbytes` 명시 | `vm.admin_reserve_kbytes` 128 MiB 이상 상향, PgBouncer 앞단 고정, `Committed_AS / CommitLimit` 75-80% 경보, 보안 및 모니터링 에이전트 패치 전 `VmData`/`rw-p` 점검 |
| **Kubernetes 자체 운영 Postgres (StatefulSet)** | 전용 DB 노드 풀 분리 + Taint/Toleration 적용 시에만 노드 `overcommit_memory=2` 검토 (공용 노드는 금지) | 공용 노드에서는 `overcommit_memory=0` 유지 + `PG_OOM_ADJUST_FILE`/`VALUE` + PgBouncer + cgroup v2 `memory.max` 여유 마진 확보 |
| **소규모 팀 (4-8 GiB 소형 VM 또는 클라우드)** | 호스트 `sysctl` 튜닝 대신 관리형 DB(Cloud SQL, AlloyDB, Aurora) + Managed Connection Pooling 우선 | 자체 VM 유지가 불가피하면 DB 전용 VM 분리 후 PgBouncer 고정, 무거운 AI/검색 확장은 `shared_preload_libraries` 대신 외부 서비스로 분리 |

운영 서버에 `vm.overcommit_memory=2`를 켜기 전에 **PgBouncer 커넥션 상한 고정**, **`vm.admin_reserve_kbytes` 128 MiB 상향**, **`Committed_AS / CommitLimit` 모니터링**부터 먼저 잡아두는 편이 안전합니다. 특히 `pg_tokenizer`나 무거운 AI 추론 확장처럼 수백 MiB의 정적 모델을 메모리에 올리는 기능은 PostgreSQL `shared_preload_libraries`에 넣지 않고 별도 컨테이너나 API 서비스로 분리하는 쪽이 DB 가용성과 메모리 회계 양면에서 훨씬 예측 가능합니다. 소규모 팀이라면 소형 VM에서 커널 오버커밋과 싸우기보다 관리형 풀러가 붙은 클라우드 DB로 넘어가는 선택이 운영 리스크를 크게 줄여 줍니다.

---

## 참고 문헌

* [ClickHouse Engineering Blog (2026-12-22): Lessons From Strict Overcommit on Postgres](https://clickhouse.com/blog/lessons-from-strict-overcommit-on-postgres)
* [ClickHouse Engineering Blog (2026-07-28): Why strict memory overcommit matters for Postgres](https://clickhouse.com/blog/strict-memory-overcommit-for-postgres)
* [Ruby Issue Tracker: Feature #22466 (`RUBY_SHAPE_REDBLACK_CACHE=disable`)](https://bugs.ruby-lang.org/issues/22466)
* [Ruby GitHub PR #19499 (merged 2026-12-07)](https://github.com/ruby/ruby/pull/19499)
* [Ruby Issue Tracker: Bug #20942 (Infinite loop when out of memory)](https://bugs.ruby-lang.org/issues/20942)
* [pg_tokenizer.rs v0.1.1 (`remove_preload_model`)](https://github.com/supervc-stack/pg_tokenizer.rs/blob/0.1.1/src/model/mod.rs)
* [Linux Kernel Documentation: Overcommit Accounting](https://docs.kernel.org/mm/overcommit-accounting.html)
* [Linux Kernel Documentation: `sysctl/vm` (`overcommit_memory`, `admin_reserve_kbytes`)](https://docs.kernel.org/admin-guide/sysctl/vm.html)
* [Linux Kernel Documentation: Control Group v2](https://docs.kernel.org/admin-guide/cgroup-v2.html)
* [Kubernetes Documentation: Using sysctls in a Kubernetes Cluster](https://kubernetes.io/docs/tasks/administer-cluster/sysctl-cluster/)
* [PostgreSQL 18 Documentation: 18.4.4. Linux Memory Overcommit](https://www.postgresql.org/docs/18/kernel-resources.html#LINUX-MEMORY-OVERCOMMIT)
* [Google Cloud SQL for PostgreSQL: Managed Connection Pooling](https://cloud.google.com/sql/docs/postgres/managed-connection-pooling)
* [Google Cloud AlloyDB for PostgreSQL: Managed Connection Pooling](https://cloud.google.com/alloydb/docs/managed-connection-pooling)
* [AWS Aurora PostgreSQL Best Practices](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/AuroraPostgreSQL.BestPractices.html)
