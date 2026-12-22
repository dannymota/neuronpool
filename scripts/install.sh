#!/bin/sh
# shellcheck shell=sh disable=SC3043

set -eu

REPO="${NEURONPOOL_REPO:-dannymota/neuronpool}"
VERSION="${NEURONPOOL_VERSION:-}"
API_URL="${NEURONPOOL_API_URL:-https://neuronpool.org}"
INSTALL_ROOT="${NEURONPOOL_HOME:-$HOME/.neuronpool}"
BIN_DIR="$INSTALL_ROOT/bin"
DRY_RUN=0
SKIP_SERVICE=0
ORG_TOKEN=""
POOL_CODE=""
VERIFY_DIR=""

RELEASE_PUBKEY="${NEURONPOOL_RELEASE_PUBKEY:-}"

COSIGN_IDENTITY_REGEXP='^https://github\.com/dannymota/neuronpool/\.github/workflows/release\.yml@refs/tags/.*$'
COSIGN_OIDC_ISSUER='https://token.actions.githubusercontent.com'

VERIFY_HELPER_SHA256="${NEURONPOOL_VERIFY_HELPER_SHA256:-}"

usage() {
  printf '%s\n' "usage: install.sh [--dry-run] [--version <tag>] [--org|--token <ht-…>] [--api <url>] [--pool <code>] [--skip-service] [--verify-dir <dir>]"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version|--org|--token|--api|--pool|--verify-dir)
      if [ $# -lt 2 ]; then printf '%s needs a value\n' "$1" >&2; usage >&2; exit 2; fi ;;
  esac
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --skip-service) SKIP_SERVICE=1; shift ;;
    --version) VERSION="$2"; shift 2 ;;
    --org|--token) ORG_TOKEN="$2"; shift 2 ;;
    --api) API_URL="$2"; shift 2 ;;
    --pool) POOL_CODE="$2"; shift 2 ;;
    --verify-dir) VERIFY_DIR="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    --) shift; break ;;
    *) printf 'unknown arg: %s\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
done

os_name() {
  if [ -n "${NP_UNAME_S:-}" ]; then printf '%s' "$NP_UNAME_S"; else uname -s; fi
}

os_arch() {
  if [ -n "${NP_UNAME_M:-}" ]; then printf '%s' "$NP_UNAME_M"; else uname -m; fi
}

uses_musl() {
  [ -n "${NP_MUSL:-}" ] || ls /lib/ld-musl-* >/dev/null 2>&1
}

refuse_musl() {
  if uses_musl; then
    printf 'This Linux (Alpine or another one built on musl) cannot run the ready-made app.\n' >&2
    printf 'Run it in a Debian or Ubuntu container, or from source.\n' >&2
    return 1
  fi
}

detect_platform() {
  s=$(os_name)
  m=$(os_arch)
  case "$s" in
    Darwin)
      case "$m" in
        arm64|aarch64) printf '%s' "darwin-arm64" ;;
        x86_64|amd64)
          printf 'Intel Macs have no prebuilt build (release targets: Apple Silicon, Linux x64/arm64, Windows x64).\n' >&2
          from_source_help
          return 1
          ;;
        *) printf 'unsupported Darwin arch: %s\n' "$m" >&2; return 1 ;;
      esac
      ;;
    Linux)
      refuse_musl || return 1
      case "$m" in
        x86_64|amd64) printf '%s' "linux-x64" ;;
        aarch64|arm64) printf '%s' "linux-arm64" ;;
        *) printf 'unsupported Linux arch: %s\n' "$m" >&2; return 1 ;;
      esac
      ;;
    MINGW*|MSYS*|CYGWIN*|Windows_NT)
      printf 'This is Windows. Open PowerShell and use the Windows command instead.\n' >&2
      return 1
      ;;
    *)
      printf 'unsupported OS: %s\n' "$s" >&2
      return 1
      ;;
  esac
}

asset_name() {
  platform="$1"
  case "$platform" in
    linux-x64) printf '%s' "neuronpool-linux-x64" ;;
    linux-arm64) printf '%s' "neuronpool-linux-arm64" ;;
    darwin-arm64) printf '%s' "neuronpool-darwin-arm64" ;;
    windows-x64) printf '%s' "neuronpool-windows-x64.exe" ;;
    *) printf 'unknown platform: %s\n' "$platform" >&2; return 1 ;;
  esac
}

normalize_version() {
  v="$1"
  case "$v" in
    v*) printf '%s' "${v#v}" ;;
    *) printf '%s' "$v" ;;
  esac
}

