#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
BIN_DIR="$ROOT/packages/host-agent/bin"
LIB_DIR="$BIN_DIR/llama-cpp"
BIN="$BIN_DIR/llama-server"
SRC_DIR="${NEURONPOOL_LLAMA_SRC:-$ROOT/vendor/llama.cpp}"
ARCH="${NEURONPOOL_CUDA_ARCH:-}"
DRY_RUN=0
REPO_URL="${NEURONPOOL_LLAMA_REPO:-https://github.com/ggml-org/llama.cpp.git}"

usage() {
  echo "usage: scripts/release/build-llamacpp-cuda.sh [--dry-run] [--arch <sm>] [--src <dir>]"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --arch)
      ARCH="${2:-}"
      shift 2
      ;;
    --src)
      SRC_DIR="${2:-}"
      shift 2
      ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

detect_arch() {
  if [[ -n "$ARCH" ]]; then
    echo "$ARCH"
    return
  fi
  if command -v nvidia-smi >/dev/null 2>&1; then
    local cap
    cap="$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader 2>/dev/null | head -1 | tr -d ' ')"
    if [[ "$cap" =~ ^[0-9]+\.[0-9]+$ ]]; then
      echo "${cap//./}"
      return
    fi
  fi
  echo ""
}

ARCH="$(detect_arch)"
if [[ -z "$ARCH" ]]; then
  echo "fail: set NEURONPOOL_CUDA_ARCH (e.g. 86 for sm_86 / RTX A4000) or pass --arch" >&2
  exit 2
fi

CMAKE_FLAGS=(-DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES="$ARCH" -DGGML_NATIVE=OFF)
BUILD_DIR="$SRC_DIR/build-cuda"

echo "==> CUDA llama.cpp: arch=$ARCH src=$SRC_DIR"
echo "    cmake ${CMAKE_FLAGS[*]}"
echo "    install $BIN ($LIB_DIR) backend=cuda"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "DryRun: not cloning, compiling, or installing."
  echo "DryRun: llama-backend.json would be {\"backend\":\"cuda\",\"arch\":\"$ARCH\"}"
  exit 0
fi

if ! command -v nvcc >/dev/null 2>&1 && ! command -v cmake >/dev/null 2>&1; then
  echo "fail: nvcc/cmake not on PATH. Install the CUDA toolkit, or use scripts/release/download-llamacpp.sh (Vulkan)." >&2
  exit 2
fi
if ! command -v cmake >/dev/null 2>&1; then
  echo "fail: cmake not on PATH" >&2
  exit 2
fi
if ! command -v nvcc >/dev/null 2>&1; then
  echo "fail: nvcc not on PATH (need a CUDA toolkit matching the driver)" >&2
  exit 2
fi

if [[ ! -d "$SRC_DIR/.git" && ! -f "$SRC_DIR/CMakeLists.txt" ]]; then
  echo "==> Cloning $REPO_URL → $SRC_DIR"
  mkdir -p "$(dirname "$SRC_DIR")"
  git clone --depth 1 "$REPO_URL" "$SRC_DIR"
fi

echo "==> Configure $BUILD_DIR"
cmake -S "$SRC_DIR" -B "$BUILD_DIR" "${CMAKE_FLAGS[@]}"
echo "==> Build llama-server"
cmake --build "$BUILD_DIR" --target llama-server -j"$(nproc 2>/dev/null || echo 4)"

FOUND="$(find "$BUILD_DIR" -type f -name llama-server | head -1)"
test -n "$FOUND" || { echo "fail: build did not produce llama-server"; exit 1; }

mkdir -p "$BIN_DIR" "$LIB_DIR"
cp -a "$(dirname "$FOUND")/." "$LIB_DIR/"
chmod +x "$LIB_DIR/llama-server"
cat > "$BIN" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
export LD_LIBRARY_PATH="$HERE/llama-cpp${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
exec "$HERE/llama-cpp/llama-server" "$@"
EOF
chmod +x "$BIN"
python3 -c 'import json,sys; print(json.dumps({"backend":"cuda","arch":sys.argv[1],"source":"build-llamacpp-cuda.sh"}, indent=2))' \
  "$ARCH" > "$BIN_DIR/llama-backend.json"
echo "ok: $BIN (cuda sm_$ARCH)"
echo "export NEURONPOOL_RUNNER=llamacpp"
echo "export NEURONPOOL_LLAMA_SERVER_BIN=$BIN"
echo "export NEURONPOOL_GPU_LAYERS=\${NEURONPOOL_GPU_LAYERS:--1}"
echo "Then: neuronpool doctor && neuronpool serve"
