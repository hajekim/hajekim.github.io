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
      "/guoglestore/01-bigquery/",
    "/data/2026/12/22/guoglestore-02-gcs-okf-v03-knowledge/":
      "/guoglestore/02-okf/",
    "/data/2026/12/22/guoglestore-03-langchain-langgraph-agent-v0/":
      "/guoglestore/03-agent/",
    "/data/2026/12/22/guoglestore-04-agent-eval-prompt-hill-climbing/":
      "/guoglestore/04-eval/",
    "/data/2026/12/22/guoglestore-05-agent-runtime-cloud-run-gemini-enterprise-a2a/":
      "/guoglestore/05-a2a/",
    "/data/2026/12/22/guoglestore-06-ontology-spanner-graph-cqrs-hitl/":
      "/guoglestore/06-graph/",
    "/data/2026/12/22/guoglestore-07-reference-architecture-google-cloud/":
      "/guoglestore/07-arch/",
    "/data/2026/12/23/guogleshop-01-b2c-trust-boundary-and-catalog/":
      "/guogleshop/01-projection/",
    "/data/2026/12/23/guogleshop-02-hybrid-search-and-zerotrust-checkout/":
      "/guogleshop/02-search/",
    "/data/2026/12/23/guogleshop-03-typed-sse-genui-and-storefront/":
      "/guogleshop/04-streaming/",
    "/data/2026/12/23/guogleshop-04-b2c-redteam-eval-and-cloudrun-deploy/":
      "/guogleshop/06-architecture/",
    "/ai/2026/02/12/gemini-cli-antigravity-guide/":
      "/ai/2026/11/20/antigravity-2-web-guide/",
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
