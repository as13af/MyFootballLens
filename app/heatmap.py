"""Heatmap animation clips: the /heatmap page renders every frame in the browser (transparent PNGs) and uploads
them here in chunks; one render job then turns them into editor-friendly files in data/exports/heatmaps:

  full   H.264 MP4 of the frames over the pitch colour (CFR, yuv420p, BT.709, a keyframe every second)
  green  H.264 MP4 over chroma green, for CapCut's / Premiere's chroma key
  alpha  ProRes 4444 MOV with real transparency (Premiere, Resolve, Final Cut)
  png    ZIP of the numbered transparent frames

Frame set "a" has the pitch lines, set "b" (only uploaded when an overlay variant is wanted) doesn't; every
overlay variant is written once with lines and once without.
"""
import json
import re
import shutil
import threading
import time
import uuid
import zipfile
from pathlib import Path

from . import db, export

VARIANTS = ("full", "green", "alpha", "png")
OVERLAYS = ("green", "alpha", "png")
GREEN = "0x00B140"            # broadcast chroma green
MAX_FRAMES = 1800             # 30 s at 60 fps
MAX_CHUNK = 240               # frames per upload request
MAX_SIDE = 3840
_HEX = re.compile(r"^#[0-9a-fA-F]{6}$")
_BAD_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]')

_renders: dict[str, dict] = {}
_lock = threading.Lock()


def out_dir() -> Path:
    return db.EXPORTS / "heatmaps"


def _root() -> Path:
    return db.DATA / "heatmap_renders"


def _presets_file() -> Path:
    return db.DATA / "heatmap_presets.json"


def safe_name(s: str, limit=150) -> str:
    s = _BAD_CHARS.sub("", str(s or "")).strip().strip(".")
    s = re.sub(r"\s+", " ", s)
    return s[:limit].strip() or "Heatmap"


def _purge_stale(max_age=6 * 3600):
    """Frames of renders that were never encoded (page closed half-way) are dropped after a few hours."""
    root = _root()
    if not root.exists():
        return
    now = time.time()
    for d in root.iterdir():
        try:
            if d.is_dir() and now - d.stat().st_mtime > max_age and d.name not in _renders:
                shutil.rmtree(d, ignore_errors=True)
        except OSError:
            pass


def new_render(meta: dict) -> dict:
    """Validate what the page is about to upload; returns {rid, sets}."""
    try:
        w, h, fps, frames = (int(meta.get(k, 0)) for k in ("w", "h", "fps", "frames"))
    except (TypeError, ValueError):
        raise ValueError("Bad frame size, rate or count")
    if not (16 <= w <= MAX_SIDE and 16 <= h <= MAX_SIDE and w % 2 == 0 and h % 2 == 0):
        raise ValueError("Frame size must be even and at most 3840 px")
    if not (1 <= fps <= 120):
        raise ValueError("Frame rate must be 1–120")
    if not (1 <= frames <= MAX_FRAMES):
        raise ValueError(f"A clip can have at most {MAX_FRAMES} frames")
    variants = [v for v in VARIANTS if v in (meta.get("variants") or [])]
    if not variants:
        raise ValueError("Pick at least one output (MP4, green screen, alpha MOV or PNG sequence)")
    bg = str(meta.get("bg") or "#0d0221")
    if not _HEX.match(bg):
        raise ValueError("Background colour must be #rrggbb")
    sets = ["a"] + (["b"] if any(v in OVERLAYS for v in variants) else [])
    _purge_stale()
    rid = uuid.uuid4().hex[:12]
    d = _root() / rid
    d.mkdir(parents=True)
    r = {"rid": rid, "dir": d, "w": w, "h": h, "fps": fps, "frames": frames, "variants": variants, "bg": bg,
         "sets": sets, "name": safe_name(meta.get("name")), "aspect": safe_name(meta.get("aspect") or f"{w}x{h}", 20),
         "got": {s: set() for s in sets}, "job": None}
    with _lock:
        _renders[rid] = r
    return {"rid": rid, "sets": sets}


def _get(rid) -> dict:
    r = _renders.get(rid)
    if not r:
        raise KeyError("This render is gone — export again")
    return r


def save_frames(rid: str, fset: str, start: int, data: bytes, sizes: list[int]):
    """Frames start…start+len(sizes)-1 of set `fset`, PNGs back to back."""
    r = _get(rid)
    if r["job"]:
        raise ValueError("This render is already encoding")
    if fset not in r["sets"]:
        raise ValueError("Unknown frame set")
    if not (1 <= len(sizes) <= MAX_CHUNK) or start < 0 or start + len(sizes) > r["frames"]:
        raise ValueError("Frame numbers out of range")
    if any(n <= 0 for n in sizes) or sum(sizes) != len(data):
        raise ValueError("Frame data doesn't match its description")
    pos, pngs = 0, []
    for n in sizes:
        png, pos = data[pos:pos + n], pos + n
        if not png.startswith(export.PNG_SIG):
            raise ValueError("Heatmap frame is not a PNG")
        pngs.append(png)
    for k, png in enumerate(pngs):
        (r["dir"] / f"{fset}{start + k:04d}.png").write_bytes(png)
        r["got"][fset].add(start + k)


def _unique(path: Path) -> Path:
    out, n = path, 2
    while out.exists():
        out, n = path.with_name(f"{path.stem} ({n}){path.suffix}"), n + 1
    return out


