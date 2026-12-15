#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""PreToolUse guard for macOS (same job as block-blanket-kill.ps1 on Windows).

Blocks two kinds of process kills that take down every agent session on this Mac at once:
  A) name-based blanket kills (pkill / killall / "pgrep ... | xargs kill") of shared program names.
  B) kills aimed at the IRIS daemon (port 3458): by port, by its pid file, by its script name,
     by its PID or its wrapper parent's PID, and POST /api/shutdown.
Reads the hook JSON on stdin; prints a deny decision or nothing. Any error = allow (exit 0).
Test: python3 block-blanket-kill.test.py (next to this file)
"""
import json
import os
import re
import subprocess
import sys

PORTS = ("3458",)
NAMES = r"(node|claude|codex|electron|iris|python|python3|bash|zsh|sh|agy|antigravity)"

A_REASON = (
    "BLOCKED - IRIS global rule: name-based blanket process kill is forbidden "
    "(killing every 'node' also kills the IRIS daemon and every agent session on this Mac). "
    "Kill only a process you started and whose PID you recorded: kill <PID>. "
    "If you lost the PID, identify exactly one process first (e.g. `lsof -nP -iTCP:<port> -sTCP:LISTEN -t` "
    "or `pgrep -f <unique script path>`), then kill that one PID."
)
B_REASON = (
    "BLOCKED - IRIS global rule: this command targets the IRIS daemon (port 3458), the parent of ALL "
    "IRIS sessions - stopping it closes every session and the window at once, including yours. "
    "To apply new daemon code, save the files and ask the user to restart IRIS from its power button."
)


def deny(reason):
    out = {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                  "permissionDecisionReason": reason}}
    sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
    sys.exit(0)


def soul_root():
    env = os.environ.get("IRIS_ROOT")
    if env:
        return env
    # this file lives in <root>/_agent/claude/scripts/
    here = os.path.dirname(os.path.abspath(__file__))
    return os.path.abspath(os.path.join(here, "..", "..", ".."))


def run(args):
    try:
        r = subprocess.run(args, capture_output=True, text=True, timeout=5)
        return r.stdout or ""
    except Exception:
        return ""


def protected_pids():
    pids = set()
    for port in PORTS:
        for line in run(["/usr/sbin/lsof", "-nP", "-iTCP:" + port, "-sTCP:LISTEN", "-t"]).split():
            if line.isdigit():
                pids.add(int(line))
    files = []
    state = os.environ.get("IRIS_FACE_STATE")
    if state:
        files.append(os.path.join(state, "daemon.pid"))
    files.append(os.path.join(soul_root(), "_agent", "shared", "tools", "face", "state", "daemon.pid"))
    for f in files:
        try:
            with open(f, "r", encoding="utf-8") as fh:
                v = fh.readline().strip()
            if v.isdigit():
                pids.add(int(v))
        except Exception:
            pass
    # wrapper parents (the app or shell that launched the daemon): killing them takes the daemon down too
    for pid in list(pids):
        parent = run(["/bin/ps", "-o", "ppid=", "-p", str(pid)]).strip()
        if parent.isdigit() and int(parent) > 1:
            pids.add(int(parent))
    return {p for p in pids if p > 1}


def main():
    try:
        data = json.loads(sys.stdin.read() or "{}")
    except Exception:
        return
    cmd = (data.get("tool_input") or {}).get("command")
    if not isinstance(cmd, str) or not cmd.strip():
        return

    # ---- A) name-based blanket kill ----
    if re.search(r"(?i)\b(pkill|killall)\b[^\r\n;|&]*\b" + NAMES + r"\b", cmd):
        deny(A_REASON)
    if re.search(r"(?i)\b(pgrep|pidof)\b[^\r\n;&]*\b" + NAMES + r"\b[^\r\n;&]*\|\s*xargs\s+(-\S+\s+)*kill", cmd):
        deny(A_REASON)
    if re.search(r"(?i)\bkill\b[^\r\n;|&]*(\$\(|`)\s*(pgrep|pidof)\b[^\r\n)`]*\b" + NAMES + r"\b", cmd):
        deny(A_REASON)
    if re.search(r"(?i)osascript[^\r\n]*quit\s+app(lication)?\s+\\?[\"']IRIS", cmd):
        deny(B_REASON)

    # ---- B) kills aimed at the IRIS daemon ----
    if re.search(r"(?i)/api/shutdown", cmd):
        deny(B_REASON)
    kill_verb = re.search(r"(?i)(\bkill\s+(-\w+\s+)*[\d$`]|\bkill\s+-\d+|process\.kill\s*\(|os\.kill\s*\(|\.kill\s*\(|\bxargs\s+(-\S+\s+)*kill\b)", cmd)
    if not kill_verb:
        return
    if re.search(r"(?i)(:345[8]\b|-iTCP:345[8]\b|\b345[8]\b[^\r\n]*\blsof\b|\blsof\b[^\r\n]*\b345[8]\b)", cmd):
        deny(B_REASON)
    if re.search(r"(?i)daemon\.pid", cmd):
        deny(B_REASON)
    if re.search(r"(?i)(daemon/+server\.mjs|iris-face|IRIS\.app)", cmd):
        deny(B_REASON)
    prot = protected_pids()
    if prot:
        for m in re.finditer(r"(?<![\w.])\d{2,7}(?![\w.])", cmd):
            n = int(m.group(0))
            if n in prot:
                deny(B_REASON + " (PID %d is protected: %s)" % (n, ", ".join(str(p) for p in sorted(prot))))


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception:
        pass
    sys.exit(0)
