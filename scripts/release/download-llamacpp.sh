#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
BIN_DIR="$ROOT/packages/host-agent/bin"
LIB_DIR="$BIN_DIR/llama-cpp"
MODEL_DIR="$ROOT/packages/host-agent/models"
BIN="$BIN_DIR/llama-server"
GGUF="$MODEL_DIR/neuronpool-tiny-chat.gguf"
GGUF_URL="${NEURONPOOL_GGUF_URL:-https://huggingface.co/ggml-org/models/resolve/main/tinyllamas/stories15M-q4_0.gguf}"
DRY_RUN=0
VENDOR_OVERRIDE=""

usage() {
  echo "usage: scripts/release/download-llamacpp.sh [--dry-run] [--vendor nvidia|amd|apple|intel|none]"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --vendor)
      VENDOR_OVERRIDE="${2:-}"
      shift 2
      ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

detect_os() {
  case "$(uname -s)" in
    Linux*) echo linux ;;
    Darwin*) echo darwin ;;
    *) echo linux ;;
  esac
}

detect_arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo x64 ;;
    aarch64|arm64) echo arm64 ;;
    *) echo x64 ;;
  esac
}

detect_vendor() {
  if [[ -n "$VENDOR_OVERRIDE" ]]; then
    echo "$VENDOR_OVERRIDE"
    return
  fi
  if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L >/dev/null 2>&1; then
    echo nvidia
    return
  fi
  if command -v rocm-smi >/dev/null 2>&1 && rocm-smi >/dev/null 2>&1; then
    echo amd
    return
  fi
  if [[ "$(detect_os)" == darwin ]]; then
    echo apple
    return
  fi
  echo none
}

OS_NAME="$(detect_os)"
ARCH_NAME="$(detect_arch)"
VENDOR="$(detect_vendor)"

echo "==> GPU flavor: vendor=$VENDOR os=$OS_NAME arch=$ARCH_NAME"

TSX_CLI="$ROOT/node_modules/tsx/dist/cli.mjs"
if [[ ! -f "$TSX_CLI" ]]; then
  echo "fail: tsx not found at $TSX_CLI. Run npm ci first." >&2
  exit 1
fi
PICK_JSON="$(node "$TSX_CLI" "$ROOT/scripts/llamacpp-assets.ts" --os "$OS_NAME" --arch "$ARCH_NAME" --vendor "$VENDOR")"
ASSET_NAME="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["name"])' <<<"$PICK_JSON")"
ASSET_URL="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["url"])' <<<"$PICK_JSON")"
BACKEND="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["backend"])' <<<"$PICK_JSON")"
TAG="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["tag"])' <<<"$PICK_JSON")"

echo "==> Chosen asset: $ASSET_NAME ($BACKEND @ $TAG)"
echo "    $ASSET_URL"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "DryRun: not downloading. Would install $ASSET_NAME ($BACKEND) to $BIN"
  echo "DryRun: would fetch GGUF from $GGUF_URL to $GGUF"
  exit 0
fi

mkdir -p "$BIN_DIR" "$MODEL_DIR"

write_backend() {
  python3 -c 'import json,sys; print(json.dumps({"backend":sys.argv[1],"asset":sys.argv[2],"tag":sys.argv[3]}, indent=2))' \
    "$BACKEND" "$ASSET_NAME" "$TAG" > "$BIN_DIR/llama-backend.json"
}

if [[ ! -x "$BIN" ]]; then
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  echo "==> Downloading $ASSET_NAME"
  curl -fL -A neuronpool-download "$ASSET_URL" -o "$TMP/llama.tgz"
  mkdir -p "$TMP/extract"
  tar -xzf "$TMP/llama.tgz" -C "$TMP/extract"
  FOUND="$(find "$TMP/extract" -type f -name 'llama-server' | head -1)"
  test -n "$FOUND" || { echo "Archive did not contain llama-server"; exit 1; }
  rm -rf "$LIB_DIR"
  mkdir -p "$LIB_DIR"
  cp -a "$(dirname "$FOUND")/." "$LIB_DIR/"
  chmod +x "$LIB_DIR/llama-server"
  cat > "$BIN" <<'EOF'
#!/usr/bin/env bash
# Wrapper so the ggml stub can find libllama-server-impl.so (and friends).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
export LD_LIBRARY_PATH="$HERE/llama-cpp${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export DYLD_LIBRARY_PATH="$HERE/llama-cpp${DYLD_LIBRARY_PATH:+:$DYLD_LIBRARY_PATH}"
exec "$HERE/llama-cpp/llama-server" "$@"
EOF
  chmod +x "$BIN"
  trap - EXIT
  rm -rf "$TMP"
fi
write_backend
echo "ok: $BIN ($BACKEND)"

if [[ ! -s "$GGUF" ]]; then
  echo "==> Fetching tiny GGUF → $GGUF"
  echo "    $GGUF_URL"
  curl -fL "$GGUF_URL" -o "$GGUF"
fi
echo "ok: $GGUF"
echo
echo "export NEURONPOOL_RUNNER=llamacpp"
echo "export NEURONPOOL_LLAMA_SERVER_BIN=$BIN"
echo "export NEURONPOOL_MODEL_PATH=$GGUF"
if [[ "$BACKEND" != "cpu" ]]; then
  echo "export NEURONPOOL_GPU_LAYERS=\${NEURONPOOL_GPU_LAYERS:--1}"
fi
echo "Then: neuronpool doctor && neuronpool serve"
echo "llama-server will advertise model neuronpool-tiny-chat (-a)."
