import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { configDir, configPath, loadConfig, modelsDir, saveConfig } from "./config";

const ENV_KEYS = ["NEURONPOOL_CONFIG", "APPDATA", "LOCALAPPDATA", "NEURONPOOL_MODELS_DIR"] as const;

function withEnv(overrides: Record<string, string | undefined>, fn: () => void) {
  const prev: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) prev[key] = process.env[key];
  try {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fn();
  } finally {
    for (const key of ENV_KEYS) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  }
}

describe("configPath / configDir", () => {
  afterEach(() => {
    if ((process as unknown as { __platformStubbed?: boolean }).__platformStubbed) {
      delete (process as unknown as { __platformStubbed?: boolean }).__platformStubbed;
    }
  });

  it("resolves under %LOCALAPPDATA%\\neuronpool\\data on win32", () => {
    withEnv({ NEURONPOOL_CONFIG: undefined, LOCALAPPDATA: "C:\\Users\\danny\\AppData\\Local" }, () => {
      expect(configDir("win32")).toBe(path.join("C:\\Users\\danny\\AppData\\Local", "neuronpool", "data"));
      expect(configPath("win32")).toBe(
        path.join("C:\\Users\\danny\\AppData\\Local", "neuronpool", "data", "config.json"),
      );
    });
  });

  it("resolves under ~/.neuronpool on linux/darwin", () => {
    withEnv({ NEURONPOOL_CONFIG: undefined }, () => {
      expect(configPath("linux").endsWith(path.join(".neuronpool", "config.json"))).toBe(true);
      expect(configPath("darwin").endsWith(path.join(".neuronpool", "config.json"))).toBe(true);
    });
  });

  it("honours NEURONPOOL_CONFIG override on every platform", () => {
    withEnv({ NEURONPOOL_CONFIG: "/tmp/custom/config.json" }, () => {
      expect(configPath("win32")).toBe("/tmp/custom/config.json");
      expect(configPath("linux")).toBe("/tmp/custom/config.json");
    });
  });

  it("honours a mocked process.platform=win32 for the default arg", () => {
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    withEnv({ NEURONPOOL_CONFIG: undefined, LOCALAPPDATA: "D:\\AppData" }, () => {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      try {
        expect(configPath()).toBe(path.join("D:\\AppData", "neuronpool", "data", "config.json"));
      } finally {
        if (original) Object.defineProperty(process, "platform", original);
      }
    });
  });
});

