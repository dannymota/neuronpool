const MARK = "sealed:1:";
const IV_BYTES = 12;

export type SecretKeys = { EDR_KMS_KEY?: string | null; COORDINATOR_SIGNING_KEY?: string | null };

const base64 = (bytes: Uint8Array): string => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
const bytesOf = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (letter) => letter.charCodeAt(0));

async function keysFrom(env: SecretKeys): Promise<CryptoKey[]> {
  const seeds = [env.EDR_KMS_KEY, env.COORDINATOR_SIGNING_KEY].flatMap((seed) => seed?.trim() || []);
  return Promise.all(
    seeds.map(async (seed) => {
      const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(seed), "HKDF", false, ["deriveKey"]);
      return crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode("neuronpool kept secret") },
        material,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
    }),
  );
}

const boundTo = (owner: string) => new TextEncoder().encode(owner);

export async function keepSecret(secret: string, owner: string, env: SecretKeys): Promise<string> {
  const [key] = await keysFrom(env);
  if (!key) return secret;
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const hidden = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: boundTo(owner) }, key, new TextEncoder().encode(secret)));
  return `${MARK}${base64(iv)}:${base64(hidden)}`;
}

export async function readSecret(kept: string, owner: string, env: SecretKeys): Promise<string | null> {
  if (!kept.startsWith(MARK)) return kept;
  const [iv, hidden] = kept.slice(MARK.length).split(":");
  if (!iv || !hidden) return null;
  for (const key of await keysFrom(env)) {
    try {
      return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytesOf(iv), additionalData: boundTo(owner) }, key, bytesOf(hidden)));
    } catch {
      continue;
    }
  }
  return null;
}
