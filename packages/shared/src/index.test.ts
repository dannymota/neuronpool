import { describe, expect, it } from "vitest";
import {
  API_KEY_PREFIX,
  APP_NAME,
  APP_URL,
  EARNINGS_HOLDBACK_MS,
  HOST_CASHABLE_LEDGER_REASONS,
  HOST_EARN_HELD_REASON,
  HOST_EARN_RELEASE_REASON,
  HOST_FORFEIT_REASON,
  HOST_HELD_LEDGER_REASONS,
  HOST_TOKEN_PREFIX,
  PHASE0_MODEL_ID,
  PHASE0_RUNNER,
  SERVICE_ID,
  UNKNOWN_RUNNER_MESSAGE,
  isApiKey,
  isHostToken,
  isRunnerId,
  modelsMatch,
  publicOrigin,
  HOST_KEY_ROTATION_GRACE_MS,
  hostKeyRotateMessage,
} from "./index";

describe("product identity", () => {
  it("names the product NeuronPool with lowercase neuronpool token prefixes", () => {
    expect(APP_NAME).toBe("NeuronPool");
    expect(SERVICE_ID).toBe("neuronpool");
    expect(APP_URL).toBe("https://neuronpool.org");
    expect(API_KEY_PREFIX).toBe("sk-neuronpool-");
    expect(HOST_TOKEN_PREFIX).toBe("ht-neuronpool-");
    expect(isApiKey("sk-neuronpool-abc")).toBe(true);
    expect(isApiKey("sk-sharepool-abc")).toBe(true);
    expect(isApiKey("sk-other-abc")).toBe(false);
    expect(isHostToken("ht-neuronpool-abc")).toBe(true);
    expect(isHostToken("ht-sharepool-abc")).toBe(true);
    expect(isHostToken("ht-other-abc")).toBe(false);
  });

  it("prefers the request host for public origin, with localhost falling back", () => {
    expect(publicOrigin("https://preview.example.test/", APP_URL)).toBe("https://preview.example.test");
    expect(publicOrigin("https://neuronpool.org/v1/models", APP_URL)).toBe(
      "https://neuronpool.org",
    );
    expect(publicOrigin("http://localhost/", APP_URL)).toBe(APP_URL);
    expect(publicOrigin("http://127.0.0.1:8787/", "https://neuronpool.example.test")).toBe(
      "https://neuronpool.example.test",
    );
  });
});

describe("runner ids", () => {
  it("allows llamacpp and mlx", () => {
    expect(PHASE0_RUNNER).toBe("llamacpp");
    expect(isRunnerId("llamacpp")).toBe(true);
    expect(isRunnerId("mlx")).toBe(true);
    expect(isRunnerId("ollama")).toBe(false);
    expect(isRunnerId("vllm")).toBe(false);
    expect(UNKNOWN_RUNNER_MESSAGE).toMatch(/register as llamacpp/);
  });
});

describe("modelsMatch", () => {
  it("matches only the exact advertised catalog id (aliasing retired in )", () => {
    expect(modelsMatch([PHASE0_MODEL_ID], PHASE0_MODEL_ID)).toBe(true);
    expect(modelsMatch(["llama-3.2-1b-instruct", "gpt-oss-20b"], "gpt-oss-20b")).toBe(true);
  });

  it("no longer treats runner names as catalog aliases", () => {
    expect(modelsMatch(["mlx"], PHASE0_MODEL_ID)).toBe(false);
    expect(modelsMatch(["llamacpp"], PHASE0_MODEL_ID)).toBe(false);
    expect(modelsMatch([PHASE0_MODEL_ID], "mlx")).toBe(false);
    expect(modelsMatch(["mlx"], "llamacpp")).toBe(false);
  });

  it("does not match unrelated model ids", () => {
    expect(modelsMatch(["gpt-oss-20b"], "some-other-model")).toBe(false);
    expect(modelsMatch(["llama-3.1-8b-instruct"], "qwen2.5-7b-instruct")).toBe(false);
  });
});

describe("host key rotation message", () => {
  it("is a 24 h grace and a domain-separated handover message", () => {
    expect(HOST_KEY_ROTATION_GRACE_MS).toBe(24 * 60 * 60 * 1000);
    expect(new TextDecoder().decode(hostKeyRotateMessage("host_1", "sign", "seal"))).toBe(
      "neuronpool-host-key-rotate\nhost_1\nsign\nseal",
    );
  });
});
