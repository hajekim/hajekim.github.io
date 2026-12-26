---
title: Gemini CLI Extension으로 AI 에이전트 디자인 패턴 28개를 한 번에 — Agentic Design Patterns
pubDatetime: 2026-03-28T00:00:00+0900
modDatetime: 2026-12-26T23:30:00+09:00
description: 28개의 AI 에이전트 디자인 패턴을 Gemini CLI Extension과 Agent Skills(v3.0.0)로 설치하고,
  슬래시 커맨드·서브에이전트·MCP 서버로 활용하는 방법과 실무 적용 기준
categories:
- ai
tags:
- Gemini
- Gemini CLI
- Antigravity
- AI Agent
- MCP
- GCP
- ADK
---

AI 에이전트를 설계하다 보면 반복적으로 등장하는 구조적 문제들이 있습니다. "여러 단계를 순서대로 실행해야 하는데", "에러가 나면 어떻게 복구하지?", "외부 도구를 연결하는 방법은?", "멀티에이전트는 어떻게 구성하지?" 등등.

이런 문제들에 대한 검증된 해법이 **에이전트 디자인 패턴(Agentic Design Patterns)** 입니다. Antonio Gulli의 동명 저서(424페이지, 21챕터 + 7부록)를 기반으로 28개의 패턴을 Gemini CLI Extension으로 패키징했고, **v3.0.0** (2026년 12월)에서는 Gemini 3.5/3.8/4 모델군, `thinking_level`, LangGraph v1 Checkpointer, ADK 비동기 세션 패턴, A2A v1.0, MCP Streamable HTTP 기준으로 전면 업그레이드했습니다.

---

## 무엇을 제공하는가

**28개의 에이전트 스킬**을 단일 Extension으로 설치하면, Gemini CLI가 사용자의 의도를 파악해 자동으로 관련 패턴 가이드를 불러옵니다. 코드 스켈레톤 생성, 패턴 추천, 코드 리뷰, MCP 온디맨드 검색까지 하나의 도구에서 처리합니다.

| 카테고리 | 패턴 수 | 포함 패턴 |
|---------|--------|---------|
| **Core** | 7 | Prompt Chaining, Routing, Parallelization, Reflection, Tool Use, Planning, Multi-Agent Collaboration |
| **State Management** | 4 | Memory Management, Learning & Adaptation, MCP (`mcp-setup`), Goal Setting |
| **Reliability** | 3 | Exception Handling, Human-in-the-Loop, RAG |
| **Advanced** | 7 | A2A, Resource-Aware, Reasoning, Guardrails, Evaluation, Prioritization, Exploration |
| **Appendix** | 7 | Prompt Engineering, GUI Agents, Agentic Frameworks, Gemini Enterprise (구 Agentspace), AI CLI, Coding Agents, Reasoning Engines |

---

## 설치 및 사전 요구사항

### 사전 요구사항
- **Gemini CLI** 설치 및 인증 완료 (`GEMINI_API_KEY` 환경 변수 또는 Google 로그인)
- **Python 3.11+** 및 **`mcp` 패키지** (`mcp_server.py` 실행에 필수):

```bash
pip install mcp
```

### Extension 설치

```bash
gemini extensions install https://github.com/hajekim/agentic-design-patterns-extension
```

설치 후 Gemini CLI를 재시작하면 28개의 스킬과 `agentic-patterns` MCP 서버가 자동으로 활성화됩니다.

설치된 Extension 확인:

```bash
gemini extensions list
```

---

## 스킬 자동 활성화 — 어떻게 동작하는가

Gemini CLI는 세션 시작 시 모든 스킬의 `name`과 `description`(각 스킬당 `agentskills.io` 표준 1,024자 이하)을 색인합니다. 사용자의 요청이 스킬 설명과 의미적으로 매칭되면, 모델이 자율적으로 해당 스킬의 `SKILL.md` 전체 내용을 로드합니다. 별도의 명령어 없이 **자연어 요청만으로 패턴 가이드가 활성화**됩니다.

**한국어 요청 예시:**

| 요청 | 활성화되는 패턴 |
|------|--------------|
| "프롬프트 체이닝으로 파이프라인 만들어줘" | Prompt Chaining |
| "MCP 구성을 해줘" | MCP (`mcp-setup`) |
| "메모리뱅크 만들어줘" | Memory Management |
| "멀티에이전트 시스템 설계해줘" | Multi-Agent Collaboration |
| "에러 처리 어떻게 해?" | Exception Handling |
| "추론 모델 언제 써야 해?" | Reasoning Engines |
| "RAG 파이프라인 구축해줘" | RAG |

