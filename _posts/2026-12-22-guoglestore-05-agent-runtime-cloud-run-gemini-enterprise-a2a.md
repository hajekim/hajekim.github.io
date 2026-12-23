---
layout: post
title: "구오글스토어 리테일 AI 에이전트 5편: Agent Runtime·Cloud Run 배포와 Gemini Enterprise A2A 연동"
date: 2026-12-22 17:40:00 +0900
categories: data
tags: ["Cloud Run", "Agent Engine", "Vertex AI", "Gemini Enterprise", "A2A", "LangGraph", "ADK", "Google Cloud"]
description: "구오글스토어(GuogleStore) 재무·결산 LoB(gemini-3.8-flash)와 MD·품질·VIP CS 운영 LoB(gemini-4-neon + Spanner Graph) 에이전트를 LoB별 커스텀 서비스 계정으로 Cloud Run과 Vertex AI Agent Engine(A2aAgent)에 모두 배포하고, Gemini Enterprise A2A 등록과 3계층 클라이언트 확장 구조를 정리했습니다."
---

[4편](/data/2026/12/22/guoglestore-04-agent-eval-prompt-hill-climbing/)에서 테스트한 `v3` 에이전트는 Dev `100% (5/5)`, 미공개 Holdout `pass@1` `77.8%`(vs `v0` `0.0%`), 비힌트 자연어 `100% (5/5)`에 도달했습니다. `combined` 모드는 BigQuery 실제 스캔량을 `74%`(자연어 `75%`) 줄이며 정형·비정형 이중 거버넌스를 유지했습니다. 다만 Holdout `pass@1 77.8%`는 정식 운영 승격 기준(`>= 85%`)에 미달하므로, 5편에서는 `v3`를 스테이징·참조 런타임 배포 대상으로 삼습니다.

5편은 재무 분석(`finance`, `gemini-3.8-flash`), 운영 제안(`ops`, `gemini-4-neon`), 비-LLM 실행기(`ops-executor`) 3개 프로필의 배포·권한 경계를 먼저 고정합니다. 재무·운영 두 LoB를 전용 서비스 계정으로 Cloud Run과 Vertex AI Agent Engine에 배포해 Gemini Enterprise에 등록하며, `ops-executor`는 외부 포털에 노출하지 않고 별도 프로필과 Terraform 청사진으로 격리합니다. 운영 LoB 내부의 Spanner Graph 탐색과 HITL 실행 상세는 6편에서 다룹니다.

