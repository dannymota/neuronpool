export const TPM_VENDOR_ROOTS: Record<string, { subject: string; spki: string }> = {
  infineon: { subject: "Infineon OPTIGA TPM EK Root", spki: "np-fixture-tpm-infineon-root-v1" },
  stm: { subject: "STMicroelectronics TPM EK Root", spki: "np-fixture-tpm-stm-root-v1" },
  nuvoton: { subject: "Nuvoton TPM EK Root", spki: "np-fixture-tpm-nuvoton-root-v1" },
  "amd-ftpm": { subject: "AMD fTPM EK Root", spki: "np-fixture-tpm-amd-ftpm-root-v1" },
  "intel-ptt": { subject: "Intel PTT EK Root", spki: "np-fixture-tpm-intel-ptt-root-v1" },
};

export const PCR7_SECURE_BOOT_ON = "a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00";

export const PCR7_SECURE_BOOT_OFF = "0000000000000000000000000000000000000000000000000000000000000000";

export const TPM_FIXTURE_VENDORS = ["infineon", "stm", "nuvoton", "amd-ftpm", "intel-ptt"] as const;
export type TpmVendor = (typeof TPM_FIXTURE_VENDORS)[number];

export function isTpmVendor(value: string): value is TpmVendor {
  return value in TPM_VENDOR_ROOTS;
}
