export const PT_DENY_ATTACH_ENV = "NEURONPOOL_PT_DENY_ATTACH";

export type AntiDebugStatus = {
  active: boolean;
  platform: string;
};

export type AntiDebugOptions = {
  platform?: string;
  env?: NodeJS.Dict<string | undefined>;
};

export function applyAntiDebugGuard(opts: AntiDebugOptions = {}): AntiDebugStatus {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  if (platform !== "darwin") {
    return { active: false, platform };
  }
  return { active: env[PT_DENY_ATTACH_ENV] === "1", platform };
}
