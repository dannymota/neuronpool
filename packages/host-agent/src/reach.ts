import { APP_URL } from "@neuronpool/shared";

let serverInUse: string | null = null;

export function usingServer(address: string): void {
  serverInUse = address;
}

const NETWORK = /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|fetch failed|unable to connect|timed? ?out/i;
const WRONG_DATE = /CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|certificate (?:has expired|is not yet valid)/i;
const OWN_CERTIFICATE = /SELF_SIGNED_CERT|UNABLE_TO_GET_ISSUER_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNKNOWN_CERTIFICATE|self[- ]signed certificate|unable to (?:get (?:local )?issuer|verify the first) certificate|unknown certificate/i;

function wordsOf(error: unknown): string {
  const words: string[] = [];
  let at: unknown = error;
  for (let depth = 0; depth < 5 && at; depth += 1) {
    const { name, message, code, cause } = at as { name?: string; message?: string; code?: string; cause?: unknown };
    words.push(...[name, code, message].filter((word): word is string => typeof word === "string"));
    at = cause;
  }
  return words.length > 0 ? words.join(" ") : String(error);
}

export function looksLikeNetworkError(error: unknown): boolean {
  if (error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError")) return true;
  const words = wordsOf(error);
  return NETWORK.test(words) || WRONG_DATE.test(words) || OWN_CERTIFICATE.test(words);
}

function proxyOf(env: NodeJS.ProcessEnv): string | null {
  const name = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"].find((one) => env[one]);
  return name ? name : null;
}

export function unreachableCopy(error?: unknown, address: string = serverInUse ?? process.env.NEURONPOOL_API_URL ?? APP_URL, env: NodeJS.ProcessEnv = process.env, now = new Date()): string {
  let host = address;
  try {
    host = new URL(address).host;
  } catch {}
  const words = error === undefined ? "" : wordsOf(error);
  const start = `We couldn't reach NeuronPool at ${host}.`;
  if (WRONG_DATE.test(words)) return `${start} Its security certificate doesn't match the date on this computer, ${now.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}. Correct the date and try again.`;
  if (OWN_CERTIFICATE.test(words)) return `${start} This network replaces security certificates. Set NODE_EXTRA_CA_CERTS to your company's certificate file and try again.`;
  const proxy = proxyOf(env);
  return proxy ? `${start} Check the internet connection and the proxy set in ${proxy}, then try again.` : `${start} Check your internet connection and try again.`;
}
