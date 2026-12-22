import { effectiveMaxTokens } from "../billing/metering";

export type CanaryKind = "sum" | "difference" | "product" | "open";

export type CanaryEntry = {
  id: string;
  kind: CanaryKind;
  template: string;
  min: number;
  max: number;
};

export type CanaryBank = {
  version: string;
  entries: CanaryEntry[];
};

export type Canary = { id: string; prompt: string; expected: string | null };

export const CANARY_BANK_KEY = "bank";

const SUBJECTS = [
  "the sea", "a rainy day", "black holes", "making bread", "the Roman Empire", "electric cars", "a lost dog", "chess openings",
  "the stock market", "photosynthesis", "jazz", "volcanoes", "learning to swim", "the Moon landing", "honey bees", "a job interview",
  "rivers", "the printing press", "sleep", "marathon training", "coffee", "the French Revolution", "solar panels", "houseplants",
  "public speaking", "the water cycle", "a first apartment", "vaccines", "tide pools", "compound interest", "old maps", "bicycles",
  "the Silk Road", "sourdough starter", "remote work", "glaciers", "a small bakery", "tax season", "the octopus", "night trains",
  "city parks", "a broken phone", "learning Spanish", "the Great Wall", "thunderstorms", "used cars", "a school reunion", "lighthouses",
  "home insulation", "the periodic table", "a camping trip", "street food", "password managers", "the Amazon rainforest", "moving abroad",
  "wind turbines", "a wedding toast", "recycling", "the human heart", "open source software",
];

const OPEN_TEMPLATES = [
  "Write {a} sentences about {subject}.",
  "Explain {subject} to a ten year old.",
  "Give me {a} tips about {subject}.",
  "Write a short poem about {subject}.",
  "What are {a} common mistakes people make with {subject}?",
  "Summarize what most people should know about {subject} in {a} sentences.",
  "Write a short product description for a book about {subject}.",
  "I have a talk on {subject} tomorrow. Give me an opening line and {a} talking points.",
  "What questions should I ask an expert on {subject}? List {a}.",
  "Write a friendly email inviting a colleague to a workshop on {subject}.",
  "Describe {subject} in the style of a travel guide.",
  "List {a} surprising facts about {subject}.",
  "can you help me understand {subject}? keep it short",
  "Compare two ways of thinking about {subject}.",
  "Write a two paragraph story that involves {subject}.",
  "What is the history of {subject}, briefly?",
];

export const DEFAULT_BANK: CanaryBank = {
  version: "built-in-1",
  entries: OPEN_TEMPLATES.map((template, i) => ({ id: `open-${i + 1}`, kind: "open" as const, template, min: 2, max: 5 })),
};

export type CanaryKV = { get(key: string, type: "json"): Promise<unknown> };

export async function loadCanaryBank(kv: CanaryKV | undefined | null): Promise<CanaryBank> {
  if (!kv) return DEFAULT_BANK;
  let raw: CanaryBank | null;
  try {
    raw = (await kv.get(CANARY_BANK_KEY, "json")) as CanaryBank | null;
  } catch {
    return DEFAULT_BANK;
  }
  if (!raw || !Array.isArray(raw.entries) || raw.entries.length === 0) return DEFAULT_BANK;
  const entries = raw.entries.filter(isValidEntry);
  if (entries.length === 0) return DEFAULT_BANK;
  return { version: String(raw.version ?? ""), entries };
}

function isValidEntry(e: unknown): e is CanaryEntry {
  if (!e || typeof e !== "object") return false;
  const c = e as Partial<CanaryEntry>;
  return (
    typeof c.id === "string" &&
    (c.kind === "sum" || c.kind === "difference" || c.kind === "product" || c.kind === "open") &&
    typeof c.template === "string" &&
    typeof c.min === "number" &&
    typeof c.max === "number" &&
    c.max >= c.min
  );
}

function computeAnswer(kind: CanaryKind, a: number, b: number): number {
  switch (kind) {
    case "sum":
      return a + b;
    case "difference":
      return a - b;
    case "product":
      return a * b;
    case "open":
      return 0;
  }
}

function fill(template: string, a: number, b: number): string {
  return template.replaceAll("{a}", String(a)).replaceAll("{b}", String(b));
}

export function drawCanary(bank: CanaryBank, rng: () => number): Canary | null {
  if (bank.entries.length === 0) return null;
  const idx = Math.min(bank.entries.length - 1, Math.floor(rng() * bank.entries.length));
  const entry = bank.entries[idx];
  const span = Math.max(0, Math.floor(entry.max) - Math.floor(entry.min));
  const a = Math.floor(entry.min) + Math.floor(rng() * (span + 1));
  const b = Math.floor(entry.min) + Math.floor(rng() * (span + 1));
  if (entry.kind === "open") {
    const subject = SUBJECTS[Math.min(SUBJECTS.length - 1, Math.floor(rng() * SUBJECTS.length))]!;
    return { id: entry.id, prompt: fill(entry.template, a, b).replaceAll("{subject}", subject), expected: null };
  }
  const answer = computeAnswer(entry.kind, a, b);
  return { id: entry.id, prompt: fill(entry.template, a, b), expected: String(answer) };
}

export type CanaryRequest = { messages: { role: "system" | "user" | "assistant"; content: string }[]; stream?: true; temperature?: number; max_tokens: number };

const ROLES = [
  "You are a helpful assistant.",
  "You are a helpful assistant. Answer in clear, plain language.",
  "You are a friendly writing assistant.",
  "Be concise. Use short paragraphs.",
  "You are an expert teacher who explains things simply.",
  "Answer in Markdown.",
  "You are a knowledgeable assistant. If you are unsure, say so.",
];

const OPENINGS: readonly (readonly [string, string])[] = [
  ["Hi", "Hello! How can I help you today?"],
  ["hey, can you help me with something?", "Of course. What do you need?"],
  ["Are you good at writing?", "I can help with drafts, summaries and edits. What are you working on?"],
  ["I have a few questions for you.", "Go ahead. I'm happy to help."],
  ["Thanks, that was useful.", "You're welcome! Is there anything else you'd like to know?"],
];

const LENGTHS = [128, 200, 256, 300, 400, 512, 1_024];
const TEMPERATURES = [0, 0.2, 0.3, 0.5, 0.7, 0.8, 1];
const STREAMED = 0.7;
const WITH_ROLE = 0.45;
const WITH_OPENING = 0.25;
const WITH_TEMPERATURE = 0.4;
const WITHOUT_LENGTH = 0.5;

export function askLikeAPerson(canary: Canary, rng: () => number): CanaryRequest {
  const one = <T>(list: readonly T[]): T => list[Math.min(list.length - 1, Math.floor(rng() * list.length))]!;
  const role = rng() < WITH_ROLE ? one(ROLES) : null;
  const opening = rng() < WITH_OPENING ? one(OPENINGS) : null;
  const streamed = rng() < STREAMED;
  const temperature = canary.expected === null && rng() < WITH_TEMPERATURE ? one(TEMPERATURES) : null;
  return {
    messages: [
      ...(role ? [{ role: "system" as const, content: role }] : []),
      ...(opening ? [{ role: "user" as const, content: opening[0] }, { role: "assistant" as const, content: opening[1] }] : []),
      { role: "user", content: canary.prompt },
    ],
    ...(streamed ? { stream: true as const } : {}),
    ...(temperature === null ? {} : { temperature }),
    max_tokens: effectiveMaxTokens(rng() < WITHOUT_LENGTH ? undefined : one(LENGTHS)),
  };
}
