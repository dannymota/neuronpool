#!/usr/bin/env node
const args = process.argv.slice(2);
const cmd = args[0];
const nonce = args[1] ?? "";

if (cmd === "create-key") {
  process.stdout.write(
    JSON.stringify({
      ok: true,
      pubkey: "np-fixture-se-p256-pubkey",
      token_id: "secure-enclave",
    }) + "\n",
  );
  process.exit(0);
}

if (cmd === "attest") {
  const blob = {
    format: "neuronpool-apple-attest-v1",
    nonce,
    pubkey: "np-fixture-se-p256-pubkey",
    device_id: "fixture-udid",
    expires_at: 2_000_000_000_000,
    chain: [
      {
        subject: "NeuronPool SE Leaf",
        issuer: "Apple Enterprise Attestation CA",
        spki: "np-fixture-se-p256-pubkey",
      },
      {
        subject: "Apple Enterprise Attestation CA",
        issuer: "Apple Enterprise Attestation Root",
        spki: "np-fixture-apple-enterprise-ca",
      },
      {
        subject: "Apple Enterprise Attestation Root",
        issuer: "Apple Enterprise Attestation Root",
        spki: "np-fixture-apple-enterprise-attestation-root-v1",
      },
    ],
  };
  process.stdout.write(
    JSON.stringify({
      pubkey: blob.pubkey,
      nonce,
      device_id: blob.device_id,
      attestation: JSON.stringify(blob),
    }) + "\n",
  );
  process.exit(0);
}

process.stderr.write("usage: se-attest create-key | attest <nonce>\n");
process.exit(2);