release_url() {
  asset="$1"
  v=$(normalize_version "${VERSION:-}")
  if [ -n "$v" ]; then
    printf 'https://github.com/%s/releases/download/v%s/%s' "$REPO" "$v" "$asset"
  else
    printf 'https://github.com/%s/releases/latest/download/%s' "$REPO" "$asset"
  fi
}

file_sha256() {
  f="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$f" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$f" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$f" | awk '{print $NF}'
  else
    printf 'need sha256sum, shasum, or openssl to hash %s\n' "$f" >&2
    return 1
  fi
}

manifest_sha256_for() {
  found=$(tr -d ' \t\r\n' < "$1" | tr '{}' '\n\n' | grep -F "\"platform\":\"$2\"" | sed -n 's/.*"sha256":"\([0-9a-fA-F]*\)".*/\1/p' | head -n 1 | tr 'A-F' 'a-f')
  if [ "${#found}" -ne 64 ]; then
    printf 'manifest has no sha256 for platform %s\n' "$2" >&2
    return 1
  fi
  printf '%s' "$found"
}

download() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 20 -A neuronpool-install -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$dest" "$url"
  else
    printf 'need curl or wget to download %s\n' "$url" >&2
    return 1
  fi
}

verify_sha256() {
  binary="$1"
  manifest="$2"
  platform="$3"
  got=$(file_sha256 "$binary")
  want=$(manifest_sha256_for "$manifest" "$platform")
  if [ -z "$want" ]; then
    printf 'could not read expected sha256 for %s from manifest\n' "$platform" >&2
    return 1
  fi
  if [ "$got" != "$want" ]; then
    printf 'sha256 mismatch for %s: got %s want %s (refusing tampered binary)\n' "$platform" "$got" "$want" >&2
    return 1
  fi
  printf 'ok: sha256 %s\n' "$got"
}

verify_cosign() {
  binary="$1"
  sig="$2"
  pem="$3"
  if ! command -v cosign >/dev/null 2>&1; then
    return 1
  fi
  cosign verify-blob \
    --certificate "$pem" \
    --signature "$sig" \
    --certificate-identity-regexp "$COSIGN_IDENTITY_REGEXP" \
    --certificate-oidc-issuer "$COSIGN_OIDC_ISSUER" \
    "$binary"
}

signature_by_openssl() {
  command -v openssl >/dev/null 2>&1 || return 2
  openssl pkeyutl -help 2>&1 | grep -q -e '-rawin' || return 2
  keydir=$(mktemp -d "${TMPDIR:-/tmp}/neuronpool-key.XXXXXX")
  printf -- '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA%s\n-----END PUBLIC KEY-----\n' "$RELEASE_PUBKEY" > "$keydir/key.pem"
  tr -d ' \t\r\n' < "$2" | openssl base64 -d -A > "$keydir/sig"
  if openssl pkeyutl -verify -pubin -inkey "$keydir/key.pem" -rawin -in "$1" -sigfile "$keydir/sig" >/dev/null 2>&1; then checked=0; else checked=1; fi
  rm -rf "$keydir"
  return "$checked"
}

