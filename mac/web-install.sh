#!/bin/sh
# IRIS for macOS (Apple silicon) - one-line installer.
#
#   curl -fsSL https://iris-workspace.com/mac/install.sh | sh
#
# What it does: downloads the IRIS bundle, checks its SHA-256, unpacks it into a temporary folder,
# runs the installer inside it (mac/install.sh) and removes the temporary folder.
# What it changes on this Mac: the IRIS folder (default ~/IRIS) and the IRIS app in the Applications folder.
# It does not use sudo, does not touch shell profiles and does not install anything system-wide.
#
# The three values below are filled in when a release is published.
# For a rehearsal they can be given from outside: IRIS_BUNDLE_URL, IRIS_BUNDLE_SHA256, IRIS_BUNDLE_MIRROR.
set -eu

URL="${IRIS_BUNDLE_URL:-__IRIS_BUNDLE_URL__}"
SHA="${IRIS_BUNDLE_SHA256:-__IRIS_BUNDLE_SHA256__}"
MIRROR="${IRIS_BUNDLE_MIRROR:-__IRIS_BUNDLE_MIRROR__}"

say() { printf '%s\n' "$*"; }
fail() { say ""; say "설치를 시작하지 못했습니다: $*"; exit 1; }

[ "$(uname -s)" = "Darwin" ] || fail "이 설치 방법은 맥(macOS)용입니다. 윈도우는 홈페이지의 윈도우용 내려받기를 써 주세요."
[ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = "1" ] || fail "애플 실리콘(M 칩) 맥에서만 설치할 수 있습니다. 인텔 맥은 지원하지 않습니다."
case "$URL" in __*) fail "내려받을 주소가 들어 있지 않습니다. 홈페이지의 설치 안내에 있는 한 줄을 그대로 써 주세요." ;; esac
case "$SHA" in __*|"") fail "확인 값(SHA-256)이 들어 있지 않습니다. 홈페이지의 설치 안내에 있는 한 줄을 그대로 써 주세요." ;; esac

# about 0.5 GB to download, about 2 GB installed
free_kb="$(df -k "$HOME" | awk 'NR==2 {print $4}')"
if [ -n "$free_kb" ] && [ "$free_kb" -lt 4194304 ]; then fail "남은 저장 공간이 4GB 보다 적습니다. 공간을 비운 뒤 다시 실행해 주세요."; fi

tmp="$(mktemp -d "${TMPDIR:-/tmp}/iris-get.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT INT TERM
file="$tmp/iris.tar.gz"

say "IRIS 를 내려받습니다(약 450MB)."
if ! curl -fL --retry 2 --connect-timeout 20 --progress-bar -o "$file" "$URL"; then
  case "$MIRROR" in
    __*|"") fail "내려받지 못했습니다. 인터넷 연결을 확인한 뒤 다시 실행해 주세요." ;;
    *) say "다른 주소에서 다시 받습니다."
       curl -fL --retry 2 --connect-timeout 20 --progress-bar -o "$file" "$MIRROR" || fail "내려받지 못했습니다. 인터넷 연결을 확인한 뒤 다시 실행해 주세요." ;;
  esac
fi

got="$(/usr/bin/shasum -a 256 "$file" | awk '{print $1}')"
if [ "$got" != "$SHA" ]; then
  fail "받은 파일이 원본과 다릅니다(확인 값 불일치). 다시 실행해 주세요. 계속 같으면 홈페이지에 알려 주세요."
fi
say "받은 파일을 확인했습니다."

mkdir "$tmp/bundle"
/usr/bin/tar -xzf "$file" -C "$tmp/bundle"
rm -f "$file"
[ -f "$tmp/bundle/mac/install.sh" ] || fail "받은 묶음이 온전하지 않습니다. 다시 실행해 주세요."

if [ "${IRIS_NO_OPEN:-0}" = "1" ]; then
  sh "$tmp/bundle/mac/install.sh" ${1+"$@"}
else
  sh "$tmp/bundle/mac/install.sh" --open ${1+"$@"}
fi
