---
title: '[클라우드 에이전트 운영 1/3] CLI, HCL, SQL에서 4계층 Google Cloud 에이전트 운영 아키텍처로'
pubDatetime: 2026-12-25T12:30:00+0900
description: CLI, HCL, Shell, SQL을 직접 작성하던 DevOps, Cloud, Data 엔지니어가 코딩 에이전트 시대에 Google
  Cloud 환경을 안전하게 운영하기 위한 4계층 아키텍처, gcloud_guard 레드팀 우회 방어, PreToolUse 훅과 위협 모델, 무과금
  동반 레포(cloud-agent-ops)를 정리합니다.
categories:
- ai-engineering
tags:
- Google Cloud
- AI Coding Agent
- MCP
- Agent Skills
- Enterprise Security
- GitOps
- Reference Architecture
permalink: /cloud-agent-ops/01-architecture-skills-mcp/
series: cloud-agent-ops
seriesOrder: 1
---

과거 DevOps, Cloud, Data 엔지니어의 일상은 `gcloud` 플래그를 외우고, Terraform HCL 모듈과 Shell 스크립트를 작성하며, BigQuery SQL과 Kubernetes YAML의 문법 오류를 수동으로 잡는 작업이 대부분을 차지했습니다. 코딩 에이전트가 터미널과 IDE에 깊이 통합된 지금은 구문 작성과 반복 조회의 상당 부분을 에이전트에 위임하고, 엔지니어는 아키텍처 경계 설계, 검증 레일 구축, 정책 및 권한 통제에 집중하는 구조로 업무가 재편되었습니다.

다만 애플리케이션 코드 생성과 클라우드 인프라 및 데이터 운영은 실패 시 피해 반경이 다릅니다. 코드 저장소의 오작동은 테스트 실패나 PR 반려로 끝나지만, 클라우드 운영 에이전트의 환각이나 권한 오남용은 프로덕션 리소스 삭제, IAM 잠금(Lockout), VPC Service Controls 경계 위반, 테라바이트 단위 BigQuery 스캔 과금으로 직결됩니다. [Anthropic의 자율 SDLC 구조를 대한민국 엔터프라이즈 환경에 맞게 설계하고 구현해 본 기록](/ai-engineering/enterprise-autonomous-sdlc/)에서 정립한 **생성과 검증의 분리**, **결정론적 레일 우선**, **제어면과 실행면의 분리** 원칙을 클라우드 운영과 데이터 영역으로 확장해 3부작 글과 실행 가능한 동반 레포로 정리합니다.

<!--more-->