signature_by_perl() {
  perl -MMath::BigInt -MDigest::SHA -MMIME::Base64 -e 1 >/dev/null 2>&1 || return 2
  perl -MMath::BigInt -MDigest::SHA=sha512 -MMIME::Base64 -e '
use strict;
my ($file, $sigfile, $pub) = @ARGV;
sub slurp { open(my $h, "<", $_[0]) or exit 1; binmode $h; local $/; my $all = <$h>; return $all }
sub n { return Math::BigInt->new($_[0]) }
sub little { return Math::BigInt->from_hex(unpack("H*", scalar reverse $_[0])) }
my $p = n(2)->bpow(255)->bsub(19);
my $l = n(2)->bpow(252)->badd(n("27742317777372353535851937790883648493"));
sub mul { return $_[0]->copy->bmul($_[1])->bmod($p) }
sub add { return $_[0]->copy->badd($_[1])->bmod($p) }
sub take { return $_[0]->copy->bsub($_[1])->bmod($p) }
sub inv { return $_[0]->copy->bmodinv($p) }
my $d = mul(n(-121665)->bmod($p), inv(n(121666)));
my $root = n(2)->bmodpow($p->copy->bsub(1)->brsft(2), $p);
sub point {
  my ($raw) = @_;
  my $y = little($raw);
  my $odd = $y->copy->brsft(255)->is_one ? 1 : 0;
  $y->bmod(n(2)->bpow(255));
  exit 1 if $y->bcmp($p) >= 0;
  my $yy = mul($y, $y);
  my $xx = mul(take($yy, n(1)), inv(add(mul($d, $yy), n(1))));
  my $x = $xx->copy->bmodpow($p->copy->badd(3)->brsft(3), $p);
  $x = mul($x, $root) if take(mul($x, $x), $xx)->bcmp(0) != 0;
  exit 1 if take(mul($x, $x), $xx)->bcmp(0) != 0;
  exit 1 if $x->is_zero && $odd;
  $x = $p->copy->bsub($x) if ($x->is_odd ? 1 : 0) != $odd;
  return [$x, $y, n(1), mul($x, $y)];
}
sub plus {
  my ($a, $b) = @_;
  my $A = mul(take($a->[1], $a->[0]), take($b->[1], $b->[0]));
  my $B = mul(add($a->[1], $a->[0]), add($b->[1], $b->[0]));
  my $C = mul(mul($a->[3], $b->[3]), $d->copy->bmul(2));
  my $D = mul($a->[2], $b->[2])->bmul(2);
  my ($E, $F, $G, $H) = (take($B, $A), take($D, $C), add($D, $C), add($B, $A));
  return [mul($E, $F), mul($G, $H), mul($F, $G), mul($E, $H)];
}
sub scaled {
  my ($by, $q) = @_;
  my $r = [n(0), n(1), n(1), n(0)];
  for my $bit (split //, substr($by->as_bin, 2)) {
    $r = plus($r, $r);
    $r = plus($r, $q) if $bit;
  }
  return $r;
}
my $key = decode_base64($pub);
my $sig = decode_base64(slurp($sigfile));
exit 1 if length($key) != 32 || length($sig) != 64;
my ($r, $s) = (substr($sig, 0, 32), little(substr($sig, 32)));
exit 1 if $s->bcmp($l) >= 0;
my $base = point(pack("H*", "58" . "66" x 31));
my $k = little(sha512($r . $key . slurp($file)))->bmod($l);
my $left = scaled($s, $base);
my $right = plus(point($r), scaled($k, point($key)));
exit 1 if take(mul($left->[0], $right->[2]), mul($right->[0], $left->[2]))->bcmp(0) != 0;
exit 1 if take(mul($left->[1], $right->[2]), mul($right->[1], $left->[2]))->bcmp(0) != 0;
exit 0;
' "$1" "$2" "$RELEASE_PUBKEY" 2>/dev/null || return 1
}

verify_manifest_sig() {
  if [ ! -s "$2" ]; then
    printf 'This release has no signature.\n' >&2
    return 1
  fi
  for by in openssl perl; do
    if "signature_by_$by" "$1" "$2"; then checked=0; else checked=$?; fi
    [ "$checked" -eq 2 ] || return "$checked"
  done
  printf 'Checking the signature needs OpenSSL 3 or Perl. Install one, then run this again.\n' >&2
  return 1
}

verify_release() {
  work="$1"
  platform="$2"
  asset="$3"
  binary="$work/$asset"
  manifest="$work/manifest.json"
  sig="$work/$asset.sig"
  pem="$work/$asset.pem"
  msig="$work/manifest.sig"

  if [ ! -f "$binary" ]; then
    printf 'missing binary %s\n' "$binary" >&2
    return 1
  fi
  if [ ! -f "$manifest" ]; then
    printf 'missing manifest.json\n' >&2
    return 1
  fi

  verify_sha256 "$binary" "$manifest" "$platform"

  if [ -f "$sig" ] && [ -f "$pem" ] && command -v cosign >/dev/null 2>&1; then
    if ! verify_cosign "$binary" "$sig" "$pem"; then
      printf 'The download could not be verified, so it was not installed.\n' >&2
      return 1
    fi
    printf 'ok: cosign keyless identity\n'
    return 0
  fi
  if [ -z "$RELEASE_PUBKEY" ] && [ -z "$VERIFY_DIR" ] && command -v cosign >/dev/null 2>&1; then
    printf 'This release has no cosign signature, so it was not installed.\n' >&2
    return 1
  fi

  if [ -n "$VERIFY_HELPER_SHA256" ]; then
    helper="$work/neuronpool-verify"
    helper_asset="neuronpool-verify-$platform"
    helper_url=$(release_url "$helper_asset")
    download "$helper_url" "$helper"
    helper_got=$(file_sha256 "$helper")
    if [ "$helper_got" != "$VERIFY_HELPER_SHA256" ]; then
      printf 'neuronpool-verify sha256 mismatch: got %s want %s\n' "$helper_got" "$VERIFY_HELPER_SHA256" >&2
      return 1
    fi
    chmod +x "$helper"
    "$helper" --manifest "$manifest" --sig "$msig" --pubkey "$RELEASE_PUBKEY" --binary "$binary" --platform "$platform"
    return $?
  fi

  if [ -n "$RELEASE_PUBKEY" ]; then
    if verify_manifest_sig "$manifest" "$msig"; then
      printf 'ok: manifest signature (offline release key)\n'
      return 0
    fi
    printf 'The download could not be verified, so it was not installed.\n' >&2
    return 1
  fi

  printf 'ok: sha256 matched manifest\n' >&2
  return 0
}

