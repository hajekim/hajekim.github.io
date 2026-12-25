---
layout: post
title: "[클라우드 에이전트 운영 2/3] DevOps, Cloud, Data, AI 직군별 Google Cloud 실무 방법론과 가드레일 구현"
date: 2026-12-25 12:35:00 +0900
categories: ai-engineering
tags: ["Google Cloud", "DevOps", "Cloud Engineering", "Data Engineering", "GKE", "Terraform", "BigQuery", "Vertex AI", "OPA"]
description: "4계층 Google Cloud 에이전트 운영 아키텍처 위에서 DevOps/SRE, Cloud/Platform/Security, Data/Analytics, AI/ML 플랫폼 엔지니어가 타겟 서비스별로 적용하는 Skills, MCP, 프롬프트, Terraform/OPA/mcp-toolbox v1.0+ 가드레일 구현을 정리합니다."
permalink: /cloud-agent-ops/02-role-service-playbooks/
---

엔터프라이즈 조직에서는 단일 범용 프롬프트로 모든 클라우드 직군을 커버할 수 없습니다. DevOps, Cloud, Data, AI 플랫폼 직군마다 타겟 서비스, 최소 권한 모델, 장애 유형, 비용 폭주 경로가 다르기 때문입니다. [1편](/cloud-agent-ops/01-architecture-skills-mcp/)에서 설계한 4계층 아키텍처 위에 직군별 `.agents/skills/`와 MCP 설정, 그리고 동반 레포(`cloud-agent-ops`)에 구현한 결정론적 가드레일을 결합하는 실무 방법론을 정리합니다.

<!--more-->

> **시리즈 구성: 코딩 에이전트 시대의 클라우드 운영, 점검 방법론 (3편 완결)**
> 1. **1편 (아키텍처, Skills, MCP)**: [CLI, HCL, SQL에서 4계층 Google Cloud 에이전트 운영 아키텍처로](/cloud-agent-ops/01-architecture-skills-mcp/)
> 2. **2편 (현재 글, 역할별, 서비스별 실무)**: DevOps, Cloud, Data, AI 직군별 Google Cloud 실무 방법론과 가드레일 구현
> 3. **3편 (최신성, 멀티클라우드, 거버넌스)**: [최신성 레이더, AWS, GCP, Azure 멀티클라우드 어댑터와 엔터프라이즈 거버넌스](/cloud-agent-ops/03-freshness-multicloud-governance/)

---

## 1. DevOps / SRE Engineer: GKE, Cloud Run, Observability, GitOps

DevOps와 SRE의 핵심 과제는 장애 원인 격리 시간(MTTR)을 줄이면서, 에이전트가 프로덕션 클러스터나 트래픽 라우팅을 직접 건드리지 못하게 막는 것입니다.

* **타겟 서비스**: GKE (Autopilot / Standard), Cloud Run, Cloud Logging, Cloud Monitoring, Cloud Trace, Artifact Registry, Config Sync / Argo CD.
* **권장 MCP & Skills**: `container.googleapis.com/mcp`, `run.googleapis.com/mcp`, `geminicloudassist.googleapis.com/mcp`, `@google-cloud/observability-mcp`, `@google-cloud/gemini-cloud-assist-mcp`, `.agents/skills/devops-sre-gke-run/SKILL.md`.
* **표준 운영 워크플로우**:
  1. **텔레메트리 상관 분석**: 장애 알람이 발생하면 원격 Gemini Cloud Assist MCP(`investigate_issue`, Preview/Allowlist 요건 확인 필요) 또는 로컬 `@google-cloud/gemini-cloud-assist-mcp`(`ask_cloud_operator`)와 `@google-cloud/observability-mcp`로 최근 배포 리비전, Pod 이벤트(`CrashLoopBackOff`, `OOMKilled`, `Pending`), 에러 로그, 지연 백분위수를 수집합니다.
  2. **최소 데이터 스냅샷**: `gcloud`로 리소스 상태를 확인할 때 `--filter`와 `--format="json(...)"`으로 대상 워크로드와 최근 조건(`status.conditions`)만 추출합니다.
  3. **GitOps 패치 PR 생성**: 에이전트는 `kubectl edit`이나 `gcloud run services update`를 프로덕션에 직접 실행하지 않습니다. Kustomize/Helm 오버레이나 Cloud Run 서비스 YAML을 수정한 뒤 `kubeconform`, `conftest`(OPA/Rego), 카나리 트래픽 분할(`--no-traffic` → 1% 점진 검증) 기준을 포함한 PR만 생성합니다.