영어·한국어·일본어·중국어 4개 언어 트리거 문구를 지원하며, v3.0.0에서는 점진적 공개(Progressive Disclosure) 토큰 효율을 위해 모든 `description`을 1,024자 이내로 최적화했습니다.

---

## 슬래시 커맨드

### `/pattern-summary` — 패턴 목록 탐색

28개 패턴 전체를 카테고리별로 한눈에 봅니다.

```text
# 전체 28개 패턴 목록 (카테고리별 테이블)
/pattern-summary

# 특정 카테고리만 보기
/pattern-summary core
/pattern-summary reliability
/pattern-summary advanced

# 특정 패턴 상세 보기 (언제 쓰는지 + 관련 패턴 추천)
/pattern-summary planning
/pattern-summary rag
```

### `/gen-skeleton` — 코드 스켈레톤 생성

패턴 이름을 인자로 넘기면 즉시 실행 가능한 Python 비동기 코드 스켈레톤을 생성합니다.

```text
/gen-skeleton planning
/gen-skeleton rag
/gen-skeleton multi-agent-collaboration
/gen-skeleton exception-handling
```

생성되는 코드는 다음 v3.0.0 규칙을 따릅니다:
- **Gemini SDK**: `google-genai` (`from google import genai`, `client = genai.Client()`; 구형 `genai.configure()` 금지)
- **ADK**: `LlmAgent` + `Runner` + 비동기 `await session_service.create_session(...)` / `runner.run_async(...)` (로컬 프로토타이핑은 `InMemoryRunner` / `InMemorySessionService`, 프로덕션은 `DatabaseSessionService` 또는 `VertexAiSessionService`)
- **기본 모델**: `gemini-3.8-flash` (단순 라우팅은 `gemini-3.5-flash-lite`, 복합 추론은 `gemini-4-hydrogen` + `thinking_level="high"`)

**`/gen-skeleton planning` 출력 예시 (`GEMINI_API_KEY` 환경 변수 및 `pip install google-adk` 필요):**

```python
import asyncio
from google import genai
from google.adk.agents import LlmAgent
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService

planner = LlmAgent(
    name="planner",
    model="gemini-3.8-flash",
    instruction="""You are a planning agent. Given a complex goal, decompose it
    into an ordered list of concrete subtasks with clear inputs and outputs.""",
)

async def run(goal: str) -> str:
    # 프로덕션에서는 DatabaseSessionService 또는 VertexAiSessionService로 교체
    session_service = InMemorySessionService()
    await session_service.create_session(
        app_name="planning-demo", user_id="user", session_id="s1"
    )
    runner = Runner(
        agent=planner, app_name="planning-demo", session_service=session_service
    )
    async for event in runner.run_async(
        user_id="user",
        session_id="s1",
        new_message=genai.types.Content(
            role="user", parts=[genai.types.Part(text=goal)]
        ),
    ):
        if event.is_final_response() and event.content and event.content.parts:
            return event.content.parts[0].text
    return ""

if __name__ == "__main__":
    print(asyncio.run(run("고객 지원 봇(반품·결제·기술 문의) 설계")))
```

---

## 서브에이전트

### `@architect` — 패턴 조합 추천

어떤 패턴을 써야 할지 모를 때, 문제를 설명하면 최적의 패턴 조합을 추천합니다.

```text
@architect "피드백을 학습하는 고객 지원 봇을 만들고 싶어"
@architect "실시간 데이터를 분석해서 이상 탐지를 하는 에이전트 설계해줘"
@architect "여러 전문 에이전트가 협력해서 리포트를 작성하는 시스템 필요해"
```

출력 형식:

```markdown
## Pattern Recommendation

**Primary Pattern:** `planning`
**Supporting Patterns:** `reflection`, `memory-management`

### Why This Combination
...

### Implementation Sequence
1. Start with `planning` — ...
2. Add `reflection` — ...

### Watch Out For
- ...

### Next Step
Run `/gen-skeleton planning` to generate the code skeleton.
```

### `@reviewer` — 코드 패턴 컴플라이언스 검토