동반 레포지토리 [`hajekim/gougle-store`](https://github.com/hajekim/gougle-store)의 [`phase3_enterprise/`](https://github.com/hajekim/gougle-store/tree/main/phase3_enterprise) 배포 자산과 실제 Google Cloud 배포·호출 테스트 결과를 기준으로 Google ADK 래핑 기준, Cloud Run A2A 서버와 Vertex AI Agent Engine(`A2aAgent`)의 SDK 의존성 차이, Gemini Enterprise 등록과 3계층 A2A 확장을 정리합니다.

<!--more-->

> **시리즈 구성: 구오글스토어(GuogleStore) 리테일 AI 에이전트 아키텍처 (OKF v0.3 + dbt Agents Schema 기반 공통 컨텍스트 + LoB별 특화 에이전트 + 단일 진입점)**
> 1. **1편 (공통 데이터 기반)**: [한국 리테일 정형 데이터 설계 및 관리 (BigQuery와 dbt Agents Schema)](/data/2026/12/22/guoglestore-01-bigquery-agents-schema/)
> 2. **2편 (공통 지식 기반)**: [비정형 도메인 지식 설계 및 관리 (Cloud Storage와 OKF v0.3)](/data/2026/12/22/guoglestore-02-gcs-okf-v03-knowledge/)
> 3. **3편 (재무·결산 LoB 에이전트)**: [LangChain + LangGraph 에이전트 개발 및 운용 아키텍처 (v0 Baseline 구축과 모델·스택 선택 기준)](/data/2026/12/22/guoglestore-03-langchain-langgraph-agent-v0/)
> 4. **4편 (재무·결산 LoB 평가)**: [에이전트 평가(Eval) 설계와 프롬프트 힐클라이밍(Hill-Climbing) 실전](/data/2026/12/22/guoglestore-04-agent-eval-prompt-hill-climbing/)
> 5. **5편 (현재 글 · 전사 단일 진입점 배포)**: Agent Runtime·Cloud Run 배포와 Gemini Enterprise A2A 연동
> 6. **6편 (MD·품질·VIP CS 운영 LoB 확장)**: [온톨로지·Spanner Graph Blast Radius와 CQRS HITL 실행](/data/2026/12/22/guoglestore-06-ontology-spanner-graph-cqrs-hitl/)
> 7. **7편 (참조 아키텍처 총정리)**: [범용 엔터프라이즈 AI 에이전트 참조 아키텍처와 Google Cloud 구성 총정리](/data/2026/12/22/guoglestore-07-reference-architecture-google-cloud/)
>
> **동반 코드 · 에이전트 실습 레포**: [github.com/hajekim/gougle-store](https://github.com/hajekim/gougle-store)에 코딩 에이전트용 작업 가이드([AGENTS.md](https://github.com/hajekim/gougle-store/blob/main/AGENTS.md))와 `dbt-duckdb`·62개 무과금 테스트를 함께 담았습니다. 독자의 개발 에이전트나 로컬 환경에서 바로 클론해 재현할 수 있습니다.

---

## 1. `v3` 에이전트의 스테이징·참조 런타임 배포와 ADK 래핑 기준

LangChain이나 LangGraph로 개발한 에이전트를 Google Cloud에 배포하고 Gemini Enterprise에 연동할 때 가장 자주 받는 질문은 하나입니다. **"LangChain/LangGraph 에이전트를 Google ADK(Agent Development Kit)로 반드시 래핑해야 하는가?"**

**A2A 프로토콜 경로를 택하면 ADK 래핑은 불필요합니다.** Google ADK(`BaseAgent` + `AdkApp`) 래핑은 Gemini Enterprise의 네이티브 `adkAgentDefinition` 경로로 등록할 때만 필수입니다. 구오글스토어 `phase3_enterprise/`는 세 가지 배포 경로를 모두 코드로 구현해 비교할 수 있도록 구성했습니다.

| 배포 경로 | Gemini Enterprise 등록 스키마 | Google ADK 래핑 여부 | 핵심 구현체 및 권한 요건 | 적합한 운영 시나리오 |
| :--- | :--- | :---: | :--- | :--- |
| **Cloud Run + A2A 서버** ([`a2a_server.py`](https://github.com/hajekim/gougle-store/blob/main/phase3_enterprise/a2a_server.py)) | `a2aAgentDefinition` (`Custom agent via A2A`) | **불필요** | `a2a-sdk` `AgentExecutor` 직접 구현, Discovery Engine 서비스 계정에 `roles/run.invoker` 부여 | 컨테이너 이미지·SDK 버전(`a2a-sdk==1.4.1`, `google-genai==3.12.0`)을 직접 통제해야 하는 환경 |
| **Vertex AI Agent Engine + `A2aAgent`** ([`deploy_agent_engine_a2a.py`](https://github.com/hajekim/gougle-store/blob/main/phase3_enterprise/deploy_agent_engine_a2a.py)) | `a2aAgentDefinition` (`.../reasoningEngines/<ENGINE_ID>/a2a`) | **불필요** | `A2aAgent(agent_card, agent_executor_builder)`에 `AgentExecutor` 직접 연결 | 매니지드 Agent Runtime, 세션·메모리·텔레메트리 통합을 쓰되 LangGraph 코드를 유지하려는 환경 |
| **Vertex AI Agent Engine 네이티브 등록** ([`adk_wrapper_reference.py`](https://github.com/hajekim/gougle-store/blob/main/phase3_enterprise/adk_wrapper_reference.py)) | `adkAgentDefinition` | **필수** | ADK `BaseAgent._run_async_impl`에서 LangGraph `run_agent` 호출 후 `AdkApp` 래핑 | A2A 대신 Vertex AI 네이티브 ADK 등록 스키마와 ADK 런타임 생태계를 표준으로 쓰는 조직 |

세 번째 경로인 `adkAgentDefinition`을 선택할 때만 아래와 같이 얇은 ADK `BaseAgent` 서브클래스와 `AdkApp` 래퍼([`phase3_enterprise/adk_wrapper_reference.py`](https://github.com/hajekim/gougle-store/blob/main/phase3_enterprise/adk_wrapper_reference.py))를 추가합니다. 기존 `v3` LangGraph 그래프와 BigQuery·OKF 도구는 수정하지 않고 그대로 위임합니다.

```python
# phase3_enterprise/adk_wrapper_reference.py (발췌)
def build_adk_wrapped_langgraph_agent(
    *, model_id: str | None = None, location: str | None = None
) -> Any:
    resolved_model = model_id or os.environ.get("GEMINI_MODEL_ID", "gemini-3.8-flash")
    resolved_location = location or os.environ.get("VERTEX_LOCATION", "global")

    class GuogleStoreLangGraphAdkAgent(BaseAgent):
        """Thin ADK BaseAgent delegating turn execution to LangGraph v3."""

        async def _run_async_impl(self, ctx: Any) -> AsyncGenerator[Any, None]:
            parts = [p.text for p in ctx.user_content.parts if getattr(p, "text", None)]
            user_text = "\n".join(parts).strip()
            result = await asyncio.to_thread(
                run_agent,
                user_text,
                version="v3",
                enable_agents=True,
                enable_okf=True,
                model_id=resolved_model,
                location=resolved_location,
            )
            answer = result.response.answer_md if result.response else f"에이전트 실행 오류: {result.error}"
            yield Event(
                author=self.name,
                content=genai_types.Content(role="model", parts=[genai_types.Part(text=answer)]),
            )

    return GuogleStoreLangGraphAdkAgent(name="guoglestore_retail_adk_wrapper")


def build_adk_app(*, enable_tracing: bool = True) -> Any:
    from vertexai.agent_engines import AdkApp
    return AdkApp(agent=build_adk_wrapped_langgraph_agent(), enable_tracing=enable_tracing)
```

구오글스토어는 ADK 의존성을 추가하지 않고도 전사 포털·팀 오케스트레이터·개인 IDE까지 동일 인터페이스로 확장할 수 있도록, 1번 경로(Cloud Run A2A)와 2번 경로(Vertex AI Agent Engine `A2aAgent`) 모두 재무·결산 LoB와 운영 LoB를 분리 배포해 실제 호출까지 확인했습니다.

---

## 2. Cloud Run A2A 서버 배포와 라이브 호출 테스트

> **운영 LoB(`ops`)·실행기(`ops-executor`) 분리 배경**: 5편에서는 재무 분석(`finance`) 외에도, 6편에서 다룰 공급망 불량 연쇄 영향 추적과 정산 보류·쿠폰 초안 승인(`ops` 제안 계층 · `ops-executor` 비-LLM 실행 계층)을 처음부터 별도 Cloud Run 서비스와 서비스 계정으로 분리 배포하는 경로를 함께 다룹니다.

### 2.1 A2A `v0.3.0` + `v1.0` 이중 호환 ASGI 서버 (`a2a_server.py`)

[`phase3_enterprise/a2a_server.py`](https://github.com/hajekim/gougle-store/blob/main/phase3_enterprise/a2a_server.py)는 공식 `a2a-sdk==1.4.1` 위에 올린 경량 ASGI 3.0 서버입니다. 로컬 개발·CI와 재무·운영 2개 LoB 라이브 서비스를 하나의 코드베이스로 운영하기 위해 여섯 가지 설계를 반영했습니다.

* **LoB 프로필 분리 (`LOB_PROFILE=finance|ops|ops-executor|all`)**: 하나의 컨테이너 이미지를 환경 변수 `LOB_PROFILE`만으로 역할별 서비스로 분리 기동합니다. `finance`는 `retail_analytics`만, `ops`는 `supply_blast_radius`·`hitl_action_proposal`만 광고합니다. `ops-executor`는 LLM·채팅 라우트를 닫고 `/healthz`와 인증된 승인·복구 엔드포인트만 노출해 제안과 실행 계층을 분리합니다.
* **무과금 로컬 모드와 라이브 Fail-Closed (`GUOGLESTORE_LIVE_MODE=1`)**:
  * 로컬 모드에서는 결정론적 핸들러로 동작해 전체 로컬 단위 테스트가 과금 없이 통과합니다.
  * 라이브 모드에서 `finance`는 로컬 CSV 없이(`INCLUDE_LOCAL_FIXTURES=0`) BigQuery `AGENTS`와 GCS `OKF v0.3`를 조회합니다. `ops`와 `ops-executor`는 GCS 정책·Spanner·외부 ERP 설정이 비어 있으면 로컬 폴백이나 스텁으로 내려가지 않고 기동 시점에 실패(Fail-Closed)합니다.
* **승인·집행 엔드포인트 프로필 격리 (`POST /actions/{proposal_id}/decision`)**: `finance`와 `ops` 프로필은 승인·집행 엔드포인트를 `403`으로 차단하고 전용 비-LLM `ops-executor`에만 엽니다. Cloud Run IAM 토큰과 분리된 인증 헤더, Maker-Checker, 복구 상태 머신 상세는 [6편](/data/2026/12/22/guoglestore-06-ontology-spanner-graph-cqrs-hitl/) 3.4절에서 다룹니다.
* **A2A `v0.3.0` + `v1.0` 이중 호환 및 태스크 저장소 경계**:
  * 현재 Gemini Enterprise의 `a2aAgentDefinition`은 `protocolVersion: "0.3.0"`과 JSON-RPC `message/send`를 사용합니다. 서버는 `v0.3.0` 요청을 내부 `v1.0` `SendMessageRequest`로 정규화해 처리하고 응답을 호출자 버전에 맞춰 직렬화하며, `v1.0` 표준 경로(`/.well-known/agent-card.json`, `/message:send`)도 함께 지원합니다.
  * 현재 A2A 태스크 저장소는 단일 요청·응답 기준 `InMemoryTaskStore`를 쓰므로, 다중 레플리카 비동기 장시간 태스크에는 영속 A2A TaskStore 교체가 필요합니다.
* **동적 공개 URL 광고 (`A2A_PUBLIC_URL`)**: Cloud Run 배포 후 확정된 HTTPS 주소를 `A2A_PUBLIC_URL`로 주입하면 Agent Card가 해당 라이브 URL을 반환합니다. 라이브 모드에서는 비신뢰 `X-Forwarded-Host` 헤더를 무시해 호스트 헤더 스푸핑을 차단합니다.
* **헬스체크 (`GET /healthz`)**: Cloud Run 기동·상태 점검을 위해 `{"status": "ok"}`를 반환하는 경량 엔드포인트를 분리했습니다.

로컬에서 Cloud Run으로 승격하기 전에 아래 게이트를 확인했습니다.

| 로컬 → Cloud Run 승격 게이트 | 확인 방법 | 이번 배포 결과 |
| :--- | :--- | :--- |
| 로컬 회귀 테스트 | `pytest tests/ -v` | `62 passed` (클라우드 과금 없음) |
| `LIVE_MODE` 꺼짐 스모크 | 로컬 ASGI 앱에서 Agent Card 조회와 `message/send` 호출 ([`tests/test_phase3_local.py`](https://github.com/hajekim/gougle-store/blob/main/tests/test_phase3_local.py)) | 결정론적 핸들러 응답 확인 |
| `LIVE_MODE` 켜짐 스모크 | Cloud Run 배포 후 ID 토큰으로 Agent Card 조회와 `message/send` 호출 | 2.3절 표의 `200 OK` 응답 확인 |
| 전용 서비스 계정 | `--service-account`로 LoB별 커스텀 서비스 계정 및 리소스 단위 IAM 분리 | `guoglestore-finance-sa`(BQ 데이터셋·GCS 버킷), `guoglestore-ops-sa`(Spanner 초안 전용·OKF 버킷), `guoglestore-ops-exec-sa`(승인 집행 전용) 3계정 분리 |
| 비인증 호출 차단 | `--no-allow-unauthenticated`, Discovery Engine 서비스 에이전트에만 `roles/run.invoker` 부여 | 두 서비스 모두 적용 |
| Agent Card 확인 | `GET /.well-known/agent-card.json`에서 LoB별 스킬과 공개 URL 확인, 카드 스키마·스코프·Non-goal 단위 테스트 | 재무·결산 LoB 1개 스킬, 운영 LoB 2개 스킬만 광고 |

### 2.2 컨테이너 패키징과 최소 권한 배포 스크립트 (`Dockerfile`, `deploy_cloud_run.sh`)

[`phase3_enterprise/Dockerfile`](https://github.com/hajekim/gougle-store/blob/main/phase3_enterprise/Dockerfile)은 `python:3.13-slim` 기반으로 `a2a-sdk==1.4.1`, `google-genai==3.12.0`, `langgraph==1.3.5`, `cryptography==51.0.1` 등 런타임·체크포인터(`langgraph-checkpoint-sqlite`/`postgres`, `psycopg[binary,pool]`) 의존성을 고정 버전으로 설치합니다. 애플리케이션 디렉터리(`/app`)는 `root` 소유 읽기 전용으로 잠그고, 비루트 계정(`appuser`)에는 체크포인터·로컬 SQLite용 `/var/lib/guoglestore`만 쓰기 권한을 부여합니다.

[`phase3_enterprise/deploy_cloud_run.sh`](https://github.com/hajekim/gougle-store/blob/main/phase3_enterprise/deploy_cloud_run.sh)는 Artifact Registry 생성, Cloud Build 이미지 빌드(기본 `INCLUDE_LOCAL_FIXTURES=0`), 사전 환경 변수 점검(`ops-executor`의 `SPANNER_INSTANCE_ID`·`ONPREM_ERP_BASE_URL` 필수 검증 포함), Cloud Run 배포와 IAM 바인딩을 수행합니다.

프로덕션 Terraform 청사진([`infra/terraform/main.tf`](https://github.com/hajekim/gougle-store/blob/main/infra/terraform/main.tf))은 환경별 접미사(`-<env>`) 서비스 계정, `prod` 삭제 보호(`deletion_protection`), `/healthz` 시작·활성 프로브(`startup_probe`·`liveness_probe`)를 기본 구성합니다. `ops-executor`는 `INGRESS_TRAFFIC_INTERNAL_ONLY`와 포트 `8080`을 적용하고(`deploy_cloud_run.sh`도 `VPC_NETWORK`·`VPC_SUBNET` Direct VPC Egress 옵션 지원), ERP 시크릿(`enable_onprem_erp_secret`) 또는 mTLS/PSC 플래그(`allow_unauthenticated_erp_calls`)가 준비된 2단계에 기동해 초기 부트스트랩 충돌을 막습니다. 또한 `prod` 환경에서는 `onprem_erp_base_url`에 `https://`와 비-예시 도메인(`example.com` 금지) 사전 조건을 강제합니다. Cloud IAP(`cloud_iap_audience`)를 켜면 `ops`·`ops-executor` 양쪽에 `HITL_APPROVER_REQUIRE_EMAIL=1`을 자동 주입하고, 다중 `kid` 키셋·JWKS URI 변수도 함께 지원합니다. 상태 저장형 LangGraph 워커가 필요할 때만 Cloud SQL PG16 리전 HA(Cloud SQL Auth Proxy v2 `--auto-iam-authn` 사이드카)를 활성화하며, `ops_a2a` 요청자 JWT 인증(`enable_ops_requester_jwt_auth`, 기본 `false`)은 `ops_executor` 승인자 JWT 설정과 분리했습니다.

```bash
# phase3_enterprise/deploy_cloud_run.sh (재무 · 운영 제안 · 비-LLM 실행기 분리 배포 예시)
CLOUD_RUN_SERVICE=guoglestore-finance-a2a LOB_PROFILE=finance \
  bash phase3_enterprise/deploy_cloud_run.sh

CLOUD_RUN_SERVICE=guoglestore-ops-a2a LOB_PROFILE=ops \
  SPANNER_INSTANCE_ID=guoglestore-graph SPANNER_DATABASE_ID=guoglestore \
  bash phase3_enterprise/deploy_cloud_run.sh

CLOUD_RUN_SERVICE=guoglestore-ops-executor LOB_PROFILE=ops-executor \
  SPANNER_INSTANCE_ID=guoglestore-graph SPANNER_DATABASE_ID=guoglestore \
  ONPREM_ERP_BASE_URL=https://erp.internal.example.com \
  ONPREM_ERP_BEARER_TOKEN_SECRET_NAME=guoglestore-erp-token \
  HITL_APPROVER_JWT_PUBLIC_KEY_SECRET_NAME=guoglestore-hitl-jwt-pub \
  bash phase3_enterprise/deploy_cloud_run.sh
# 드라이런 검증 시 ONPREM_ERP_BASE_URL 대신 ALLOW_STUB_ACTION_EXECUTOR=1 지정
# mTLS/PSC 환경으로 ERP 베어러 토큰이 없는 경우 ALLOW_UNAUTHENTICATED_ERP_CALLS=1 지정

# 스크립트 내부 핵심 배포 및 IAM 바인딩 발췌
gcloud run deploy "<SERVICE_NAME>" \
  --project="<PROJECT_ID>" \
  --region="us-central1" \
  --image="us-central1-docker.pkg.dev/<PROJECT_ID>/guoglestore-apps/<SERVICE_NAME>:<GIT_SHA>" \
  --service-account="<LOB_SERVICE_ACCOUNT>" \
  --no-allow-unauthenticated \
  --memory=2Gi \
  --cpu=2 \
  --timeout=300 \
  --set-env-vars="GOOGLE_CLOUD_PROJECT=<PROJECT_ID>,GUOGLESTORE_BUCKET=<BUCKET>,GUOGLESTORE_LIVE_MODE=1,LOB_PROFILE=<LOB_PROFILE>,VERTEX_LOCATION=global,GEMINI_MODEL_ID=<LOB_MODEL_ID>" \
  --quiet
# 비-LLM 실행기(LOB_PROFILE=ops-executor) 배포 시에는 GUOGLESTORE_BUCKET·VERTEX_LOCATION·GEMINI_MODEL_ID를 생략하고
# SPANNER_INSTANCE_ID·ONPREM_ERP_BASE_URL 및 승인자 JWT 시크릿만 주입합니다.
```

`deploy_cloud_run.sh`(데모 단일 환경명 `guoglestore-finance/ops/ops-exec-sa`)와 `infra/terraform/main.tf`(다중 환경명 `guoglestore-fin/ops/exec-<env>`)는 모두 `roles/editor`가 없는 **전용 커스텀 서비스 계정**과 **리소스 단위 최소 권한 IAM**을 적용합니다.

* **`guoglestore-finance-sa` (`LOB_PROFILE=finance`, `gemini-3.8-flash`)**: 프로젝트 수준은 `roles/bigquery.jobUser`·`roles/aiplatform.user`만 부여합니다. `roles/bigquery.dataViewer`는 허용 3개 데이터셋(`guoglestore_raw`, `guoglestore_mart`, `AGENTS`)에, `roles/storage.objectViewer`는 OKF 버킷에만 제한하며 Spanner 권한은 부여하지 않습니다.
* **`guoglestore-ops-sa` (`LOB_PROFILE=ops`, `gemini-4-neon`)**: 프로젝트 수준은 `roles/aiplatform.user`만 부여하고 프로젝트 수준 Spanner 권한과 ERP 시크릿 접근을 제거했습니다. Spanner DB 단위 세부 접근 제어(초안 삽입 전용, 상세는 6편 2.3절)와 OKF 버킷 `objectViewer`만 부여하며 BigQuery 권한은 원천 배제합니다.
* **`guoglestore-ops-exec-sa` (`LOB_PROFILE=ops-executor`, 비-LLM 전용)**:
  * Vertex AI·BigQuery·GCS 권한을 제거하고 Spanner 상태 전이 역할과 Secret Manager 접근만 부여합니다.
  * Cloud SQL 연동 시 `deploy_cloud_run.sh`는 비밀번호 기반 `roles/cloudsql.client`를 쓰고, `infra/terraform/main.tf`는 IAM 인증(`roles/cloudsql.instanceUser`, `cloudsql.iam_authentication = on`)을 구성합니다. PG16 `public` 스키마 `GRANT`는 [`infra/terraform/README.md`](https://github.com/hajekim/gougle-store/blob/main/infra/terraform/README.md) 안내에 따라 최초 1회 수동으로 실행합니다.

### 2.3 재무·운영 2개 LoB Cloud Run 라이브 호출 테스트 결과

`us-central1`에 분리 배포한 `guoglestore-finance-a2a`(`LOB_PROFILE=finance`)와 `guoglestore-ops-a2a`(`LOB_PROFILE=ops`) 서비스에 `gcloud auth print-identity-token`으로 발급한 ID 토큰을 실어 실제 HTTPS 호출을 수행했습니다.

| 대상 서비스 · 엔드포인트 | 요청 내용 | 확인 결과 |
| :--- | :--- | :--- |
| `guoglestore-finance-a2a` (`GET /.well-known/agent-card.json`) | 재무·결산 LoB Agent Card 조회 | `200 OK`, `GuogleStore Finance Agent`와 단일 스킬(`retail_analytics`)만 정상 광고 |
| `guoglestore-finance-a2a` (`POST /`, JSON-RPC `message/send`) | `"2026년 8월 자사 앱(own_app)과 네이버 스마트스토어의 GMV 및 순매출을 알려주고, 8월 15일 PG 웹훅 중복 장애 영향도 함께 요약해 줘."` | `200 OK`, 데이터셋 BQ·버킷 GCS IAM 라이브 응답 (`own_app` `11,518,000`/`8,334,541원`, `naver_smartstore` `6,042,000`/`4,095,455원`, 8/15 중복 `18건·24행·4,535,000원` 일치, `/decision` `403` 차단) |
| `guoglestore-ops-a2a` (`GET /.well-known/agent-card.json`) | 운영 LoB Agent Card 조회 | `200 OK`, `GuogleStore Ops Agent`와 2개 스킬(`supply_blast_radius`, `hitl_action_proposal`)만 정상 광고 |
| `guoglestore-ops-a2a` (`POST /`, JSON-RPC `message/send`) | `SKU-ELEC-001` 8월 불량 반품 Blast Radius + `SUP-OEM-01` `15,000,000원` 정산 보류 초안 요청 | `200 OK`, `gemini-4-neon` + `guoglestore-ops-sa` 라이브 응답 (`PENDING_APPROVAL` 초안 생성, `/decision` `403` 차단; 그래프 탐색 상세 수치는 6편 2.3절 참조) |
| 로컬 회귀 테스트 (`pytest tests/ -v`) | 로컬 ASGI · dbt 패리티 · 그래프 · HITL · 보안·인증·복구 · 평가 · RAG vs OKF 단위 테스트 | 전 항목 통과 (클라우드 과금 없음) |

---

## 3. Vertex AI Agent Engine (`A2aAgent`) 배포와 SDK 의존성 실무 주의점

컨테이너 빌드·스케일링·인증 프록시를 직접 관리하는 Cloud Run 대신, Vertex AI가 런타임과 텔레메트리를 관리하는 **Agent Engine**에 재무·결산 LoB(`v3`, `gemini-3.8-flash`)와 운영 LoB(`--lob-profile ops`, `gemini-4-neon` + 라이브 Spanner Graph)를 올리는 경로도 확인했습니다. 실무에서는 LoB당 하나의 표준 런타임을 선택하므로, 호환성 확인 후 운영 LoB는 전용 SA와 요청자 신원 제어가 완비된 Cloud Run(`guoglestore-ops-a2a`) 단일 표준으로 두고 중복 Agent Engine 리소스는 정리했습니다. [`deploy_agent_engine_a2a.py`](https://github.com/hajekim/gougle-store/blob/main/phase3_enterprise/deploy_agent_engine_a2a.py)는 `--service-account`로 LoB별 커스텀 SA를 지정할 수 있으며, `context.task_id`(또는 신규 UUID) 기반 `trace_id`를 하위 에이전트로 전파합니다. 외부 요청의 `X-Cloud-Trace-Context`·`traceparent` 헤더 추출은 Cloud Run `a2a_server.py`가 처리합니다. `vertexai.preview.reasoning_engines.templates.a2a.A2aAgent`에 `AgentExecutor` 팩토리를 직접 넘기는 방식이며, 이 경로 역시 Google ADK가 필요하지 않습니다.

### 3.1 `deploy_agent_engine_a2a.py` 핵심 구조와 라이브 호출 결과

`phase3_enterprise/deploy_agent_engine_a2a.py`는 `--lob-profile finance|ops` 인자를 받아 두 LoB를 동일한 `A2aAgent` 패턴으로 분리 배포합니다. `cloudpickle` 직렬화 시 외부 모듈 상태가 꼬이지 않도록 `build_a2a_agent_executor_factory()` 내부에서 `GuogleStoreAgentEngineExecutor(AgentExecutor)`를 정의하며, `agent_engines.create(...)` 호출 시 `extra_packages`로 필요한 내부 패키지를 함께 번들링해 업로드합니다.

```python
# phase3_enterprise/deploy_agent_engine_a2a.py (핵심 배포 구조 발췌)
def build_agent_engine_a2a_app(
    *,
    display_name: str | None = None,
    lob_profile: str = DEFAULT_LOB_PROFILE,
) -> Any:
    _assert_compatible_a2a_sdk()
    from a2a.types import AgentSkill
    from vertexai.preview.reasoning_engines.templates.a2a import A2aAgent, create_agent_card

    profile = _resolve_lob_profile(lob_profile)
    default_name, _, _, _ = _profile_defaults(profile)
    resolved_name = display_name or default_name
    # profile == "ops": supply_blast_radius, hitl_action_proposal
    # profile == "finance": retail_analytics
    agent_card = create_agent_card(
        agent_name=resolved_name,
        description=description,
        skills=skills,
        default_input_modes=["text/plain"],
        default_output_modes=["text/plain"],
        streaming=False,
    )
    return A2aAgent(
        agent_card=agent_card,
        agent_executor_builder=build_a2a_agent_executor_factory(lob_profile=profile),
    )

# _profile_defaults(profile) -> extra_packages:
#   "finance": ["phase2_agent"]
#   "ops":     ["phase2_agent", "phase3_enterprise", "okf_bundle"]
#              (+ spanner_instance_id 미설정 로컬 폴백 시에만 "generated" 포함)
remote_agent = agent_engines.create(
    agent_engine=build_agent_engine_a2a_app(
        display_name=resolved_name,
        lob_profile=profile,
    ),
    requirements=get_requirements_for_profile(profile),  # ops는 spanner·networkx 추가
    extra_packages=extra_packages,
    display_name=resolved_name,
    env_vars=env_vars,  # LOB_PROFILE, VERTEX_LOCATION, GEMINI_MODEL_ID, (ops) SPANNER_INSTANCE_ID
)
```

실제 `us-central1`에 배포된 재무 LoB(`guoglestore-a2a-agent-engine`, `gemini-3.8-flash`)와 운영 LoB(`guoglestore-ops-a2a-engine`, `gemini-4-neon` + 라이브 Spanner Graph) 리소스에 OAuth 액세스 토큰을 실어 라이브 호출을 테스트했습니다.

* **재무·결산 LoB (`guoglestore-a2a-agent-engine`)**: `GET .../a2a/v1/card` `200 OK`(`protocolVersion: "0.3.0"`). `POST .../a2a/v1/message:send`로 8월 15일 PG 웹훅 중복 장애 영향을 질의하면 `200 OK`와 함께 라이브 BigQuery + OKF v0.3 근거 응답(`18건`, `24행`, `4,535,000원`)을 반환했습니다.
* **운영 LoB (`guoglestore-ops-a2a-engine`)**: `GET .../a2a/v1/card` `200 OK` (`supply_blast_radius`, `hitl_action_proposal` 스킬 광고). `POST .../a2a/v1/message:send`로 `SKU-ELEC-001` 불량 영향과 정산 보류 초안을 질의하면 `200 OK`와 함께 `gemini-4-neon` + 라이브 Spanner Graph 실행 결과를 반환했습니다.

아래는 Google Cloud Console의 Agent Runtime 배포 목록에서 `guoglestore-a2a-agent-engine`이 `a2a` 프레임워크로 정상 기동된 화면입니다.

![Google Cloud Agent Runtime에 배포된 guoglestore-a2a-agent-engine](/assets/image/posts/guoglestore/05d-console-agent-runtime-deployment.png)

### 3.2 배포에서 확인한 SDK 의존성 제약

실제 배포 과정에서 Cloud Run 단독 컨테이너와 Vertex AI Agent Engine(`A2aAgent`) 사이에 중요한 SDK 의존성 차이를 확인했습니다. 이 제약을 모르고 동일한 `requirements.txt`를 그대로 넘기면 Agent Engine 빌드 또는 기동 단계에서 `ImportError`가 발생합니다.

* **`a2a-sdk` 버전 제약 (`preview` 템플릿 기준)**: 라이브 검증에 사용한 `vertexai.preview.reasoning_engines.templates.a2a.A2aAgent` 템플릿은 내부적으로 `a2a.types.TransportProtocol`과 `a2a.server.apps.rest.rest_adapter.RESTAdapter`를 임포트해 `a2a-sdk[http-server]>=0.3.20,<1.0.0`이 필요합니다(같은 `google-cloud-aiplatform==2.13.0`의 GA 모듈 `vertexai.agent_engines.templates.a2a`는 `a2a-sdk v1.0+`를 지원합니다).
* **`google-genai` 및 `langchain-google-genai` 제약**: 동일 `google-cloud-aiplatform==2.13.0` 의존성 트리는 `google-genai<3.0.0`을 요구합니다. `langchain-google-genai==4.6.1`은 `google-genai>=3.x`를 끌어오므로, Agent Engine `requirements`에서는 `langchain-google-genai>=4.0.0,<4.6.0`으로 상한을 지정해야 충돌 없이 설치됩니다.
* **Cloud Run 단독 컨테이너의 자유도**: 반면 `phase3_enterprise/Dockerfile`로 직접 빌드하는 Cloud Run 컨테이너는 `google-cloud-aiplatform` 템플릿에 묶이지 않으므로 최신 `a2a-sdk==1.4.1` + `google-genai==3.12.0` + `langchain-google-genai==4.6.1` 조합을 그대로 사용할 수 있습니다.

| 비교 항목 | Cloud Run 단독 컨테이너 (`a2a_server.py`) | Vertex AI Agent Engine (`A2aAgent`) |
| :--- | :--- | :--- |
| `a2a-sdk` 버전 | `a2a-sdk==1.4.1` (A2A v1.0 + v0.3.0 어댑터) | `a2a-sdk[http-server]>=0.3.20,<1.0.0` (`preview` 템플릿 기준; GA `agent_engines.templates.a2a`는 `v1.0+`) |
| `google-genai` / LangChain 커넥터 | `google-genai==3.12.0`, `langchain-google-genai==4.6.1` | `google-genai<3.0.0`, `langchain-google-genai>=4.0.0,<4.6.0` |
| 배포·호출 엔드포인트 | `<CLOUD_RUN_URL>/` (JSON-RPC) · `/message:send` | `.../reasoningEngines/<ENGINE_ID>/a2a/v1/message:send` |
| 배포 환경 분리 | 단일 Docker 이미지로 완결 | `a2a-sdk<1.0` 전용 격리 가상환경에서 `agent_engines.create` 실행 |

`deploy_agent_engine_a2a.py` 상단에 `_assert_compatible_a2a_sdk()` 사전 점검 함수를 둔 이유도, 배포 전 로컬 단계에서 버전 불일치를 즉시 실패(Fail-Fast) 처리하기 위해서입니다.

---

## 4. Gemini Enterprise 등록, 3계층 A2A 확장, 그리고 배포 모델 구성

### 4.1 Discovery Engine API 기반 재무·운영 2개 LoB Gemini Enterprise 등록 (`register_gemini_enterprise.py`)

두 Cloud Run A2A 서버가 라이브 테스트를 통과하면, [`phase3_enterprise/register_gemini_enterprise.py`](https://github.com/hajekim/gougle-store/blob/main/phase3_enterprise/register_gemini_enterprise.py)에 `--lob-profile`을 지정해 Gemini Enterprise 앱(`<APP_ID>`)의 `default_assistant`에 각 LoB 에이전트를 개별 등록합니다. Discovery Engine `v1alpha` API를 호출하며, 이미 같은 `displayName`이 존재하면 `PATCH`로 갱신하고 없으면 `POST`로 신규 생성합니다.

* **LoB 프로필별 자동 매핑 (`--lob-profile finance|ops|all`)**: `--lob-profile finance`는 `guoglestore-finance-a2a`와 `retail_analytics` 카드를 `GuogleStore Finance Agent`로 등록합니다. `--lob-profile ops`는 `guoglestore-ops-a2a`와 운영 2개 스킬을 `GuogleStore Ops Agent`로 등록합니다.
* **A2A v0.3.0 카드 페이로드**: `a2aAgentDefinition.jsonAgentCard`에 `protocolVersion: "0.3.0"`, `preferredTransport: "JSONRPC"`, `url: "<CLOUD_RUN_URL>/"`를 직렬화해 전달합니다.
* **공유 범위 및 활성화 제어 (`--sharing-scope`)**: `state: "ENABLED"`, `published: true`, `agentInvocationSpec: {"invocationMode": "AUTOMATIC"}`을 지정합니다. 쓰기 초안을 생성하는 `ops` 프로필은 기본 공유 범위를 `SPECIFIC_USERS`로 제한해 전사 오노출을 막고, 읽기 전용 `finance` 프로필은 `ALL_USERS`를 기본으로 합니다.
* **OAuth 3LO 리소스 연결 및 보정 (`--auth-resource`)**: 프로덕션 OAuth 3LO 연동 시 Discovery Engine Authorization 리소스를 연결하며, 생성 응답에서 `state`나 `published`가 누락되면 자동으로 `PATCH` 보정 호출을 수행합니다.

```python
# phase3_enterprise/register_gemini_enterprise.py (LoB별 등록 페이로드 생성 발췌)
DEFAULT_DISPLAY_NAMES_BY_PROFILE = {
    "all": "GuogleStore Retail Agent",
    "finance": "GuogleStore Finance Agent",
    "ops": "GuogleStore Ops Agent",
}

def build_agent_payload(
    *,
    cloud_run_url: str,
    display_name: str | None = None,
    description: str | None = None,
    lob_profile: str = "all",
    sharing_scope: str | None = None,
    auth_resource: str = "",
) -> dict[str, Any]:
    card = build_v03_agent_card(base_url=cloud_run_url, lob_profile=lob_profile)
    resolved_display_name = display_name or DEFAULT_DISPLAY_NAMES_BY_PROFILE.get(
        lob_profile, "GuogleStore Retail Agent"
    )
    resolved_description = (
        description
        if description
        else (DEFAULT_DESCRIPTION if lob_profile == "all" else card["description"])
    )
    card["name"] = resolved_display_name
    card["description"] = resolved_description
    resolved_scope = (
        sharing_scope.strip().upper()
        if sharing_scope and sharing_scope.strip()
        else ("SPECIFIC_USERS" if lob_profile == "ops" else "ALL_USERS")
    )
    auth_config: dict[str, Any] = {}
    if auth_resource.strip():
        auth_config["toolAuthorizations"] = [auth_resource.strip()]
    return {
        "displayName": resolved_display_name,
        "description": resolved_description,
        "state": "ENABLED",
        "a2aAgentDefinition": {
            "jsonAgentCard": json.dumps(card, ensure_ascii=False, indent=2),
        },
        "authorizationConfig": auth_config,
        "sharingConfig": {"scope": resolved_scope},
        "agentInvocationSpec": {"invocationMode": "AUTOMATIC"},
        "published": True,
        "shared": resolved_scope == "ALL_USERS",
    }
```

등록 후 Google Cloud Console의 Gemini Enterprise Agents 화면에서 `GuogleStore Finance Agent`(재무·결산 LoB)와 `GuogleStore Ops Agent`(운영 LoB)가 `A2A (Custom)` 유형, `Enabled` 상태로 등록된 것을 확인했습니다.

![Gemini Enterprise에 A2A (Custom)으로 등록된 GuogleStore Finance Agent와 GuogleStore Ops Agent](/assets/image/posts/guoglestore/05c-console-gemini-enterprise-agents.png)

Gemini Enterprise 웹 앱에서 `GuogleStore Finance Agent`를 선택해 동일한 한국 리테일 질의(`2026년 8월 자사 앱(own_app)과 네이버 스마트스토어의 GMV 및 순매출을 알려주고, 8월 15일 PG 웹훅 중복 장애 영향도 함께 요약해 줘.`)를 실행했습니다. 2.3절 라이브 테스트 기준 최신 `guoglestore-finance-a2a` 서버는 `own_app` GMV `11,518,000원` / 순매출 `8,334,541원`, `naver_smartstore` GMV `6,042,000원` / 순매출 `4,095,455원`, 8월 15일 PG 웹훅 중복 `18건·24행` 영향을 반환합니다. 아래 캡처는 초기 스키마 시점의 실행 화면으로 `own_app` `12,219,000원`/`7,809,088원`, `naver_smartstore` `7,169,000원`/`4,205,456원`이 표시되며, 이후 3-CTE 구매확정일 귀속 정합화를 거친 최신 라이브 수치는 위와 같습니다. `GuogleStore Ops Agent`의 라이브 호출 화면은 [6편](/data/2026/12/22/guoglestore-06-ontology-spanner-graph-cqrs-hitl/) 4절에서 확인합니다.

![Gemini Enterprise 웹 앱에서 GuogleStore Finance Agent가 BigQuery와 OKF v0.3 근거로 응답한 실제 실행 화면 (초기 스키마 시점 캡처)](/assets/image/posts/guoglestore/05e-gemini-enterprise-live-chat.png)

### 4.2 프로덕션 인증·권한 체크포인트: OAuth 2.0 3LO와 BigQuery RLS/CLS

위 데모 배포는 Discovery Engine 서비스 에이전트의 `roles/run.invoker`와 Cloud Run 런타임 서비스 계정의 최소 권한으로 동작합니다. 그러나 부서별·담당자별로 조회 가능한 매출 데이터가 다른 전사 프로덕션 환경에서는 서비스 계정 하나로 모든 임직원 질의를 대리 실행하면 대리인 혼동(Confused Deputy) 문제가 발생합니다.

따라서 [`phase3_enterprise/gemini_enterprise_agent_card.json`](https://github.com/hajekim/gougle-store/blob/main/phase3_enterprise/gemini_enterprise_agent_card.json) 프로덕션 템플릿에는 세 가지 보안 경계를 정의했습니다.

1. **OAuth 2.0 3LO (`google_oauth2_3lo`)**: Agent Card의 `securitySchemes`에 `authorizationCode` 흐름과 최소 스코프(`openid`, `bigquery.readonly`, `spanner.data`)를 선언해 최종 임직원의 신원을 종단 간 전파합니다.
2. **`TASK_STATE_AUTH_REQUIRED` 핸드셰이크**: 미인증 클라이언트가 보호된 스킬을 호출하면 서버가 A2A 표준 상태 `TASK_STATE_AUTH_REQUIRED`를 반환해 Gemini Enterprise UI가 OAuth 3LO 동의 화면을 띄우도록 유도합니다.
3. **BigQuery RLS/CLS 연계**: 전파된 사용자 신원을 [BigQuery 행 수준 보안(Row-Level Security)](https://cloud.google.com/bigquery/docs/row-level-security-intro)과 열 수준 보안(Column-Level Security) 정책에 연결해, 지역 담당 MD나 재무 검토자가 본인 권한 범위의 행·컬럼만 조회하도록 통제합니다.

```json
{
  "securitySchemes": {
    "google_oauth2_3lo": {
      "oauth2SecurityScheme": {
        "description": "OAuth 2.0 3-Legged OAuth (3LO) for Gemini Enterprise user identity propagation to BigQuery RLS/CLS and Spanner Graph.",
        "flows": {
          "authorizationCode": {
            "authorizationUrl": "https://accounts.google.com/o/oauth2/v2/auth",
            "tokenUrl": "https://oauth2.googleapis.com/token",
            "scopes": {
              "openid": "Authenticate enterprise employee identity",
              "https://www.googleapis.com/auth/bigquery.readonly": "Read-only BigQuery access constrained by RLS/CLS policies",
              "https://www.googleapis.com/auth/spanner.data": "Read supply graph and write PENDING_APPROVAL action drafts"
            }
          }
        }
      }
    }
  }
}
```

### 4.3 LoB별 A2A Agent Card 기반 3계층 클라이언트 확장과 배포 모델 구성

[A2A(Agent2Agent) Protocol](https://a2a-protocol.org/latest/)로 LoB별 특화 에이전트를 노출하면, 도구와 권한을 LoB 경계로 나눈 채 **Gemini Enterprise를 전사 단일 진입점**(Front Door)으로 삼아 세 가지 소비 계층을 동시에 지원할 수 있습니다. 구오글스토어는 `a2a_server.py`의 `LOB_PROFILE=finance|ops` 분기로 재무·결산 LoB(`guoglestore-finance-a2a`)와 운영 LoB(`guoglestore-ops-a2a`)를 별도 Cloud Run 서비스와 별도 Agent Card로 분리 배포했습니다.

아래 그림은 LoB별 A2A Agent Card로 3계층 클라이언트와 역할별 Gemini 모델을 연결하는 구성입니다.

![LoB별 A2A Agent Card 기반 3계층 클라이언트 확장과 역할별 Gemini 모델 배치](/assets/image/posts/guoglestore/05b-gemini-enterprise-a2a-3tier.svg)

1. **기업형 플랫폼 (Gemini Enterprise)**: 전사 임직원 포털에 `A2A (Custom)`으로 등록해 경영진·재무·MD가 자연어로 매출과 장애 영향을 조회합니다.
2. **팀 에이전트 (MD·재무 Supervisor 멀티 에이전트)**: 상위 LangGraph 또는 ADK Supervisor가 구오글스토어 A2A 서버를 원격 서브 에이전트로 호출하고, 6편에서 다룰 공급망 Blast Radius 탐색과 HITL 실행까지 팀 워크플로로 엮습니다. Slack 승인 연동은 설계 예시이며 구현하지 않았습니다.
3. **개인 에이전트 (개발자·분석가 CLI / IDE Copilot)**: 데이터 엔지니어와 분석가가 SQL이나 노트북을 작성하는 도중 A2A 클라이언트(또는 MCP-to-A2A 브리지)로 동일 엔드포인트를 호출해 현행 정책 기준 매출 수치를 즉시 교차 확인합니다.

모델 티어 선택 기준과 싱글·멀티·스웜 판단 근거는 [3편](/data/2026/12/22/guoglestore-03-langchain-langgraph-agent-v0/) 1.2절·2절 표를 따릅니다. 5편에서 실제로 배포한 구성은 아래와 같습니다.

| LoB | 런타임 | 서비스·리소스 | 모델 |
| :--- | :--- | :--- | :--- |
| 재무·결산 LoB | Cloud Run (`guoglestore-finance-sa`) | `guoglestore-finance-a2a` | `gemini-3.8-flash` |
| 재무·결산 LoB | Vertex AI Agent Engine (`A2aAgent`) | `guoglestore-a2a-agent-engine` | `gemini-3.8-flash` |
| 운영 LoB | Cloud Run (`guoglestore-ops-sa`) | `guoglestore-ops-a2a` | `gemini-4-neon` |
| 운영 LoB | Vertex AI Agent Engine (`A2aAgent`) | `guoglestore-ops-a2a-engine` (호환성 확인 후 정리) | `gemini-4-neon` |

### 4.4 멀티 LoB Agent Card 설계 원칙과 Cross-LoB 오케스트레이션

전사 포털에 여러 LoB 에이전트가 공존하는 환경에서는 LoB별로 Agent Card와 Cloud Run 서비스를 분리합니다. 동반 레포지토리 `phase3_enterprise/`의 두 Agent Card는 앞서 2절과 4.1절에서 배포·등록한 두 LoB 서비스의 실제 런타임 메타데이터로 그대로 로드됩니다.

* **[`phase3_enterprise/finance_agent_card.json`](https://github.com/hajekim/gougle-store/blob/main/phase3_enterprise/finance_agent_card.json) (`LOB_PROFILE=finance` → `guoglestore-finance-a2a`)**: Gemini Enterprise 등록명 `GuogleStore Finance Agent`. `bigquery.readonly` 스코프와 `retail_analytics` 스킬만 노출하며, BigQuery `AGENTS` 및 OKF v0.3 재무 정책 기반의 Read-Only 분석을 전담합니다.
* **[`phase3_enterprise/ops_agent_card.json`](https://github.com/hajekim/gougle-store/blob/main/phase3_enterprise/ops_agent_card.json) (`LOB_PROFILE=ops` → `guoglestore-ops-a2a`)**: Gemini Enterprise 등록명 `GuogleStore Ops Agent`. `spanner.data` 스코프와 `supply_blast_radius`, `hitl_action_proposal` 두 스킬을 노출하며, [`phase3_enterprise/ops_agent.py`](https://github.com/hajekim/gougle-store/blob/main/phase3_enterprise/ops_agent.py) 기반 공급망 그래프 탐색과 CQRS `PENDING_APPROVAL` 초안 생성을 전담합니다.

Gemini Enterprise는 에이전트 내부 코드나 시스템 프롬프트에 접근하지 않으므로, 호출 대상 판단에 쓸 수 있는 정보는 등록된 Agent Card 메타데이터입니다. 따라서 아래 네 가지 필드를 멀티 LoB 라우팅 계약(Routing Contract)으로 설계했습니다.

1. **최상위 `description`과 `skills[].description`**: 담당 도메인, 데이터 소스(`BigQuery AGENTS` vs `Spanner Graph`), 허용 작업(Read-Only 집계 vs HITL 초안 생성)을 겹치지 않게 명시합니다.
2. **대표 질의 `examples`**: 한국어 현업 발화 예시(`"2026년 8월 채널별 GMV와 순매출을 알려줘"` vs `"SKU-ELEC-001 8월 불량 반품의 공급망 Blast Radius와 노출 VIP 고객을 분석해줘"`)를 카드에 포함해 의도 매칭 편차를 줄입니다.
3. **명시적 Non-goal 조항**: 재무 카드에는 `"Non-goal: Does NOT perform supply-chain graph traversal or operational write-back actions."`, 운영 카드에는 `"Non-goal: Does NOT perform monthly financial closing or execute operational actions without explicit HITL approval."`을 못 박아 경계 질의의 오라우팅을 차단합니다.
4. **OAuth 2.0 3LO 스코프 분리**: 재무 카드는 `bigquery.readonly`, 운영 카드는 `spanner.data`로 권한을 격리해, 라우팅 실수가 생기더라도 IAM 수준에서 타 LoB 데이터 접근과 쓰기를 원천 차단합니다.

단일 LoB 질의는 해당 카드 1곳으로 바로 라우팅하면 끝나지만, `"8월 own_app 순매출(재무)과 공유 부품 Blast Radius·정산 보류 초안(운영)"` 같은 복합 질의(Cross-LoB)에는 두 가지 오케스트레이션 패턴을 목적에 따라 선택합니다.

| 오케스트레이션 패턴 | 동작 방식 | 적합한 업무 경계 |
| :--- | :--- | :--- |
| **Gemini Enterprise 멀티 에이전트 오케스트레이션** | 전사 포털이 등록된 복수 A2A Agent Card를 참조해 재무·운영 에이전트를 순차 호출하고 응답을 종합 | 별도 오케스트레이터 서버 없이 전사 임직원이 자연어로 복합 현황을 빠르게 조회하는 포털 경로 |
| **팀 Supervisor 오케스트레이터 (`Tier 2`)** | 상위 LangGraph/ADK Supervisor가 두 원격 A2A 에이전트를 명시적 그래프 노드로 호출하고 승인·재시도·SLA를 코드로 통제 | 정산 보류·VIP 쿠폰 발행처럼 승인 상태 전이와 감사 추적이 엄격한 운영 자동화 파이프라인 |

아래 시퀀스 다이어그램은 복합 질의에서 두 A2A 에이전트가 `trace_id`와 권한 경계를 유지하며 순차 실행되는 흐름을 보여줍니다.

![복합 질의(Cross-LoB) A2A 호출 워크플로우와 Trace·권한 격리 시퀀스](/assets/image/posts/guoglestore/05f-cross-lob-orchestration-workflow.svg)

위 시퀀스처럼 복합 질의가 들어오면 상위 오케스트레이터가 `trace_id`를 발급한 뒤, 3단계에서 재무·결산 LoB(`guoglestore-finance-a2a`)로부터 `own_app` 8월 순매출(`8,334,541원`)과 BigQuery 조회 근거를 먼저 확보합니다. 이어 4단계·4A에서 운영 LoB(`guoglestore-ops-a2a`)가 같은 `trace_id` 아래 Blast Radius 탐색으로 `GRAPH-BR-...` 근거 ID(`evidence_query_id`)를 생성하고 Spanner `PENDING_APPROVAL` 초안을 저장한 뒤 5단계에서 동기 응답을 완료합니다. 이후 6단계 비동기 승인·집행(`POST /actions/{id}/decision`)은 승인자 검토 후 전용 `ops-executor`가 별도 처리하므로(상세는 6편 3.4절 참조), 재무 Read-Only 경계와 운영 쓰기·집행 경계가 한 번도 섞이지 않습니다.

두 Agent Card의 5-Class 라우팅 정확도(`12/12`, `gemini-4-hydrogen` 자체 라우터 모사)는 [6편](/data/2026/12/22/guoglestore-06-ontology-spanner-graph-cqrs-hitl/) 5.2절에서 상세 수치와 함께 다룹니다. OAuth 2.0 3LO 스코프 분리와 Cross-LoB 자동 순차 호출은 프로덕션 확장 패턴으로 설계했으며, Gemini Enterprise 웹 UI에서는 각 LoB 에이전트 호출과 `PENDING_APPROVAL` 초안 생성까지 라이브로 연결했습니다. 승인·재개와 결정론적 집행은 로컬 테스트([`tests/test_phase3_local.py`](https://github.com/hajekim/gougle-store/blob/main/tests/test_phase3_local.py), [`tests/test_security_redteam.py`](https://github.com/hajekim/gougle-store/blob/main/tests/test_security_redteam.py))와 라이브 Spanner `ActionProposals` OLTP 왕복으로 확인했습니다.

### 4.5 사내 플랫폼 운용 체크리스트

* **MCP 도구 계층과 A2A 에이전트 경계 분리**: 저수준 데이터·API 접근(BigQuery 쿼리, GCS 파일 읽기, 알림 전송)은 MCP 도구 계층으로 캡슐화하고, 도메인 추론·정책 거버넌스·HITL 상태 머신이 포함된 완결된 업무 단위만 A2A 에이전트로 노출합니다.
* **IAM · OAuth 3LO · 최소 권한 원칙**: Read Plane(BigQuery `dataViewer` + `jobUser`)과 Write Plane(승인 초안 기록 전용 + 결정론적 Executor)의 IAM 역할을 분리하고, 사용자별 데이터 격리가 필요한 환경에서는 OAuth 3LO + BigQuery RLS/CLS를 강제합니다.
* **OpenTelemetry 분산 추적 및 감사 로깅**: `a2a-sdk==1.4.1`의 `OpenTelemetryPlugin` 또는 Agent Engine 텔레메트리를 활성화해 Gemini Enterprise → A2A 서버 → 재무 BigQuery 감사 로그와 운영 `GRAPH-BR-...` 근거 조회 ID(`evidence_query_id`)까지 단일 Trace ID로 이어지는 감사 경로를 확보합니다.

---

## 5. 요약 및 다음 글

5편에서는 재무·결산 LoB(`v3`, `gemini-3.8-flash`)와 운영 LoB(`gemini-4-neon` + 라이브 Spanner Graph) 에이전트를 전용 커스텀 서비스 계정(`guoglestore-finance-sa`, `guoglestore-ops-sa`)으로 Cloud Run(`guoglestore-finance-a2a`, `guoglestore-ops-a2a`)에 배포했습니다. Vertex AI Agent Engine(`A2aAgent`, ADK 미사용) 호환성까지 확인한 뒤, Gemini Enterprise에 `GuogleStore Finance Agent`와 `GuogleStore Ops Agent`를 등록해 라이브 호출을 테스트했습니다.

A2A 경로에서는 LangChain/LangGraph 에이전트를 ADK로 다시 감쌀 필요가 없습니다. 다만 Agent Engine은 `a2a-sdk<1.0`, `google-genai<3.0` 제약 때문에 배포 환경을 분리해야 합니다.

다음 [6편: 온톨로지·Spanner Graph Blast Radius와 CQRS HITL 실행](/data/2026/12/22/guoglestore-06-ontology-spanner-graph-cqrs-hitl/)에서는 함께 배포한 `GuogleStore Ops Agent`(`guoglestore-ops-a2a`) 내부의 가변 깊이 공급망 연쇄 영향도 탐색(`supply_blast_radius`), 사람 승인 기반 실행 계층(`hitl_action_proposal`), 라이브 Gemini Enterprise 호출 결과, 그리고 LoB별 Eval 결과를 다룹니다.

---

## 참고 자료

* [Google Cloud Gemini Enterprise 개요](https://cloud.google.com/gemini/enterprise/docs/overview)
* [Google Cloud Gemini Enterprise A2A 에이전트 등록 및 관리](https://cloud.google.com/gemini/enterprise/docs/register-and-manage-an-a2a-agent)
* [Google Cloud Vertex AI Agent Engine 개요](https://cloud.google.com/vertex-ai/generative-ai/docs/agent-engine/overview)
* [Google Cloud Run 서비스 인증 및 IAM 구성](https://cloud.google.com/run/docs/authenticating/overview)
* [Google Cloud BigQuery 행 수준 보안(Row-Level Security) 소개](https://cloud.google.com/bigquery/docs/row-level-security-intro)
* [Agent2Agent (A2A) Protocol 공식 사양](https://a2a-protocol.org/latest/)
* [a2aproject/a2a-python 공식 SDK 저장소](https://github.com/a2aproject/a2a-python)
* [LangGraph 공식 문서](https://docs.langchain.com/oss/python/langgraph/overview)
