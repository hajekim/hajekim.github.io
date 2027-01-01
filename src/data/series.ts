export const SERIES_SLUGS = [
  "saas-ai-security",
  "guoglestore",
  "apache-flink",
  "cloud-agent-ops",
  "data-engineering",
] as const;

export type SeriesSlug = (typeof SERIES_SLUGS)[number];

export type SeriesPart = {
  label: string;
  from: number;
  to: number;
};

export type SeriesMeta = {
  slug: SeriesSlug;
  title: string;
  description: string;
  category: string;
  parts?: SeriesPart[];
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
    slug: "guoglestore",
    title: "구오글스토어 리테일 AI — B2E, B2C, 추천 모델과 통합 아키텍처",
    description:
      "가상 리테일 기업 구오글스토어를 무대로 B2E 사내 엔터프라이즈 에이전트(7편), B2C 고객 쇼핑 에이전트(6편), AI 추천 모델(6편), 통합 아키텍처와 운영 검증 확장까지.",
    category: "data",
    parts: [
      {
        label: "Part 1. B2E 사내 엔터프라이즈 에이전트",
        from: 1,
        to: 7,
      },
      {
        label: "Part 2. B2C 고객 쇼핑 에이전트",
        from: 8,
        to: 13,
      },
      {
        label: "Part 3. AI 추천 모델",
        from: 14,
        to: 19,
      },
      {
        label: "Part 4. 통합 아키텍처 (총정리)",
        from: 20,
        to: 20,
      },
      {
        label: "Part 5. 운영 검증 확장",
        from: 21,
        to: 21,
      },
    ],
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
