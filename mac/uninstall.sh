#!/bin/sh
# IRIS for macOS - uninstall.
#
#   sh ~/IRIS/_agent/setup/uninstall.sh            removes the program; keeps your work folders, chats and settings
#   sh ~/IRIS/_agent/setup/uninstall.sh --all      also moves the whole IRIS folder to the Trash
#
# Without --all it removes only what the installer put there and can put back:
#   the IRIS app (only if this installer made it), and the bundled tools under _agent/shared/tools, shims and venvs.
#   Your chat list, settings and add-on modules (kept inside the window's folder) stay where they are.
# Nothing is erased for good: removed things are moved to the Trash (~/.Trash), so they can be put back.
set -eu
here="$(cd "$(dirname "$0")" && pwd -P)"
ROOT="${IRIS_ROOT_OVERRIDE:-$(cd "$here/../.." && pwd -P)}"
ALL=0
[ "${1:-}" = "--all" ] && ALL=1

say() { printf '%s\n' "$*"; }
[ -f "$ROOT/soul-state.json" ] && [ -d "$ROOT/_agent" ] || { say "IRIS 폴더가 아닙니다: $ROOT"; exit 2; }

# IRIS must not be running out of this folder.
pidfile="$ROOT/_agent/shared/tools/face/state/daemon.pid"
if [ -f "$pidfile" ]; then
  pid="$(tr -cd '0-9' < "$pidfile")"
  if [ -n "$pid" ] && ps -o command= -p "$pid" 2>/dev/null | grep -q "$ROOT/_agent/shared/tools/face/daemon/server.mjs"; then
    say "IRIS 가 실행 중입니다. IRIS 를 끝낸 뒤(창의 전원 단추 또는 Cmd+Q) 다시 실행해 주세요."
    exit 3
  fi
fi

stamp="$(date +%Y%m%d-%H%M%S)"
bin="$HOME/.Trash/IRIS-uninstall-$stamp"
mkdir -p "$bin"
move() { [ -e "$1" ] || return 0; mv "$1" "$bin/$2" && say "  휴지통으로 옮김: $1"; }

# the app: only the one this installer built for this folder
for app in "/Applications/IRIS.app" "$HOME/Applications/IRIS.app" ${IRIS_APP_DIR:+"$IRIS_APP_DIR/IRIS.app"}; do
  marker="$app/Contents/Resources/app/iris-app.json"
  if [ -f "$marker" ] && grep -q "\"root\": *\"$ROOT\"" "$marker"; then move "$app" "IRIS.app"; fi
done

if [ "$ALL" = "1" ]; then
  move "$ROOT" "IRIS-folder"
  say ""
  say "IRIS 폴더 전체를 휴지통으로 옮겼습니다. 되돌리려면 휴지통에서 꺼내면 됩니다."
  say "클로드 로그인 정보는 맥의 키체인에 남아 있습니다. 지우려면 '키체인 접근' 앱에서 'Claude Code' 로 찾아 지워 주세요."
  gate="$HOME/Library/Application Support/IRIS"
  if [ -d "$gate" ]; then
    say "계정마다 따로 둔 로그인 폴더는 그대로 남아 있습니다: $gate"
    say "다시 설치하면 이어서 쓰고, 필요 없으면 그 폴더를 휴지통으로 옮기면 됩니다."
  fi
  exit 0
fi

# The window keeps your chat list, settings and add-on modules inside its own folder: set them aside, then put them back.
face="$ROOT/_agent/shared/tools/face"
keep="$ROOT/_agent/shared/face-keep-$stamp"
for d in state modules; do
  if [ -d "$face/$d" ]; then mkdir -p "$keep"; mv "$face/$d" "$keep/$d"; fi
done
move "$ROOT/_agent/shared/tools" "tools"
if [ -d "$keep" ]; then
  mkdir -p "$face"
  for d in state modules; do [ -d "$keep/$d" ] && mv "$keep/$d" "$face/$d"; done
  rmdir "$keep" 2>/dev/null || true
fi
move "$ROOT/_agent/shared/shims" "shims"
move "$ROOT/_agent/runtime/venvs" "venvs"
say ""
say "IRIS 프로그램을 지웠습니다. 작업 폴더, 대화 기록, 설정은 그대로 남아 있습니다: $ROOT"
say "다시 설치하면 남은 자료를 그대로 이어서 씁니다. 전부 지우려면 이 폴더를 휴지통으로 옮기면 됩니다."
