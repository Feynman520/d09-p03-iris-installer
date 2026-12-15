#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""맥 판 경로 가드(guard-iris-path.py)의 시험. 맥(또는 리눅스)에서 돌린다: python3 guard-iris-path.test.py
윈도우에서는 건너뛴다(윈도우 판의 시험은 payload-src/policy/hooks/guard-iris-path.test.py).
임시 폴더에 가짜 IRIS 루트를 만들어 가드를 실제로 띄운다. 끝나면 임시 폴더를 지운다.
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
GUARD = os.path.join(HERE, "guard-iris-path.py")
T = os.path.realpath(tempfile.mkdtemp(prefix="iris-guard-"))
HOME = os.path.join(T, "home")
ROOT = os.path.join(HOME, "IRIS")
R01 = os.path.join(ROOT, "R01-교사(Teacher)")
D01 = os.path.join(R01, "D01-수업(Class)")
for d in (D01, os.path.join(ROOT, "_agent", "claude", "scripts"), os.path.join(ROOT, "_trash"), os.path.join(T, "out")):
    os.makedirs(d)
for f in ("AGENTS.md", "IRIS-MAP.html"):
    open(os.path.join(ROOT, f), "w").close()
# 안티그래비티의 계정 폴더처럼: 다른 홈 폴더 안의 연결로 루트에 닿는다
ACCT = os.path.join(T, "acct")
os.makedirs(ACCT)
os.symlink(ROOT, os.path.join(ACCT, "IRIS"))

passed = failed = 0


def run(payload, home=HOME, root=ROOT, raw=None):
    env = dict(os.environ, HOME=home)
    if root:
        env["IRIS_ROOT"] = root
    else:
        env.pop("IRIS_ROOT", None)
    data = raw if raw is not None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
    r = subprocess.run([sys.executable, GUARD], input=data, capture_output=True, env=env, timeout=20)
    out = r.stdout.decode("utf-8", "replace").strip()
    denied = False
    if out:
        try:
            denied = json.loads(out.splitlines()[-1])["hookSpecificOutput"]["permissionDecision"] == "deny"
        except Exception:
            denied = False
    return denied, r.returncode, out


def case(name, want_deny, payload, **kw):
    global passed, failed
    denied, code, out = run(payload, **kw)
    if denied == want_deny and code == 0:
        passed += 1
    else:
        failed += 1
        print("FAIL", name, "want", "deny" if want_deny else "allow", "got", "deny" if denied else "allow", "exit", code, out[:160])


def write(p, tool="Write"):
    return {"tool_name": tool, "tool_input": {"file_path": p}, "cwd": ROOT}


def sh(cmd, cwd):
    return {"tool_name": "Bash", "tool_input": {"command": cmd}, "cwd": cwd}


# --- Write · Edit
case("write inside an existing folder", False, write(os.path.join(D01, "a.md")))
case("A kanji in the path", True, write(os.path.join(ROOT, "R01-教師", "a.md")))
case("A kana in the path", True, write(os.path.join(R01, "ノート", "a.md")))
case("B top folder does not exist", True, write(os.path.join(ROOT, "R09-없는폴더(None)", "a.md")))
case("C new code folder made implicitly", True, write(os.path.join(R01, "D02-새폴더(New)", "a.md")))
case("C new group-prefixed code folder", True, write(os.path.join(R01, "〖교재〗D03-물리(Physics)", "a.md")))
case("new plain subfolder is fine", False, write(os.path.join(R01, "notes", "a.md")))
case("D new loose file in the root", True, write(os.path.join(ROOT, "stray.txt")))
case("D allowed new root document", False, write(os.path.join(ROOT, "IRIS-새문서.md")))
case("D existing root file can be rewritten", False, write(os.path.join(ROOT, "IRIS-MAP.html")))
case("D Edit of a missing root file is not this rule", False, write(os.path.join(ROOT, "stray.txt"), tool="Edit"))
case("exempt _agent", False, write(os.path.join(ROOT, "_agent", "x", "y.txt")))
case("exempt _trash", False, write(os.path.join(ROOT, "_trash", "2026", "教師.txt")))
case("outside the root", False, write(os.path.join(T, "out", "x.txt")))
case("upper/lower case spelling of the root", True, write(os.path.join(HOME, "iris", "stray.txt")))
case("root reached through a link (account home)", True, write(os.path.join(ACCT, "IRIS", "stray.txt")), home=ACCT)
case("root found from the file place when IRIS_ROOT is missing: outside path allowed", False, write(os.path.join(T, "out", "y.txt")), root=None)

# --- shell
case("redirect to a loose root file (cwd = root)", True, sh("echo hi > stray.txt", ROOT))
case("redirect inside a project folder (cwd = root)", False, sh("echo hi > 'R01-교사(Teacher)/notes.txt'", ROOT))
case("cd to root then curl -o", True, sh('cd "%s" && curl -s -o out.json https://example.com/a' % ROOT, T))
case("cd ~/IRIS then touch", True, sh("cd ~/IRIS && touch a.txt", T))
case("redirect to $HOME/IRIS/file", True, sh('echo hi > "$HOME/IRIS/b.txt"', T))
case("redirect to ${HOME}/IRIS/file", True, sh('echo hi > "${HOME}/IRIS/b.txt"', T))
case("tee to ~/IRIS/file", True, sh("date | tee ~/IRIS/c.txt", T))
case("cp into the root", True, sh('cp /tmp/x.bin "%s/"' % ROOT, T))
case("python inline open(w) at the root", True, sh("python3 -c \"open('d.txt','w').write('x')\"", ROOT))
case("redirect to an absolute path outside (cwd = root)", False, sh("echo hi > /tmp/iris-guard-x.txt", ROOT))
case("redirect to /dev/null (cwd = root)", False, sh("ls > /dev/null 2>&1", ROOT))
case("mkdir under a missing top folder", True, sh('mkdir -p "%s/R09-없는(None)/sub"' % ROOT, T))
case("mkdir under a missing top folder via ~", True, sh("mkdir -p ~/IRIS/R09-없는/sub", T))
case("reading under a missing top folder is not blocked", False, sh('ls "%s/R09-없는(None)"' % ROOT, T))
case("kanji folder in a shell path", True, sh('mkdir "%s/R01-教師"' % ROOT, T))
case("plain read in an existing folder", False, sh('cat "%s/a.md"' % D01, T))
case("command that never mentions the root, cwd outside", False, sh("echo hi > stray.txt", T))
case("allowed new root document by redirect", False, sh("echo x > IRIS-노트.md", ROOT))
case("root through the account-home link: cd ~/IRIS then touch", True, sh("cd ~/IRIS && touch e.txt", T), home=ACCT)

# --- broken input = quiet pass
denied, code, out = run(None, raw=b"not json")
if not denied and code == 0 and out == "":
    passed += 1
else:
    failed += 1
    print("FAIL broken input", code, out[:80])

shutil.rmtree(T, ignore_errors=True)
print("%d PASS / %d FAIL" % (passed, failed))
sys.exit(1 if failed else 0)
