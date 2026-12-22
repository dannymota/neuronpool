#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
SH="$ROOT/scripts/install.sh"

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

pass() {
  printf 'ok: %s\n' "$*"
}

dry_run() {
  os=$1
  arch=$2
  version=${3:-0.3.0}
  NP_UNAME_S="$os" NP_UNAME_M="$arch" NEURONPOOL_VERSION="$version" \
    sh "$SH" --dry-run
}

expect_url() {
  os=$1
  arch=$2
  asset=$3
  out=$(dry_run "$os" "$arch")
  printf '%s\n' "$out" | grep -q "/releases/download/v0.3.0/$asset" \
    || fail "expected /releases/download/v0.3.0/$asset in:\n$out"
  printf '%s\n' "$out" | grep -q "$asset.sig" \
    || fail "expected $asset.sig in:\n$out"
  printf '%s\n' "$out" | grep -q "$asset.pem" \
    || fail "expected $asset.pem in:\n$out"
  printf '%s\n' "$out" | grep -q "/manifest.json" \
    || fail "expected manifest.json in:\n$out"
  pass "$os/$arch -> $asset"
}

expect_url Darwin arm64 neuronpool-darwin-arm64
expect_url Darwin aarch64 neuronpool-darwin-arm64
set +e
intel=$(NP_UNAME_S=Darwin NP_UNAME_M=x86_64 NEURONPOOL_VERSION=0.3.0 sh "$SH" --dry-run 2>&1)
status=$?
set -e
[ "$status" -ne 0 ] || fail "Darwin/x86_64 should not resolve to a release asset"
printf '%s\n' "$intel" | grep -q "Intel Macs have no prebuilt build" || fail "expected the Intel Mac message in:\n$intel"
printf '%s\n' "$intel" | grep -q "git clone https://github.com/dannymota/neuronpool.git" || fail "expected from-source steps in:\n$intel"
pass "Darwin/x86_64 -> from-source install (exit $status)"
expect_url Linux x86_64 neuronpool-linux-x64
expect_url Linux amd64 neuronpool-linux-x64
expect_url Linux aarch64 neuronpool-linux-arm64
expect_url Linux arm64 neuronpool-linux-arm64

latest=$(NP_UNAME_S=Linux NP_UNAME_M=x86_64 NEURONPOOL_VERSION= sh "$SH" --dry-run)
printf '%s\n' "$latest" | grep -q "/releases/latest/download/neuronpool-linux-x64" \
  || fail "unset NEURONPOOL_VERSION should use latest:\n$latest"
pass "latest channel URL"

hash_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

WORKDIR=$(mktemp -d)
trap 'rm -rf "$WORKDIR"' EXIT INT HUP

printf 'evil-payload' > "$WORKDIR/neuronpool-linux-x64"
printf '%s\n' '{"version":"0.3.0","builds":[{"platform":"linux-x64","sha256":"0000000000000000000000000000000000000000000000000000000000000000"}]}' \
  > "$WORKDIR/manifest.json"

set +e
NP_UNAME_S=Linux NP_UNAME_M=x86_64 sh "$SH" --verify-dir "$WORKDIR" >/tmp/np-install-verify.out 2>/tmp/np-install-verify.err
status=$?
set -e
[ "$status" -ne 0 ] || fail "tampered binary should be refused (exit 0)"
grep -q "sha256 mismatch" /tmp/np-install-verify.err /tmp/np-install-verify.out \
  || fail "expected sha256 mismatch message"
pass "tampered binary refused (exit $status)"

FAKEBIN="$WORKDIR/fakebin"
mkdir -p "$FAKEBIN" "$WORKDIR/home"
cat > "$FAKEBIN/curl" <<'EOF'
#!/bin/sh
printf 'curl: (22) The requested URL returned error: 404\n' >&2
exit 22
EOF
chmod +x "$FAKEBIN/curl"
set +e
missing=$(PATH="$FAKEBIN:$PATH" NP_UNAME_S=Linux NP_UNAME_M=x86_64 HOME="$WORKDIR/home" NEURONPOOL_HOME="$WORKDIR/home/.neuronpool" TMPDIR="$WORKDIR" \
  sh "$SH" --skip-service 2>&1)
status=$?
set -e
[ "$status" -ne 0 ] || fail "missing release should exit non-zero"
printf '%s\n' "$missing" | grep -q "no NeuronPool release is published yet" \
  || fail "expected the missing-release message in:\n$missing"
printf '%s\n' "$missing" | grep -q "git clone https://github.com/dannymota/neuronpool.git && cd neuronpool && npm ci" \
  || fail "expected the from-source steps in:\n$missing"
[ ! -e "$WORKDIR/home/.neuronpool/bin" ] || fail "nothing may be installed when the release is missing"
pass "missing release points at the from-source install (exit $status)"

printf 'good-payload' > "$WORKDIR/neuronpool-linux-x64"
good=$(hash_of "$WORKDIR/neuronpool-linux-x64")
printf '{"version":"0.3.0","builds":[{"platform":"linux-x64","sha256":"%s"}]}\n' "$good" \
  > "$WORKDIR/manifest.json"
NP_UNAME_S=Linux NP_UNAME_M=x86_64 sh "$SH" --verify-dir "$WORKDIR" >/dev/null
pass "matching sha256 accepted"