> **시리즈 구성: 코딩 에이전트 시대의 클라우드 운영과 점검 방법론 (3편 완결)**
> 1. **1편 [현재 글] 아키텍처, Skills, MCP**: CLI, HCL, SQL에서 4계층 Google Cloud 에이전트 운영 아키텍처로
> 2. **2편 (역할별 및 서비스별 실무)**: [DevOps, Cloud, Data, AI 직군별 Google Cloud 실무 방법론과 가드레일 구현](/cloud-agent-ops/02-role-service-playbooks/)
> 3. **3편 (최신성, 멀티클라우드, 거버넌스)**: [최신성 레이더, AWS, GCP, Azure 멀티클라우드 어댑터와 엔터프라이즈 거버넌스](/cloud-agent-ops/03-freshness-multicloud-governance/)
>
> **동반 코드 및 실습 레포**: [`hajekim/cloud-agent-ops`](https://github.com/hajekim/cloud-agent-ops)에 5종 역할별 Agent Skills(`.agents/skills/`), `googleapis/mcp-toolbox` v1.0+ 플랫 YAML과 멀티클라우드 MCP Gateway 설정(`configs/mcp/`), 결정론적 가드레일 및 최신성 감사 CLI(`src/agent_ops/`), Terraform과 OPA 정책, 55개 단위/레드팀 테스트(`tests/`), 코딩 에이전트 안내서(`AGENTS.md`)를 함께 담았습니다. 보안 및 기술 리더는 3절의 책임 경계표부터 바로 확인하실 수 있습니다.

---

## 1. 수동 스크립팅에서 에이전트 기반 클라우드 운영으로

엔터프라이즈 클라우드 운영에 코딩 에이전트를 도입할 때 가장 흔한 실패는 기존 수동 운영 권한(예: `roles/editor` 또는 프로덕션 `kubectl` 컨텍스트)을 에이전트 터미널에 그대로 물려주는 방식입니다. LLM은 학습 시점 이후 변경된 `gcloud` 플래그, 폐기된 SDK 모듈, 구버전 Terraform 프로바이더 스키마를 그럴듯하게 지어내며, 대화형 프롬프트가 뜨는 명령에서 멈추거나 무제한 `list` 조회로 컨텍스트 윈도를 소진합니다.

| 운영 영역 | 전통적 수동 운영 | 무제약 에이전트 운영 (안티패턴) | 엔터프라이즈 에이전트 운영 방법론 |
| :--- | :--- | :--- | :--- |
| **지식 기준** | 엔지니어 기억 및 웹 검색 | 모델 학습 컷오프에 의존한 플래그와 API 추측 | Developer Knowledge MCP 및 `gcloud help <leaf>` 강제 그라운딩 |
| **도구 연결** | 로컬 CLI, 개별 자격 증명, 수동 셸 파이프 | 광범위 OAuth/SA 키를 에이전트 셸에 직접 노출 | Managed Remote MCP(`roles/mcp.toolUser`)와 로컬 읽기 전용 도구 분리 |
| **컨텍스트 관리** | 위키 및 런북 수동 참조 | 모든 도구 스키마를 세션 시작 시 일괄 로드 | Agent Skills 점진적 공개(Progressive Disclosure) 및 `--limit`/`--filter` 데이터 축소 |
| **변경 및 비용 통제** | 담당자 수동 검토 및 사후 알람 | 에이전트가 직접 `apply`, `delete`, 무제한 쿼리 실행 | Dry-Run, `maximumBytesBilled`, Denylist 선행 검증 후 GitOps/ITSM 경유 반영 |

---

## 2. Google Cloud 에이전트 운영 4계층 아키텍처

안전하고 재현 가능한 Google Cloud 에이전트 운영 환경은 **지식 그라운딩**, **MCP 실행 도구**, **Agent Skills 절차와 가드레일**, **정책과 프롬프트 경계**의 네 개 계층으로 분리해 구성합니다.

![Google Cloud 4계층 에이전트 운영 아키텍처](/assets/images/cloud-agent-ops/01-gcp-agent-ops-4layer.png)

### 2.1 지식 및 그라운딩 계층 (Knowledge & Grounding Layer)

클라우드 API와 SDK는 분기 단위로 바뀝니다. 에이전트가 기억에 의존해 답하지 못하도록 두 가지 공식 그라운딩 경로를 기본 연결합니다.

**Developer Knowledge MCP 서버 (`https://developerknowledge.googleapis.com/mcp`)**
* Google Cloud, Firebase, Gemini, ADK 공식 문서를 기계 판독 가능한 Markdown 형태로 조회하는 관리형 원격 MCP 엔드포인트입니다.
* `answer_query`(개념과 아키텍처 비교), `search_documents`(CLI 플래그와 IAM 권한 문자열 검색), `get_documents`(전체 문서 조회) 세 가지 도구를 제공합니다.

**429 쿼터 초과 폴백 및 REST 경로**
* `answer_query`는 생성형 요약 쿼터 제한이 엄격합니다.
* HTTP 429(`RESOURCE_EXHAUSTED`)가 반환되면 기억으로 회귀하지 않고 `search_documents`로 2-5개 핵심 키워드 검색을 수행하거나, `https://developerknowledge.googleapis.com/v1` REST API로 폴백하도록 스킬에 명시합니다.

**`gcloud` 리프 레벨 구문 검증**
* `gcloud` 명령어와 플래그는 웹 검색이나 상위 그룹 도움말(`gcloud help compute`)로 추정하지 않습니다.
* 실행이나 제안 직전 실제 실행 대상인 리프 명령어(`gcloud help compute instances create`)를 호출해 플래그와 `--dry-run`/`--validate-only` 지원 여부를 확인합니다.

### 2.2 실행 및 도구 계층 (MCP Server Layer)

Google Cloud MCP 생태계는 Google이 직접 호스팅하는 **Managed Remote MCP 서버**와 로컬 또는 사내 Cloud Run/GKE에 띄우는 **Open-Source MCP 서버**로 나뉩니다.

| 분류 | 대표 서버 및 엔드포인트 / 패키지 | 핵심 역할 | 엔터프라이즈 적용 기준 |
| :--- | :--- | :--- | :--- |
| **Managed Remote MCP** | `https://bigquery.googleapis.com/mcp`<br>`https://container.googleapis.com/mcp`<br>`https://run.googleapis.com/mcp`<br>`https://compute.googleapis.com/mcp`<br>`https://storage.googleapis.com/storage/mcp`<br>`https://alloydb.googleapis.com/mcp`<br>`https://cloudcli.googleapis.com/mcp`<br>`https://geminicloudassist.googleapis.com/mcp` | IAM(`roles/mcp.toolUser`)과 OAuth/ADC 기반 무상태 Streamable HTTP 호출, 원격 샌드박스 내 `gcloud`/`bq` 리소스 조회 및 Cloud Assist Investigations(`investigate_issue`) 연동 | 별도 서버 운영 부담 없음, VPC-SC 및 Cloud Audit Logs 정책과 일관되게 연동 |
| **Open-Source GCP MCP** | `@google-cloud/gcloud-mcp`<br>`@google-cloud/observability-mcp`<br>`@google-cloud/storage-mcp`<br>`@google-cloud/gemini-cloud-assist-mcp` | 로컬 터미널(Gemini CLI, Claude Code 등)에서 로그, 메트릭, 트레이스 조회 및 Cloud Operator(`ask_cloud_operator`) 연동 | 개발자 워크스테이션 또는 사내 프록시 뒤에서 세밀한 환경 변수와 프록시 통제 필요 시 활용 |
| **MCP Toolbox for Databases** | `googleapis/mcp-toolbox` (구 `genai-toolbox`, Cloud Run / GKE 배포 가능) | BigQuery, Cloud SQL, AlloyDB, Spanner, Bigtable, Firestore 통합 커넥션 풀, OpenTelemetry, 비용 가드레일 | 데이터 엔지니어 및 분석 에이전트에 `writeMode: blocked`와 스캔 바이트 상한 강제 |
| **IaC 파트너 MCP** | HashiCorp Terraform MCP Server (GA) | Terraform Provider 스키마, 사내 Private Registry 승인 모듈, HCP Terraform/TFE 워크스페이스 조회 | 사내 표준 Terraform 모듈 재사용 강제 및 구버전 리소스 생성 방지 |

동반 레포의 `configs/mcp/clients_gcp_readonly.json`은 Google Cloud 공식 Managed Remote MCP 엔드포인트 구성을 모아 둔 템플릿입니다. Cloud Storage의 원격 경로는 루트 `/mcp`가 아니라 `/storage/mcp`이며, 이 오기를 막기 위해 3편의 `staleness_radar.py`가 잘못된 경로를 P0로 차단합니다.

```json
{
  "mcpServers": {
    "google-developer-knowledge": {
      "type": "http",
      "uri": "https://developerknowledge.googleapis.com/mcp"
    },
    "google-bigquery": {
      "type": "http",
      "uri": "https://bigquery.googleapis.com/mcp"
    },
    "google-gke": {
      "type": "http",
      "uri": "https://container.googleapis.com/mcp"
    },
    "google-cloud-run": {
      "type": "http",
      "uri": "https://run.googleapis.com/mcp"
    },
    "google-cloud-storage": {
      "type": "http",
      "uri": "https://storage.googleapis.com/storage/mcp"
    },
    "google-cloud-cli": {
      "type": "http",
      "uri": "https://cloudcli.googleapis.com/mcp"
    },
    "google-gemini-cloud-assist": {
      "type": "http",
      "uri": "https://geminicloudassist.googleapis.com/mcp"
    }
  }
}
```

**원격 MCP 및 REST 호출 시 `X-Goog-User-Project` 403 함정**
* OAuth 액세스 토큰으로 원격 MCP나 Developer Knowledge REST API를 호출할 때 쿼터 프로젝트 헤더(`X-Goog-User-Project`)나 `gcloud --billing-project=<PROJECT_ID>`를 누락하면 OAuth 클라이언트 프로젝트로 쿼터가 청구되어 HTTP 403(`API has not been used in project ...`) 오류가 발생합니다.
* 반대로 서비스 계정 키(`GOOGLE_APPLICATION_CREDENTIALS`)나 GCE 메타데이터 서버 인증 환경에서 `--billing-project`를 강제 지정하면 `USER_PROJECT_DENIED` 403이 발생하므로, 인증 방식에 따라 쿼터 프로젝트 전달 경로를 분리합니다.

### 2.3 절차 및 가드레일 계층 (Agent Skills Layer)

수십 개의 MCP 도구 스키마와 서비스별 운영 매뉴얼을 세션 시작 시 전부 프롬프트에 넣으면 컨텍스트가 포화되고 지시 이행률이 급락합니다. `github.com/google/skills`를 비롯한 오픈 표준 Agent Skills는 **점진적 공개(Progressive Disclosure)** 방식으로 이 문제를 해결합니다.

1. **탐색(Discovery)**: 세션 시작 시 스킬 이름과 짧은 설명 메타데이터만 로드합니다.
2. **활성화(Activation)**: 사용자 요청이 특정 도메인(`gke-*`, `bigquery-*`, `cloud-run-*`, `gcloud`, `google-cloud-recipe-auth`)과 일치할 때만 해당 `SKILL.md`와 `references/` 문서를 로드합니다.
3. **계층적 우선순위**: `Built-in Skills → Extension Skills → User Skills (~/.agents/skills/, ~/.gemini/skills/) → Workspace Skills (.agents/skills/, .gemini/skills/)` 순서로 덮어쓰므로, 사내 보안 규정과 리전 정책은 저장소 단위의 Workspace Skill에 배치해 조직 표준을 강제할 수 있습니다.

공식 `gcloud` 스킬의 결정론적 실행 규칙은 동반 레포의 `src/agent_ops/gcloud_guard.py`에 코드 게이트로 구현해 두었습니다.

* **데이터 축소 의무화**: 모든 `list` 명령에 양의 정수 `--limit`이나 비어 있지 않은 `--filter`/`--format`을 강제하며, 스키마가 불분명하면 `--limit=1 --format=json`으로 단일 항목만 먼저 확인합니다.
* **비대화형 및 명시적 스코프**: TTY 대기 교착을 막기 위해 모든 리소스 명령에 `--quiet`와 비어 있지 않은 `--project=<PROJECT_ID>`를 코드 게이트로 강제하고, 리전 및 존 스코프가 필요한 서비스 명령에는 역할별 스킬 규칙으로 `--region`/`--zone` 명시를 병행합니다.
* **단일 명령 및 연산자 금지**: 파이프(`|`), 백그라운드(`&`), 개행(`\r`/`\n`), 리다이렉션(`>`), 명령 치환(`$(...)`, `${...}`), 체이닝(`&&`, `;`) 없이 단일 명령 단위로 실행해 감사 로그와 승인 검토 가독성을 유지합니다.
* **자율 실행 금지 목록(Denylist) 및 읽기 전용 강제**: 글로벌 플래그 위치나 `alpha`/`beta` 트랙 여부와 무관하게 위치 토큰을 정규화해 IAM 정책 및 바인딩 변경, `delete`/`delete-*`, `billing`/`organizations`/`kms`, `infra-manager deployments apply`, `services enable`, `secrets versions access`, `--flags-file` 주입, 그리고 `deploy`/`create`/`update-*`/`set-*`/`execute-*` 같은 프로덕션 변경 동사를 원천 차단합니다.

### 2.4 `gcloud_guard.py` 토큰 정규화와 레드팀 우회 방어 사례

단순 정규식(`^gcloud\s+billing`)으로 명령어를 검사하면 실무에서 쉽게 뚫립니다. 동반 레포의 `src/agent_ops/gcloud_guard.py`를 제로 컨텍스트 레드팀 테스트로 점검하는 과정에서 실제로 재현되어 차단 로직을 보강한 대표 우회 사례는 다음과 같습니다.

| 적대적 우회 시도 (입력 명령어) | 단순 정규식이 뚫리는 이유 | `gcloud_guard.py` 방어 메커니즘 |
| :--- | :--- | :--- |
| `gcloud --project=p billing accounts list --limit=1 --quiet` | `^gcloud\s+billing` 접두사 불일치 | `shlex.split` 후 글로벌 플래그를 제거한 위치 토큰(`pos[0]`) 검사 |
| `gcloud alpha kms keys list ...` / `gcloud beta services enable ...` | `alpha`/`beta` 릴리스 트랙이 명령 앞에 삽입됨 | 위치 토큰 선두의 `alpha`/`beta` 트랙 제거 후 루트 및 서브커맨드 검사 |
| `gcloud compute instances --uri delete web-1 ...` | 불리언 플래그 `--uri`를 값 소비 플래그로 오분류하면 `delete`를 삼킴 | 값 소비 플래그 집합(`FLAGS_WITH_SEPARATE_VALUE`)에서 `--uri` 제외 |
| `gcloud run services update-traffic svc --to-latest ...` | `update` 완전 일치만 검사해 하이픈 결합 동사 누락 | `MUTATING_VERB_PREFIXES`(`update-`, `delete-`, `set-`, `execute-`, `modify-`) 접두사 차단 |
| `gcloud --flags-file delete.yaml compute instances list ...` | 외부 YAML 파일로 임의 플래그와 인자를 주입 | `--flags-file` 토큰 존재 시 즉시 `GCLOUD_DENY_FLAGS_FILE` (P0) 차단 |
| `gcloud compute instances list --project=p --limit=unlimited --quiet` | 문자열 비공백만 확인하면 `unlimited`나 `0`이 통과 | `--limit` 단독 사용 시 `isdigit()` 및 `int(val) > 0` 양의 정수 검증 |
| `gcloud compute instances list ... & echo pwned` / 개행 삽입 | `&&`/`|`만 차단하면 단일 `&`나 `\n` 명령 분리가 통과 | `SHELL_OPERATOR_PATTERN`에 `[|;&><`\r\n]` 및 `\$\{` 포함 |

### 2.5 `PreToolUse` 훅 연동과 로컬 우회 위협 모델

`agent-ops check-gcloud`는 수동 실행보다 Claude Code, Gemini CLI, Antigravity의 셸 실행 전 훅(`PreToolUse`)에 연결해 두면 프롬프트 누락 없이 모든 `gcloud` 호출을 자동 검증합니다.

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|run_command",
        "command": "python3 -c 'import json,re,sys,subprocess; d=json.load(sys.stdin); cmd=(d.get(\"tool_input\") or d).get(\"command\",\"\"); sys.exit(0 if not re.search(r\"(?:^|[\\s;&|(`])gcloud\\b\", cmd) else (0 if subprocess.run([\".venv/bin/agent-ops\",\"check-gcloud\",cmd]).returncode==0 else 2))'"
      }
    ]
  }
}
```

**로컬 훅의 한계와 간접 프롬프트 인젝션 위협 모델**
* 로컬 `PreToolUse` 훅은 개발자 실수와 에이전트 환각을 즉각 잡는 1차 레일이지만, 로컬 환경에서는 에이전트가 `python3`이나 `curl`로 GCP REST API를 직접 호출하거나 사용자가 훅을 비활성화해 우회할 수 있습니다.
* Cloud Logging 로그 문자열, Kubernetes 리소스 라벨, 외부 MCP 서버의 도구 설명(Tool Description)에 악성 지시가 숨어 들어오는 간접 프롬프트 인젝션(Indirect Prompt Injection) 및 MCP Tool Poisoning 공격도 발생할 수 있습니다.
* 따라서 훅과 프롬프트는 1차 방어선으로만 취급하고, 에이전트 세션 자체에 부여하는 자격 증명을 **사전 정의 최소 읽기 IAM**으로 고정해 우회가 발생하더라도 프로덕션 변경이나 시크릿 탈취가 불가능하게 막습니다.

---

## 3. 프롬프트 vs 코드, IAM 책임 경계와 동반 레포 Quickstart

프롬프트는 에이전트의 추론 순서와 출력 형식을 안내하는 계층이며, 보안이나 비용 상한을 보장하는 통제 장치가 아닙니다.

| 통제 항목 | 시스템 프롬프트, `AGENTS.md` | Agent Skills, MCP 설정, `PreToolUse` 훅 | IAM, VPC-SC, CI/CD 게이트 |
| :--- | :---: | :---: | :---: |
| **프로덕션 삭제 및 변경 차단** | 보조 (읽기 전용 작업 안내) | **1차 차단** (`gcloud_guard.py` Denylist, `writeMode: blocked`) | **최종 경계** (에이전트용 최소 읽기 SA, 쓰기는 CI OIDC/WIF 전용) |
| **BigQuery 스캔 비용 폭주 차단** | 보조 (`dry_run` 선행 지시) | **1차 차단** (MCP Toolbox `maximumBytesBilled`, `maxQueryResultRows`) | **최종 경계** (On-Demand `QueryUsagePerUserPerDay` 커스텀 쿼터 또는 Editions 전용 Reservation 및 Max Slots 상한) |
| **데이터 주권 및 외부 유출 차단** | 보조 (국내 리전 사용 안내) | **1차 차단** (Workspace Skill에 `asia-northeast3` 검증 규칙 포함) | **최종 경계** (Org Policy `gcp.resourceLocations`, VPC Service Controls) |
| **CLI 및 SDK 환각 방지** | 보조 (공식 문서 확인 지시) | **강제** (`gcloud help <leaf>`, Developer Knowledge MCP 조회 선행) | **최종 경계** (CI `terraform validate`, `tflint`, `pytest`, `agent-ops audit-repo`) |

동반 레포([`hajekim/cloud-agent-ops`](https://github.com/hajekim/cloud-agent-ops))를 클론해 코딩 에이전트로 열면 `AGENTS.md`의 **Level 1 로컬 무과금(`0 KRW`)** 절차로 전체 가드레일과 55개 단위/레드팀 테스트를 바로 검증할 수 있습니다.

```bash
git clone https://github.com/hajekim/cloud-agent-ops.git && cd cloud-agent-ops
python3 -m venv .venv
.venv/bin/pip install -e ".[dev]"
.venv/bin/pytest -v
# zsh/bash에서 괄호 해석을 막기 위해 --format 값은 작은따옴표로 감쌉니다.
.venv/bin/agent-ops check-gcloud "gcloud run services list --project=corp-prod --region=asia-northeast3 --limit=10 --format='json(name)' --quiet"
```

안전한 읽기 명령은 exit code `0`과 `passed: true`를 반환하고, 프로덕션 트래픽 변경이나 삭제 명령은 exit code `1`과 구체적인 규칙 ID(`GCLOUD_DENY_MUTATION`, `GCLOUD_DENY_DELETE`)를 반환합니다.

```json
{
  "check_name": "gcloud_guard",
  "passed": false,
  "p0_count": 1,
  "p1_count": 0,
  "p2_count": 0,
  "findings": [
    {
      "rule_id": "GCLOUD_DENY_MUTATION",
      "severity": "P0",
      "message": "Autonomous mutating subcommand 'update-traffic' is prohibited; emit a GitOps or Terraform PR instead.",
      "target": "gcloud run services update-traffic svc --to-latest --project=corp-prod --quiet",
      "line": null
    }
  ]
}
```

이어지는 [2편](/cloud-agent-ops/02-role-service-playbooks/)에서는 DevOps/SRE, Cloud/Platform/Security, Data/Analytics, AI/ML 플랫폼 네 개 직군의 대표 실패 모드와 OPA, Terraform, `mcp-toolbox`, `google-genai` SDK 실전 가드레일 구현을 다룹니다.

---

## 참고 자료

* [Google Cloud 공식 문서: Model Context Protocol (MCP) 및 관리형 원격 MCP 서버](https://cloud.google.com/mcp)
* [Google Developer Knowledge API & MCP 서버 공식 문서](https://developers.google.com/knowledge)
* [GitHub: google/skills (Google Cloud 공식 Agent Skills 카탈로그)](https://github.com/google/skills)
* [GitHub: googleapis/gcloud-mcp (gcloud CLI 및 Observability MCP 서버)](https://github.com/googleapis/gcloud-mcp)
* [GitHub: hajekim/cloud-agent-ops (동반 코드 및 가드레일 레포)](https://github.com/hajekim/cloud-agent-ops)
* [관련 글: Anthropic의 자율 SDLC 구조를 대한민국 엔터프라이즈 환경에 맞게 설계하고 구현해 본 기록](/ai-engineering/enterprise-autonomous-sdlc/)
