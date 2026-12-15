"""Use fake output and never run Codex."""
import importlib.util,json,pathlib,sys

tools = pathlib.Path(sys.argv[1])
mode = sys.argv[2]
rest = sys.argv[3:]
sys.argv = ["gen-image.py"]

spec = importlib.util.spec_from_file_location("gen_image", tools / "gen-image.py")
g = importlib.util.module_from_spec(spec)
spec.loader.exec_module(g)

if mode=="manual":
    helper = g.load_codex_ready()
    helper.official_ready = lambda: (True, "ok")
    g.load_codex_ready = lambda: helper
    class ManualPopen:
        def __init__(self, cmd, **kwargs):
            assert cmd[-1] == "-" and "PROMPT-TEXT" not in cmd
            self.returncode = 0
        def communicate(self, input=None, timeout=None):
            assert input and b"PROMPT-TEXT" in input
            return json.dumps({"type":"thread.started","thread_id":rest[0]}).encode(), b""
    g.subprocess.Popen = ManualPopen
    ok, _ = g.gen_codex("PROMPT-TEXT","1024x1024","high",[],tools / "out.png",False)
    print(json.dumps({"ok":ok}))
elif mode == "cmd":
    seen = {}

    class FakePopen:
        def __init__(self, cmd, **kw):
            seen["cmd"] = [str(c) for c in cmd]
            self.returncode = 1

        def communicate(self,input=None,timeout=None):
            assert input and b"PROMPT-TEXT" in input
            return b"", b"fake codex"

        def kill(self):
            pass

    helper = g.load_codex_ready()
    helper.official_ready = lambda: (True, "ok")
    g.load_codex_ready = lambda: helper
    g.subprocess.Popen = FakePopen
    ok, res = g.gen_codex("PROMPT-TEXT", "1024x1024", "high", rest, tools / "out.png", False)
    print(json.dumps({"ok": ok, "res": res, "cmd": seen.get("cmd")}))
else:
    sys.exit(2)
