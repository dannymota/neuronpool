import type { Mutation } from "./types";
import { clampToContract } from "./mutate";

export async function minimise<T>(value: T, stillFails: (candidate: T) => Promise<boolean>): Promise<T> {
  let current = value;
  let changed = true;
  while (changed) {
    changed = false;
    const candidates = shrink(current);
    for (const candidate of candidates) {
      if (await stillFails(candidate)) {
        current = candidate;
        changed = true;
        break;
      }
    }
  }
  return current;
}

export async function minimiseMutation(
  mutation: Mutation,
  stillFails: (candidate: Mutation) => Promise<boolean>,
): Promise<Mutation> {
  const minimised = await minimise(mutation, async (candidate) => {
    const clamped = clampToContract(candidate);
    if (!clamped) return false;
    return stillFails(clamped);
  });
  return clampToContract(minimised) ?? mutation;
}

function shrink<T>(value: T): T[] {
  if (value === null || value === undefined) return [];
  if (typeof value === "string") {
    if (value.length <= 1) return [];
    const mid = Math.ceil(value.length / 2);
    return [value.slice(0, mid), value.slice(0, value.length - 1)] as T[];
  }
  if (typeof value === "number") {
    if (value === 0) return [];
    const next = Math.trunc(value / 2);
    return next === value ? [] : ([next] as T[]);
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    if (value.length === 0) return [];
    for (let i = 0; i < value.length; i++) {
      out.push(value.filter((_, j) => j !== i));
    }
    if (value.length > 1) out.push(value.slice(0, Math.ceil(value.length / 2)));
    return out as T[];
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec);
    const out: Record<string, unknown>[] = [];
    for (const key of keys) {
      const clone = { ...rec };
      delete clone[key];
      out.push(clone);
    }
    for (const key of keys) {
      for (const shrunk of shrink(rec[key])) {
        out.push({ ...rec, [key]: shrunk });
      }
    }
    return out as T[];
  }
  return [];
}
