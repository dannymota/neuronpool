import { accountFromCookie, type App, type AppDeps } from "../http";
import Agents from "@/pages/agents";
import Article from "@/pages/article";
import Security from "@/pages/security";
import { CATALOG_SEED, hasModality } from "../catalog";
import { heldModels } from "../models/library";
import { articleBody, LEGAL_CACHE_CONTROL } from "./legal";
import { modelCopy, originOf, sitePage } from "./view";

import verifiableInferenceMarkdown from "../../content/answer-checks.md";
import poolLimitsMarkdown from "../../content/pool-limits.md";
import selfHostingMarkdown from "../../content/self-hosting.md";
import benchmarkMethodologyMarkdown from "../../content/speed-methodology.md";

type Guide = {
  slug: string;
  path: string;
  title: string;
  description: string;
  intro?: string;
  markdown?: string;
};

const AGENT_MODELS = ["gpt-oss-20b", "qwen3-30b-a3b"];

export const GUIDES: readonly Guide[] = [
  {
    slug: "trust-levels",
    path: "/security/trust-levels",
    title: "How Security Works",
    description: "Who can read a question on NeuronPool, how computers are checked, and how to verify an answer yourself.",
  },
  {
    slug: "verifiable-inference",
    path: "/docs/verifiable-inference",
    title: "Answer Checks",
    description: "How NeuronPool tests network computers to catch one that runs a different model than it reports.",
    intro: "Catching computers that run a different model than reported.",
    markdown: verifiableInferenceMarkdown,
  },
  {
    slug: "coding-agents",
    path: "/docs/coding-agents",
    title: "Connect Apps",
    description: "Settings that point Claude Code, Cursor, Cline, Kilo Code or Open WebUI at your pool.",
  },
  {
    slug: "pool-limits",
    path: "/docs/pool-limits",
    title: "Pool Limits",
    description: "How much a pool can use each day, and what happens at the limit.",
    intro: "Daily limits for free pools.",
    markdown: poolLimitsMarkdown,
  },
  {
    slug: "self-hosting",
    path: "/docs/self-hosting",
    title: "Self-Hosting",
    description: "Run NeuronPool on your own servers with Docker, Kubernetes or Cloudflare, with or without internet access.",
    intro: "Docker, Kubernetes or your own Cloudflare account.",
    markdown: selfHostingMarkdown,
  },
  {
    slug: "benchmark-methodology",
    path: "/docs/benchmark-methodology",
    title: "How We Measure Speed",
    description: "Where the numbers on the Speed page come from and how to check them.",
    intro: "Where the numbers on the Speed page come from and how to check them.",
    markdown: benchmarkMethodologyMarkdown,
  },
];

export const GUIDE_PATHS = {
  trustLevels: "/security/trust-levels",
  verifiableInference: "/docs/verifiable-inference",
  codingAgents: "/docs/coding-agents",
  poolLimits: "/docs/pool-limits",
  selfHosting: "/docs/self-hosting",
  benchmarkMethodology: "/docs/benchmark-methodology",
} as const;

export function guidePageHtml(slug: string, origin: string): string | null {
  const guide = GUIDES.find((item) => item.slug === slug);
  if (!guide) return null;
  const { title, description, path } = guide;
  const meta = { title, description, path, origin };
  if (slug === "trust-levels") return sitePage("security", Security, { origin }, meta);
  if (slug === "coding-agents") {
    const chat = CATALOG_SEED.filter((model) => hasModality(model, "text") && model.id !== "neuronpool-tiny-chat").map((model) => model.id);
    const models = [...AGENT_MODELS, ...chat.filter((id) => !AGENT_MODELS.includes(id))].map((id) => ({ id, name: modelCopy(id) }));
    return sitePage("agents", Agents, { origin, models }, meta);
  }
  const body = articleBody(guide.markdown ?? "");
  return sitePage("article", Article, { path, title, intro: guide.intro, ...body }, meta);
}

export function registerGuidePages(app: App, deps: AppDeps = {}) {
  app.get("/docs/coding-agents/models", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    c.header("Cache-Control", "private, no-store");
    if (!account) return c.json({ models: [] });
    const { models } = await heldModels(c.get("store"), account.id, now);
    const ready = new Map(models.filter((model) => model.kind === "chat" && model.state === "ready").map(({ id, name }) => [id, name]));
    return c.json({ models: [...ready].map(([id, name]) => ({ id, name })) });
  });
  for (const guide of GUIDES) {
    if (guide.path.startsWith("/security/")) continue;
    app.get(guide.path, (c) => {
      c.header("Cache-Control", LEGAL_CACHE_CONTROL);
      return c.html(guidePageHtml(guide.slug, originOf(c))!);
    });
  }
}
