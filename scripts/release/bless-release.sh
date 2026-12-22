#!/usr/bin/env bash
set -euo pipefail

VERSION=""
DIR="dist/release"
COORDINATOR=""
REKOR_URL="${REKOR_URL:-https://rekor.sigstore.dev}"
REVOKE=()

while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="$2"; shift 2 ;;
    --dir) DIR="$2"; shift 2 ;;
    --coordinator) COORDINATOR="$2"; shift 2 ;;
    --revoke) REVOKE+=("$2"); shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$VERSION" ]; then echo "--version is required" >&2; exit 2; fi
if [ ! -d "$DIR" ]; then
  if [ "${#REVOKE[@]}" -gt 0 ]; then mkdir -p "$DIR"; else echo "release dir not found: $DIR" >&2; exit 2; fi
fi

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}';
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

platform_of() {
  local name="$1"
  name="${name#neuronpool-}"
  name="${name%.exe}"
  printf '%s' "$name"
}

rekor_uuid_for() {
  local asset="$1" sha256="$2" uuid=""
  if command -v rekor-cli >/dev/null 2>&1; then
    uuid="$(rekor-cli search --rekor_server "$REKOR_URL" --sha "sha256:$sha256" 2>/dev/null \
      | grep -oiE '[0-9a-f]{64,80}' | tail -n1 || true)"
    if [ -z "$uuid" ]; then
      uuid="$(rekor-cli search --rekor_server "$REKOR_URL" --sha "$sha256" 2>/dev/null \
        | grep -oiE '[0-9a-f]{64,80}' | tail -n1 || true)"
    fi
  fi
  if [ -z "$uuid" ] && command -v cosign >/dev/null 2>&1 && [ -f "$asset.pem" ] && [ -f "$asset.sig" ]; then
    uuid="$(cosign verify-blob \
      --certificate "$asset.pem" \
      --signature "$asset.sig" \
      --certificate-identity-regexp '.*' \
      --certificate-oidc-issuer-regexp '.*' \
      "$asset" 2>&1 | grep -oiE '[0-9a-f]{64,80}' | head -n1 || true)"
  fi
  printf '%s' "$uuid"
}

builds_json="[]"
shopt -s nullglob
for asset in "$DIR"/neuronpool-*; do
  base="$(basename "$asset")"
  case "$base" in
    *.sha256|*.sig|*.pem|*.bundle) continue ;;
  esac

  sha256="$(sha256_of "$asset")"
  platform="$(platform_of "$base")"
  echo "asset=$base platform=$platform sha256=$sha256"

  rekor_uuid=""
  if command -v cosign >/dev/null 2>&1; then
    cosign sign-blob --yes \
      --rekor-url "$REKOR_URL" \
      --output-signature "$asset.sig" \
      --output-certificate "$asset.pem" \
      --bundle "$asset.bundle" \
      "$asset"
    rekor_uuid="$(rekor_uuid_for "$asset" "$sha256")"
    if [ -n "$rekor_uuid" ]; then
      echo "  rekor uuid=$rekor_uuid  https://search.sigstore.dev/?uuid=$rekor_uuid"
    else
      echo "  rekor uuid not resolved (install rekor-cli for canonical UUID)" >&2
    fi
  else
    echo "cosign not found; skipping keyless signature for $base" >&2
  fi

  builds_json="$(printf '%s' "$builds_json" | jq \
    --arg platform "$platform" \
    --arg sha256 "$sha256" \
    --arg rekor "$rekor_uuid" \
    '. + [{platform:$platform, sha256:$sha256} + (if $rekor=="" then {} else {rekor_uuid:$rekor} end)]')"
done
shopt -u nullglob

revoke_json="[]"
for sha in "${REVOKE[@]:-}"; do
  [ -z "$sha" ] && continue
  revoke_json="$(printf '%s' "$revoke_json" | jq --arg sha "$sha" '. + [$sha]')"
done

manifest_path="$DIR/manifest.json"
jq -n \
  --arg version "$VERSION" \
  --argjson builds "$builds_json" \
  --argjson revoke "$revoke_json" \
  '{version:$version, min_agent_version:$version, builds:$builds}
     + (if ($revoke|length) > 0 then {revoke:$revoke} else {} end)' > "$manifest_path"
echo "wrote $manifest_path"
cat "$manifest_path"

if [ -z "${RELEASE_SIGNING_KEY:-}" ]; then
  echo "RELEASE_SIGNING_KEY unset — assets signed, but manifest NOT signed/blessed." >&2
  exit 0
fi

signature="$(node "$ROOT/scripts/release/sign-manifest.mjs" "$manifest_path")"
printf '%s' "$signature" > "$DIR/manifest.sig"
echo "wrote $DIR/manifest.sig"

if [ -n "$COORDINATOR" ]; then
  echo "blessing on $COORDINATOR ..."
  body="$(jq -n --rawfile manifest "$manifest_path" --arg signature "$signature" \
    '{manifest:$manifest, signature:$signature}')"
  curl -sf -X POST "$COORDINATOR/v1/releases/manifest" \
    -H 'Content-Type: application/json' \
    -d "$body"
  echo
  echo "blessed $VERSION"
else
  echo "no --coordinator given; manifest signed but not posted."
fi
