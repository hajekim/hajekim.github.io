---
title: '[클라우드 에이전트 운영 2/3] DevOps, Cloud, Data, AI 직군별 Google Cloud 실무 방법론과 가드레일 구현'
pubDatetime: 2026-12-25T12:35:00+0900
description: DevOps/SRE, Cloud/Platform/Security, Data/Analytics, AI/ML 플랫폼 네 개 직군의
  대표 실패 모드와 GitOps PR, Terraform State Lock 및 OPA Rego 3종 정책, BigQuery MCP Toolbox
  v1.0+ 및 Dataform Assertion, google-genai SDK 실전 가드레일을 정리합니다.
categories:
- ai-engineering
tags:
- Google Cloud
- DevOps
- Cloud Engineering
- Data Engineering
- GKE
- Terraform
- BigQuery
- Vertex AI
- OPA
permalink: /cloud-agent-ops/02-role-service-playbooks/
series: cloud-agent-ops
seriesOrder: 2
---

엔터프라이즈 조직에서는 단일 범용 프롬프트로 모든 클라우드 직군을 커버할 수 없습니다. DevOps, Cloud, Data, AI 플랫폼 직군마다 타겟 서비스, 최소 권한 모델, 장애 유형, 비용 폭주 경로가 다르기 때문입니다. [1편](/cloud-agent-ops/01-architecture-skills-mcp/)에서 설계한 4계층 아키텍처 위에 직군별 `.agents/skills/`와 MCP 설정, 그리고 동반 레포([`hajekim/cloud-agent-ops`](https://github.com/hajekim/cloud-agent-ops))에 구현한 결정론적 가드레일을 결합하는 실무 패턴을 직군별 대표 실패 모드 중심으로 풀어냅니다.

<!--more-->

> **시리즈 구성: 코딩 에이전트 시대의 클라우드 운영과 점검 방법론 (3편 완결)**
> 1. **1편 (아키텍처, Skills, MCP)**: [CLI, HCL, SQL에서 4계층 Google Cloud 에이전트 운영 아키텍처로](/cloud-agent-ops/01-architecture-skills-mcp/)
> 2. **2편 [현재 글] 역할별 및 서비스별 실무**: DevOps, Cloud, Data, AI 직군별 Google Cloud 실무 방법론과 가드레일 구현
> 3. **3편 (최신성, 멀티클라우드, 거버넌스)**: [최신성 레이더, AWS, GCP, Azure 멀티클라우드 어댑터와 엔터프라이즈 거버넌스](/cloud-agent-ops/03-freshness-multicloud-governance/)

직군별 타겟 서비스, 연동 MCP, 동반 레포 스킬 경로는 아래와 같습니다.

| 직군 | 타겟 서비스 | 권장 MCP 서버 | 동반 레포 Skill 경로 | 핵심 실패 모드 |
| :--- | :--- | :--- | :--- | :--- |
| **DevOps / SRE** | GKE, Cloud Run, Cloud Observability, Config Sync / Argo CD | `container`/`run`/`geminicloudassist` MCP, `@google-cloud/observability-mcp` | `.agents/skills/devops-sre-gke-run/SKILL.md` | 에이전트 직접 클러스터 수정 및 장애 롤백 지연 |
| **Cloud / Platform / Security** | Terraform, Infrastructure Manager, CAI, IAM, VPC-SC, Org Policy | HashiCorp Terraform MCP (Private Registry), `cloudcli.googleapis.com/mcp` | `.agents/skills/cloud-platform-iac-cai/SKILL.md` | 기본 역할 혼입, State Lock 경합, `tfplan` 시크릿 유출 |
| **Data / Analytics** | BigQuery, Dataform, Dataplex, Cloud SQL/AlloyDB, Dataflow/Composer | `bigquery.googleapis.com/mcp`, `googleapis/mcp-toolbox` v1.0+ | `.agents/skills/data-eng-bq-dataplex/SKILL.md` | 파티션 누락 스캔 폭주, 프로덕션 테이블 덮어쓰기 |
| **AI / ML Platform** | Vertex AI, `google-genai` SDK, ADK, Agent Platform | Developer Knowledge MCP, `google/agents-cli` | `.agents/skills/ai-platform-genai-lifecycle/SKILL.md` | 제거된 SDK 임포트, EOL 모델 호출, 리전 404 오류 |

---

## 1. DevOps / SRE: 장애 트리아지, GitOps 패치와 긴급 롤백 MTTR 분리

DevOps와 SRE 영역에서 가장 빈번한 사고는 장애 대응 중 에이전트가 `kubectl edit`이나 `gcloud run services update-traffic`으로 프로덕션 상태를 직접 변경해 GitOps 드리프트와 2차 장애를 유발하는 경우입니다. 반대로 모든 변경을 수동 PR 리뷰에만 묶으면 긴급 장애 시 복구 시간(MTTR)이 길어지는 딜레마가 생깁니다.

**긴급 롤백과 에이전트 패치 PR의 역할 분리**
* 카나리 1% 구간에서 5xx 에러율이 임계치를 넘을 때 트래픽을 즉시 0%로 되돌리는 작업은 에이전트가 아니라 Argo Rollouts나 Cloud Monitoring 기반의 **사전 승인 자동 롤백 정책**이 담당합니다.
* 코딩 에이전트는 읽기 전용 텔레메트리 상관 분석으로 근본 원인을 좁히고, 재발 방지용 Kustomize/Helm 패치 PR을 작성하는 역할에 집중합니다.

장애 알람이 들어오면 원격 Gemini Cloud Assist MCP(`investigate_issue`, Preview/Allowlist 요건 확인 필요) 또는 로컬 `@google-cloud/gemini-cloud-assist-mcp`(`ask_cloud_operator`)와 `@google-cloud/observability-mcp`로 최근 30분간의 에러 로그, 지연 백분위수, `OOMKilled`/`CrashLoopBackOff` 이벤트를 수집합니다. 아래는 실제 SRE 장애 분석과 GitOps 패치 생성에 쓰는 프롬프트 계약입니다.

```text
[DevOps / SRE 장애 분석 및 GitOps 패치 프롬프트 템플릿]
대상 환경: project=<PROJECT_ID>, region=asia-northeast3, cluster=<GKE_CLUSTER>, namespace=<NAMESPACE>
권한 경계: 프로덕션 쓰기 명령(kubectl apply/patch/delete, gcloud run deploy)은 실행하지 않고 읽기 전용 진단과 GitOps PR 초안만 작성합니다.

1단계(수집): observability-mcp와 container MCP로 최근 30분간 대상 네임스페이스의 5xx 급증 로그, Pod 재시작 이벤트, 최근 리비전 변경 이력을 수집합니다.
2단계(구문 및 문서 확인): GKE 또는 Cloud Run 설정 변경이 필요하면 Developer Knowledge MCP로 최신 필드 스펙을 확인합니다.
3단계(근본 원인 및 패치): 원인을 [증상 → 로그/메트릭 근거 → 설정/코드 원인] 순으로 요약하고, gitops/<env>/ 경로의 매니페스트 수정 diff와 롤백 기준(5xx > 1% 시 0% 복구)을 제시합니다.
```

에이전트는 클러스터를 직접 건드리지 않고 아래와 같이 `gitops/prod/` 오버레이 패치 PR과 `kubeconform`/OPA 검증 결과만 생성합니다.

```diff
--- a/gitops/prod/checkout-api/patch-resources.yaml
+++ b/gitops/prod/checkout-api/patch-resources.yaml
@@ -8,8 +8,8 @@ spec:
         - name: checkout-api
           resources:
             requests:
-              memory: "512Mi"
+              memory: "768Mi"
             limits:
-              memory: "512Mi"
+              memory: "1Gi"
```

---

## 2. Cloud / Platform / Security: CAI 드리프트 탐지, OPA 3종 IAM 차단과 Terraform 마찰 대응

Cloud 및 Platform 엔지니어링 영역에서 에이전트는 리소스를 직접 프로비저닝하지 않고, **드리프트 탐지기와 승인 모듈 기반 IaC 작성기**로만 동작합니다. Cloud Asset Inventory(CAI)로 `asia-northeast3` 외 리전에 생성된 버킷, VPC-SC 미편입 프로젝트, 기본 역할 바인딩을 전수 스캔한 뒤, HashiCorp Terraform MCP 서버로 사내 Private Registry 승인 모듈을 조회해 패치 HCL을 생성합니다.

동반 레포의 `infra/terraform/gcp_cai_drift/main.tf`는 `hashicorp/google` v8.12+ GA 데이터 소스인 `google_cloud_asset_search_all_resources`로 리전 이탈 버킷을 탐지합니다.

```hcl
terraform {
  required_version = ">= 1.9.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.12.0"
    }
  }
}

data "google_cloud_asset_search_all_resources" "out_of_region_buckets" {
  scope       = "folders/${var.target_folder_id}"
  asset_types = ["storage.googleapis.com/Bucket"]
  query       = "NOT location:${var.region}"
}
```

IAM 정책 검사에서 흔한 실수는 `google_project_iam_member`만 검사하고 `*_iam_binding`이나 `*_iam_policy`를 놓치는 경우입니다. 동반 레포의 `policies/opa/gcp_guardrails.rego`는 프로젝트, 폴더, 조직, 스토리지 버킷의 `*_iam_member`, `*_iam_binding`, `*_iam_policy`(`json.unmarshal(policy_data)`) 3종 모두에 대해 `create`/`update` 액션 시 기본 역할(`roles/owner`, `roles/editor`, `roles/viewer`)과 퍼블릭 주체(`allUsers`, `allAuthenticatedUsers`)를 차단합니다.

```rego
package gcp.guardrails

import rego.v1

forbidden_roles := {"roles/owner", "roles/editor", "roles/viewer"}
forbidden_principals := {"allUsers", "allAuthenticatedUsers"}
approved_regions := {"asia-northeast3"}

is_mutating_change(rc) if {
  rc.change.after != null
  some action in rc.change.actions
  action in {"create", "update"}
}

deny contains msg if {
  some rc in input.resource_changes
  is_mutating_change(rc)
  rc.type in (iam_member_types | iam_binding_types)
  rc.change.after.role in forbidden_roles
  msg := sprintf("Primitive IAM role %s is forbidden on %s", [rc.change.after.role, rc.address])
}

deny contains msg if {
  some rc in input.resource_changes
  is_mutating_change(rc)
  rc.type in iam_policy_types
  policy := json.unmarshal(rc.change.after.policy_data)
  some binding in policy.bindings
  binding.role in forbidden_roles
  msg := sprintf("Primitive IAM role %s is forbidden in policy %s", [binding.role, rc.address])
}
```

**실전 Terraform 에이전트 운영 시 마주치는 세 가지 마찰과 대응**
* **GCS State Lock 경합**: 여러 에이전트 세션이 읽기 전용 진단을 위해 `terraform plan`을 동시에 실행하면 GCS 백엔드 상태 잠금 충돌이 발생하므로, 진단 전용 세션에서는 `terraform plan -lock=false`를 사용합니다.
* **`tfplan` JSON 민감값 유출 차단**: `terraform show -json tfplan` 출력에는 DB 비밀번호나 OAuth 시크릿 같은 민감 속성이 포함될 수 있으므로, OPA 검사나 LLM 요약에 넘기기 전에 `sensitive_values` 경로를 마스킹하는 전처리 필터를 거칩니다.
* **정상 교체(`replace`)와 파괴(`destroy`) 구분**: Cloud Run 리비전이나 불변 리소스의 정상적인 `["delete", "create"]` 교체까지 모두 고위험 파괴로 에스컬레이션하면 ITSM 결재 피로도가 급증하므로, 데이터 저장소(Cloud SQL, Spanner, BigQuery, GCS, KMS)의 삭제나 순수 `["delete"]` 액션만 긴급 승인 게이트로 분리합니다.

---

## 3. Data / Analytics: BigQuery 스캔 상한, `mcp-toolbox` v1.0+와 데이터 파이프라인 가드레일

Data 엔지니어 환경에서 코딩 에이전트가 일으키는 대표 사고는 파티션 필터가 빠진 `SELECT *`로 수십 테라바이트를 스캔해 월 예산을 소진하는 사고와, 스키마 계보(Lineage)를 모른 채 프로덕션 테이블을 덮어쓰는 사고입니다. SQL을 작성하기 전에 Dataplex Universal Catalog와 BigQuery `INFORMATION_SCHEMA.TABLES`, `COLUMNS`, `PARTITIONS`에서 파티션 키, 클러스터링 컬럼, PII 정책 태그(Policy Tag)를 먼저 조회합니다.

동반 레포의 `configs/mcp/toolbox_bigquery.yaml`은 `googleapis/mcp-toolbox` v1.0+ 플랫 포맷(`kind: source`, `kind: tool`, `kind: group`)을 따르며, `writeMode: blocked`, `allowedDatasets`, `maxQueryResultRows`, `maximumBytesBilled`를 설정 파일 수준에서 강제합니다. On-Demand 요금제에서는 프로젝트 및 사용자별 `QueryUsagePerUserPerDay` 커스텀 쿼터를 병행하고, BigQuery Editions(Slot 예약) 환경에서는 에이전트 전용 Reservation과 최대 슬롯(Max Slots) 상한으로 비용과 프로덕션 배치 성능을 격리합니다.

```yaml
kind: source
name: bq-analytics-ro
type: bigquery
project: corp-data-prod
location: asia-northeast3
writeMode: blocked
allowedDatasets:
  - mart_finance_masked
  - staging_telemetry
maxQueryResultRows: 50
maximumBytesBilled: 10737418240 # 쿼리당 10 GiB 스캔 상한 강제
---
kind: tool
name: inspect_partition_skew
type: bigquery-sql
source: bq-analytics-ro
description: Inspect partition row count and logical bytes without scanning table payloads.
statement: |
  SELECT partition_id, total_rows, total_logical_bytes
  FROM `corp-data-prod.mart_finance_masked.INFORMATION_SCHEMA.PARTITIONS`
  WHERE table_name = @table_name
  ORDER BY partition_id DESC
  LIMIT 30
parameters:
  - name: table_name
    type: string
    description: Target BigQuery table name
---
kind: group
name: data-eng-readonly
description: Read-only BigQuery partition and schema inspection tools.
tools:
  - inspect_partition_skew
```

`agent-ops check-toolbox` CLI는 구형 중첩 스키마(`sources:`/`toolsets:`), Python `bool` 타입 함정(`maximumBytesBilled: true`), 와일드카드 데이터셋(`prod_*`), 주석 삽입 동적 SQL(`EXECUTE/*comment*/IMMEDIATE`)을 CI 단계에서 자동 차단합니다.

```json
{
  "check_name": "toolbox_validator",
  "passed": false,
  "p0_count": 3,
  "p1_count": 0,
  "p2_count": 0,
  "findings": [
    {
      "rule_id": "TOOLBOX_BQ_WRITE_NOT_BLOCKED",
      "severity": "P0",
      "message": "BigQuery source 'bq' must set writeMode: blocked.",
      "target": "unsafe.yaml",
      "line": null
    },
    {
      "rule_id": "TOOLBOX_BQ_BYTES_CAP",
      "severity": "P0",
      "message": "BigQuery source 'bq' must set integer maximumBytesBilled between 1 and 53687091200 bytes.",
      "target": "unsafe.yaml",
      "line": null
    },
    {
      "rule_id": "TOOLBOX_SQL_MUTATION",
      "severity": "P0",
      "message": "Read-only BigQuery tool 'bad_sql' contains forbidden DML/DDL or dynamic SQL keyword.",
      "target": "unsafe.yaml",
      "line": null
    }
  ]
}
```

검증된 변환 로직은 콘솔 예약 쿼리에 수동 붙여넣기하지 않고, Dataform `.sqlx` 파일과 `assertions`(NULL 검사, 유일키 중복 검사, 행 수 급변 탐지)로 작성해 개발 데이터셋에서 컴파일과 테스트를 마친 뒤 PR로 병합합니다.

```sql
config {
  type: "table",
  schema: "mart_finance_masked",
  bigquery: {
    partitionBy: "DATE(event_ts)",
    clusterBy: ["tenant_id", "service_name"]
  },
  assertions: {
    nonNull: ["event_ts", "tenant_id"],
    uniqueKey: ["event_id"],
    rowConditions: ["effective_cost >= 0"]
  }
}

SELECT event_id, event_ts, tenant_id, service_name, effective_cost
FROM ${ref("staging_telemetry", "daily_usage")}
WHERE DATE(event_ts) >= DATE_SUB(CURRENT_DATE("Asia/Seoul"), INTERVAL 30 DAY)
```

**BigQuery 외 Google Cloud 데이터 서비스별 가드레일 경계**
* **Cloud SQL, AlloyDB, Spanner**: `googleapis/mcp-toolbox` 연결 대상을 프로덕션 프라이머리 인스턴스가 아닌 읽기 전용 복제본(Read Replica)으로 분리하고, 커넥션 풀 상한과 스테이트먼트 타임아웃(예: 10초)을 설정해 OLTP 잠금 전파를 막습니다.
* **Dataflow 및 Cloud Composer**: 에이전트가 실행 중인 스트리밍 잡을 중지하거나 DAG를 직접 트리거하지 않도록 `roles/dataflow.viewer`, `roles/composer.user` 미만 읽기 범위로 제한하고, 파이프라인 코드나 DAG 수정은 스테이징 드라이런과 단위 테스트를 거친 Git PR로만 반영합니다.

---

## 4. AI / ML Platform: `google-genai` SDK 전환, 2026년 모델 수명주기와 리전 가용성 대응

AI 플랫폼 엔지니어는 모델 세대 교체와 SDK 통합 주기가 가장 빠른 영역을 다룹니다. 동반 레포의 `.agents/skills/ai-platform-genai-lifecycle/SKILL.md`와 `staleness_radar.py`는 2026년 12월 기준 Google Cloud AI 스택의 세 가지 전환 지점을 자동 점검합니다.

**통합 `google-genai` SDK 전환**
* 레거시 `google-cloud-aiplatform` 내부의 `vertexai.generative_models`, `vertexai.language_models`, `vertexai.vision_models`, `vertexai.caching`, `vertexai.tuning` 모듈은 2026년 6월 24일 공식 종료 및 제거되었습니다.
* `vertexai.rag`는 6월 제거에서 제외되었으나 `google-cloud-aiplatform >= 1.160.0`부터 `agentplatform` 클라이언트로의 전환이 안내됩니다.
* 모든 생성형 호출은 무상태 클라이언트인 `google-genai` SDK(`genai.Client(vertexai=True, ...)`, `types.GenerateContentConfig`)로 통일하며, `staleness_radar.py`는 점 표기법(`vertexai.preview.generative_models`)과 멀티라인 괄호 임포트(`from vertexai import (...)`)까지 탐지합니다.

**모델 수명주기 및 Deprecation 대응**
* Gemini 2.5 시리즈(Pro, Flash, Flash-Lite)는 2026년 10월 20일 Vertex AI에서 공식 은퇴해 신규 및 비활성 프로젝트 호출이 차단되었고(기존 활성 워크로드는 리전별 순차 종료), 초기 Gemini 4 라인업 중 `gemini-4-argon`도 2026년 12월 15일 종료되었습니다(종료 후 기존 호출은 `gemini-4-carbon`으로 자동 라우팅 및 과금).
* 기존 워크로드는 용도별 지연과 비용 특성에 맞춰 `gemini-3.8-flash`, `gemini-3.5-flash-lite` 또는 현행 Gemini 4 라인업(`gemini-4-carbon`, `gemini-4-neon`, `gemini-4-hydrogen`)으로 이전하고, 모델 ID를 소스 코드에 하드코딩하지 않고 환경 변수나 설정 레지스트리로 분리합니다.

**에이전트 런타임 통합 및 리전 가용성 대응**
* 2026년 11월 26일 하드 셧다운된 Vertex AI Extensions 기반 코드는 Gemini Enterprise Agent Platform과 Agent Development Kit(ADK) 구조로 이관하고, `google/agents-cli` 및 `google-gemini/gemini-skills`로 평가(Eval)와 Cloud Run/GKE 배포 매니페스트를 표준화합니다.
* `gemini-3.8-flash`와 최신 Gemini 4 모델 중 다수는 `global` 엔드포인트에서 우선 제공되므로, 코드에 `location="asia-northeast3"`을 하드코딩하면 `404 Publisher Model was not found` 오류가 발생할 수 있습니다. 환경 변수 `GOOGLE_CLOUD_LOCATION`(기본 `global`)으로 엔드포인트를 분리하고, 국내 리전 데이터 레지던시가 필수인 규제 워크로드만 사전 확인된 리전 지원 모델로 라우팅합니다.

```python
import os
from google import genai
from google.genai import types
from pydantic import BaseModel


class AuditVerdict(BaseModel):
    compliant: bool
    findings: list[str]


# 최신 모델은 global 기본, 데이터 레지던시 요건 시 지원 리전 확인
client = genai.Client(
    vertexai=True,
    project=os.environ["GOOGLE_CLOUD_PROJECT"],
    location=os.environ.get("GOOGLE_CLOUD_LOCATION", "global"),
)

response = client.models.generate_content(
    model=os.environ.get("AUDIT_MODEL_ID", "gemini-3.8-flash"),
    contents="Check whether the attached IAM binding grants primitive roles.",
    config=types.GenerateContentConfig(
        temperature=0.0,
        response_mime_type="application/json",
        response_schema=AuditVerdict,
    ),
)
assert response.parsed is not None, "Structured output parsing returned None"
verdict: AuditVerdict = response.parsed
```

[3편](/cloud-agent-ops/03-freshness-multicloud-governance/)에서는 이러한 SDK, 모델, 프로바이더 변경을 주간 단위로 자동 탐지하는 최신성 검증 파이프라인, AWS, GCP, Azure 멀티클라우드 벤더 중립 어댑터, 그리고 엔터프라이즈와 SMB 규모별 거버넌스 로드맵을 정리합니다.

---

## 참고 자료

* [GitHub: googleapis/mcp-toolbox (MCP Toolbox for Databases, 구 genai-toolbox)](https://github.com/googleapis/mcp-toolbox)
* [HashiCorp 공식 문서: Terraform MCP Server](https://developer.hashicorp.com/terraform/mcp-server)
* [Google Cloud 공식 문서: Vertex AI `google-genai` SDK 마이그레이션 및 모델 지원 종료 일정](https://cloud.google.com/vertex-ai/generative-ai/docs/deprecations/genai-vertexai-sdk)
* [GitHub: hajekim/cloud-agent-ops (OPA Rego 정책, Terraform, MCP Toolbox 설정)](https://github.com/hajekim/cloud-agent-ops)
