export const SERIES_SLUGS = [
  "saas-ai-security",
  "gouglestyle",
  "apache-flink",
  "cloud-agent-ops",
  "guogleshop",
  "guoglestore",
  "data-engineering",
] as const;

export type SeriesSlug = (typeof SERIES_SLUGS)[number];

export type SeriesMeta = {
  slug: SeriesSlug;
  title: string;
  description: string;
  category: string;
};

export const SERIES_LIST: SeriesMeta[] = [
  {
    slug: "saas-ai-security",
    title: "엔터프라이즈 SaaS, AI 연동 보안과 NHI 격리 설계",
    description:
      "서드파티 DLP SaaS와 엔터프라이즈 AI 플랫폼(Claude, ChatGPT, Gemini) 커넥터의 OAuth, MCP, VPC-SC 권한 격리, 제어 평면 킬스위치, 한국 금융 규제 정합성 검증 가이드.",
    category: "security",
  },
  {
    slug: "gouglestyle",
    title: "구오글스타일 RecSys — 패션 추천 엔진과 3-Plane 통합",
    description:
      "멀티모달 임베딩, 4-Channel 후보 추출, 컨텍스트 랭킹, LLM 역할 한계, LinUCB/OPE 의사결정 모델, 실시간 서빙과 B2E/B2C 통합 아키텍처까지.",
    category: "data",
  },
  {
    slug: "apache-flink",
    title: "Apache Flink 실전 프로덕션 가이드",
    description:
      "3대 장애 Break-and-Fix, 메모리 모델과 Flink SQL 튜닝부터 E2E 2PC, Savepoint, 3 AM 온콜 런북과 GKE, ForSt 운영까지.",
    category: "data",
  },
  {
    slug: "cloud-agent-ops",
    title: "클라우드 에이전트 운영 아키텍처",
    description:
      "CLI, HCL, SQL 중심 운영에서 4계층 Google Cloud 에이전트 운영, 직군별 실무 플레이북, 멀티클라우드 어댑터와 엔터프라이즈 거버넌스까지.",
    category: "ai-engineering",
  },
  {
    slug: "guogleshop",
    title: "구오글샵 B2C AI 커머스 아키텍처",
    description:
      "B2E에서 B2C로 신뢰 경계 분리, 한국어 하이브리드 RRF 검색, Zero-Trust 결제 상태 머신, SSE 스트리밍, 4중 보안 검증과 서버리스 배포.",
    category: "data",
  },
  {
    slug: "guoglestore",
    title: "구오글스토어 B2E 엔터프라이즈 AI 에이전트",
    description:
      "BigQuery Agents Schema, OKF v0.3 비정형 지식 거버넌스, LangGraph 에이전트, Holdout 평가, A2A 연동, Spanner Graph CQRS/HITL 참조 아키텍처.",
    category: "data",
  },
  {
    slug: "data-engineering",
    title: "데이터 엔지니어링 진화와 온톨로지",
    description:
      "EDW에서 온톨로지까지 6세대 진화, Iceberg와 DuckDB 핵심 계층, 역량 로드맵, OKF와 Agents Schema 기반 경량 컨텍스트 아키텍처.",
    category: "data",
  },
];

export const SERIES_MAP = new Map<SeriesSlug, SeriesMeta>(
  SERIES_LIST.map(s => [s.slug, s])
);
