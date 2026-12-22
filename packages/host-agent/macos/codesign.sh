#!/usr/bin/env bash

set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
HOST_AGENT="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$HOST_AGENT/../.." && pwd)"
IDENTITY="${APPLE_CODESIGN_IDENTITY:-}"

if [[ -z "$IDENTITY" ]]; then
  echo "codesign: APPLE_CODESIGN_IDENTITY is unset." >&2
  echo "Example: APPLE_CODESIGN_IDENTITY='Developer ID Application: Danny Mota (TEAMID)' $0" >&2
  exit 2
fi

if [[ -n "${APPLE_P12_BASE64:-}" ]]; then
  if [[ -z "${APPLE_P12_PASSWORD:-}" ]]; then
    echo "codesign: APPLE_P12_BASE64 is set but APPLE_P12_PASSWORD is unset." >&2
    exit 1
  fi
  kc_dir="$(mktemp -d "${TMPDIR:-/tmp}/neuronpool-codesign.XXXXXX")"
  p12="$kc_dir/dev-id.p12"
  kc="$kc_dir/neuronpool.keychain-db"
  printf '%s' "$APPLE_P12_BASE64" | base64 --decode > "$p12"
  chmod 600 "$p12"
  kc_pass="$(openssl rand -hex 16)"
  security create-keychain -p "$kc_pass" "$kc"
  security set-keychain-settings -lut 21600 "$kc"
  security unlock-keychain -p "$kc_pass" "$kc"
  security import "$p12" -k "$kc" -P "$APPLE_P12_PASSWORD" -T /usr/bin/codesign -A
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$kc_pass" "$kc" >/dev/null
  existing="$(security list-keychains -d user | tr -d '"')"
  # shellcheck disable=SC2086
  security list-keychains -d user -s "$kc" $existing
  cleanup_kc() {
    security delete-keychain "$kc" >/dev/null 2>&1 || true
    rm -rf "$kc_dir"
  }
  trap cleanup_kc EXIT
fi

defaults=(
  "$REPO/dist/release/neuronpool-darwin-arm64"
  "$REPO/dist/release/neuronpool-darwin-arm64-shim"
)
targets=("$@")
if [[ ${#targets[@]} -eq 0 ]]; then
  targets=("${defaults[@]}")
fi

sign_one() {
  local bin="$1"
  local entitlements
  if [[ ! -f "$bin" ]]; then
    echo "codesign: missing $bin" >&2
    return 1
  fi
  if [[ "$bin" == *-shim ]]; then
    entitlements="$HERE/entitlements-shim.plist"
  else
    entitlements="$HERE/entitlements.plist"
  fi
  echo "codesign --options runtime --entitlements $entitlements --sign <identity> $bin"
  codesign --force --timestamp --options runtime \
    --entitlements "$entitlements" \
    --sign "$IDENTITY" \
    "$bin"
  codesign --verify --verbose=2 "$bin"
}

status=0
for bin in "${targets[@]}"; do
  sign_one "$bin" || status=1
done
exit "$status"