describe("config poolId", () => {
  const POOL_ENV = [
    "NEURONPOOL_CONFIG",
    "NEURONPOOL_POOL_ID",
    "NEURONPOOL_API_URL",
    "NEURONPOOL_HOST_TOKEN",
    "NEURONPOOL_HOST_ID",
    "NEURONPOOL_PIN",
    "NEURONPOOL_MODELS",
    "NEURONPOOL_MODELS_DIR",
    "NEURONPOOL_TELEMETRY",
  ] as const;

  function withPoolEnv(overrides: Record<string, string | undefined>, fn: () => void) {
    const prev: Record<string, string | undefined> = {};
    for (const key of POOL_ENV) prev[key] = process.env[key];
    try {
      for (const key of POOL_ENV) delete process.env[key];
      for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fn();
    } finally {
      for (const key of POOL_ENV) {
        if (prev[key] === undefined) delete process.env[key];
        else process.env[key] = prev[key];
      }
    }
  }

  it("round-trips poolId through saveConfig/loadConfig", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-cfg-"));
    const file = path.join(dir, "config.json");
    try {
      withPoolEnv({ NEURONPOOL_CONFIG: file }, () => {
        saveConfig({ apiUrl: "https://api.example", hostToken: "ht-neuronpool-x", poolId: "pool_1" });
        expect(loadConfig().poolId).toBe("pool_1");
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lets NEURONPOOL_POOL_ID override the saved poolId", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-cfg-"));
    const file = path.join(dir, "config.json");
    try {
      withPoolEnv({ NEURONPOOL_CONFIG: file, NEURONPOOL_POOL_ID: "pool_env" }, () => {
        saveConfig({ apiUrl: "https://api.example", poolId: "pool_saved" });
        expect(loadConfig().poolId).toBe("pool_env");
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("round-trips autoUpdate + pinnedVersion through save/load", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-cfg-"));
    const file = path.join(dir, "config.json");
    try {
      withPoolEnv({ NEURONPOOL_CONFIG: file }, () => {
        saveConfig({ apiUrl: "https://api.example", autoUpdate: false, pinnedVersion: "0.2.0" });
        const cfg = loadConfig();
        expect(cfg.autoUpdate).toBe(false);
        expect(cfg.pinnedVersion).toBe("0.2.0");
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts hand-edited snake_case auto_update / pinned_version keys", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-cfg-"));
    const file = path.join(dir, "config.json");
    try {
      withPoolEnv({ NEURONPOOL_CONFIG: file }, () => {
        fs.writeFileSync(
          file,
          JSON.stringify({ apiUrl: "https://api.example", auto_update: false, pinned_version: "0.3.0" }),
        );
        const cfg = loadConfig();
        expect(cfg.autoUpdate).toBe(false);
        expect(cfg.pinnedVersion).toBe("0.3.0");
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defaults autoUpdate to undefined (treated as enabled) when unset", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-cfg-"));
    const file = path.join(dir, "config.json");
    try {
      withPoolEnv({ NEURONPOOL_CONFIG: file }, () => {
        saveConfig({ apiUrl: "https://api.example" });
        expect(loadConfig().autoUpdate).toBeUndefined();
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("round-trips pin through saveConfig/loadConfig", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-cfg-"));
    const file = path.join(dir, "config.json");
    try {
      withPoolEnv({ NEURONPOOL_CONFIG: file }, () => {
        saveConfig({ apiUrl: "https://api.example", pin: ["llama-3.2-1b-instruct", "qwen2.5-7b-instruct"] });
        expect(loadConfig().pin).toEqual(["llama-3.2-1b-instruct", "qwen2.5-7b-instruct"]);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("round-trips schedule.windows through saveConfig/loadConfig", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-cfg-"));
    const file = path.join(dir, "config.json");
    try {
      withPoolEnv({ NEURONPOOL_CONFIG: file }, () => {
        saveConfig({
          apiUrl: "https://api.example",
          schedule: { windows: ["mon-fri 22:00-08:00", "sat,sun 00:00-24:00"] },
        });
        expect(loadConfig().schedule).toEqual({
          windows: ["mon-fri 22:00-08:00", "sat,sun 00:00-24:00"],
        });
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads an empty schedule.windows list as no restriction", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-cfg-"));
    const file = path.join(dir, "config.json");
    try {
      withPoolEnv({ NEURONPOOL_CONFIG: file }, () => {
        fs.writeFileSync(file, JSON.stringify({ apiUrl: "https://api.example", schedule: { windows: [] } }));
        expect(loadConfig().schedule).toEqual({ windows: [] });
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("round-trips idle.pause_after_minutes and flags through save/load", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-cfg-"));
    const file = path.join(dir, "config.json");
    try {
      withPoolEnv({ NEURONPOOL_CONFIG: file }, () => {
        saveConfig({
          apiUrl: "https://api.example",
          idle: { pause_after_minutes: 5, assume_idle_when_unknown: true, stop_runner: true },
        });
        expect(loadConfig().idle).toEqual({
          pause_after_minutes: 5,
          assume_idle_when_unknown: true,
          stop_runner: true,
        });
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lets NEURONPOOL_PIN override the saved pin list", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-cfg-"));
    const file = path.join(dir, "config.json");
    try {
      withPoolEnv({ NEURONPOOL_CONFIG: file, NEURONPOOL_PIN: "gpt-oss-20b, llama-3.2-1b-instruct" }, () => {
        saveConfig({ apiUrl: "https://api.example", pin: ["saved"] });
        expect(loadConfig().pin).toEqual(["gpt-oss-20b", "llama-3.2-1b-instruct"]);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("round-trips advertised models through saveConfig/loadConfig", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-cfg-"));
    const file = path.join(dir, "config.json");
    try {
      withPoolEnv({ NEURONPOOL_CONFIG: file }, () => {
        saveConfig({ apiUrl: "https://api.example", models: ["llama-3.2-1b-instruct", "qwen2.5-7b-instruct"] });
        expect(loadConfig().models).toEqual(["llama-3.2-1b-instruct", "qwen2.5-7b-instruct"]);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lets NEURONPOOL_MODELS override the saved models list", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-cfg-"));
    const file = path.join(dir, "config.json");
    try {
      withPoolEnv({ NEURONPOOL_CONFIG: file, NEURONPOOL_MODELS: "gpt-oss-20b, llama-3.2-1b-instruct" }, () => {
        saveConfig({ apiUrl: "https://api.example", models: ["saved"] });
        expect(loadConfig().models).toEqual(["gpt-oss-20b", "llama-3.2-1b-instruct"]);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defaults telemetry to unset (treated as off)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-cfg-"));
    const file = path.join(dir, "config.json");
    try {
      withPoolEnv({ NEURONPOOL_CONFIG: file }, () => {
        saveConfig({ apiUrl: "https://api.example" });
        expect(loadConfig().telemetry).toBeUndefined();
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("round-trips telemetry through saveConfig/loadConfig", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-cfg-"));
    const file = path.join(dir, "config.json");
    try {
      withPoolEnv({ NEURONPOOL_CONFIG: file }, () => {
        saveConfig({ apiUrl: "https://api.example", telemetry: true });
        expect(loadConfig().telemetry).toBe(true);
        saveConfig({ apiUrl: "https://api.example", telemetry: false });
        expect(loadConfig().telemetry).toBe(false);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lets NEURONPOOL_TELEMETRY override the saved flag", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-cfg-"));
    const file = path.join(dir, "config.json");
    try {
      withPoolEnv({ NEURONPOOL_CONFIG: file, NEURONPOOL_TELEMETRY: "off" }, () => {
        saveConfig({ apiUrl: "https://api.example", telemetry: true });
        expect(loadConfig().telemetry).toBe(false);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts hand-edited telemetry_enabled", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-cfg-"));
    const file = path.join(dir, "config.json");
    try {
      withPoolEnv({ NEURONPOOL_CONFIG: file }, () => {
        fs.writeFileSync(file, JSON.stringify({ apiUrl: "https://api.example", telemetry_enabled: true }));
        expect(loadConfig().telemetry).toBe(true);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("round-trips autostart through save/load", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-cfg-"));
    const file = path.join(dir, "config.json");
    try {
      withPoolEnv({ NEURONPOOL_CONFIG: file }, () => {
        saveConfig({ apiUrl: "https://api.example", autostart: true });
        expect(loadConfig().autostart).toBe(true);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves modelsDir under ~/.neuronpool/models and honours NEURONPOOL_MODELS_DIR", () => {
    withEnv({ NEURONPOOL_MODELS_DIR: undefined }, () => {
      expect(modelsDir("linux").endsWith(path.join(".neuronpool", "models"))).toBe(true);
    });
    withEnv({ NEURONPOOL_MODELS_DIR: "/tmp/np-weights" }, () => {
      expect(modelsDir("linux")).toBe("/tmp/np-weights");
      expect(modelsDir("win32")).toBe("/tmp/np-weights");
    });
  });
});
