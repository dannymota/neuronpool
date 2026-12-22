import { readableName } from "../models/names";
import { TRAINED } from "../training/private";
import { APP_URL, publicOrigin } from "@neuronpool/shared";
import type { ComponentType } from "react";

import type { Flash } from "@/components/app";
import { renderPage } from "@/document";
import MessagePage, { type MessageProps } from "@/pages/message";
import { onOurSite } from "../site-address";
import { dayCopy } from "../time-zone";
import type { Host } from "../types";
import { FLASH_OK } from "./flash";
import { flashCopy } from "./html";

export function flashView(code: string | null | undefined, copy: (code: string) => string = flashCopy): Flash {
  return code ? { text: copy(code), ok: FLASH_OK.has(code) } : null;
}

export function appPage<P extends object>(name: string, Page: ComponentType<P>, props: P, title: string): string {
  return renderPage(name, Page, props, { title, hosted: onOurSite() });
}

export type SiteMeta = { title: string; description: string; path: string; origin: string; structured?: object[] };

export function sitePage<P extends object>(name: string, Page: ComponentType<P>, props: P, meta: SiteMeta): string {
  return renderPage(name, Page, props, { ...meta, index: true });
}

function isLocalAddress(address: string): boolean {
  try {
    const { hostname } = new URL(address);
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
  } catch {
    return true;
  }
}

export function secureSignInAddress(request: Request, appUrl?: string): string | null {
  const set = appUrl?.trim();
  if (!set?.startsWith("https://")) return null;
  const url = new URL(request.url);
  if (url.pathname !== "/login" && url.pathname !== "/signup") return null;
  if (url.protocol !== "http:" || isLocalAddress(request.url)) return null;
  if ((request.headers.get("X-Forwarded-Proto") ?? "").split(",")[0]!.trim().toLowerCase() === "https") return null;
  return `${new URL(set).origin}${url.pathname}`;
}

export function movedAddress(request: Request, appUrl?: string): string | null {
  if (request.method !== "GET" || !(request.headers.get("Accept") ?? "").includes("text/html")) return null;
  const set = appUrl?.trim();
  if (!set || isLocalAddress(set)) return null;
  const home = new URL(set);
  const url = new URL(request.url);
  if (url.hostname === home.hostname) return null;
  if (!url.hostname.endsWith(".workers.dev") && url.hostname !== `www.${home.hostname}`) return null;
  return `${home.origin}${url.pathname}${url.search}`;
}

export function siteOrigin(requestUrl: string, appUrl: string | undefined): string {
  const set = appUrl?.trim();
  if (set && !isLocalAddress(set)) return set.replace(/\/$/, "");
  return publicOrigin(requestUrl, set || APP_URL).replace(/\/$/, "");
}

export const originOf = (c: { req: { url: string }; env: { APP_URL?: string } }): string => siteOrigin(c.req.url, c.env.APP_URL);

const MODEL_NAMES: Record<string, string> = {
  "neuronpool-tiny-chat": "Starter model",
  "llama-3.2-1b-instruct": "Llama 3.2 1B",
  "llama-3.1-8b-instruct": "Llama 3.1 8B",
  "qwen2.5-7b-instruct": "Qwen2.5 7B",
  "qwen3-30b-a3b": "Qwen3 30B",
  "gemma-3-12b-it": "Gemma 3 12B",
  "gpt-oss-20b": "gpt-oss 20B",
  "nomic-embed-text": "Nomic Embed",
  "flux-schnell": "FLUX.1 schnell",
  "whisper-small": "Whisper small",
};

export function modelCopy(id: string): string {
  const file = id.slice(id.lastIndexOf("/") + 1);
  if (id.startsWith(TRAINED)) return file.replace(/-+/g, " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
  const plain = file.toLowerCase().replace(/-(\d+bit|q\d\w*|gguf)$/, "");
  return MODEL_NAMES[id] ?? MODEL_NAMES[plain] ?? (/[-_]/.test(file) ? readableName(file) : file);
}

export function modelNames(ids: string[]): string[] {
  return [...new Set(ids.map(modelCopy))];
}

export function shareCopy(rate: number | null): string {
  return rate == null ? "" : `${(rate * 100).toFixed(1)}%`;
}

export function waitCopy(ms: number | null): string {
  if (ms == null) return "";
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

export function notFoundPage(user: { email: string } | null): string {
  return messagePage({
    title: "Page Not Found",
    text: "Old or mistyped link.",
    href: user ? "/dashboard" : "/",
    label: user ? "Home" : "Home",
    user,
  });
}

export function opsAccessPage(error: string): string {
  return messagePage({
    title: "Operators Only",
    text: error === "ops_unconfigured" ? "Set OPS_KEY on this server to open this page." : "Send the ops key as a bearer token to open this page.",
    href: "/",
    label: "Home",
  });
}

export function messagePage(opts: { title: string; text: string; href: string; label: string; user?: { email: string } | null; form?: MessageProps["form"] }): string {
  return renderPage(
    "message",
    MessagePage,
    { title: opts.title, text: opts.text, action: { href: opts.href, label: opts.label }, form: opts.form ?? null, user: opts.user ? { email: opts.user.email } : null },
    { title: opts.title, hosted: onOurSite() },
  );
}

type Hardware = { arch?: string; ram_gb?: number; gpus?: Array<{ model?: string; vram_gb?: number }> };

const OS_COPY: Record<string, string> = { macos: "Mac", windows: "Windows PC", linux: "Linux computer" };

export function hostAbout(host: Host): string {
  let hardware: Hardware = {};
  try {
    hardware = (JSON.parse(host.hardware_json ?? "{}") as Hardware | null) ?? {};
  } catch {
    hardware = {};
  }
  const cards = (Array.isArray(hardware.gpus) ? hardware.gpus : []).filter((gpu) => gpu?.model);
  const kinds = new Map<string, number>();
  for (const card of cards) kinds.set(String(card.model), (kinds.get(String(card.model)) ?? 0) + 1);
  const named = [...kinds].map(([model, count]) => (count > 1 ? `${count} x ${model}` : model));
  const memory = cards.reduce((sum, card) => sum + (Number(card.vram_gb) || 0), 0) || Number(hardware.ram_gb) || 0;
  return [OS_COPY[host.os] ?? host.os, ...named, memory > 0 ? `${Math.round(memory * 10) / 10} GB` : null].filter(Boolean).join(", ");
}

export function hostModels(host: Host): string[] {
  try {
    const parsed = JSON.parse(host.models_json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((model): model is string => typeof model === "string" && model.length > 0) : [];
  } catch {
    return [];
  }
}

export function seenCopy(at: number | null | undefined, now: number): string {
  if (at == null) return "Never connected";
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 5) return "Seen just now";
  if (minutes < 60) return `Seen ${minutes} minutes ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Seen ${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  return `Last seen ${dayCopy(at)}`;
}

export function countCopy(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}