append_path_once() {
  line="export PATH=\"$BIN_DIR:\$PATH\""
  marker='# neuronpool'
  if [ "$BIN_DIR" = "$HOME/.neuronpool/bin" ]; then line='export PATH="$HOME/.neuronpool/bin:$PATH"'; fi
  rc=""
  case "${SHELL:-}" in
    */zsh) rc="$HOME/.zshrc" ;;
    */bash) if [ -f "$HOME/.bash_profile" ]; then rc="$HOME/.bash_profile"; elif [ "$(os_name)" != Darwin ]; then rc="$HOME/.bashrc"; else rc="$HOME/.profile"; fi ;;
    */fish) rc="$HOME/.config/fish/conf.d/neuronpool.fish" ;;
    *) rc="$HOME/.profile" ;;
  esac
  set -- "$rc" "$HOME/.profile"
  if [ "$1" = "$2" ]; then shift; fi
  for f in "$@"; do
    if [ -f "$f" ] && grep -F "$line" "$f" >/dev/null 2>&1; then
      continue
    fi
    if [ "$DRY_RUN" -eq 1 ]; then
      printf 'dry-run: would append PATH to %s\n' "$f"
      continue
    fi
    mkdir -p "$(dirname "$f")"
    printf '\n%s\n%s\n' "$marker" "$line" >> "$f"
    printf 'ok: appended PATH in %s\n' "$f"
  done
}

install_binary() {
  work="$1"
  asset="$2"
  mkdir -p "$BIN_DIR"
  dest="$BIN_DIR/neuronpool"
  if [ "$DRY_RUN" -eq 1 ]; then
    printf 'dry-run: would install to %s\n' "$dest"
    return 0
  fi
  cp "$work/$asset" "$dest.new"
  chmod +x "$dest.new"
  mv -f "$dest.new" "$dest"
  printf 'ok: installed %s\n' "$dest"
}

signed_in() {
  settings="${NEURONPOOL_CONFIG_DIR:-$HOME/.neuronpool}/config.json"
  grep -F '"hostToken"' "$settings" >/dev/null 2>&1 && grep -F "\"$API_URL\"" "$settings" >/dev/null 2>&1
}

someone_watches() {
  [ -t 1 ] || [ -n "${NP_WATCHED:-}" ]
}

start_with_computer() {
  if [ "$SKIP_SERVICE" -eq 1 ]; then return 0; fi
  NEURONPOOL_API_URL="$API_URL" "$dest" install-service || printf 'It will not start by itself when this computer restarts. Start it with: neuronpool serve\n' >&2
}

print_steps() {
  printf '\nSign in: %s login --api %s\n' "$shown" "$API_URL"
  if [ -n "$POOL_CODE" ]; then
    printf 'Join the pool: %s pool join --code %s\n' "$shown" "$POOL_CODE"
  fi
  printf 'Start sharing: %s serve\n' "$shown"
}

finish() {
  dest="$BIN_DIR/neuronpool"
  shown="$dest"
  if [ "$BIN_DIR" = "$HOME/.neuronpool/bin" ]; then shown='~/.neuronpool/bin/neuronpool'; fi
  if [ "$DRY_RUN" -eq 1 ]; then
    if [ -n "$ORG_TOKEN" ]; then
      printf 'dry-run: would run neuronpool login --token <redacted> --api %s\n' "$API_URL"
      if [ -n "$POOL_CODE" ]; then printf 'dry-run: would run neuronpool pool join --code %s\n' "$POOL_CODE"; fi
    fi
    if [ "$SKIP_SERVICE" -eq 0 ]; then
      printf 'dry-run: would run neuronpool install-service\n'
    fi
    if [ -z "$ORG_TOKEN" ]; then print_steps; fi
    return 0
  fi
  if [ -n "$ORG_TOKEN" ]; then
    "$dest" login --token "$ORG_TOKEN" --api "$API_URL"
    if [ -n "$POOL_CODE" ]; then "$dest" pool join --code "$POOL_CODE"; fi
    start_with_computer
    return 0
  fi
  if ! someone_watches; then
    if signed_in; then start_with_computer; else print_steps; fi
    return 0
  fi
  printf '\n'
  if ! signed_in && ! NEURONPOOL_INSTALLER=1 "$dest" login --api "$API_URL"; then
    printf 'NeuronPool is installed, but this computer is not signed in.\n' >&2
    print_steps >&2
    return 1
  fi
  if [ -n "$POOL_CODE" ]; then "$dest" pool join --code "$POOL_CODE" || printf 'Join later with: %s pool join --code %s\n' "$shown" "$POOL_CODE" >&2; fi
  start_with_computer >/dev/null
  rm -rf "$WORK"
  exec "$dest" serve
}

