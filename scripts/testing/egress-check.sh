#!/usr/bin/env bash
set -euo pipefail

COORDINATOR="${COORDINATOR:-https://neuronpool.org}"
COORDINATOR="${COORDINATOR%/}"
API_KEY="${NEURONPOOL_API_KEY:-}"
POOL_ID="${POOL_ID:-}"
ORG_ID="${ORG_ID:-}"
SESSION="${NEURONPOOL_SESSION:-}"
MODEL="${NEURONPOOL_MODEL:-neuronpool-tiny-chat}"
MARKER="${MARKER:-pilot-zero-egress}"
export POOL_ID ORG_ID

redact() {
  python3 -c '
import json, sys
raw = sys.stdin.read()
try:
    obj = json.loads(raw)
except Exception:
    print("error: response was not JSON")
    sys.exit(2)

def strip(o):
    if isinstance(o, dict):
        out = {}
        for k, v in o.items():
            lk = k.lower()
            if lk in ("content", "text", "message", "messages", "prompt", "input", "output", "choices", "delta"):
                out[k] = "<redacted>"
            else:
                out[k] = strip(v)
        return out
    if isinstance(o, list):
        return [strip(x) for x in o]
    return o

meta = {
    "id": obj.get("id"),
    "object": obj.get("object"),
    "model": obj.get("model"),
    "usage": obj.get("usage"),
    "error": obj.get("error"),
}
print(json.dumps({"metadata": meta, "keys": sorted(obj.keys())}, indent=2))
'
}

need() {
  echo "missing $1" >&2
  echo "set COORDINATOR, NEURONPOOL_API_KEY, POOL_ID (and ORG_ID + NEURONPOOL_SESSION for audit)" >&2
  exit 1
}

test -n "$API_KEY" || need NEURONPOOL_API_KEY
test -n "$POOL_ID" || need POOL_ID

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
BODY="$TMP/body.json"
HDRS="$TMP/headers"

printf '{"model":"%s","max_tokens":8,"messages":[{"role":"user","content":"Reply with a single token: ping."}]}\n' "$MODEL" >"$TMP/req.json"

echo "==> POST $COORDINATOR/v1/chat/completions (body redacted)"
CODE="$(curl -sS -D "$HDRS" -o "$BODY" -w "%{http_code}" \
  -X POST "$COORDINATOR/v1/chat/completions" \
  -H "Authorization: Bearer $API_KEY" \
  -H "content-type: application/json" \
  -H "X-NeuronPool-Route: pool" \
  -H "X-NeuronPool-Marker: $MARKER" \
  --data-binary @"$TMP/req.json" || true)"

echo "http_status=$CODE"
echo "marker=$MARKER  (header only; not the prompt)"

POOL_HEADER="$(awk -F': ' 'tolower($1)=="x-neuronpool-pool"{gsub("\r","",$2); print $2}' "$HDRS" | tail -1)"
echo "X-NeuronPool-Pool=${POOL_HEADER:-<missing>}"
awk -F': ' 'tolower($1)~/^x-neuronpool-/{gsub("\r","",$2); printf "%s=%s\n", $1, $2}' "$HDRS"

if test "$CODE" != "200"; then
  echo "completion failed; metadata follows (redacted)"
  redact <"$BODY" || true
  exit 1
fi

if test -z "$POOL_HEADER"; then
  echo "fail: X-NeuronPool-Pool missing — job may have left the tenant pool" >&2
  exit 1
fi
if test "$POOL_HEADER" != "$POOL_ID"; then
  echo "fail: X-NeuronPool-Pool=$POOL_HEADER expected $POOL_ID" >&2
  exit 1
fi

echo "==> usage (plaintext counters; no content)"
redact <"$BODY"

if test -n "$ORG_ID" && test -n "$SESSION"; then
  echo "==> audit (metadata only)"
  AUDIT="$(curl -sS "$COORDINATOR/v1/orgs/$ORG_ID/audit?limit=20" -H "Cookie: neuronpool_session=$SESSION")"
  python3 -c '
import json, os, sys
pool = os.environ.get("POOL_ID", "")
raw = sys.stdin.read()
try:
    data = json.loads(raw)
except Exception:
    print("audit: not JSON")
    sys.exit(2)
events = data.get("events") or data.get("data") or (data if isinstance(data, list) else [])
print("audit_events", len(events) if isinstance(events, list) else 0)
hits = 0
for ev in events if isinstance(events, list) else []:
    blob = json.dumps({k: ev.get(k) for k in ("id", "action", "target_type", "target_id", "org_id", "ts") if k in ev})
    if pool and pool in blob:
        hits += 1
    print(blob)
print("pool_id_mentions", hits)
' <<<"$AUDIT"
  VERIFY="$(curl -sS "$COORDINATOR/v1/orgs/$ORG_ID/audit/verify" -H "Cookie: neuronpool_session=$SESSION" || true)"
  python3 -c '
import json, sys
raw = sys.stdin.read()
try:
    obj = json.loads(raw)
except Exception:
    print("audit_verify: not JSON")
    sys.exit(0)
keep = {k: obj.get(k) for k in obj if k in ("valid", "ok", "org_id", "events", "broken_at")}
print("audit_verify", json.dumps(keep))
' <<<"$VERIFY"
else
  echo "==> skip audit (set ORG_ID and NEURONPOOL_SESSION to cross-check)"
fi

echo "pass: pool header matched; inspect firewall/EDR capture for destinations other than $COORDINATOR"
