#!/usr/bin/env python3
"""선택한 구독 계정의 사용 가능 여부만 확인한다. 모델을 호출하지 않는다."""
import sys, json, os, pathlib, subprocess

def gate_root():
    folder = pathlib.Path(__file__).resolve().parent
    if folder.name == "tools" and folder.parent.name == "claude" and folder.parent.parent.name == "_agent":
        return folder.parents[2]
    return pathlib.Path(os.environ.get("IRIS_ROOT") or r"C:\IRIS")

def official_mode():
    setup = gate_root() / "_agent" / "setup"
    flag = setup / "iris-gate-mode.json"
    receipt = setup / "package-receipt.json"
    if flag.exists():
        m = json.loads(flag.read_text(encoding="utf-8-sig"))
        if m.get("version") != 1 or m.get("mode") not in ("official","legacy"):
            raise ValueError("invalid gate setting")
        return m["mode"] == "official"
    return receipt.exists() and json.loads(receipt.read_text(encoding="utf-8-sig")).get("env",{}).get("gateMode") == "official"

def official_ready():
    root = gate_root()
    tools = root / "_agent" / "shared" / "tools"
    node = tools / "node" / "node.exe"
    helper = tools / "face" / "daemon" / "official-tool.mjs"
    env = dict(os.environ, IRIS_ROOT=str(root), CODEX_HOME=str(root / "_agent" / "codex"))
    for name in ("NODE_OPTIONS","IRIS_FACE_STATE","OPENAI_API_KEY","OPENAI_BASE_URL","CHATGPT_BASE_URL","TEAMCLAUDE_CONFIG"):
        env.pop(name,None)
    if not node.is_file() or not helper.is_file():
        return False, "gate-missing"
    r = subprocess.run([str(node),str(helper)],env=env,cwd=tools,timeout=25,stdin=subprocess.DEVNULL,
                       stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
    info = json.loads(r.stdout)
    if r.returncode == 0 and info.get("ok") is True:
        return True,"ok"
    reason = info.get("reason")
    return False, reason if reason in ("changed","login-required","limit") else "unavailable"

def line(r):
    if r["kind"] == "ready":
        return f"codex=ready accounts={','.join(r['accounts'])}"
    return f"codex=none reason={r['reason']}"

def readiness(cli_check=True):
    try:
        ok,reason = official_ready() if official_mode() else (False,"wrong-mode")
    except (ValueError, OSError, TypeError, KeyError, AttributeError, subprocess.SubprocessError):
        ok,reason=False,"gate-unavailable"
    return {"kind":"ready" if ok else "none","ok":ok,"accounts":["selected"] if ok else [],
            "reason":reason,"credit":None,"raw":[],"official":True}

def codex_accounts():
    r = readiness(cli_check=False)
    return r["ok"], r["accounts"], r["reason"], r["raw"]


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    argv = sys.argv[1:]
    r = readiness()
    if "--json" in argv:
        print(json.dumps({"ready":r["ok"], "mode":"plan" if r["ok"] else None, "accounts":r["accounts"],
                          "reason": r["reason"], "credit": r["credit"], "raw": r["raw"]}, ensure_ascii=False, indent=1))
    print(line(r))
    return 0 if r["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