작성한 에이전트 코드를 붙여넣으면 12개 핵심·상태·신뢰성 패턴의 구현 적합성과 v3.0.0 SDK 규칙 준수 여부를 검토하고 심각도(`Critical` / `Important` / `Minor`)별로 정리합니다.

```text
@reviewer <코드 붙여넣기>
```

SDK & 라이브러리 검토 항목 (9종):

| 항목 | 권장 사용 | 플래그 대상 (구형/오용) |
|------|-----------|-----------|
| Gemini SDK import | `from google import genai` (`genai.Client()`) | `import google.generativeai`, `genai.configure(...)` |
| Gemini 모델 | `gemini-3.5-flash-lite`, `gemini-3.8-flash`, `gemini-4-hydrogen`/`neon` | `gemini-2.5-*`, `gemini-2.0-*`, `gemini-1.5-*` (은퇴) |
| Thinking 설정 | `types.ThinkingConfig(thinking_level=...)` | `thinking_budget` (Gemini 3.x+ deprecated) |
| ADK Agent 클래스 | `LlmAgent` (명시성 권장; `Agent`는 유효한 공식 별칭) | 비공식/구형 커스텀 베이스 클래스 |
| ADK Runner & 세션 | 개발/테스트: `InMemoryRunner` / `InMemorySessionService`<br>프로덕션: `Runner` + `DatabaseSessionService` / `VertexAiSessionService` (`await create_session()`) | 프로덕션에서 인메모리 세션 사용, `await` 없는 동기 `create_session()` |
| LangChain 벡터 스토어 | `langchain-chroma` | `langchain_community.vectorstores.Chroma` |
| LangChain 텍스트 분할기 | `langchain-text-splitters` | `langchain.text_splitter` |
| LangChain / LangGraph 메모리 | LangGraph `StateGraph` + Checkpointer (`MemorySaver` / `SqliteSaver` / `AsyncPostgresSaver`) | `ConversationChain`, `RunnableWithMessageHistory` (deprecated) |
| 임베딩 | `client.models.embed_content(model="gemini-embedding-001", ...)` | `text-embedding-004` (종료), `vertexai.TextEmbeddingModel` |

출력 형식:

```markdown
## Pattern Review: `rag`

### SDK Compliance
- ✅ Gemini SDK import (`from google import genai`) correct
- ❌ Embedding model: `text-embedding-004` → use `gemini-embedding-001` instead

### Pattern Implementation
- ✅ Retrieval step present before generation
- ❌ Source attribution missing

### Issues Summary
| Severity | Issue | Fix |
|----------|-------|-----|
| 🔴 Critical | Retired embedding model | Switch to `gemini-embedding-001` |
| 🟡 Important | Missing source citations | Return document metadata with answer |

### Overall: NEEDS FIXES
```

---

## MCP 서버 (스킬 검색)

Extension이 설치되면 `mcp_server.py`가 자동으로 MCP 서버(`agentic-patterns`)로 등록됩니다. 모델이 직접 패턴을 검색하고 스킬 내용을 온디맨드로 가져올 수 있으며, v3.0.0에서는 경로 순회(Path Traversal) 차단, 카테고리 대소문자 정규화, 빈 쿼리 가드가 포함되어 있습니다.

| 도구 | 설명 |
|------|------|
| `list_patterns([category])` | 28개 패턴 목록 반환. 카테고리 필터 가능 (`core` / `state` / `reliability` / `advanced` / `appendix`, 대소문자 무관) |
| `get_skill(pattern_name)` | 패턴 이름으로 `SKILL.md` 전체 내용 조회. 화이트리스트 검증 및 오타 시 유사 패턴 제안(`mcp` 레거시 별칭 지원) |
| `search_skills(query)` | 키워드로 전체 28개 스킬을 검색, 매칭된 라인 수와 첫 줄 미리보기 반환 |

### `list_patterns` — 패턴 목록 조회

```text
# 전체 28개 목록 (카테고리별 그룹)
list_patterns()

# 특정 카테고리만
list_patterns("core")        → Core 7개 패턴
list_patterns("state")       → State Management 4개 패턴
list_patterns("reliability") → Reliability 3개 패턴
list_patterns("advanced")    → Advanced 7개 패턴
list_patterns("appendix")    → Appendix 7개 패턴
```

잘못된 카테고리를 입력하면 유효한 카테고리 목록을 안내합니다:

```text
Unknown category 'xxx'. Valid categories: `core`, `state`, `reliability`, `advanced`, `appendix`.
```

