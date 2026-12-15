"""IRIS Gate에서 선택한 Codex 구독 계정으로 그림을 만든다.
--check 옵션을 사용하면 그림을 만들지 않고 연결 여부만 확인한다.
크기는 비율을 기준으로 요청하며 실제 픽셀 수가 다르면 결과에 표시한다.
"""
import sys, os, re, json, time, uuid, shutil, pathlib, argparse, subprocess, importlib.util
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.stderr.reconfigure(encoding="utf-8", errors="replace")

TOOLS_DIR = pathlib.Path(__file__).resolve().parent
CODEX_TIMEOUT = 600

def log(msg):
    print(msg, flush=True)


def png_size(path):
    """PNG IHDR에서 (w,h). PNG가 아니면 None."""
    try:
        with open(path, "rb") as f:
            head = f.read(24)
        if head[:8] != b"\x89PNG\r\n\x1a\n":
            return None
        w = int.from_bytes(head[16:20], "big")
        h = int.from_bytes(head[20:24], "big")
        return (w, h)
    except Exception:
        return None


CODEX_READY = TOOLS_DIR / "codex-ready.py"   # 판정 도우미 — 이 파일과 한 부품으로 같은 폴더에 놓인다


class HelperError(Exception):
    """판정 도우미가 없거나 고장 났다. "쓸 수 있는 코덱스 계정이 없다"와는 다른 일이다."""


def load_codex_ready():
    if not CODEX_READY.is_file():
        raise HelperError(f"{CODEX_READY.name} is missing next to gen-image.py")
    try:
        spec = importlib.util.spec_from_file_location("codex_ready", CODEX_READY)
        cr = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cr)
    except Exception as e:
        raise HelperError(f"{CODEX_READY.name} failed to load ({type(e).__name__})")
    if not callable(getattr(cr, "readiness", None)):
        raise HelperError(f"{CODEX_READY.name} has no readiness()")
    return cr


def codex_accounts():
    try:
        r = load_codex_ready().readiness(cli_check=False)
        ok, kind, accounts, reason = bool(r["ok"]), r["kind"], list(r["accounts"]), str(r["reason"])
    except HelperError as e:
        return False, [], str(e), None, str(e)
    except Exception as e:
        why = f"{CODEX_READY.name} failed while judging ({type(e).__name__})"
        return False, [], why, None, why
    if not ok:
        return False, [], reason, None, None
    return True, accounts, "ok", "plan", None

def build_codex_prompt(prompt, size, quality, refs, transparent):
    dimensions = "Choose a suitable size." if size == "auto" else f"Requested output size: {size} pixels (width x height)."
    lines = [
        "You are an image-generation relay. Do exactly the following and nothing else.",
        "1. Call the built-in image_gen tool ONCE to produce exactly ONE image.",
        f"   - {dimensions} Requested quality: {quality}.",
    ]
    if transparent:
        lines.append("   - The background must be transparent (real alpha channel PNG).")
    if refs:
        lines.append(f"   - {len(refs)} reference image(s) are attached to this message. Use them as the edit source / visual reference exactly as the image prompt describes.")
    lines += [
        "   - The image prompt is the text between <image_prompt> and </image_prompt> below. Pass it to the tool faithfully; do not shorten, translate, or rewrite it.",
        "2. Do NOT run shell commands, do NOT read or write files, do NOT move or copy the image, do NOT call any other tool.",
        "3. After the image is generated, reply with exactly: DONE",
        "",
        "<image_prompt>",
        prompt,
        "</image_prompt>",
    ]
    return "\n".join(lines)