```text
[DevOps / SRE 장애 분석 및 GitOps 패치 프롬프트 템플릿]
대상 환경: project=<PROJECT_ID>, region=asia-northeast3, cluster=<GKE_CLUSTER>, namespace=<NAMESPACE>
권한 경계: 프로덕션 쓰기 명령(kubectl apply/patch/delete, gcloud run deploy)은 실행하지 않고 읽기 전용 진단과 GitOps PR 초안만 작성합니다.

1단계(수집): observability-mcp와 container MCP로 최근 30분간 대상 네임스페이스의 5xx 급증 로그, Pod 재시작 이벤트, 최근 리비전 변경 이력을 수집합니다.
2단계(구문, 문서 확인): GKE 또는 Cloud Run 설정 변경이 필요하면 Developer Knowledge MCP로 최신 필드 스펙을 확인합니다.
3단계(근본 원인 및 패치): 원인을 [증상 → 로그/메트릭 근거 → 설정/코드 원인] 순으로 요약하고, gitops/<env>/ 경로의 매니페스트 수정 diff와 롤백 기준(5xx > 1% 시 0% 복구)을 제시합니다.
```

---

## 2. Cloud / Platform / Security Engineer: Terraform, IAM, VPC-SC, CAI

Cloud, Platform 엔지니어는 조직 전체의 랜딩 존, 네트워크 경계, IAM 최소 권한, 비용 거버넌스를 책임집니다. 이 영역에서 에이전트는 리소스를 직접 프로비저닝하지 않고, **드리프트 탐지기와 승인 모듈 기반 IaC 작성기**로만 동작합니다.

* **타겟 서비스**: Terraform (`hashicorp/google` v8.x), Infrastructure Manager, Cloud Asset Inventory (CAI), IAM & Organization Policy, VPC Service Controls, Cloud Billing / Active Assist Recommender.
* **권장 MCP & Skills**: HashiCorp Terraform MCP Server (Private Registry 연동), `cloudcli.googleapis.com/mcp`, `google-cloud-recipe-auth`, `.agents/skills/cloud-platform-iac-cai/SKILL.md`.
* **표준 운영 워크플로우**:
  1. **자산, 보안 드리프트 탐지**: Cloud Asset Inventory(`gcloud asset search-all-resources` 또는 Terraform GA 데이터 소스 `google_cloud_asset_search_all_resources`)로 `asia-northeast3` 외 리전에 생성된 리소스, 퍼블릭 버킷, VPC-SC 경계 미편입 프로젝트, 과다 권한(`roles/owner`, `roles/editor`) 바인딩을 전수 스캔합니다.
  2. **승인 모듈 기반 HCL 생성**: HashiCorp Terraform MCP 서버로 사내 Private Registry에 등록된 검증 모듈과 `hashicorp/google` v8.x 스키마를 조회해 패치 HCL을 생성합니다.
  3. **결정론적 정책 게이트**: 로컬 또는 CI에서 `terraform fmt -check`, `terraform validate`, `tflint`, OPA/Conftest(`policies/opa/gcp_guardrails.rego`), `terraform plan -out=tfplan`을 실행해 변경 리소스(생성, 수정, 파괴 건수)를 산출합니다. 파괴(`destroy`)가 1건이라도 포함되면 자동 승인을 차단하고 ITSM 변경 티켓과 보안팀 리뷰로 에스컬레이션합니다.

동반 레포의 `infra/terraform/gcp_cai_drift/main.tf`와 `policies/opa/gcp_guardrails.rego`는 리전 이탈 버킷 탐지와 프로젝트, 폴더, 조직, 스토리지 IAM(`*_iam_member` 및 `*_iam_binding` 모두 포함)의 기본 역할(`roles/owner`, `roles/editor`, `roles/viewer`), 퍼블릭 주체(`allUsers`, `allAuthenticatedUsers`) 차단을 코드로 강제합니다.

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

---

## 3. Data / Analytics Engineer: BigQuery, Dataform, Dataplex, MCP Toolbox

Data 엔지니어 환경에서 코딩 에이전트가 일으키는 대표 사고는 두 가지입니다. 파티션 필터가 빠진 `SELECT *`로 수십 테라바이트를 스캔해 예산을 태우는 사고, 그리고 스키마 계보(Lineage)를 모른 채 프로덕션 테이블에 쓰기, 덮어쓰기를 수행하는 사고입니다.

