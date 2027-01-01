import {
  defineConfig,
  envField,
  fontProviders,
  svgoOptimizer,
} from "astro/config";
import tailwindcss from "@tailwindcss/vite";
import mdx from "@astrojs/mdx";
import sitemap from "@astrojs/sitemap";
import { rehypeHeadingIds, unified } from "@astrojs/markdown-remark";
import rehypeCallouts from "rehype-callouts";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import {
  transformerNotationDiff,
  transformerNotationHighlight,
  transformerNotationWordHighlight,
} from "@shikijs/transformers";
import { transformerFileName } from "./src/utils/transformers/fileName";
import { rehypeTableWrapper } from "./src/utils/rehypeTableWrapper";
import { rehypeThemedSvg } from "./src/utils/rehypeThemedSvg";
import {
  inlineTocDeprecation,
  rehypeInlineToc,
} from "./src/utils/rehypeInlineToc";
import config from "./astro-paper.config";

export default defineConfig({
  site: config.site.url,
  redirects: {
    "/about/": "/",
    "/tags/": "/series/",
    "/series/guogleshop/": "/series/guoglestore/",
    "/series/gouglestyle/": "/series/guoglestore/",
    "/series/gougle-retail-ai/": "/series/guoglestore/",
    "/tags/google-cloud/": "/search/?q=Google+Cloud",
    "/tags/ai-agent/": "/search/?q=AI+Agent",
    "/tags/vertex-ai/": "/search/?q=Vertex+AI",
    "/tags/bigquery/": "/search/?q=BigQuery",
    "/tags/langgraph/": "/search/?q=LangGraph",
    "/tags/gemini/": "/search/?q=Gemini",
    "/tags/mcp/": "/search/?q=MCP",
    "/tags/ontology/": "/search/?q=Ontology",
    "/tags/firestore/": "/search/?q=Firestore",
    "/tags/recsys/": "/search/?q=RecSys",
    "/data/2026/12/22/guoglestore-01-bigquery-agents-schema/":
      "/guoglestore/part1-b2e/01-bigquery/",
    "/data/2026/12/22/guoglestore-02-gcs-okf-v03-knowledge/":
      "/guoglestore/part1-b2e/02-okf/",
    "/data/2026/12/22/guoglestore-03-langchain-langgraph-agent-v0/":
      "/guoglestore/part1-b2e/03-agent/",
    "/data/2026/12/22/guoglestore-04-agent-eval-prompt-hill-climbing/":
      "/guoglestore/part1-b2e/04-eval/",
    "/data/2026/12/22/guoglestore-05-agent-runtime-cloud-run-gemini-enterprise-a2a/":
      "/guoglestore/part1-b2e/05-a2a/",
    "/data/2026/12/22/guoglestore-06-ontology-spanner-graph-cqrs-hitl/":
      "/guoglestore/part1-b2e/06-graph/",
    "/data/2026/12/22/guoglestore-07-reference-architecture-google-cloud/":
      "/guoglestore/part1-b2e/07-arch/",
    "/data/2026/12/23/guogleshop-01-b2c-trust-boundary-and-catalog/":
      "/guoglestore/part2-b2c/01-projection/",
    "/data/2026/12/23/guogleshop-02-hybrid-search-and-zerotrust-checkout/":
      "/guoglestore/part2-b2c/02-search/",
    "/data/2026/12/23/guogleshop-03-typed-sse-genui-and-storefront/":
      "/guoglestore/part2-b2c/04-streaming/",
    "/data/2026/12/23/guogleshop-04-b2c-redteam-eval-and-cloudrun-deploy/":
      "/guoglestore/part2-b2c/06-architecture/",
    "/guoglestore/01-bigquery/": "/guoglestore/part1-b2e/01-bigquery/",
    "/guoglestore/02-okf/": "/guoglestore/part1-b2e/02-okf/",
    "/guoglestore/03-agent/": "/guoglestore/part1-b2e/03-agent/",
    "/guoglestore/04-eval/": "/guoglestore/part1-b2e/04-eval/",
    "/guoglestore/05-a2a/": "/guoglestore/part1-b2e/05-a2a/",
    "/guoglestore/06-graph/": "/guoglestore/part1-b2e/06-graph/",
    "/guoglestore/07-arch/": "/guoglestore/part1-b2e/07-arch/",
    "/guogleshop/01-projection/": "/guoglestore/part2-b2c/01-projection/",
    "/guogleshop/02-search/": "/guoglestore/part2-b2c/02-search/",
    "/guogleshop/03-transactions/": "/guoglestore/part2-b2c/03-transactions/",
    "/guogleshop/04-streaming/": "/guoglestore/part2-b2c/04-streaming/",
    "/guogleshop/05-redteam-perf/": "/guoglestore/part2-b2c/05-redteam-perf/",
    "/guogleshop/06-architecture/": "/guoglestore/part2-b2c/06-architecture/",
    "/gouglestyle/01-data-multimodal/": "/guoglestore/part3-recsys/01-data-multimodal/",
    "/gouglestyle/02-retrieval/": "/guoglestore/part3-recsys/02-retrieval/",
    "/gouglestyle/03-ranking/": "/guoglestore/part3-recsys/03-ranking/",
    "/gouglestyle/04-llm-role/": "/guoglestore/part3-recsys/04-llm-role/",
    "/gouglestyle/05-decision-model/": "/guoglestore/part3-recsys/05-decision-model/",
    "/gouglestyle/06-architecture/": "/guoglestore/part3-recsys/06-architecture/",
    "/gougle-retail-ai/unified-architecture/":
      "/guoglestore/part4-unified/unified-architecture/",
    "/ai/gougle-shop-harbor-eval/":
      "/guoglestore/part5-harbor-eval/gougle-shop-harbor-eval/",
    "/guoglestore/b2e/01-bigquery/": "/guoglestore/part1-b2e/01-bigquery/",
    "/guoglestore/b2e/02-okf/": "/guoglestore/part1-b2e/02-okf/",
    "/guoglestore/b2e/03-agent/": "/guoglestore/part1-b2e/03-agent/",
    "/guoglestore/b2e/04-eval/": "/guoglestore/part1-b2e/04-eval/",
    "/guoglestore/b2e/05-a2a/": "/guoglestore/part1-b2e/05-a2a/",
    "/guoglestore/b2e/06-graph/": "/guoglestore/part1-b2e/06-graph/",
    "/guoglestore/b2e/07-arch/": "/guoglestore/part1-b2e/07-arch/",
    "/guoglestore/b2c/01-projection/": "/guoglestore/part2-b2c/01-projection/",
    "/guoglestore/b2c/02-search/": "/guoglestore/part2-b2c/02-search/",
    "/guoglestore/b2c/03-transactions/": "/guoglestore/part2-b2c/03-transactions/",
    "/guoglestore/b2c/04-streaming/": "/guoglestore/part2-b2c/04-streaming/",
    "/guoglestore/b2c/05-redteam-perf/": "/guoglestore/part2-b2c/05-redteam-perf/",
    "/guoglestore/b2c/06-architecture/": "/guoglestore/part2-b2c/06-architecture/",
    "/guoglestore/recsys/01-data-multimodal/": "/guoglestore/part3-recsys/01-data-multimodal/",
    "/guoglestore/recsys/02-retrieval/": "/guoglestore/part3-recsys/02-retrieval/",
    "/guoglestore/recsys/03-ranking/": "/guoglestore/part3-recsys/03-ranking/",
    "/guoglestore/recsys/04-llm-role/": "/guoglestore/part3-recsys/04-llm-role/",
    "/guoglestore/recsys/05-decision-model/": "/guoglestore/part3-recsys/05-decision-model/",
    "/guoglestore/recsys/06-architecture/": "/guoglestore/part3-recsys/06-architecture/",
    "/guoglestore/unified/unified-architecture/":
      "/guoglestore/part4-unified/unified-architecture/",
    "/guoglestore/harbor-eval/gougle-shop-harbor-eval/":
      "/guoglestore/part5-harbor-eval/gougle-shop-harbor-eval/",
    "/ai/2026/02/12/gemini-cli-antigravity-guide/":
      "/ai/antigravity-2-web/",
    "/data/2026/12/18/data-engineering-evolution-edw-to-ontology/":
      "/data-engineering/01-evolution/",
    "/data/2026/12/18/data-engineering-deep-dive-iceberg-ontology-duckdb/":
      "/data-engineering/02-core-layers/",
    "/data/2026/12/18/data-engineering-roadmap-and-reference-architectures/":
      "/data-engineering/03-architecture/",
    "/data/2026/12/18/data-engineering-lightweight-context-okf-agents-schema/":
      "/data-engineering/04-okf-agents/",
    "/data/2026/12/27/flink-production-3-failure-modes-break-and-fix/":
      "/apache-flink/01-failure-modes/",
    "/data/2026/12/28/flink-production-2-e2e-savepoint-oncall-gke-forst/":
      "/apache-flink/02-savepoint-gke/",
    "/security/2026/12/28/third-party-dlp-saas-key-blast-radius/":
      "/saas-security/01-dlp-blast-radius/",
    "/security/2026/12/28/enterprise-ai-platform-connector-mcp-oauth-security/":
      "/saas-security/02-ai-connectors/",
    "/cloud/2027/01/01/k8s-v138-apiserver-write-throughput-and-gc-ceiling/":
      "/cloud/k8s-apiserver-gc-ceiling/",
    "/security/2026/12/31/k8s-control-plane-cve-isolation-and-gke-dns-endpoint/":
      "/security/k8s-cve-gke-dns/",
    "/data/2026/12/30/postgres-strict-overcommit-vm-oom-trap/":
      "/data/postgres-strict-overcommit/",
    "/ai/2026/12/29/gemini-decisions-api-zero-output-routing/":
      "/ai/gemini-decisions-api/",
    "/ai/2026/11/20/antigravity-2-web-guide/":
      "/ai/antigravity-2-web/",
    "/ai/2026/06/24/antigravity-login-and-pricing-policy-guide/":
      "/ai/antigravity-pricing-login/",
    "/data/2026/06/02/financial-settlement-db-precision-guide/":
      "/data/db-decimal-precision/",
    "/ai/2026/03/28/agentic-design-patterns-extension/":
      "/ai/agentic-design-patterns/",
    "/data/2021/08/28/post/":
      "/data/athena-header-skip/",
    "/dev/2021/03/29/post2/":
      "/dev/oh-my-zsh-hide-hostname/",
    "/dev/2021/03/19/post/":
      "/dev/macos-reinstall-errors/",
  },
  integrations: [
    mdx(),
    sitemap({
      filter: page =>
        (config.features?.showArchives !== false ||
          !/\/archives\/?$/.test(page)) &&
        !/\/resume\/?$/.test(page),
    }),
    inlineTocDeprecation(),
  ],
  i18n: {
    locales: ["en"],
    defaultLocale: "en",
    routing: {
      prefixDefaultLocale: false,
    },
  },
  markdown: {
    processor: unified({
      remarkPlugins: [remarkMath],
      rehypePlugins: [
        rehypeHeadingIds,
        rehypeInlineToc,
        rehypeCallouts,
        rehypeTableWrapper,
        rehypeThemedSvg,
        [rehypeKatex, { strict: false }],
      ],
    }),
    shikiConfig: {
      themes: { light: "github-light", dark: "vitesse-dark" },
      defaultColor: false,
      wrap: false,
      transformers: [
        transformerFileName({ style: "v2", hideDot: false }),
        transformerNotationHighlight(),
        transformerNotationWordHighlight(),
        transformerNotationDiff({ matchAlgorithm: "v3" }),
      ],
    },
  },
  vite: {
    plugins: [tailwindcss()],
  },
  fonts: [
    {
      name: "Google Sans Code",
      cssVariable: "--font-google-sans-code",
      provider: fontProviders.google(),
      fallbacks: ["monospace"],
      weights: [300, 400, 500, 600, 700],
      styles: ["normal", "italic"],
      formats: ["woff2"],
    },
  ],
  env: {
    schema: {
      PUBLIC_GOOGLE_SITE_VERIFICATION: envField.string({
        access: "public",
        context: "client",
        optional: true,
      }),
    },
  },
  experimental: {
    svgOptimizer: svgoOptimizer(),
  },
});
