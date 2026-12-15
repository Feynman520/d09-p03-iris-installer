# -*- coding: utf-8 -*-
"""block-blanket-kill.py (macOS) test. Run: python3 block-blanket-kill.test.py

Starts a throwaway listener to stand in for nothing real: the PID cases use a fake pid file in a temp soul.
"""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

SCRIPT = str(Path(__file__).resolve().with_name("block-blanket-kill.py"))

tmp = tempfile.mkdtemp(prefix="iris-bbk-")
state = Path(tmp) / "_agent" / "shared" / "tools" / "face" / "state"
state.mkdir(parents=True)
FAKE = 4242421
(state / "daemon.pid").write_text(str(FAKE) + "\n", encoding="utf-8")
env = dict(os.environ, IRIS_ROOT=tmp)
env.pop("IRIS_FACE_STATE", None)

cases = [
    ("A deny: pkill node", True, "pkill node"),
    ("A deny: pkill -f claude", True, "pkill -9 -f claude"),
    ("A deny: killall Electron", True, "killall Electron"),
    ("A deny: pgrep | xargs kill", True, "pgrep node | xargs kill -9"),
    ("A deny: kill $(pgrep ...)", True, "kill -9 $(pgrep -f python3)"),
    ("A allow: pgrep only", False, "pgrep -fl node"),
    ("A allow: pkill by unique script", False, "pkill -f /tmp/my-own-server.js"),
    ("B deny: api/shutdown", True, "curl -X POST http://127.0.0.1:3458/api/shutdown"),
    ("B deny: kill by port", True, "kill $(lsof -nP -iTCP:3458 -sTCP:LISTEN -t)"),
    ("B deny: kill via pid file", True, "kill $(cat ~/IRIS/_agent/shared/tools/face/state/daemon.pid)"),
    ("B deny: kill protected pid", True, "kill %d" % FAKE),
    ("B deny: kill -9 protected pid", True, "kill -9 %d" % FAKE),
    ("B allow: kill own pid", False, "kill 99999"),
    ("B allow: read the port", False, "lsof -nP -iTCP:3458 -sTCP:LISTEN"),
    ("allow: plain command", False, "ls -la && echo 3458"),
]

bad = 0
for name, expect_deny, command in cases:
    payload = json.dumps({"tool_name": "Bash", "tool_input": {"command": command}})
    r = subprocess.run([sys.executable, SCRIPT], input=payload, capture_output=True, text=True, env=env)
    denied = '"permissionDecision": "deny"' in r.stdout
    ok = (denied == expect_deny) and r.returncode == 0
    print(("PASS " if ok else "FAIL ") + name)
    bad += 0 if ok else 1

print("%d PASS / %d FAIL" % (len(cases) - bad, bad))
sys.exit(1 if bad else 0)
