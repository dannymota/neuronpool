#!/usr/bin/env bash

set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
HOST_AGENT="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$HOST_AGENT/../.." && pwd)"
SRC="${1:-$REPO/dist/release/neuronpool-darwin-arm64}"
SHIM="${REPO}/dist/release/neuronpool-darwin-arm64-shim"

have_password=0
have_api_key=0
[[ -n "${APPLE_ID:-}" && -n "${APPLE_TEAM_ID:-}" && -n "${APPLE_APP_SPECIFIC_PASSWORD:-}" ]] && have_password=1
[[ -n "${APPLE_API_KEY:-}" && -n "${APPLE_API_KEY_ID:-}" && -n "${APPLE_API_ISSUER:-}" ]] && have_api_key=1

if [[ "$have_password" -eq 0 && "$have_api_key" -eq 0 ]]; then
  echo "notarize: Apple notary credentials are unset." >&2
  echo "Set APPLE_ID + APPLE_TEAM_ID + APPLE_APP_SPECIFIC_PASSWORD" >&2
  echo "  or APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER" >&2
  exit 2
fi

if [[ ! -e "$SRC" ]]; then
  echo "notarize: missing $SRC (build darwin-arm64 first)" >&2
  exit 1
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/neuronpool-notarize.XXXXXX")"
cleanup() { rm -rf "$work"; }
trap cleanup EXIT

zip="$work/neuronpool-darwin-arm64.zip"
if [[ "$SRC" == *.zip ]]; then
  cp "$SRC" "$zip"
else
  stage="$work/stage"
  mkdir -p "$stage"
  cp "$SRC" "$stage/"
  if [[ -f "$SHIM" ]]; then
    cp "$SHIM" "$stage/"
  fi
  (cd "$stage" && zip -r "$zip" .)
fi

auth_args=()
if [[ "$have_api_key" -eq 1 ]]; then
  key_path="$APPLE_API_KEY"
  if [[ ! -f "$key_path" ]]; then
    key_path="$work/AuthKey.p8"
    printf '%s\n' "$APPLE_API_KEY" > "$key_path"
    chmod 600 "$key_path"
  fi
  auth_args+=(--key "$key_path" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER")
else
  auth_args+=(--apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" --password "$APPLE_APP_SPECIFIC_PASSWORD")
fi

echo "notarytool submit $zip --wait"
xcrun notarytool submit "$zip" "${auth_args[@]}" --wait

if [[ "$SRC" != *.zip ]]; then
  echo "stapler staple $SRC"
  xcrun stapler staple "$SRC"
  if [[ -f "$SHIM" ]]; then
    echo "stapler staple $SHIM"
    xcrun stapler staple "$SHIM"
  fi
  echo "spctl assessment (human verify on a Mac):"
  echo "  spctl -a -vv $SRC"
fi

echo "notarize: ok"
