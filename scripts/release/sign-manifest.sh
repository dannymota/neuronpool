#!/usr/bin/env bash

set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SIGNER="$HERE/sign-manifest.mjs"

if [[ "${1:-}" == "--generate" ]]; then
  (cd "$HERE/.." && node --input-type=module -e '
    import { ed25519 } from "@noble/curves/ed25519.js";
    const s = ed25519.utils.randomSecretKey();
    const pub = ed25519.getPublicKey(s);
    console.log("RELEASE_SIGNING_KEY=" + Buffer.from(s).toString("base64"));
    console.log("RELEASE_PUBKEY=" + Buffer.from(pub).toString("base64"));
    console.error("Store the seed offline / in an HSM. Pin only RELEASE_PUBKEY.");
  ')
  exit 0
fi

if [[ -z "${RELEASE_SIGNING_KEY:-}" ]]; then
  echo "sign-manifest: RELEASE_SIGNING_KEY is unset." >&2
  echo "Generate offline: $0 --generate" >&2
  echo "Then: RELEASE_SIGNING_KEY=… $0 manifest.json" >&2
  exit 2
fi

exec node "$SIGNER" "$@"
