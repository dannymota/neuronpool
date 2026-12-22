#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

FILE=""
FROM_R2=""
DB=""
REMOTE=1
DRY_RUN=0
BACKUP_R2_BUCKET="${BACKUP_R2_BUCKET:-neuronpool-backups}"

usage() {
  cat <<'EOF'
Restore a wrangler D1 SQL dump (optionally gzipped) into a target database.

  --file PATH         Local .sql or .sql.gz dump
  --from-r2 KEY       Download KEY from R2 bucket BACKUP_R2_BUCKET first
  --db NAME           D1 database name to restore into (required)
  --local             Apply with wrangler --local (no Cloudflare account)
  --remote            Apply with wrangler --remote (default)
  --dry-run           Print commands; do not download, import, or mutate
  --help              This message

Never prints dump contents (D1 holds account emails and ledger rows).
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --file) FILE="${2:-}"; shift 2 ;;
    --from-r2) FROM_R2="${2:-}"; shift 2 ;;
    --db) DB="${2:-}"; shift 2 ;;
    --local) REMOTE=0; shift ;;
    --remote) REMOTE=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *) echo "unknown arg: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [ -z "$FILE" ] && [ -z "$FROM_R2" ]; then
  echo "need --file or --from-r2" >&2
  usage >&2
  exit 2
fi

if [ -z "$DB" ]; then
  echo "need --db" >&2
  usage >&2
  exit 2
fi

WHERE=(--local)
if [ "$REMOTE" = "1" ]; then
  WHERE=(--remote)
fi

run() {
  if [ "$DRY_RUN" = "1" ]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
    return 0
  fi
  "$@"
}

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

if [ -n "$FROM_R2" ]; then
  FILE="${FILE:-$TMP/from-r2.sql.gz}"
  echo "==> fetch r2://${BACKUP_R2_BUCKET}/${FROM_R2}"
  run npx wrangler r2 object get "${BACKUP_R2_BUCKET}/${FROM_R2}" --file "$FILE" --remote
fi

if [ "$DRY_RUN" != "1" ]; then
  if [ ! -f "$FILE" ]; then
    echo "dump not found: $FILE" >&2
    exit 1
  fi
fi

SQL="$TMP/restore.sql"
case "$FILE" in
  *.sql.gz)
    echo "==> gunzip (not echoing contents)"
    if [ "$DRY_RUN" = "1" ]; then
      echo "[dry-run] gzip -dc $FILE > $SQL"
    else
      gzip -dc "$FILE" > "$SQL"
    fi
    ;;
  *.sql)
    echo "==> copy sql dump (not echoing contents)"
    if [ "$DRY_RUN" = "1" ]; then
      echo "[dry-run] cp $FILE $SQL"
    else
      cp "$FILE" "$SQL"
    fi
    ;;
  *)
    echo "expected .sql or .sql.gz, got: $FILE" >&2
    exit 2
    ;;
esac

if [ "$DRY_RUN" != "1" ]; then
  test -s "$SQL"
  BYTES="$(wc -c < "$SQL" | tr -d ' ')"
  echo "==> dump size ${BYTES} bytes (schema+data; no prompt bodies in D1)"
fi

echo "==> wrangler d1 execute $DB (${WHERE[*]})"
echo "    target should be empty/fresh; CREATE TABLE on a live DB will fail."
run npx wrangler d1 execute "$DB" --file "$SQL" -y "${WHERE[@]}"

echo "==> restore applied to $DB"