def gen_codex(prompt, size, quality, refs, out, transparent, simulate_fail=False):
    """성공 시 (True, info dict) / 실패 시 (False, 사유)"""
    if simulate_fail:
        return False, "simulated codex failure"
    try:
        helper=load_codex_ready()
        if not helper.official_mode() or not helper.official_ready()[0]:
            return False,"IRIS Gate에서 선택한 계정의 로그인을 확인해 주세요."
        root=helper.gate_root()
        codex=str(root / "_agent" / "shared" / "shims" / "codex.cmd")
        if not pathlib.Path(codex).is_file() or "rem IRIS Gate official" not in pathlib.Path(codex).read_text(encoding="ascii"):
            return False,"코덱스 실행 프로그램을 확인해 주세요."
    except Exception:
        return False,"IRIS Gate 연결 설정을 확인해 주세요."
    work = pathlib.Path(os.environ.get("TEMP", ".")) / "iris-gen-image" / uuid.uuid4().hex[:8]
    work.mkdir(parents=True, exist_ok=True)
    cmd = [codex, "exec", "--json", "--ephemeral", "--skip-git-repo-check", "-s", "read-only",
           "-C", str(work), "-c", 'model_reasoning_effort="low"']
    for r in refs:
        cmd += ["-i", str(r)]
    if refs:
        cmd.append("--")
    request=build_codex_prompt(prompt, size, quality, refs, transparent)
    cmd.append("-")
    t0 = time.time()
    try:
        p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    except Exception as e:
        shutil.rmtree(work, ignore_errors=True)
        return False, f"codex spawn failed ({type(e).__name__})"
    try:
        so, se = p.communicate(input=request.encode("utf-8"), timeout=CODEX_TIMEOUT)
    except subprocess.TimeoutExpired:
        p.kill()   # 자기가 띄운 프로세스만 종료
        p.wait(timeout=5)
        shutil.rmtree(work, ignore_errors=True)
        return False, f"codex timeout after {CODEX_TIMEOUT}s"
    thread_id = None
    final_text = ""
    for line in so.decode("utf-8", "replace").splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            ev = json.loads(line)
        except Exception:
            continue
        if ev.get("type") == "thread.started":
            thread_id = ev.get("thread_id")
        if ev.get("type") == "item.completed" and ev.get("item", {}).get("type") == "agent_message":
            final_text = ev["item"].get("text", "")
    shutil.rmtree(work, ignore_errors=True)
    if p.returncode != 0:
        return False, "코덱스에서 요청을 완료하지 못했습니다. IRIS Gate에서 계정과 한도를 확인해 주세요."
    cands = []
    image_root = root / "_agent" / "codex" / "generated_images"
    if isinstance(thread_id, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,128}",thread_id):
        requested = image_root / thread_id
        if requested.is_dir() and requested.resolve().parent == image_root.resolve():
            cands = [f for f in requested.glob("*.png") if f.is_file() and not f.is_symlink() and f.resolve().parent == requested.resolve()]
    if not cands:
        return False, "이번 요청의 그림을 찾지 못했습니다."
    src = max(cands, key=lambda f: f.stat().st_mtime)
    shutil.copyfile(src, out)
    return True, {"model": "codex-builtin", "source": str(src), "elapsed": round(time.time() - t0, 1),
                  "thread_id": thread_id, "reply": final_text[:80]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--prompt-file", required=False)
    ap.add_argument("--out", required=False)
    ap.add_argument("--size", default="1536x1024")        # 1024x1024 | 1536x1024 | 1024x1536 | WxH(16의 배수)
    ap.add_argument("--quality", default="high")          # low | medium | high | xhigh | max | auto
    ap.add_argument("--provider", default="auto", choices=["auto", "codex", "api"])
    ap.add_argument("--ref", action="append", default=[], help="참조 이미지(편집·스타일 참고). 여러 번 지정 가능")
    ap.add_argument("--fast", action="store_true", help=argparse.SUPPRESS)
    ap.add_argument("--transparent", action="store_true")
    ap.add_argument("--exact-size", action="store_true", help=argparse.SUPPRESS)
    ap.add_argument("--check", action="store_true", help="생성 없이 판정만 출력")
    ap.add_argument("--simulate-no-codex", action="store_true", help=argparse.SUPPRESS)
    ap.add_argument("--simulate-codex-fail", action="store_true", help=argparse.SUPPRESS)
    ap.add_argument("--model", default=None, help=argparse.SUPPRESS)
    a = ap.parse_args()

    if not re.fullmatch(r"\d+x\d+|auto", a.size):
        log(f"bad --size {a.size}"); sys.exit(2)
    for r in a.ref:
        if not pathlib.Path(r).exists():
            log(f"ref not found: {r}"); sys.exit(2)

    if a.provider=="api" or a.exact_size or a.model:
        log("수동 계정 전환에서는 별도 요금이 드는 방식을 사용할 수 없습니다.")
        sys.exit(4)
    ok, names, reason, billing, helper_err = (False, [], "simulated: no codex", None, None) if a.simulate_no_codex else codex_accounts()
    if a.check:
        log("IRIS Gate: provider=codex" if ok else "IRIS Gate: provider=none ("+reason+")")
        sys.exit(0 if ok else 1)
    if not ok or helper_err:
        log("IRIS Gate에서 코덱스 계정과 사용 한도를 확인해 주세요. 요청은 보내지 않았습니다.")
        sys.exit(4)
    if not a.prompt_file or not a.out:
        log("--prompt-file and --out are required unless --check"); sys.exit(2)
    prompt = pathlib.Path(a.prompt_file).read_text(encoding="utf-8").strip()
    out = pathlib.Path(a.out)
    if not out.parent.exists():
        log(f"parent folder does not exist: {out.parent}"); sys.exit(3)

    okc, info = gen_codex(prompt, a.size, a.quality, a.ref, out, a.transparent, simulate_fail=a.simulate_codex_fail)
    if not okc:
        log("코덱스에서 그림을 만들지 못했습니다. 다른 계정이나 유료 연결로 다시 보내지 않았습니다.")
        sys.exit(1)
    actual = png_size(out)
    size_note = ""
    if actual and a.size != "auto" and f"{actual[0]}x{actual[1]}" != a.size:
        size_note = f" size-mismatch(actual={actual[0]}x{actual[1]})"
    log(f"saved {out} ({out.stat().st_size} bytes) provider=codex model={info['model']} "
        f"size={a.size}{size_note} quality={a.quality} elapsed={info.get('elapsed')}s")


if __name__ == "__main__":
    main()
