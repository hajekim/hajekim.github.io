---
title: 'Kubernetes v1.38 kube-apiserver 쓰기 병목과 Go GC 6-8 GB/s 천장: Sticky Degradation 대응과 진단'
pubDatetime: 2027-01-01T09:00:00+0900
description: '대규모 Kubernetes 클러스터의 컨트롤 플레인 쓰기 병목이 etcd가 아니라 kube-apiserver의 150배 메모리 할당 증폭과 Go GC 6-8 GB/s 천장에 있는 이유를 분석하고, v1.38의 KEP-6404, KEP-6268, KEP-5958 개선과 로컬 Go 벤치마크, 운영 진단 도구를 정리했습니다.'
categories:
- cloud
tags:
- Kubernetes
- kube-apiserver
- Go GC
- Scalability
- GKE
- SRE
- Performance
---

> 작성자의 개인적인 기술 견해이며 소속 기업의 공식 입장과 무관합니다.

대규모 Kubernetes 클러스터에서 컨트롤 플레인 응답이 느려지면 가장 먼저 `etcd` 디스크 IOPS나 fsync 지연을 의심하는 경우가 많습니다. 과거에는 수 GB에 달하는 페이지네이션 없는 `list` 요청이 `etcd`를 직접 압박했기 때문에 이 가정이 맞았습니다.

하지만 `etcd` 디스크 여유가 충분한 환경에서도 클러스터 규모가 커지면 `kube-apiserver` 쓰기 처리량이 특정 지점에서 급격히 꺾입니다. 2026년 12월 29일 Kubernetes 공식 블로그가 공개한 `v1.38` 확장성 보고서에 따르면, 실제 병목은 `etcd`가 아니라 단일 Pod 상태 패치마다 객체 전체를 디코드, 병합, 검증, 재인코드하며 원본 대비 최대 150배 바이트를 할당하는 `kube-apiserver`의 Go 메모리 할당 구조에 있었습니다.

Go 런타임의 6-8 GB/s GC 할당 천장이 어떻게 컨트롤 플레인의 Sticky Degradation을 유발하는지, `v1.38`의 핵심 KEP 4종이 이를 어떻게 완화하는지, 그리고 `k8s.io/api v0.38.0` 기반 로컬 Go 벤치마크와 진단 CLI로 클러스터 위험 신호를 어떻게 점검하는지 정리했습니다.

<!--more-->

---

## 1. 왜 작은 Pod 상태 패치가 150배 메모리 할당으로 번지는가

운영 중인 Kubernetes 클러스터의 컨트롤 플레인 쓰기 작업 대부분은 `kube-scheduler`가 `spec.nodeName`을 채우거나 `kubelet`이 컨테이너 상태 조건 하나를 갱신하는 작은 증분 변경입니다. 그러나 Kubernetes API는 원하는 상태와 관측 상태를 객체 전체 단위로 조정하는 모델이기 때문에, 필드 하나를 바꾸는 `patch` 요청도 저장소 쓰기 경로와 watch 브로드캐스트 경로 양쪽에서 **객체 전체**를 처리합니다.

요청 한 건이 `kube-apiserver` 내부를 통과할 때 거치는 단계는 다음과 같습니다.

1. 클라이언트 패치 페이로드 디코드
2. 기존 객체 로드, 변환, 병합(Server-Side Apply 필드 소유권 계산 포함)
3. 선언적 검증 및 Admission(CEL `ValidatingAdmissionPolicy` 포함) 실행
4. `etcd` 저장을 위한 전체 객체 Protobuf 직렬화
5. `etcd` watch 이벤트를 `kube-apiserver`의 watch-cache로 다시 디코드
6. 연결된 모든 watcher 클라이언트용으로 재직렬화해 전송

