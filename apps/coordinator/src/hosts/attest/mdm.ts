import type { ChallengePosture } from "../../types";

export type MdmSecurityInfo = {
  device_id: string;
  sip: boolean | null;
  secure_boot: boolean | null;
  filevault: boolean | null;
};

export type MdmCrossCheckReason = "ok" | "sip_mismatch" | "secure_boot_mismatch" | "filevault_mismatch" | "no_mdm";

export type MdmCrossCheckResult = {
  ok: boolean;
  reason: MdmCrossCheckReason;
};

export interface MdmProvider {
  securityInfo(deviceId: string): Promise<MdmSecurityInfo | null>;
}

export class WebhookMdmProvider implements MdmProvider {
  private readonly byDevice = new Map<string, MdmSecurityInfo>();

  ingest(info: MdmSecurityInfo): void {
    this.byDevice.set(info.device_id, info);
  }

  async securityInfo(deviceId: string): Promise<MdmSecurityInfo | null> {
    return this.byDevice.get(deviceId) ?? null;
  }
}

function bitMismatch(reported: boolean | null | undefined, mdm: boolean | null): boolean {
  if (reported == null || mdm == null) return false;
  return reported !== mdm;
}

export function crossCheckMdm(
  reported: Partial<Pick<ChallengePosture, "sip" | "secure_boot">> & { filevault?: boolean | null },
  mdm: MdmSecurityInfo | null,
): MdmCrossCheckResult {
  if (!mdm) return { ok: false, reason: "no_mdm" };
  if (bitMismatch(reported.sip, mdm.sip)) return { ok: false, reason: "sip_mismatch" };
  if (bitMismatch(reported.secure_boot, mdm.secure_boot)) return { ok: false, reason: "secure_boot_mismatch" };
  if (bitMismatch(reported.filevault, mdm.filevault)) return { ok: false, reason: "filevault_mismatch" };
  return { ok: true, reason: "ok" };
}
