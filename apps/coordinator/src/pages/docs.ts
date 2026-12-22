import { APP_URL } from "@neuronpool/shared";

import Docs from "@/pages/docs";
import { GUIDE_PATHS } from "./guides";
import { sitePage } from "./view";

export const VERIFIABLE_INFERENCE_DOC_URL = GUIDE_PATHS.verifiableInference;

export function docsHtml(appUrl: string = APP_URL, user: { email: string } | null = null): string {
  const origin = appUrl.replace(/\/$/, "");
  return sitePage("docs", Docs, { user, origin }, {
    title: "API",
    description: "Point any app or script built for the OpenAI or Anthropic API at your pool. Change the base URL and the key.",
    path: "/docs",
    origin,
  });
}
