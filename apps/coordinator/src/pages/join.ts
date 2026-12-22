import Join, { type JoinProps } from "@/pages/join";
import { roleCopy } from "./html";
import { appPage } from "./view";
import { timeCopy } from "../time-zone";

export type JoinPageState =
  | { kind: "invalid"; reason?: string }
  | { kind: "already"; poolName: string; poolId: string; role: string }
  | { kind: "guest"; poolName: string; code: string }
  | { kind: "ready"; poolName: string; code: string; role: string; uses: number; maxUses: number | null; expiresAt: number | null };

const FRESH = "Ask the sender for a new one.";

const INVALID: Record<string, { title: string; text: string }> = {
  invalid_code: { title: "Link Not Recognized", text: `Check for missing characters. ${FRESH}` },
  invite_revoked: { title: "Link Turned Off", text: FRESH },
  invite_expired: { title: "Link Expired", text: FRESH },
  invite_used_up: { title: "Link Used Up", text: FRESH },
  not_in_organization: { title: "Organization Pool", text: "Ask an admin to add you to the organization, then reopen this link." },
  invite_before_leaving: { title: "New Link Needed", text: "Created before you left the pool. Ask the owner for another." },
};

function usesCopy(uses: number, maxUses: number | null): string {
  if (maxUses === null) return uses === 1 ? "Once so far" : `${uses} times so far`;
  return `${uses} of ${maxUses} times`;
}

export function joinPageHtml(state: JoinPageState, user: { email: string } | null): string {
  const viewer = user ? { email: user.email } : null;
  let view: JoinProps["state"];
  let title: string;
  if (state.kind === "invalid") {
    const copy = INVALID[state.reason ?? ""] ?? { title: "Link Not Working", text: FRESH };
    view = { kind: "invalid", ...copy, reason: state.reason };
    title = copy.title;
  } else if (state.kind === "already") {
    view = { kind: "already", poolId: state.poolId, poolName: state.poolName };
    title = state.poolName;
  } else if (state.kind === "guest") {
    view = { kind: "guest", poolName: state.poolName, next: encodeURIComponent(`/join/${state.code}`) };
    title = `Join ${state.poolName}`;
  } else {
    view = {
      kind: "open",
      code: state.code,
      poolName: state.poolName,
      role: roleCopy(state.role),
      uses: usesCopy(state.uses, state.maxUses),
      expires: state.expiresAt == null ? "Never" : timeCopy(state.expiresAt),
    };
    title = `Join ${state.poolName}`;
  }
  return appPage("join", Join, { user: viewer, state: view }, title);
}
