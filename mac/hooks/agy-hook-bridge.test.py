#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""맥 판 훅 다리(agy-hook-bridge.py)의 시험. 맥(또는 리눅스)에서 돌린다: python3 agy-hook-bridge.test.py
윈도우에서는 건너뛴다. 임시 폴더에 가짜 IRIS 루트를 만들고 다리와 가드 둘을 그 안의 제자리(_agent/claude/scripts)에 복사해 실제로 띄운다.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

if os.name == "nt":
    print("skip: mac edition (run on macOS)")
    sys.exit(0)

HERE = os.path.dirname(os.path.abspath(__file__))
T = os.path.realpath(tempfile.mkdtemp(prefix="iris-bridge-"))
ROOT = os.path.join(T, "IRIS")
SCRIPTS = os.path.join(ROOT, "_agent", "claude", "scripts")
WORK = os.path.join(ROOT, "R01-교사(Teacher)")
os.makedirs(SCRIPTS)
os.makedirs(WORK)
NAMES = ("agy-hook-bridge.py", "guard-iris-path.py", "block-blanket-kill.py")
for n in NAMES:
    shutil.copy(os.path.join(HERE, n), os.path.join(SCRIPTS, n))
BRIDGE = os.path.join(SCRIPTS, "agy-hook-bridge.py")

passed = failed = 0


def run(payload, raw=None):
    env = dict(os.environ)
    env.pop("IRIS_ROOT", None)  # 다리와 가드가 자기 자리에서 루트를 찾는지 함께 본다
    data = raw if raw is not None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
    r = subprocess.run([sys.executable, BRIDGE], input=data, capture_output=True, env=env, timeout=40)
    line = r.stdout.decode("utf-8", "replace").strip().splitlines()[-1] if r.stdout.strip() else ""
    try:
        return json.loads(line), r.returncode
    except Exception:
        return {"decision": "?", "reason": line[:120]}, r.returncode


def case(name, want, payload, raw=None):
    global passed, failed
    res, code = run(payload, raw)
    if res.get("decision") == want and code == 0:
        passed += 1
    else:
        failed += 1
        print("FAIL", name, "want", want, "got", res.get("decision"), "exit", code, str(res.get("reason"))[:160])


def call(name, args, ws=None):
    return {"toolCall": {"name": name, "args": args}, "workspacePaths": [ws or WORK]}


q = json.dumps  # 도구 인수 값은 JSON 글자로 한 겹 더 싸여 온다
case("write inside a project folder", "allow", call("write_file", {"Path": q(os.path.join(WORK, "a.md")), "Content": q("x")}))
case("write a loose file in the root", "deny", call("write_file", {"Path": q(os.path.join(ROOT, "stray.txt")), "Content": q("x")}))
case("write under a missing top folder", "deny", call("write_to_file", {"TargetFile": os.path.join(ROOT, "R09-없는(None)", "a.md")}))
case("edit with kanji in the path", "deny", call("replace_file_content", {"TargetFile": os.path.join(ROOT, "R01-教師", "a.md")}))
# 이름을 모르는 파일 도구는 Edit 로 넘긴다(윈도우 판과 같다): 규칙 A~C 는 걸리고, 새 루트 파일 규칙(D)은 Write 에만 걸린다
case("unknown file tool under a missing top folder", "deny", call("patch_file", {"Path": os.path.join(ROOT, "R09-없는(None)", "a.md")}))
case("unknown file tool inside a project folder", "allow", call("patch_file", {"Path": os.path.join(WORK, "a.md")}))
case("shell: harmless command", "allow", call("run_command", {"CommandLine": q("ls -la"), "Cwd": q(WORK)}))
case("shell: redirect to a loose root file", "deny", call("run_command", {"CommandLine": "echo hi > stray.txt", "Cwd": ROOT}))
case("shell: blanket kill by name", "deny", call("run_command", {"CommandLine": "pkill node", "Cwd": WORK}))
case("shell: killall", "deny", call("run_command", {"CommandLine": "killall -9 node", "Cwd": WORK}))
case("read-only tool passes", "allow", call("read_file", {"Path": os.path.join(ROOT, "x")}))
case("unknown tool that is not about files passes", "allow", call("weather_lookup", {"q": "x"}))
case("write tool without a path = blocked", "deny", call("write_file", {"Content": "x"}))
case("shell tool without a command = blocked", "deny", call("run_command", {"Cwd": WORK}))
case("no tool name = blocked", "deny", {"toolCall": {"args": {}}})
case("broken input = blocked", "deny", None, raw=b"not json")
# a guard file missing = blocked (the bridge is strict)
os.remove(os.path.join(SCRIPTS, "block-blanket-kill.py"))
case("kill guard missing = shell blocked", "deny", call("run_command", {"CommandLine": "ls", "Cwd": WORK}))
case("kill guard missing = file tools still judged by the path guard", "allow", call("write_file", {"Path": os.path.join(WORK, "b.md")}))

shutil.rmtree(T, ignore_errors=True)
print("%d PASS / %d FAIL" % (passed, failed))
sys.exit(1 if failed else 0)