* **타겟 서비스**: BigQuery, Dataform, Dataplex Universal Catalog, Dataflow, Cloud Composer, Cloud SQL / AlloyDB / Spanner.
* **권장 MCP & Skills**: `bigquery.googleapis.com/mcp`, `googleapis/mcp-toolbox`, `.agents/skills/data-eng-bq-dataplex/SKILL.md`.
* **표준 운영 워크플로우**:
  1. **메타데이터, 계보 우선 조회**: SQL을 생성하기 전에 Dataplex 카탈로그와 BigQuery `INFORMATION_SCHEMA.TABLES`/`COLUMNS`/`PARTITIONS`에서 파티션 키, 클러스터링 컬럼, PII 정책 태그(Policy Tag)를 먼저 확인합니다.
  2. **강제 비용 상한 및 Dry-Run**: MCP Toolbox for Databases 설정에 `writeMode: blocked`, `allowedDatasets`, `maxQueryResultRows`, `maximumBytesBilled`를 하드코딩해 에이전트가 상한을 넘기는 쿼리를 원천 실행할 수 없게 막습니다. On-Demand 요금제에서는 프로젝트, 사용자별 `QueryUsagePerUserPerDay` 커스텀 쿼터를 병행하고, BigQuery Editions(Slot 예약) 환경에서는 에이전트 전용 Reservation과 최대 슬롯(Max Slots) 상한으로 비용과 프로덕션 배치 성능을 격리합니다.
  3. **Dataform SQLX 및 Assertion 코드화**: 검증된 변환 로직은 콘솔 예약 쿼리에 수동 붙여넣기하지 않고, Dataform `.sqlx` 파일과 `assertions`(NULL 검사, 유일키 중복 검사, 행 수 급변 탐지)로 작성해 개발 데이터셋에서 컴파일, 테스트한 뒤 PR로 병합합니다.

동반 레포의 `configs/mcp/toolbox_bigquery.yaml`은 `googleapis/mcp-toolbox` v1.0+ 플랫 포맷(`kind: source`, `kind: tool`, `kind: group`)을 따르며, `agent-ops check-toolbox` CLI가 쓰기 차단, 스캔 상한, DML/DDL 금지를 자동 검증합니다.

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

---

## 4. AI / ML Platform Engineer: Vertex AI, `google-genai` SDK, ADK

AI 플랫폼 엔지니어는 모델 세대 교체와 SDK 통합 주기가 가장 빠른 영역을 다룹니다. 동반 레포의 `.agents/skills/ai-platform-genai-lifecycle/SKILL.md`는 2026년 12월 기준 Google Cloud AI 스택에서 반드시 점검해야 할 세 가지 전환 지점을 강제합니다.

* **통합 `google-genai` SDK 전환 완료 확인**: 레거시 `google-cloud-aiplatform` 내부의 `vertexai.generative_models`, `vertexai.language_models`, `vertexai.vision_models`, `vertexai.caching`, `vertexai.tuning` 모듈은 2026년 6월 24일 공식 종료 및 제거되었습니다(`vertexai.rag`는 6월 제거에서 제외되었으나 `google-cloud-aiplatform >= 1.160.0`부터 `agentplatform` 클라이언트로의 전환이 안내됩니다). 모든 생성형 호출은 무상태 클라이언트인 `google-genai` SDK(`genai.Client(vertexai=True, ...)`, `types.GenerateContentConfig`)로 통일해야 합니다.
* **모델 수명주기 및 Deprecation 대응**: Gemini 2.5 시리즈(Pro, Flash, Flash-Lite)는 2026년 10월 20일 Vertex AI에서 공식 은퇴해 신규, 비활성 프로젝트 호출이 차단되었으며(기존 활성 워크로드는 리전별 순차 종료), 초기 Gemini 4 라인업 중 `gemini-4-argon`도 2026년 12월 15일 종료되었습니다(종료 후 기존 호출은 `gemini-4-carbon`으로 자동 라우팅 및 과금). 기존 워크로드는 용도별 지연, 비용 특성에 맞춰 `gemini-3.8-flash`, `gemini-3.5-flash-lite` 또는 현행 Gemini 4 라인업(`gemini-4-carbon`, `gemini-4-neon`, `gemini-4-hydrogen`)으로 마이그레이션하고, 모델 ID를 환경 변수나 설정 레지스트리로 분리합니다.
* **에이전트 런타임 통합**: 2026년 11월 26일 하드 셧다운된 Vertex AI Extensions 기반 코드는 Gemini Enterprise Agent Platform과 Agent Development Kit (ADK) 구조로 이관하고, `google/agents-cli` 및 `google-gemini/gemini-skills`를 통해 평가(Eval)와 Cloud Run/GKE 배포 매니페스트를 표준화합니다.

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
    model="gemini-3.8-flash",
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

3편에서는 이러한 SDK, 모델, 프로바이더 변경을 자동으로 잡아내는 **상시 최신성 검증 파이프라인(Staleness Radar)**, **AWS, GCP, Azure 멀티클라우드 벤더 중립 어댑터 설계**, 그리고 **엔터프라이즈 거버넌스, 도입 로드맵**을 다룹니다.

---

## 참고 자료

* [GitHub: googleapis/mcp-toolbox (MCP Toolbox for Databases, 구 genai-toolbox)](https://github.com/googleapis/mcp-toolbox)
* [HashiCorp 공식 문서: Terraform MCP Server](https://developer.hashicorp.com/terraform/mcp-server)
* [Google Cloud 공식 문서: Vertex AI `google-genai` SDK 마이그레이션 및 모델 지원 종료 일정](https://cloud.google.com/vertex-ai/generative-ai/docs/deprecations/genai-vertexai-sdk)