### `get_skill` — 스킬 전체 내용 조회

```text
get_skill("planning")
get_skill("rag")
get_skill("mcp-setup")
get_skill("multi-agent-collaboration")
```

오타나 불완전한 이름 입력 시 유사 패턴을 제안합니다:

```text
# 입력: get_skill("plan")
Pattern 'plan' not found. Did you mean: `planning`?

# 입력: get_skill("memory")
Pattern 'memory' not found. Did you mean: `memory-management`?
```

### `search_skills` — 키워드 검색

```text
search_skills("LangGraph")
search_skills("thinking_level")
search_skills("fallback")
search_skills("human approval")
```

출력 예시 (`mcp_server.py` 실제 반환 포맷):

```markdown
Found 'thinking_level' in 2 pattern(s):

**`resource-aware`** (1 match)
  → ("gemini-3.8-flash", "reasoning tasks (high thinking_level)"),

**`appendix-reasoning-engines`** (13 matches)
  → - You need to choose between `gemini-3.5-flash-lite`, `gemini-3.8-flash`, or `gemini-4-hydrogen`/`gemini-4-neon` with co...
```

---

## 권장 워크플로우

```text
1. @architect로 패턴 추천받기
       ↓
2. /pattern-summary <패턴명>으로 상세 확인
       ↓
3. /gen-skeleton <패턴명>으로 코드 스켈레톤 생성
       ↓
4. 코드 작성
       ↓
5. @reviewer로 패턴 컴플라이언스 검토
```

---

## 모델 선택 가이드 (v3.0.0 — 2026년 12월 기준)

| 작업 유형 | 권장 모델 | `thinking_level` |
|---------|---------|----------------|
| 단순 파이프라인 (prompt-chaining, routing) | `gemini-3.5-flash-lite` | `minimal` 또는 `low` |
| 중간 복잡도 (tool-use, RAG, parallelization) | `gemini-3.8-flash` | `low` 또는 `medium` |
| 복잡한 추론 (planning, reasoning, evaluation) | `gemini-3.8-flash` 또는 `gemini-4-hydrogen` | `medium` 또는 `high` |
| 대규모 조율 (multi-agent, a2a) | `gemini-4-hydrogen` 또는 `gemini-4-neon` | `high` |

> **v3.0.0 변경 사항**: 2026년 10월 20일 Vertex AI에서 Gemini 2.5 시리즈가 공식 은퇴하고 Gemini 3.x 이상부터 `thinking_budget`이 `thinking_level`로 대체됨에 따라, 레포지토리 전체(28개 스킬·`GEMINI.md`·`agents/`·`commands/`·테스트 회귀 가드)를 현행 모델 및 파라미터 기준으로 통일했습니다.

---

## 플랫폼 호환성 및 설치 커맨드

| 플랫폼 | 설치 방법 | 활성화 방식 |
|--------|---------|-----------|
| **Gemini CLI** | `gemini extensions install <url>` | 시맨틱 — 모델이 설명 기반으로 자율 판단 |
| **Antigravity 2.0** | `skills/`를 `.agents/skills/`(프로젝트) 또는 전역 스킬 경로에 복사 (App / `agy` CLI / Web 지원) | `description` 기반 점진적 공개(Progressive Disclosure) + `/<스킬명>` 호출 |
| **Claude Code** | 개인 전역은 영구 경로 기준 심볼릭 링크, 팀 저장소는 `.claude/skills/`에 복사 | 시맨틱 판단 + 슬래시 커맨드 |