def outputs(r) -> list[tuple[str, str, Path]]:
    """(variant, set, file) for everything this render writes."""
    base, res = f"{r['name']} · {r['aspect']}", []
    for v in r["variants"]:
        ext = {"full": ".mp4", "green": ".mp4", "alpha": ".mov", "png": ".zip"}[v]
        if v == "full":
            res.append((v, "a", out_dir() / f"{base} · full{ext}"))
            continue
        label = {"green": "green", "alpha": "alpha", "png": "png"}[v]
        for s, lines in (("a", "lines"), ("b", "no lines")):
            res.append((v, s, out_dir() / f"{base} · {label} · {lines}{ext}"))
    return res


def _hexarg(c: str) -> str:
    return "0x" + c[1:]


def ffmpeg_args(r, variant: str, fset: str, out: Path) -> list[str]:
    fps, src = str(r["fps"]), str(r["dir"] / f"{fset}%04d.png")
    frames = ["-framerate", fps, "-start_number", "0", "-i", src]
    tags = ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709"]
    bt709 = "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709"   # tag all three, not just the matrix
    if variant in ("full", "green"):
        color = _hexarg(r["bg"]) if variant == "full" else GREEN
        bg = ["-f", "lavfi", "-i", f"color=c={color}:s={r['w']}x{r['h']}:r={fps}"]
        graph = ("[0:v]format=rgba[bg];[1:v]format=rgba[fg];[bg][fg]overlay=shortest=1:format=rgb,"
                 f"scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,{bt709}[v]")
        return [*bg, *frames, "-filter_complex", graph, "-map", "[v]", "-c:v", "libx264", "-preset", "medium",
                "-crf", "16", "-profile:v", "high", "-pix_fmt", "yuv420p", "-r", fps, "-g", fps,
                "-keyint_min", fps, *tags, "-movflags", "+faststart", "-an", str(out)]
    if variant == "alpha":
        # qscale 9: visually lossless (~51 dB PSNR against the PNGs) at half the size of prores_ks's default,
        # and 4x faster; the frames' alpha is 8-bit, so more alpha bits would only add bytes.
        return [*frames, "-vf", f"scale=out_color_matrix=bt709,format=yuva444p10le,{bt709}", "-c:v", "prores_ks",
                "-profile:v", "4", "-qscale:v", "9", "-pix_fmt", "yuva444p10le", "-alpha_bits", "8",
                "-vendor", "apl0", "-r", fps, *tags, "-an", str(out)]
    raise ValueError(variant)


def _zip(r, fset: str, out: Path):
    folder = out.stem
    with zipfile.ZipFile(out, "w", zipfile.ZIP_STORED) as z:
        for k in range(r["frames"]):
            z.write(r["dir"] / f"{fset}{k:04d}.png", f"{folder}/frame_{k:04d}.png")


def start_encode(rid: str) -> dict:
    r = _get(rid)
    if r["job"]:
        return export.public(r["job"])
    missing = {s: r["frames"] - len(r["got"][s]) for s in r["sets"] if len(r["got"][s]) != r["frames"]}
    if missing:
        raise ValueError("Some frames never arrived — export again")
    if not export.ffmpeg_ok():
        raise ValueError("ffmpeg was not found")
    secs = r["frames"] / r["fps"]
    est = max(2.0, len(outputs(r)) * secs * 0.6)
    job = export._new_job("heatmap", f"Heatmap · {r['name']} · {r['aspect']}", est, True, files=[], folder=str(out_dir()))
    r["job"] = job
    return export.public(export._start(job, _encode, r))


def _encode(job, r):
    try:
        out_dir().mkdir(parents=True, exist_ok=True)
        todo = outputs(r)
        dur = r["frames"] / r["fps"]
        vids = [t for t in todo if t[0] != "png"]
        total = max(dur * len(vids), 1e-6)
        done = 0.0
        for variant, fset, path in todo:
            out = _unique(path)
            job["message"] = f"Writing {out.name}"
            if variant == "png":
                _zip(r, fset, out)
            else:
                export._run_ffmpeg(job, ffmpeg_args(r, variant, fset, out), dur, done, total)
                done += dur
            job["files"].append(out.name)
            job["out"] = job["out"] or str(out)
        job["message"] = f"Done · {len(job['files'])} file{'s' * (len(job['files']) != 1)} in exports/heatmaps"
    finally:
        shutil.rmtree(r["dir"], ignore_errors=True)
        with _lock:
            _renders.pop(r["rid"], None)


# ---------------- presets ----------------
def _read_presets() -> dict:
    try:
        data = json.loads(_presets_file().read_text("utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def list_presets() -> dict:
    return _read_presets()


def save_preset(name: str, settings: dict) -> dict:
    name = str(name or "").strip()
    if not (1 <= len(name) <= 60):
        raise ValueError("A preset name has 1–60 characters")
    if not isinstance(settings, dict) or len(json.dumps(settings)) > 50_000:
        raise ValueError("Bad preset settings")
    with _lock:
        presets = _read_presets()
        presets[name] = settings
        _write_presets(presets)
    return presets


def delete_preset(name: str) -> dict:
    with _lock:
        presets = _read_presets()
        presets.pop(name, None)
        _write_presets(presets)
    return presets


def _write_presets(presets: dict):
    f = _presets_file()
    f.parent.mkdir(parents=True, exist_ok=True)
    tmp = f.with_suffix(".tmp")
    tmp.write_text(json.dumps(presets, indent=1, ensure_ascii=False), "utf-8")
    tmp.replace(f)
