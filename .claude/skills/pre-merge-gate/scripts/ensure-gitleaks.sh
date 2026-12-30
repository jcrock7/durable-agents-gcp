#!/usr/bin/env bash
set -euo pipefail

VERSION="8.21.2"

if found="$(command -v gitleaks 2>/dev/null || true)" && [[ -n "$found" ]] && [[ -x "$found" ]]; then
  printf '%s\n' "$found"
  exit 0
fi

cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}/gitleaks/${VERSION}"
cached_bin="${cache_dir}/gitleaks"
if [[ -x "$cached_bin" ]]; then
  printf '%s\n' "$cached_bin"
  exit 0
fi

os="$(uname -s)"
arch="$(uname -m)"
case "${os}:${arch}" in
  Linux:x86_64|Linux:amd64)
    platform="linux_x64"
    expected_sha="5bc41815076e6ed6ef8fbecc9d9b75bcae31f39029ceb55da08086315316e3ba"
    ;;
  Linux:aarch64|Linux:arm64)
    platform="linux_arm64"
    expected_sha="654c935542c89f565aabe7bf7c6c500830f116c114f0aeb509d2460c1ac2e6da"
    ;;
  Darwin:x86_64)
    platform="darwin_x64"
    expected_sha="5b42c6e4b1fd693eaeb2b5b7faa5f17a1434299d4deb2de63d4b2efd7c753128"
    ;;
  Darwin:arm64)
    platform="darwin_arm64"
    expected_sha="cad3de5dc9a4d5447d967a70a4d49499c557f04db028274cc324f9ff983f6502"
    ;;
  *)
    printf 'unsupported platform: %s/%s\n' "$os" "$arch" >&2
    exit 1
    ;;
esac

if ! command -v curl >/dev/null 2>&1; then
  printf 'could not download gitleaks: curl is not installed\n' >&2
  exit 1
fi

base_url="${GITLEAKS_BASE_URL:-https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}}"
archive="gitleaks_${VERSION}_${platform}.tar.gz"
url="${base_url%/}/${archive}"

tmp_dir="$(mktemp -d)"
cleanup() {
  rm -rf "$tmp_dir"
}
trap cleanup EXIT

archive_path="${tmp_dir}/${archive}"
if ! curl -fsSL -o "$archive_path" "$url"; then
  printf 'could not download gitleaks from %s\n' "$url" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  actual_sha="$(sha256sum "$archive_path" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  actual_sha="$(shasum -a 256 "$archive_path" | awk '{print $1}')"
else
  printf 'checksum verification failed: neither sha256sum nor shasum is installed\n' >&2
  exit 1
fi

if [[ "$actual_sha" != "$expected_sha" ]]; then
  printf 'gitleaks checksum mismatch: expected %s, got %s\n' "$expected_sha" "$actual_sha" >&2
  exit 1
fi

tar -xzf "$archive_path" -C "$tmp_dir" gitleaks
if [[ ! -f "${tmp_dir}/gitleaks" ]]; then
  printf 'gitleaks binary missing from archive %s\n' "$archive" >&2
  exit 1
fi

mkdir -p "$cache_dir"
chmod +x "${tmp_dir}/gitleaks"
mv "${tmp_dir}/gitleaks" "$cached_bin"
printf '%s\n' "$cached_bin"
