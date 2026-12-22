import Device, { type DeviceProps } from "@/pages/device";
import { formatUserCode } from "../accounts/device";
import { appPage } from "./view";

type Outcome = Extract<DeviceProps["state"], { title: string }>["kind"];

const OUTCOMES: Record<Outcome, string> = { waiting: "Finishing Sign-In", stopped: "Sign-In Stopped", added: "Computer Added", denied: "Computer Refused" };

export type DevicePageState =
  | { kind: "form"; userCode?: string; error?: string }
  | { kind: "ready"; userCode: string; name: string | null; expiresAt: number; pools: { id: string; name: string }[] }
  | { kind: Outcome; userCode: string }
  | { kind: "invalid"; error: string };

const COPY: Record<string, string> = {
  missing_code: "Enter the code from the other computer.",
  unknown_code: "Code not recognized. Check it.",
  expired: "Code expired. Run “neuronpool login” for a new one.",
  used: "Code already used. Run “neuronpool login” for a new one.",
  not_pending: "Code can’t be approved. Run “neuronpool login” for a new one.",
};

const FALLBACK = "Code invalid.";

export function devicePageHtml(state: DevicePageState, user: { email: string }, now: number): string {
  let view: DeviceProps["state"];
  let title: string;
  switch (state.kind) {
    case "ready":
      view = { kind: "ready", name: state.name, code: state.userCode, display: formatUserCode(state.userCode), minutes: Math.max(1, Math.round((state.expiresAt - now) / 60_000)), pools: state.pools };
      title = "Confirm Computer";
      break;
    case "waiting":
    case "stopped":
    case "added":
    case "denied":
      title = OUTCOMES[state.kind];
      view = { kind: state.kind, title, display: formatUserCode(state.userCode) };
      break;
    case "invalid":
      view = { kind: "invalid", error: COPY[state.error] ?? FALLBACK };
      title = "Invalid Code";
      break;
    default:
      view = { kind: "form", code: state.userCode ?? "", error: state.error ? (COPY[state.error] ?? FALLBACK) : undefined };
      title = "Add Computer";
  }
  return appPage("device", Device, { user: { email: user.email }, state: view }, title);
}
