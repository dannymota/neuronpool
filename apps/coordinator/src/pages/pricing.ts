import { questionsData } from "@/document";
import Pricing, { pricingQuestions, type PlanFacts, type PricingProps } from "@/pages/pricing";
import { CASHOUT_MIN_MICROUSD, percentCopy, readPayoutFeeBps } from "@neuronpool/shared";
import { resolveStripeMode, stripeSecretConfigured } from "../billing/stripe";
import { hasModality, priceForModel, type CatalogModel } from "../catalog";
import { isAirGapped } from "../env";
import { FREE_LIMITS, poolLimitsOff, type PoolQuotaLimits } from "../pools/pool-quota";
import type { Account, Bindings } from "../types";
import { usdCopy } from "./html";
import { modelCopy, sitePage } from "./view";
import { dayCopy } from "../time-zone";

const WORDS_PER_TOKEN = 0.75;
const TYPICAL = { question: 130, answer: 400, count: 1_000 };
const LOGOS: Record<string, { logo: string; mono?: boolean }> = {
  llama: { logo: "meta" },
  qwen: { logo: "qwen" },
  gemma: { logo: "gemma" },
  "gpt-oss": { logo: "openai", mono: true },
};

export const typicalPrice = (model: CatalogModel): number => priceForModel(model, TYPICAL.question, TYPICAL.answer) * TYPICAL.count;

export function wordNumber(tokens: number): string {
  const words = Math.round(tokens * WORDS_PER_TOKEN);
  return words >= 1_000_000 ? `${(words / 1_000_000).toLocaleString("en-US", { maximumFractionDigits: 1 })} million` : words.toLocaleString("en-US");
}

function facts(limits: PoolQuotaLimits): PlanFacts {
  return { words: `${wordNumber(limits.dailyTokenQuota)} words`, atOnce: `${limits.maxConcurrency} or more` };
}

export function pricingHtml(opts: { env: Bindings; origin: string; account: Account | null; models: CatalogModel[]; now: number }): string {
  const { env, account } = opts;
  const creditsSold = !isAirGapped(env) && stripeSecretConfigured(resolveStripeMode(env.STRIPE_MODE, env.STRIPE_SECRET_KEY), env.STRIPE_SECRET_KEY);
  const chat = opts.models.filter((model) => hasModality(model, "text") && LOGOS[model.family]);
  const props: PricingProps = {
    user: account ? { email: account.email } : null,
    free: poolLimitsOff(env) ? { words: "None", atOnce: "No limit" } : facts(FREE_LIMITS),
    credits: creditsSold && chat.length > 0
      ? {
          price: usdCopy(Math.max(...chat.map(typicalPrice))),
          models: chat.map((model) => ({ name: modelCopy(model.id), logo: LOGOS[model.family]!.logo, mono: LOGOS[model.family]!.mono ?? false })),
        }
      : null,
    fees: creditsSold && readPayoutFeeBps(env) > 0 ? { payout: percentCopy(readPayoutFeeBps(env)), min: usdCopy(CASHOUT_MIN_MICROUSD).replace(/\.00$/, "") } : null,
  };
  const questions = pricingQuestions(props);
  return sitePage("pricing", Pricing, props, {
    title: "Pricing",
    description: "NeuronPool pools are free. See the daily limits, the price of network compute and the payout fee.",
    path: "/pricing",
    origin: opts.origin,
    structured: questions.length > 0 ? [questionsData(questions)] : [],
  });
}