초기 단일 컨테이너 Pod 매니페스트는 수백 바이트 수준이었지만, 운영 환경의 Pod는 서비스 메시 사이드카, 관측 에이전트, 볼륨 마운트, 스케줄링 규칙, Dynamic Resource Allocation(DRA), readiness gate, 그리고 Server-Side Apply(SSA)의 `metadata.managedFields`가 누적되면서 흔히 10-30 KB 이상으로 커집니다([kubernetes/kubernetes#138415](https://github.com/kubernetes/kubernetes/issues/138415)).

```mermaid
flowchart LR
    A["Pod Status Patch (수백 B)"] --> B["디코드, 병합, SSA 계산, 검증"]
    B --> C["Protobuf 직렬화 -> etcd 저장"]
    C --> D["watch-cache 재디코드"]
    D --> E["N개 watcher 직렬화 브로드캐스트"]
    E --> F["Go GC 6-8 GB/s Sweep CAS 경합"]
    F --> G["watch-cache 지연 > 3초"]
    G --> H["Sticky Degradation (3대 폴백 루프)"]
```

### Go GC 6-8 GB/s 할당 천장과 수평 확장의 한계

Go 런타임은 CPU 코어 수를 늘려도 약 **6-8 GB/s**의 지속 할당 구간에서 가비지 컬렉터 sweep 단계의 원자적 Compare-And-Swap(CAS) 경합 벽에 부딪힙니다.

이 지점에서는 흔히 떠올리는 인프라 튜닝이 근본 해법이 되지 못합니다.

- **`GOGC` 상향 조정**: 힙 메모리를 훨씬 크게 잡는 대가로 일시적 여유만 벌 뿐, 지속 할당률이 천장에 닿으면 동일한 GC 경합이 재발합니다.
- **`kube-apiserver` 레플리카 증설**: 읽기 트래픽은 분산되지만 모든 `kube-apiserver` 레플리카가 `etcd`를 watch하고 모든 쓰기 이벤트를 각자의 인메모리 watch-cache로 디코드해 복제해야 하므로, 쓰기 QPS 상한 자체는 레플리카 수에 비례해 늘어나지 않습니다.

결국 쓰기 QPS 상한은 `Max QPS ≈ GC 할당 천장(6-8 GB/s) / 쓰기당 할당 바이트` 공식에 묶입니다. 쓰기 처리량을 높이려면 요청당 할당 바이트 자체를 줄여야 합니다.

---

## 2. 천장에 닿을 때 발생하는 Sticky Degradation과 3대 폴백

할당률이 GC 천장에 가까워지면 Go 런타임 내부의 모든 처리 중인 요청이 느려집니다. 이때 지연이 완만하게 늘지 않고, `kube-apiserver` 내부의 시간 기반 폴백과 충돌 재시도 경로가 연쇄 작동하며 **스스로 부하를 증폭**합니다.

1. **직접 `etcd` `list` 폴백**: watch-cache가 `etcd` 리비전보다 3초 이상 밀리거나 과거 페이지네이션 스냅샷을 유지하지 못하면, `list` 요청이 캐시를 우회해 `etcd`에서 직접 객체를 읽어 클라이언트 요청마다 역직렬화합니다.
2. **`GuaranteedUpdate` 낙관적 동시성 충돌 재시도**: watch-cache 지연으로 오래된 리비전을 읽으면 쓰기 트랜잭션이 충돌해 원본 객체를 반복 조회하고 다시 디코드합니다. 정상 쓰기 대비 **2-10배**의 작업과 메모리 할당이 추가로 발생합니다.
3. **느린 watcher 강제 종료**: 트래픽 버스트나 짧은 GC 정지로 watcher 채널 버퍼가 차면 `kube-apiserver`가 해당 스트림을 강제 종료합니다. 끊긴 클라이언트와 내장 informer는 백오프 없이 즉시 재연결하거나 전체 `re-list`를 시도해 메모리 할당 폭풍을 일으킵니다.

이 세 경로가 겹치면 컨트롤 플레인 처리량이 천장 지점에서 **절반 이하로 급락**하고, 외부 클라이언트 트래픽이 **2-3배 줄어들기 전까지** 정상 상태로 돌아오지 않는 Sticky Degradation 상태에 갇힙니다.

---

## 3. Kubernetes v1.38 개선 내역과 공식 벤치마크 수치

`v1.38`에서는 SIG API Machinery와 SIG Scalability가 두 트랙을 병행해 쓰기 경로 할당을 줄이고 폴백 악순환을 차단했습니다.

### 3.1 Happy Path 할당 절감

#### Watch 할당 절감 및 `KEP-3157` (`WatchList`) GA

watch 이벤트 전달 경로의 방어적 `DeepCopy` 제거, 스트리밍 watch-cache 이터레이터 도입, 삭제 이벤트에서 불필요한 이전 객체 디코드를 유발하던 `WithPrevKV` 비활성화로 `watch` 할당이 크게 줄었습니다. 초기 상태를 스트리밍하는 `WatchList`가 일반 `list` 성능을 넘어서며 `v1.38`에서 GA로 승격했습니다.

#### SSA 및 `managedFields` 최적화

쓰기 경로 할당의 절반 이상을 차지하던 SSA 필드 관리에서는 불필요한 런타임 객체 변환을 건너뛰어 `update` 할당을 약 20% 줄였습니다. 이어 변경된 최상위 필드만 변환하도록 개선해 `patch` 할당을 약 30% 낮췄습니다. 여기에 Go 문자열 인터닝을 적용해 Protobuf `watch` 할당을 추가로 30%, 변경 요청의 할당을 최대 15% 더 낮췄습니다.

#### 선언적 검증 및 CEL Admission

선언적 검증의 제로카피 구조체 변환으로 `update`/`patch` 할당을 10% 줄였고, CEL `ObjectVal` 수정으로 `ValidatingAdmissionPolicy` 할당 바이트를 20% 절감했습니다.

통합 벤치마크 `BenchmarkRequestCost`(JSON, Protobuf, CBOR, Table 132개 시나리오) 기준 `v1.37` 대비 `v1.38`의 요청당 할당 변화는 다음과 같습니다.

| API Verb | 포맷 | `v1.37` (B/op) | `v1.38` (B/op) | 변화율 |
| :--- | :---: | :---: | :---: | :---: |
| `watch` | Protobuf | 2,217.2 KiB | 593.8 KiB | **-73.2%** |
| `watch` | JSON | 2,337.0 KiB | 1,317.0 KiB | -43.6% |
| `deletecollection` | Protobuf | 240.65 MiB | 130.00 MiB | -46.0% |
| `delete` | Protobuf | 307.7 KiB | 180.6 KiB | -41.3% |
| `get` | Protobuf | 129.8 KiB | 78.1 KiB | -39.8% |
| `patch` | Protobuf | 1,234.5 KiB | 758.2 KiB | **-38.6%** |
| `patch` | JSON | 1,278.4 KiB | 799.0 KiB | -37.5% |
| `update` | Protobuf | 958.5 KiB | 601.1 KiB | -37.3% |

### 3.2 폴백 악순환 차단: `KEP-6404`와 `KEP-6268`

#### `KEP-6404` (`ConsistentGetFromCache`, Beta 기본 활성)

쓰기 트랜잭션 충돌 시 `etcd`에서 객체를 다시 역직렬화하는 대신 watch-cache가 해당 리비전에 도달할 때까지 대기한 뒤 불변 B-tree 스냅샷의 이미 디코드된 객체를 읽습니다. 단건 트랜잭션 지연은 소폭 늘 수 있지만, 버스트 구간에서 충돌률이 5%에서 100%로 폭주해 QPS가 반토막 나던 현상이 사라지고 약 15% 선에서 예측 가능하게 유지됩니다.

#### `KEP-6268` (`WatchCacheStallResume`, Beta 기본 활성)

`etcd`의 synced/unsynced watcher 모델을 `kube-apiserver` watch-cache에 도입했습니다. 특정 watcher 버퍼가 차도 정상 watcher를 지연시키지 않고 느린 watcher만 unsynced로 전환한 뒤, 동일 스냅샷의 직렬화 캐시를 공유하며 백그라운드로 따라잡아 기존 연결에 재합류시킵니다. 이력 윈도우를 완전히 벗어난 경우에만 `410 Gone`을 반환하며, 강제 watcher 종료 빈도가 **100배** 감소했습니다.

### 3.3 업스트림 공식 클러스터 벤치마크 결과

아래 수치는 로컬 테스트가 아니라 Google/SIG Scalability가 `c4d-standard-96` GCE VM(`GOGC=100`, 30 KB Pod 10,000개, 클러스터 전역 Protobuf watcher 10개)에서 수행한 공식 ClusterLoader2 `write-throughput` 벤치마크 결과입니다.

**1,000 writes/s 고정 부하 시 리소스 비용**

| 릴리스 | 달성 쓰기/s | 메모리 할당률 | 쓰기당 할당 (30 KB Pod 대비) | API 서버 CPU | Patch P50 / P99 | Watch 처리량 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `v1.36` | 991/s | 4.66 GB/s | 4,550 KiB (**152x**) | 15.6 cores | 33 ms / 98 ms | 289 MB/s |
| `v1.37` | 995/s | 2.88 GB/s (-38%) | 2,776 KiB (**93x**) | 10.6 cores (-32%) | 23 ms / 92 ms | 290 MB/s |
| `v1.38` | 1,020/s | 1.69 GB/s (-64%) | 1,627 KiB (**54x**) | **7.1 cores (-54%)** | **14 ms / 51 ms** | 298 MB/s |

**Go GC 포화 구간(약 8 GB/s)의 건강한 최대 쓰기 QPS 상한**

| 릴리스 | 최대 QPS 상한 | 달성 쓰기/s | 포화 시 할당률 | 쓰기당 할당 | API 서버 CPU | Patch P50 / P99 | Watch 처리량 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `v1.36` | **1,800 QPS** | 1,787/s | 8.23 GB/s | 4,472 KiB | 27.1 cores | 35 ms / 98 ms | 523 MB/s |
| `v1.37` | **3,000 QPS** (+67%) | 2,983/s | 8.41 GB/s | 2,724 KiB | 33.4 cores | 29 ms / 97 ms | 874 MB/s |
| `v1.38` | **4,800 QPS** (+60%) | 4,753/s | 7.77 GB/s | 1,586 KiB | 32.3 cores | **16 ms / 49 ms** | **1,390 MB/s** |

세 릴리스 모두 동일한 약 8 GB/s GC 천장에 부딪히지만, 쓰기당 할당을 4,550 KiB에서 1,627 KiB로 낮춘 결과가 거의 1대1로 반영되어 건강한 쓰기 상한이 `1,800 QPS`에서 `4,800 QPS`로 2.7배 올라갔습니다. 5,000노드 규모 테스트의 총 Pod 리소스 메모리 점유량도 `v1.37`의 `1.5 GB`(10 KB Pod)에서 `v1.38`의 `4.5 GB`(30 KB Pod)로 3배 확장되었습니다.

이 단계에 도달하자 다음 병목은 `kube-apiserver` 쓰기 처리량이 아니라 `etcd` 백엔드 쿼터(`20 GiB -> 32 GiB` 증설), gzip 압축 기반 클러스터 전역 `list` 지연, 복잡한 Pod affinity 규칙을 평가하는 `kube-scheduler` 메모리 할당으로 이동했습니다.

---

## 4. `KEP-5958` (`ManagedFieldsOptOut`) 운영 경계와 트레이드오프

`v1.38`에서 Alpha로 추가된 `KEP-5958`은 클라이언트가 HTTP `Accept` 헤더에 `drop=metadata.managedFields` 파라미터를 실어 응답에서 `managedFields`를 제외할 수 있게 합니다.

```text
Accept: application/json; drop=metadata.managedFields
Accept: application/vnd.kubernetes.protobuf; drop=metadata.managedFields
```

`KEP-5958`은 `etcd` 저장소의 SSA 필드 추적을 끄는 기능이 아닙니다. `kube-apiserver`가 응답을 직렬화하기 직전 Go 객체 수준에서 `metadata.managedFields`를 걷어내 직렬화 CPU, 네트워크 대역폭, 클라이언트 메모리 할당을 줄이는 방식입니다.

### 도입 시 확인해야 할 제약과 운영 경계

1. **Alpha 단계 및 관리형 K8s 제약**: 2026년 12월 31일 기준 `ManagedFieldsOptOut`(API 서버)과 `ManagedFieldsOptOutClient`(`kube-controller-manager`, `kube-scheduler` 마이그레이션용)은 모두 Alpha(기본 비활성)입니다. GKE나 EKS 같은 표준 관리형 쿠버네티스에서는 사용자가 임의로 켤 수 없고, Docker Hub의 `kindest/node:v1.38.0` 이미지도 아직 미배포(최신 `v1.37.0`) 상태입니다.
2. **클라이언트 `ExtractInto` 오류 없는 누락 위험**: 클라이언트가 `drop=metadata.managedFields`를 켜고 객체를 받은 뒤 `managedfields.ExtractInto`로 자신이 소유한 필드를 추출해 수정, 적용(extract-modify-apply)하려 하면, `ExtractInto`는 에러를 내지 않고 조용히 `nil`(빈 결과)을 반환합니다.
3. **혼합 watcher 시 직렬화 캐시 이중화**: 일부 watcher만 옵트아웃하면 watch-cache의 `cachingObject`가 `managedFields` 포함 버전과 제외 버전을 각각 한 번씩 직렬화해 캐시합니다. watcher 수와 무관한 상수 비용이지만, 대규모 클러스터에서는 읽기 전용 컨트롤러부터 일괄 전환하는 편이 유리합니다.

향후 Beta/GA 이후에는 워크로드 역할에 따라 옵트아웃 적용 대상을 나누는 편이 안전합니다.

| 워크로드 유형 | `drop=metadata.managedFields` 적합성 | 판단 근거 |
| :--- | :---: | :--- |
| 읽기 전용 관찰자 (`kube-scheduler`, 메트릭 수집기, 커스텀 대시보드, 읽기 전용 informer) | ✅ 적합 | `managedFields`를 전혀 참조하지 않으며 직렬화, 네트워크, 클라이언트 힙 절감 폭이 큼 |
| `status` 서브리소스만 갱신하는 컨트롤러 (`kubelet`, 로드밸런서 NEG 컨트롤러 등) | ✅ 조건부 적합 | 스펙 필드 소유권 추출 없이 상태 패치만 수행하는 경우 안전 |
| GitOps 도구 (Argo CD, Flux) 및 SSA `ExtractInto` 기반 오퍼레이터 | ❌ 부적합 | 필드 소유권 비교, drift 탐지, extract-modify-apply 동작이 오류 없이 깨짐 |

---

## 5. 로컬 Go 벤치마크로 확인한 Pod 비대화 및 `managedFields` 할당 비용

5,000노드 업스트림 벤치마크와 별개로, 실제 `k8s.io/api v0.38.0`과 `k8s.io/apimachinery v0.38.0`의 `corev1.Pod` 구조체 자체에서 페이로드 크기, JSON 대비 Protobuf 포맷, 그리고 `managedFields` 제외 여부가 단일 프로세스 메모리 할당에 어떤 차이를 만드는지 Go `testing.Benchmark`(`-benchmem -count=3`)로 측정했습니다.

- **테스트 환경**: Apple M1 Pro (`darwin/arm64`), Go `1.27.5`, `k8s.io/api v0.38.0`, `k8s.io/apimachinery v0.38.0`, 각 시나리오 3회 반복 중앙값, 에러 0건
- **비교 픽스처 (`TestPodFixtureSizes`)**:
  - `Bare`: 단일 컨테이너 Pod (`JSON 568 B`, `gzip 355 B`, `Protobuf 295 B`, `managedFields 0%`)
  - `Realistic`: 4개 컨테이너(앱 + Istio + OTel + Fluent Bit), initContainer, DRA `resourceClaims`, 볼륨 8개, 프로브, readiness gate 포함 (`JSON 20,908 B`, `gzip 2,634 B`, `Protobuf 13,862 B`, `managedFields 0%`)
  - `BloatedManagedFields`: `Realistic`에 8개 SSA `fieldManager` 항목 추가 (`JSON 46,000 B`, `gzip 3,778 B`, `Protobuf 38,311 B`, `managedFields 25,075 B`로 전체의 **54.5%**)

### 5.1 단일 직렬화/역직렬화 비교 (중앙값)

| 벤치마크 | 픽스처 | 지연 (ns/op) | 할당 바이트 (B/op) | 할당 횟수 (allocs/op) |
| :--- | :--- | :---: | :---: | :---: |
| `PodJSONMarshal` | `Bare` | 2,663 | 676 | 6 |
| `PodJSONMarshal` | `Realistic` | 71,709 | 107,304 | 145 |
| `PodJSONMarshal` | `BloatedManagedFields` | 136,985 | **277,393** | 165 |
| `PodProtobufMarshal` | `Bare` | 364.2 | 320 | 1 |
| `PodProtobufMarshal` | `Realistic` | 8,816 | **14,640** | 3 |
| `PodProtobufMarshal` | `BloatedManagedFields` | 15,238 | **41,264** | 3 |
| `PodJSONUnmarshal` | `Realistic` | 103,490 | 57,316 | 467 |
| `PodJSONUnmarshal` | `BloatedManagedFields` | 163,267 | 59,505 | 507 |
| `PodProtobufUnmarshal` | `Realistic` | 27,354 | 58,704 | 639 |
| `PodProtobufUnmarshal` | `BloatedManagedFields` | 29,070 | 60,864 | 693 |

측정 결과에서 두 가지 차이가 큽니다.

1. **JSON 대비 Protobuf의 직렬화 메모리 격차**: `BloatedManagedFields` 기준 `encoding/json` 마샬링은 46 KB Pod 한 개를 인코딩하는 데 **277.4 KB**(원본의 6배)를 할당하는 반면, Kubernetes Protobuf `pod.Marshal()`은 **41.3 KB**(6.7배 적음)와 3회 할당으로 끝납니다. 이 격차가 커스텀 컨트롤러에서 JSON 대신 Protobuf content-type을 써야 하는 이유입니다.
2. **`v0.38.0` `FieldsV1` 문자열 인터닝 효과**: `BloatedManagedFields`는 `Realistic`보다 JSON 크기가 25 KB 더 크지만, `v0.38.0` `apimachinery`에서 Unmarshal 할당 바이트는 약 2.2 KB(`57.3 KB -> 59.5 KB`)만 증가했습니다. 반면 마샬링(JSON +170.1 KB, Protobuf +26.6 KB) 비용은 그대로 남아 있어, 응답 직렬화 전 필드를 제거하는 `KEP-5958`의 필요성을 뒷받침합니다.

### 5.2 Pod 상태 패치 전체 객체 왕복 시뮬레이션 (`StatusPatchRoundTrip`)

기존 객체 언마샬 → `DeepCopy` 및 상태 조건 타임스탬프 1개 갱신 → `etcd`용 Protobuf 마샬 → watch-cache 언마샬 → watcher 전송용 마샬까지 단일 watcher 기준 왕복을 측정한 결과입니다.

| 시나리오 | 지연 (ns/op) | 할당 바이트 (B/op) | 할당 횟수 (allocs/op) | `Bare` 대비 할당 배수 |
| :--- | :---: | :---: | :---: | :---: |
| `Bare_JSON` | 5,313 | 5,463 | 51 | 1.0x |
| `Realistic_JSON` | 163,507 | 261,415 | 1,567 | 47.9x |
| `Bloated_JSON` | 253,931 | **450,372** | 1,712 | **82.4x** |
| `Bare_Protobuf` | 2,869 | 5,104 | 46 | 1.0x |
| `Realistic_Protobuf` | 124,261 | 174,498 | 1,424 | 34.2x |
| `Bloated_Protobuf` | 177,156 | 233,203 | 1,549 | 45.7x |
| `Bloated_DropManagedFields_Protobuf` | **124,995** (-29.4%) | **206,578** (-11.4%) | 1,549 | 40.5x |

HTTP 라우팅, Admission 웹훅, CEL 평가, SSA `structured-merge-diff` 병합, 다중 watcher 팬아웃이 모두 빠진 순수 직렬화 왕복만으로도 46 KB Pod의 타임스탬프 1개 갱신에 **450.4 KB**(JSON), **233.2 KB**(Protobuf)가 할당됩니다. watcher 직렬화 직전 `managedFields`만 제거해도 단일 watcher 기준 지연이 **29.4%**, 할당 바이트가 **11.4%** 줄어듭니다.

---

## 6. 운영 클러스터 사전 진단 도구 (`blog-labs`)와 조기 경보 지표

이 로컬 Go 벤치마크와 함께, 실제 클러스터의 Pod `managedFields` 비대화 비율과 `kube-apiserver` `/metrics`의 GC 할당률, Sticky Degradation 전조를 점검하는 `$0` 오프라인/읽기 전용 CLI를 [`blog-labs/k8s-apiserver-write-throughput`](https://github.com/hajekim/blog-labs/tree/main/k8s-apiserver-write-throughput)에 공개했습니다.

### 6.1 오프라인 테스트 및 샘플 실행

```bash
git clone https://github.com/hajekim/blog-labs.git
cd blog-labs/k8s-apiserver-write-throughput

# 1. Python 진단 CLI 단위 테스트 (12개 테스트)
uv run pytest -v

# 2. 샘플 PodList의 managedFields 비중 및 v1.36-v1.38 GC 여유 QPS 계산
uv run pod-bloat-audit samples/pods_sample.json

# 3. 두 시점 /metrics 스냅샷 비교 (Sticky Degradation 경보 확인)
uv run apiserver-gc-audit samples/metrics_t0.txt samples/metrics_t1_degraded.txt --interval 60

# 4. 로컬 Go (k8s.io/api v0.38.0) 할당 벤치마크 재실행
cd go_bench && go test -bench=. -benchmem -count=3 -run='^$' ./...
```

`samples/metrics_t0.txt`와 `samples/metrics_t1_degraded.txt`(60초 간격)를 비교하면 다음과 같이 할당률과 3대 폴백 지표를 한 번에 요약합니다.

```text
Status                    : CRITICAL
Interval                  : 60.0 s
Go Allocation Rate        : 6.700 GB/s (GC ceiling: 6-8 GB/s)
Consistent Read Fallback  : 1800 / 13800 (13.04%)
Avg Watch-Cache Wait      : 275.36 ms (>3s count: 900)
Watcher Stalls / Drops    : 16 stalls / 25 terminated
```

### 6.2 실제 클러스터 읽기 전용 점검 방법

권한이 승인된 클러스터에서는 읽기 전용 명령으로만 점검합니다. Pod가 10,000개 이상인 환경에서는 컨트롤 플레인에 `list` 부하를 보태지 않도록 먼저 단일 네임스페이스로 범위를 좁히는 편이 안전합니다.

```bash
# 특정 네임스페이스 Pod 페이로드 및 managedFields 비중 진단
kubectl get pods -n <target-namespace> -o json | uv run pod-bloat-audit -

# 단일 kube-apiserver 인스턴스에서 60초 간격으로 /metrics 스냅샷 2건 수집 후 분석
kubectl get --raw /metrics > /tmp/apiserver_t0.txt
# 60초 뒤 두 번째 스냅샷 수집
kubectl get --raw /metrics > /tmp/apiserver_t1.txt
uv run apiserver-gc-audit /tmp/apiserver_t0.txt /tmp/apiserver_t1.txt --interval 60
```

로드밸런서 뒤에 여러 `kube-apiserver` 레플리카가 있을 때 `kubectl get --raw /metrics`를 반복 호출하면 서로 다른 레플리카에 붙어 카운터가 역전될 수 있으므로, 운영 환경에서는 Prometheus의 인스턴스별 `rate()` 쿼리로 모니터링하는 편이 정확합니다.

### 6.3 Sticky Degradation 진입 전 차단할 핵심 선행 지표

| Prometheus 지표 | 조기 경보 기준 | 의미 및 대응 방향 |
| :--- | :--- | :--- |
| `rate(go_memstats_alloc_bytes_total[1m])` | `> 4.0 GB/s` (경고), `> 5.5 GB/s` (위험) | 6-8 GB/s GC sweep 천장 접근. 신규 배치/롤아웃 속도 제한(APF `FlowSchema` 우선순위 분리) 검토 |
| `apiserver_watch_cache_consistent_read_total{fallback="true"}` | 0 초과 지속 증가 | watch-cache 3초 지연으로 직접 `etcd` 역직렬화 우회 시작 |
| `apiserver_watch_cache_read_wait_seconds_bucket{le="3"}` | `+Inf - le="3"` 증가 | 3초 초과 캐시 대기 발생. Sticky Degradation 임박 신호 |
| `apiserver_terminated_watchers_total` | 급증 | 느린 watcher 강제 종료로 클라이언트 `re-list` 폭풍 위험 (`v1.38`의 `WatchCacheStallResume`로 100배 완화) |

---

## 7. 관리형 쿠버네티스(GKE, EKS) 운영자 통제 범위

관리형 쿠버네티스에서는 `kube-apiserver` 플래그나 Alpha feature gate를 사용자가 직접 켤 수 없으므로, CSP 업그레이드로 받는 이점과 운영팀이 당장 통제할 수 있는 영역을 구분해 관리해야 합니다.

| 영역 | CSP 통제 범위 (GKE / EKS) | 클러스터 운영자 통제 범위 |
| :--- | :--- | :--- |
| **`v1.38` 기본 개선 (`ConsistentGetFromCache`, `WatchCacheStallResume`, `WatchList` GA)** | `v1.38` 컨트롤 플레인 업그레이드 시 자동 적용 | 릴리스 채널(`Rapid`/`Regular`) 업그레이드 일정 계획 및 호환성 검증 |
| **`KEP-5958` (`ManagedFieldsOptOut`)** | `v1.38` Alpha(기본 비활성). Beta/GA 승격 후 제공 | 현재 클러스터의 `fieldManager` 중복과 `managedFields` 비중(`pod-bloat-audit`) 사전 정리 |
| **Pod 객체 크기 (10-30 KB+)** | 통제 불가 (워크로드 정의 종속) | 불필요한 대형 어노테이션/환경변수 정리, 사이드카 주입 범위 최소화, ConfigMap 볼륨 마운트 전환 |
| **클라이언트 포맷 및 Watch 패턴** | 통제 불가 | 자체 Go 컨트롤러의 `ContentType: application/vnd.kubernetes.protobuf` 적용, 빈번한 전체 `list` 대신 informer/WatchList 사용 |
| **과부하 차단** | APF 기본 정책 제공 | 비핵심 배치/모니터링 클라이언트에 별도 `FlowSchema`와 `PriorityLevelConfiguration` 할당해 핵심 컨트롤러 보호 |

---

## 마무리

대규모 클러스터에서 컨트롤 플레인 쓰기 지연이 튀어 오를 때 `etcd` 디스크만 증설하거나 `kube-apiserver` 레플리카만 늘려도 한계가 분명합니다. 핵심은 Go 런타임의 6-8 GB/s GC 할당 천장과 3초 지연 이후 연쇄 작동하는 Sticky Degradation 폴백입니다.

`v1.38` 업그레이드는 `ConsistentGetFromCache`, `WatchCacheStallResume`, `WatchList` GA를 통해 별도 설정 없이도 쓰기 상한을 2.7배(`1,800 -> 4,800 QPS`) 끌어올리고 버스트 구간의 급격한 처리량 저하를 막아 줍니다. 업그레이드 이전에도 운영팀은 현재 클러스터의 Pod `managedFields` 비중과 커스텀 컨트롤러의 Protobuf/Watch 사용 여부, 그리고 `go_memstats_alloc_bytes_total` 초당 할당률을 점검해 두는 편이 실질적인 방어선이 됩니다.

---

## 참고 자료

- [Kubernetes Official Blog: Kubernetes v1.38: Scaling API Server Write Throughput by Cutting Allocations (2026-12-29)](https://kubernetes.io/blog/2026/12/29/kubernetes-v1-38-api-server-write-throughput/)
- [KEP-6404: APIServer Write Throughput (Beta, v1.38)](https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/6404-apiserver-write-throughput)
- [KEP-6268: Watch Cache Stall Resume (Beta, v1.38)](https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/6268-watch-cache-stall-resume)
- [KEP-3157: WatchList (Stable/GA, v1.38)](https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/3157-watch-list)
- [KEP-5958: Client Opt-Out of ManagedFields (Alpha, v1.38)](https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/5958-client-opt-out-managedfields)
- [kubernetes/kubernetes#138415: Realistic Production Pod Specs](https://github.com/kubernetes/kubernetes/issues/138415)
- [Reproducible Lab: `blog-labs/k8s-apiserver-write-throughput`](https://github.com/hajekim/blog-labs/tree/main/k8s-apiserver-write-throughput)
