#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  cat <<'EOF'
usage: scripts/testing/e2e-gpu.sh

Pass: this machine has a GPU, `neuronpool doctor` prints VULKAN|CUDA|METAL
with GPU layers, and (when NEURONPOOL_POOL_KEY is set) a pool-routed
POST /v1/chat/completions returns HTTP 200 with completion_tokens > 0.

Blocked: no nvidia-smi / rocm-smi / Metal.
This script never runs ./scripts/deploy.sh and never creates cloud GPU pods.
EOF
  exit 0
fi

PROBE="$(npx --yes tsx "$ROOT/scripts/e2e-gpu.ts" --json)"
CAN_RUN="$(python3 -c 'import json,sys; print("1" if json.load(sys.stdin)["canRunHere"] else "0")' <<<"$PROBE")"
if [[ "$CAN_RUN" != "1" ]]; then
  python3 -c 'import json,sys; print(json.load(sys.stdin).get("blockedReason") or "no GPU", file=sys.stderr)' <<<"$PROBE"
  echo "$PROBE"
  exit 2
fi

echo "==> GPU probe"
echo "$PROBE"

echo "==> neuronpool doctor"
npx --yes tsx "$ROOT/packages/host-agent/src/cli.ts" doctor | tee /tmp/np-e2e-gpu-doctor.txt
if ! grep -Eqi 'Backend: (VULKAN|CUDA|METAL|ROCM)' /tmp/np-e2e-gpu-doctor.txt; then
  echo "doctor did not report a GPU backend" >&2
  exit 3
fi
if ! grep -Eqi 'GPU layers:' /tmp/np-e2e-gpu-doctor.txt; then
  echo "doctor did not report GPU layers" >&2
  exit 3
fi

API_URL="${NEURONPOOL_API_URL:-http://127.0.0.1:8787}"
if [[ -z "${NEURONPOOL_POOL_KEY:-}" ]]; then
  echo "==> doctor passed. Set NEURONPOOL_POOL_KEY to also run the pool chat."
  exit 0
fi

echo "==> pool chat $API_URL"
curl -sS "$API_URL/v1/chat/completions" \
  -H "Authorization: Bearer $NEURONPOOL_POOL_KEY" \
  -H "X-NeuronPool-Route: pool" \
  -H "Content-Type: application/json" \
  -d '{"model":"neuronpool-tiny-chat","messages":[{"role":"user","content":"Reply with the single word pong."}],"max_tokens":32}' \
  -D /tmp/np-e2e-gpu.hdr \
  -o /tmp/np-e2e-gpu.body

python3 - <<'PY'
import json, re, sys
hdr = open("/tmp/np-e2e-gpu.hdr", encoding="utf-8", errors="replace").read()
status = 0
for line in hdr.splitlines():
    m = re.match(r"HTTP/\S+\s+(\d+)", line)
    if m:
        status = int(m.group(1))
body = json.load(open("/tmp/np-e2e-gpu.body", encoding="utf-8"))
tokens = int((body.get("usage") or {}).get("completion_tokens") or 0)
pool = None
for line in hdr.splitlines():
    if line.lower().startswith("x-neuronpool-pool:"):
        pool = line.split(":", 1)[1].strip()
print(f"status={status} completion_tokens={tokens} pool={pool}")
if status != 200 or tokens <= 0:
    sys.exit(4)
PY

echo "GPU e2e pass"
