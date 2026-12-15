#!/bin/sh
# IRIS for macOS (Apple silicon) - starts the installer that sits next to this file.
# usage: sh mac/install.sh [--root <folder>] [--offline] [--no-app]
# It unpacks the bundled Node.js into a temporary folder (removed at the end) and runs mac/install.mjs with it.
# Nothing is installed outside the IRIS folder (default: ~/IRIS) and the IRIS app in the Applications folder.
set -e
here="$(cd "$(dirname "$0")" && pwd -P)"
bundle="$(dirname "$here")"

if [ "$(uname -s)" != "Darwin" ] || [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" != "1" ]; then
  echo "IRIS for macOS needs a Mac with Apple silicon (M-series chip)."
  echo "이 설치 프로그램은 애플 실리콘(M 칩) 맥에서만 돕니다."
  exit 2
fi

node_tar="$(ls "$bundle"/payload/runtime-mac/node-v*-darwin-arm64.tar.gz 2>/dev/null | head -1)"
if [ -z "$node_tar" ]; then
  echo "설치 묶음이 온전하지 않습니다(Node.js 부품 없음). 다시 내려받아 주세요."
  exit 3
fi

tmp="$(mktemp -d "${TMPDIR:-/tmp}/iris-setup.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT INT TERM
/usr/bin/tar -xzf "$node_tar" -C "$tmp" --strip-components 1
# Run natively on Apple silicon even when this shell was started under Rosetta.
if [ "$(uname -m)" = "arm64" ]; then
  "$tmp/bin/node" "$here/install.mjs" ${1+"$@"}
else
  /usr/bin/arch -arm64 "$tmp/bin/node" "$here/install.mjs" ${1+"$@"}
fi