> **Skills-only 버전 기능 범위**: Antigravity 2.0과 Claude Code에서는 [Skills-only 버전](https://github.com/hajekim/agentic-design-patterns-skills)을 사용할 수 있습니다. 단, 슬래시 커맨드(`/pattern-summary`, `/gen-skeleton`), 서브에이전트(`@architect`, `@reviewer`), `mcp_server.py`는 Gemini CLI Extension 전용 기능이며 Skills-only 버전에는 28개 `SKILL.md`만 포함됩니다.

```bash
# 영구 경로에 Skills-only 저장소 클론
git clone https://github.com/hajekim/agentic-design-patterns-skills.git ~/.local/share/agentic-design-patterns-skills

# Antigravity 2.0 — 현재 프로젝트에 설치 (App / agy CLI / Web 공통)
mkdir -p .agents/skills && cp -r ~/.local/share/agentic-design-patterns-skills/skills/* .agents/skills/

# Claude Code — 개인 전역 심볼릭 링크 (팀 공유 시에는 프로젝트 .claude/skills/에 복사 권장)
mkdir -p ~/.claude/skills
ln -s ~/.local/share/agentic-design-patterns-skills/skills/* ~/.claude/skills/
```

---

## 언제 쓰고 언제 쓰지 말아야 하는가 (실무 적용 기준과 한계)

모든 프로젝트에 28개 패턴 스킬을 상시 활성화하는 것이 항상 최선은 아닙니다.

- **적합한 경우**:
  - 신규 AI 에이전트 시스템을 처음 설계하며 패턴 조합과 트레이드오프를 체계적으로 검토하고 싶을 때
  - 팀 내 ADK / LangGraph / `google-genai` 코드 리뷰 기준(은퇴 모델·구형 API 차단)을 표준화할 때
  - 교육·워크숍·PoC 단계에서 빠른 스켈레톤 코드가 필요할 때
- **피하거나 경량화해야 할 경우**:
  - **컨텍스트 비용 주의**: 28개 스킬 메타데이터 + `GEMINI.md` + MCP 도구가 매 세션에 상주하므로, 단순 스크립트나 단일 프롬프트 작업에서는 오버엔지니어링이자 불필요한 컨텍스트 부담이 될 수 있습니다. 이 경우 `gemini extensions disable agentic-design-patterns`로 꺼두고 필요할 때만 켜는 편이 낫습니다.
  - **프로덕션 전환 체크리스트**: `/gen-skeleton`이 생성하는 코드는 빠른 출발점입니다. 프로덕션 배포 전에는 반드시 (1) 인메모리 세션 → `DatabaseSessionService` / `VertexAiSessionService` 또는 LangGraph Postgres Checkpointer 전환, (2) OpenTelemetry 트레이싱·토큰 비용 알람, (3) Holdout 기반 회귀 평가를 별도로 구축해야 합니다.

---

## Extension 관리

```bash
# 최신 버전으로 업데이트
gemini extensions update agentic-design-patterns

# 임시 비활성화 (제거 없이)
gemini extensions disable agentic-design-patterns

# 제거
gemini extensions uninstall agentic-design-patterns
```

---

## Extension 구조

```text
agentic-design-patterns/
├── gemini-extension.json       ← Extension 매니페스트 (v3.0.0, GEMINI_MODEL 설정, agentic 테마)
├── GEMINI.md                   ← 전역 컨텍스트 (28개 패턴 퀵레퍼런스, 모델 가이드, 기술 규칙)
├── mcp_server.py               ← 스킬 검색 MCP 서버 (화이트리스트·경로 순회 방어 포함)
├── pyproject.toml              ← Python >=3.11, mcp 및 테스트 의존성 선언
├── commands/
│   ├── gen-skeleton.toml       ← /gen-skeleton <pattern>
│   └── pattern-summary.toml    ← /pattern-summary [filter]
├── agents/
│   ├── architect.md            ← @architect 서브에이전트
│   ├── reviewer.md             ← @reviewer 서브에이전트
│   └── planning-skeleton.py    ← 참조용 비동기 ADK 플래닝 스켈레톤
├── tests/                      ← MCP 서버·YAML 스키마·은퇴 모델/API 회귀 방지 테스트
└── skills/                     ← 28개 스킬 정의 (폴더명 == 스킬명)
    ├── mcp-setup/SKILL.md
    ├── planning/SKILL.md
    ├── rag/SKILL.md
    └── ...
```

각 스킬은 **DEFINE → PLAN → ACTION** 워크플로우를 따르며, Google ADK, LangChain, LangGraph 구현 예제를 포함합니다.

---

## 설치 및 참고 링크

- **Extension (Gemini CLI용):** [hajekim/agentic-design-patterns-extension](https://github.com/hajekim/agentic-design-patterns-extension)
- **Skills-only (Antigravity 2.0 / Claude Code용):** [hajekim/agentic-design-patterns-skills](https://github.com/hajekim/agentic-design-patterns-skills)
- **공식 문서 참고**: [Google ADK Docs](https://google.github.io/adk-docs/), [Google GenAI Python SDK](https://googleapis.github.io/python-genai/), [Model Context Protocol](https://modelcontextprotocol.io/), [LangGraph Persistence](https://langchain-ai.github.io/langgraph/concepts/persistence/)

현재 버전: **v3.0.0**