from_source_help() {
  printf '\nerror: no NeuronPool release is published yet at https://github.com/%s/releases\n' "$REPO" >&2
  if [ -n "${VERSION:-}" ]; then
    printf '       (requested version: %s)\n' "$VERSION" >&2
  fi
  printf 'Install from source instead (needs Node 22+ and git):\n' >&2
  printf '  git clone https://github.com/%s.git && cd neuronpool && npm ci\n' "$REPO" >&2
  printf '  export NEURONPOOL_API_URL=%s\n' "$API_URL" >&2
  printf '  npx tsx packages/host-agent/src/cli.ts login        # or: login --token ht-neuronpool-…\n' >&2
  printf '  npx tsx packages/host-agent/src/cli.ts doctor && npx tsx packages/host-agent/src/cli.ts serve\n' >&2
}

PLATFORM=$(detect_platform)
ASSET=$(asset_name "$PLATFORM")
BINARY_URL=$(release_url "$ASSET")
SIG_URL=$(release_url "$ASSET.sig")
PEM_URL=$(release_url "$ASSET.pem")
MANIFEST_URL=$(release_url "manifest.json")
MANIFEST_SIG_URL=$(release_url "manifest.sig")

if [ "$DRY_RUN" -eq 1 ] && [ -z "$VERIFY_DIR" ]; then
  printf 'dry-run: os=%s arch=%s platform=%s\n' "$(os_name)" "$(os_arch)" "$PLATFORM"
  printf 'dry-run: would download %s\n' "$BINARY_URL"
  printf 'dry-run: would download %s\n' "$SIG_URL"
  printf 'dry-run: would download %s\n' "$PEM_URL"
  printf 'dry-run: would download %s\n' "$MANIFEST_URL"
  printf 'dry-run: would download %s\n' "$MANIFEST_SIG_URL"
  printf 'dry-run: would install to %s/neuronpool\n' "$BIN_DIR"
  append_path_once
  finish
  exit 0
fi

if [ -n "$VERIFY_DIR" ]; then
  verify_release "$VERIFY_DIR" "$PLATFORM" "$ASSET"
  exit $?
fi

WORK=$(mktemp -d "${TMPDIR:-/tmp}/neuronpool-install.XXXXXX")
trap 'rm -rf "$WORK"' EXIT INT HUP

printf '==> platform %s  asset %s\n' "$PLATFORM" "$ASSET"
if download "$BINARY_URL" "$WORK/$ASSET"; then :; else
  failed=$?
  if [ "$failed" -eq 22 ] || [ "$failed" -eq 8 ]; then
    from_source_help
  else
    printf 'The download did not finish. Check the internet connection and the free disk space, then run this again.\n' >&2
  fi
  exit 1
fi
if ! download "$MANIFEST_URL" "$WORK/manifest.json"; then
  printf 'This release is incomplete, so it was not installed. Try again later.\n' >&2
  exit 1
fi
if command -v cosign >/dev/null 2>&1; then
  download "$SIG_URL" "$WORK/$ASSET.sig" 2>/dev/null || rm -f "$WORK/$ASSET.sig"
  download "$PEM_URL" "$WORK/$ASSET.pem" 2>/dev/null || rm -f "$WORK/$ASSET.pem"
fi
if [ -n "$RELEASE_PUBKEY" ] || [ -n "$VERIFY_HELPER_SHA256" ]; then
  download "$MANIFEST_SIG_URL" "$WORK/manifest.sig" 2>/dev/null || rm -f "$WORK/manifest.sig"
fi

verify_release "$WORK" "$PLATFORM" "$ASSET"
install_binary "$WORK" "$ASSET"
append_path_once
finish
