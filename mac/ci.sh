#!/bin/sh
# IRIS for macOS - build-server check. Runs on a GitHub macOS runner (.github/workflows/mac.yml) and on any dev Mac.
#
#   sh mac/ci.sh --win-zip <IRIS-Setup_v....zip> --face-dir <window repo folder> [--work <scratch folder>] [--keep]
#
# What it does, in a scratch folder only (nothing under ~/IRIS or /Applications is touched):
#   1 builds the Mac bundle on this Mac (mac/build.mjs) and checks the file against its .sha256
#   2 unpacks the bundle and installs it into <work>/soul, with the app in <work>/apps (the installer's own final checks must pass)
#   3 runs the Mac hook tests with the bundled Python, and asks the bundled agent programs for their version
#   4 checks the app bundle (Info.plist, ad-hoc signature, the folder it points at)
#   5 removes the program, then everything, with the installed uninstall script, and checks what is left
# Exit code 0 = every step passed. --keep leaves the scratch folder for a look.
set -eu
here="$(cd "$(dirname "$0")" && pwd -P)"
repo="$(cd "$here/.." && pwd -P)"
WIN_ZIP=""; FACE_DIR=""; WORK="${TMPDIR:-/tmp}/iris-mac-ci"; KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --win-zip) WIN_ZIP="$2"; shift 2 ;;
    --face-dir) FACE_DIR="$2"; shift 2 ;;
    --work) WORK="$2"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
[ -f "$WIN_ZIP" ] || { echo "--win-zip <file> is required (the Windows bundle the common parts come from)" >&2; exit 2; }
[ -f "$FACE_DIR/package.json" ] || { echo "--face-dir <folder> is required (the window repository)" >&2; exit 2; }
[ "$(uname -s)" = "Darwin" ] || { echo "this check runs on macOS only" >&2; exit 2; }

step() { printf '\n== %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
ok() { printf 'ok: %s\n' "$*"; }

rm -rf "$WORK"; mkdir -p "$WORK"
WORK="$(cd "$WORK" && pwd -P)"
ROOT="$WORK/soul"; APPS="$WORK/apps"; export IRIS_APP_DIR="$APPS"

step "0 unit tests of the Mac installer code"
node --test "$repo/tests/mac-install.test.mjs" >"$WORK/unit.log" 2>&1 || { cat "$WORK/unit.log" >&2; fail "unit tests"; }
ok "unit tests: $(grep -E ' (pass|fail|skipped) [0-9]+$' "$WORK/unit.log" | sed 's/^[^a-z]*//' | tr '\n' ' ')"

step "1 build the Mac bundle"
node "$repo/mac/build.mjs" --win-zip "$WIN_ZIP" --face-dir "$FACE_DIR" --out "$WORK/out" --cache "$WORK/cache"
bundle="$(ls "$WORK"/out/IRIS-Setup-mac-arm64_v*.tar.gz | head -1)"
[ -f "$bundle" ] || fail "no bundle was written"
want="$(awk '{print $1}' "$bundle.sha256")"
have="$(/usr/bin/shasum -a 256 "$bundle" | awk '{print $1}')"
[ "$want" = "$have" ] || fail "the bundle does not match its .sha256"
ok "bundle $(basename "$bundle") $(du -h "$bundle" | awk '{print $1}')"

step "2 install into the scratch folder"
mkdir -p "$WORK/bundle" "$APPS"
/usr/bin/tar -xzf "$bundle" -C "$WORK/bundle"
sh "$WORK/bundle/mac/install.sh" --root "$ROOT" || fail "the installer stopped (exit $?)"
log="$ROOT/_agent/setup/setup.log"
[ -f "$log" ] || fail "no setup log"
if grep -q '\[checks\] 실패' "$log"; then grep '\[checks\] 실패' "$log" >&2; fail "a final check failed"; fi
grep -q '세팅 완료' "$log" || fail "the setup did not reach its end"
ok "installed: $(grep -c '\[checks\] 통과' "$log") final checks passed"
sh "$WORK/bundle/mac/install.sh" --root "$ROOT" >/dev/null || fail "running the installer a second time failed"
ok "second run of the installer"

step "3 hooks and agent programs"
py="$ROOT/_agent/shared/tools/python/bin/python3"
scripts="$ROOT/_agent/claude/scripts"
for t in guard-iris-path block-blanket-kill bg-leftover-guard agy-hook-bridge; do
  "$py" "$scripts/$t.test.py" >"$WORK/hook-$t.log" 2>&1 || { tail -20 "$WORK/hook-$t.log" >&2; fail "hook test $t"; }
  ok "hook test $t: $(tail -1 "$WORK/hook-$t.log")"
done
for a in claude codex; do
  v="$("$ROOT/_agent/shared/shims/$a" --version 2>&1 | head -1)" || fail "$a does not start"
  ok "$a $v"
done
( cd "$ROOT/_agent/shared/tools/face" && "$ROOT/_agent/shared/tools/node/bin/node" -e 'const p=require("node-pty");const t=p.spawn("/bin/sh",["-c","echo pty-ok"],{});let s="";t.onData(d=>s+=d);t.onExit(()=>process.exit(s.includes("pty-ok")?0:1))' ) \
  || fail "the terminal part (node-pty) does not run"
ok "terminal part runs"

step "4 the app"
app="$APPS/IRIS.app"
[ -d "$app" ] || fail "no app was made"
/usr/bin/plutil -lint "$app/Contents/Info.plist" >/dev/null || fail "Info.plist is not valid"
/usr/bin/codesign --verify --deep "$app" 2>/dev/null || fail "the app's ad-hoc signature does not verify"
grep -q "\"root\": *\"$ROOT\"" "$app/Contents/Resources/app/iris-app.json" || fail "the app does not point at the scratch folder"
ok "app: $(/usr/bin/defaults read "$app/Contents/Info.plist" CFBundleIdentifier) $(/usr/bin/defaults read "$app/Contents/Info.plist" CFBundleShortVersionString)"

step "5 uninstall"
mkdir -p "$ROOT/R01-test"; echo keep > "$ROOT/R01-test/a.txt"
( cd "$WORK" && sh "$ROOT/_agent/setup/uninstall.sh" >/dev/null ) || fail "uninstall (program only) failed"
[ ! -e "$app" ] && [ ! -e "$ROOT/_agent/shared/tools/node" ] && [ "$(cat "$ROOT/R01-test/a.txt")" = "keep" ] || fail "uninstall (program only) left the wrong things"
ok "program removed, work kept"
( cd "$WORK" && sh "$ROOT/_agent/setup/uninstall.sh" --all >/dev/null ) || fail "uninstall --all failed"
[ ! -e "$ROOT" ] || fail "uninstall --all left the folder"
ok "everything removed (moved to the Trash)"

[ "$KEEP" = "1" ] || rm -rf "$WORK"
printf '\nall steps passed\n'
