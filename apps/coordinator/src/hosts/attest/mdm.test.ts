import { describe, expect, it } from "vitest";
import { crossCheckMdm, WebhookMdmProvider } from "./mdm";

describe("MDM SecurityInfo cross-check", () => {
  it("agrees when SIP / Secure Boot / FileVault match", () => {
    const mdm = { device_id: "d1", sip: true, secure_boot: true, filevault: true };
    expect(crossCheckMdm({ sip: true, secure_boot: true, filevault: true }, mdm)).toEqual({
      ok: true,
      reason: "ok",
    });
  });

  it("demotes on SIP disagreement", () => {
    const mdm = { device_id: "d1", sip: true, secure_boot: true, filevault: true };
    expect(crossCheckMdm({ sip: false, secure_boot: true, filevault: true }, mdm)).toEqual({
      ok: false,
      reason: "sip_mismatch",
    });
  });

  it("treats null as unknown (not a mismatch)", () => {
    const mdm = { device_id: "d1", sip: true, secure_boot: null, filevault: true };
    expect(crossCheckMdm({ sip: true, secure_boot: null, filevault: true }, mdm).ok).toBe(true);
  });

  it("stores webhook pushes for later lookup", async () => {
    const provider = new WebhookMdmProvider();
    const info = { device_id: "udid-1", sip: true, secure_boot: true, filevault: false };
    provider.ingest(info);
    expect(await provider.securityInfo("udid-1")).toEqual(info);
    expect(await provider.securityInfo("missing")).toBeNull();
  });
});
