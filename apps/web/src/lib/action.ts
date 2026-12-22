import { useState } from "react";

import { toast } from "@/components/ui/toast";
import { accountHeader, pageAccount, SWITCHED_ACCOUNTS } from "@/lib/page-account";

export type ActionCopy = Record<string, string>;

const COPY: ActionCopy = {
  unauthorized: "Signed out. Sign in in a new tab, then try again.",
  wrong_password: "Wrong current password.",
  no_password: "This account signs in without a password.",
  sso_required: "Your organization’s sign-in has no password here.",
  account_changed: SWITCHED_ACCOUNTS,
  forbidden: "Permission denied.",
  not_found: "No longer exists. Reload the page.",
  rate_limited: "Too many tries. Retry in a minute.",
  unknown_host: "Computer not on your account.",
  unknown_pool: "Pool unavailable.",
  unknown_code: "Wrong code. Check it.",
  self_referral: "Can’t use your own code.",
  already_applied: "Code already applied.",
  already_deposited: "Codes work only before your first credits.",
  invalid_scopes: "Pick at least one permission.",
  invalid_bundle: "Paste the full exported file.",
  bad_signature: "File changed after export. Can’t import.",
  invalid_amount: "Enter an amount above $0.",
  transfer_required: "Transfer ownership before leaving.",
  invalid_max_uses: "Max people: whole number, 1 or more.",
  invalid_expiry: "Hours: 1 to 87,600.",
};

export class ActionError extends Error {
  constructor(
    message: string,
    readonly signedOut = false,
  ) {
    super(message);
  }
}

export async function send(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: { accept: "application/json", ...accountHeader(pageAccount()), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ActionError("No connection. Check your internet.");
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const code = typeof json.error === "string" ? json.error : "";
    throw new ActionError(COPY[code] ?? (typeof json.message === "string" ? json.message : "Failed. Try again."), code === "unauthorized");
  }
  return json;
}

export function useAction() {
  const [busy, setBusy] = useState(false);
  async function run(work: () => Promise<unknown>, done: () => void = () => location.reload()): Promise<void> {
    setBusy(true);
    try {
      await work();
      done();
    } catch (error) {
      const signedOut = error instanceof ActionError && error.signedOut;
      toast.error(error instanceof ActionError ? error.message : "Failed. Try again.", signedOut ? { action: { label: "Sign in", onAction: () => window.open("/login", "_blank", "noopener") } } : undefined);
      setBusy(false);
    }
  }
  return { busy, run };
}
