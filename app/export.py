"""ffmpeg-based jobs: highlight exports and lightweight proxies.

Every job runs ffmpeg as a separate, below-normal-priority process, so the Python server
itself never decodes video and stays at a few tens of MB.
"""
import base64
import json
import math
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import uuid
from pathlib import Path

from . import brand, db

NO_WINDOW = 0x08000000 if sys.platform == "win32" else 0
LOW_PRIO = getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0)
NORMAL_PRIO = getattr(subprocess, "NORMAL_PRIORITY_CLASS", 0)
FLAGS = NO_WINDOW | LOW_PRIO
NO_CAP = ("", "")   # (info line, notes) of a segment without a caption
# Caption font: bundled Inter SemiBold (OFL), falling back to system fonts.
FONT = next((str(f) for f in (Path(__file__).parent / "assets" / "fonts" / "Inter-600.ttf",
                              Path("C:/Windows/Fonts/arialbd.ttf"), Path("C:/Windows/Fonts/arial.ttf"),
                              Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf")) if f.exists()), None)

# Proxies: H.264 at constant quality, so the browser can always play them.
ENCODERS = {
    "h264_nvenc": ["-c:v", "h264_nvenc", "-preset", "p4", "-rc", "vbr", "-cq", "23", "-b:v", "0"],
    "h264_qsv": ["-c:v", "h264_qsv", "-preset", "medium", "-global_quality", "23"],
    "libx264": ["-c:v", "libx264", "-preset", "veryfast", "-crf", "21"],
}
# Exports aim at a bitrate with a ceiling (VBR), so a file's size is predictable. QuickSync on older Intel GPUs has
# no quality-with-ceiling mode (QVBR), hence plain VBR. libx265 is left out: too heavy for this app.
EXPORT_ENCODERS = {
    "hevc_nvenc": lambda b, m: ["-c:v", "hevc_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "28",
                                "-b:v", f"{b}k", "-maxrate", f"{m}k", "-bufsize", f"{2 * m}k"],
    "hevc_qsv": lambda b, m: ["-c:v", "hevc_qsv", "-preset", "medium",
                              "-b:v", f"{b}k", "-maxrate", f"{m}k", "-bufsize", f"{2 * m}k"],
    "h264_nvenc": lambda b, m: ["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "25",
                                "-b:v", f"{b}k", "-maxrate", f"{m}k", "-bufsize", f"{2 * m}k"],
    "h264_qsv": lambda b, m: ["-c:v", "h264_qsv", "-preset", "medium",
                              "-b:v", f"{b}k", "-maxrate", f"{m}k", "-bufsize", f"{2 * m}k"],
    "libx264": lambda b, m: ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
                             "-maxrate", f"{m}k", "-bufsize", f"{2 * m}k"],
}
PIX = {"h264_nvenc": "yuv420p", "h264_qsv": "nv12", "libx264": "yuv420p", "hevc_nvenc": "yuv420p", "hevc_qsv": "nv12"}
# Bitrates are given for 1280x720 at up to 30 fps; other sizes scale with pixels^0.75, and above 30 fps they get
# HIGH_FPS times as much. The ceiling lets fast play borrow a little from calm moments.
RATE = {"ref_pixels": 1280 * 720, "exp": 0.75, "high_fps": 1.45, "ceiling": 1.35}

# Where the video is going decides codec, size and frame rate. kbps = video bitrate at 720p30 (see RATE).
# res / fps are the defaults the dialog starts on; both can be changed per export.
PRESETS = {
    "whatsapp": {"label": "WhatsApp (chat)", "suffix": "WhatsApp", "codec": "h264", "res": "720", "fps": "30",
                 "kbps": 1200, "audio": 96, "limit_mb": None, "plays": "Phones · WhatsApp Desktop & Web",
                 "tip": "In WhatsApp: Attach → Gallery, or drag it into the chat. WhatsApp compresses chat videos, "
                        "so this one is kept small."},
    "whatsapp_hd": {"label": "WhatsApp (document, HD)", "suffix": "WhatsApp HD", "codec": "hevc", "res": "1080",
                    "fps": "30", "kbps": 1450, "audio": 128, "limit_mb": 2000, "plays": "iPhone · Android · VLC",
                    "tip": "In WhatsApp: Attach → Document, so it arrives in full quality instead of being compressed."},
    "youtube": {"label": "YouTube", "suffix": "YouTube", "codec": "h264", "res": "1080", "fps": "source",
                "kbps": 4400, "audio": 160, "limit_mb": None, "plays": "YouTube (≈ its recommended bitrate)",
                "tip": "Upload it, then paste the description with chapters (Data → Exports… → YouTube description)."},
    "archive": {"label": "Archive (best quality)", "suffix": "Archive", "codec": "h264", "res": "source",
                "fps": "source", "kbps": 5900, "audio": 160, "limit_mb": None, "plays": "Plays everywhere",
                "tip": "Master copy: keep it on your drive and convert it for anywhere later (Data → Exports…)."},
    "custom": {"label": "Custom", "suffix": "Custom", "codec": "hevc", "res": "720", "fps": "30",
               "kbps": None, "audio": 128, "limit_mb": None, "plays": "Your own codec and quality", "tip": ""},
}
# Custom quality levels: HEVC kbps at 720p30. H.264 needs about H264_MORE times as much for the same look.
LEVELS = {"small": 600, "balanced": 950, "high": 1600, "best": 3000}
H264_MORE = 1.6
_encoder: dict[str, str] = {}
_enc_lock = threading.RLock()


def ffmpeg_ok() -> bool:
    return shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None


def encoder(kind="h264") -> str:
    """First encoder of a kind that actually works on this machine (cached). "hevc" falls back to the H.264 one
    when there's no HEVC hardware; "proxy" is H.264 at constant quality, so the browser can always play it."""
    with _enc_lock:
        if kind in _encoder:
            return _encoder[kind]
        names = {"hevc": ("hevc_nvenc", "hevc_qsv"), "h264": ("h264_nvenc", "h264_qsv"),
                 "proxy": ("h264_nvenc", "h264_qsv")}[kind]
        for name in names:
            args = ENCODERS[name] if kind == "proxy" else EXPORT_ENCODERS[name](500, 700)
            r = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
                                "color=c=black:s=640x360:d=0.2", *args, "-pix_fmt", PIX[name], "-f", "null", "-"],
                               capture_output=True, creationflags=NO_WINDOW)
            if r.returncode == 0:
                _encoder[kind] = name
                break
        else:
            _encoder[kind] = encoder("h264") if kind == "hevc" else "libx264"
        return _encoder[kind]


def out_fps(fps, cap=30) -> float:
    """Output frame rate: the source's, divided down to at most `cap` (59.94 -> 29.97, 50 -> 25, 120 -> 60)."""
    return round(fps / math.ceil(fps / (cap + 0.01)), 3)


def resolve(info, opts) -> dict:
    """The concrete settings of one export target. opts: preset, resolution ('1080'/'720'/'480'/'source'),
    fps ('30'/'source'), codec and level (Custom only), video_kbps (lowered to fit a size limit)."""
    pid = opts.get("preset") if opts.get("preset") in PRESETS else "whatsapp"
    p = PRESETS[pid]
    codec = opts.get("codec") if pid == "custom" and opts.get("codec") in ("h264", "hevc") else p["codec"]
    w, h = _out_size(info, str(opts.get("resolution") or p["res"]))
    fps = out_fps(info["fps"], 60 if str(opts.get("fps") or p["fps"]) in ("source", "60") else 30)
    enc = encoder(codec)
    codec = "hevc" if enc.startswith("hevc") else "h264"
    ref = LEVELS.get(opts.get("level"), LEVELS["balanced"]) * (H264_MORE if codec == "h264" else 1)         if pid == "custom" else p["kbps"]
    v = ref * (w * h / RATE["ref_pixels"]) ** RATE["exp"] * (RATE["high_fps"] if fps > 31 else 1)
    if opts.get("video_kbps"):
        v = max(300.0, min(v, float(opts["video_kbps"])))
    return {"preset": pid, "label": p["label"], "suffix": p["suffix"], "tip": p["tip"], "limit_mb": p["limit_mb"],
            "codec": codec, "enc": enc, "w": w, "h": h, "fps": fps, "vkbps": round(v), "akbps": p["audio"]}


def export_venc(s) -> list[str]:
    """Video encoder args: bitrate with its ceiling, pixel format, frame rate, a keyframe every 2 s and, for HEVC,
    the 'hvc1' tag that iPhones and WhatsApp need to play it from an MP4."""
    enc, b = s["enc"], s["vkbps"]
    tag = ["-tag:v", "hvc1"] if enc.startswith("hevc") else []
    return [*EXPORT_ENCODERS[enc](b, round(b * RATE["ceiling"])), "-pix_fmt", PIX[enc],
            "-r", f"{s['fps']}", "-g", str(round(s["fps"] * 2)), *tag]


def export_aenc(s) -> list[str]:
    return ["-c:a", "aac", "-b:a", f"{s['akbps']}k", "-ar", "48000", "-ac", "2"]


def probe(path: str) -> dict:
    r = subprocess.run(["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path],
                       capture_output=True, text=True, encoding="utf-8", errors="replace", creationflags=NO_WINDOW)
    if r.returncode != 0:
        raise ValueError(r.stderr.strip() or "ffprobe failed")
    info = json.loads(r.stdout)
    v = next((s for s in info.get("streams", []) if s.get("codec_type") == "video"), None)
    a = next((s for s in info.get("streams", []) if s.get("codec_type") == "audio"), None)
    if not v:
        raise ValueError("No video stream found")
    num, _, den = (v.get("avg_frame_rate") or v.get("r_frame_rate") or "25/1").partition("/")
    fps = float(num) / float(den or 1) if float(den or 1) else 25.0
    fmt = info.get("format", {})
    return {
        "duration": float(fmt.get("duration") or v.get("duration") or 0),
        "width": int(v["width"]), "height": int(v["height"]),
        "fps": round(fps, 3) if 1 < fps < 121 else 25.0,
        "vcodec": v.get("codec_name"), "acodec": a.get("codec_name") if a else None,
        "has_audio": a is not None, "container": fmt.get("format_name", ""),
        "browser_ok": v.get("codec_name") in ("h264", "vp8", "vp9", "av1")
                      and any(k in fmt.get("format_name", "") for k in ("mp4", "mov", "webm", "matroska")),
    }


# ---------------- job registry ----------------
JOBS: dict[str, dict] = {}


RENDERS = ("export", "convert", "heatmap")   # these take turns (one at a time, in order); proxies run alongside
_render_queue: list[str] = []      # job ids, first = the one rendering now
_render_cond = threading.Condition()


def _new_job(kind, label, estimate=None, fast=False, **extra) -> dict:
    """`started` = when it was queued; `began` = when it really started rendering; `estimate` = the dialog's
    render-time estimate in seconds (the countdown uses it until progress takes over); `took` = seconds it ran."""
    jid = uuid.uuid4().hex[:10]
    job = {"id": jid, "kind": kind, "label": label, "status": "queued", "progress": 0.0,
           "message": "", "out": None, "error": None, "started": time.time(), "began": None, "took": None,
           "estimate": estimate, "fast": bool(fast), "_proc": None, "_cancel": False, **extra}
    JOBS[jid] = job
    return job


def _remaining(job) -> float | None:
    """Seconds left: the dialog's estimate at first, then more and more the job's own measured pace."""
    est = job.get("estimate")
    if job["status"] == "queued":
        return est
    if job["status"] != "running" or not job["began"]:
        return 0.0
    el, p = time.time() - job["began"], job["progress"]
    guess = max(0.0, est - el) if est else None
    measured = el / p * (1 - p) if p > 0.03 else None
    if measured is None or guess is None:
        return measured if guess is None else guess
    w = min(1.0, (p - 0.03) / 0.3)
    return (1 - w) * guess + w * measured


def public(job) -> dict:
    out = {k: v for k, v in job.items() if not k.startswith("_")}
    out["elapsed"] = round(time.time() - job["began"], 1) if job["began"] and job["took"] is None else job["took"]
    left = _remaining(job)
    out["remaining"] = round(left, 1) if left is not None else None
    if job["status"] == "queued" and job["kind"] in RENDERS:
        out["starts_in"] = round(sum(_remaining(a) or 0 for a in queue_ahead(job)), 1)
    return out


def _set_proc_priority(p, fast):
    if not p or p.poll() is not None:
        return
    try:
        if sys.platform == "win32":
            import ctypes
            ctypes.windll.kernel32.SetPriorityClass(int(p._handle), NORMAL_PRIO if fast else LOW_PRIO)
        else:
            os.setpriority(os.PRIO_PROCESS, p.pid, 0 if fast else 10)
    except (OSError, AttributeError):
        pass


def set_priority(jid, fast: bool):
    """Background (below normal) or Fast (normal priority); applies to the running ffmpeg straight away."""
    job = JOBS.get(jid)
    if job:
        job["fast"] = bool(fast)
        _set_proc_priority(job.get("_proc"), job["fast"])


def _keep_awake(on: bool):
    """Stop Windows sleeping while this thread renders (the display may still turn off)."""
    if sys.platform == "win32":
        import ctypes
        ES_CONTINUOUS, ES_SYSTEM_REQUIRED = 0x80000000, 0x00000001
        ctypes.windll.kernel32.SetThreadExecutionState(ES_CONTINUOUS | (ES_SYSTEM_REQUIRED if on else 0))


def cancel(jid):
    job = JOBS.get(jid)
    if job:
        job["_cancel"] = True
        if job["status"] == "queued":
            job["status"] = "cancelled"
        p = job.get("_proc")
        if p and p.poll() is None:
            p.kill()


class Cancelled(Exception):
    pass


def _run_ffmpeg(job, args, seg_dur, done_before, total):
    """Run ffmpeg, updating job progress from -progress output."""
    if job["_cancel"]:
        raise Cancelled()
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-nostats", "-progress", "pipe:1", *args]
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8",
                         errors="replace", creationflags=NO_WINDOW | (NORMAL_PRIO if job.get("fast") else LOW_PRIO))
    job["_proc"] = p
    for line in p.stdout:
        m = re.match(r"out_time_us=(\d+)", line)
        if m and total > 0:
            cur = min(seg_dur, int(m.group(1)) / 1e6)
            job["progress"] = round(min(0.99, (done_before + cur) / total), 4)
    err = p.stderr.read()
    p.wait()
    job["_proc"] = None
    if job["_cancel"]:
        raise Cancelled()
    if p.returncode != 0:
        raise RuntimeError(err.strip()[-1500:] or f"ffmpeg exited with {p.returncode}")


def _start(job, fn, *a):
    def run():
        job["status"], job["began"] = "running", time.time()
        try:
            fn(job, *a)
            job["status"], job["progress"] = "done", 1.0
        except Cancelled:
            job["status"] = "cancelled"
        except Exception as e:  # surfaced to UI
            job["status"], job["error"] = "error", str(e)
        job["took"] = round(time.time() - job["began"], 1)

    def runner():
        if job["kind"] not in RENDERS:
            return run()
        with _render_cond:          # renders take turns in the order they were started
            _render_queue.append(job["id"])
            _render_cond.wait_for(lambda: _render_queue[0] == job["id"])
        try:
            if job["_cancel"]:
                job["status"] = "cancelled"
                return
            _keep_awake(True)       # the laptop stays awake while a render runs
            run()
        finally:
            _keep_awake(False)
            with _render_cond:
                _render_queue.remove(job["id"])
                _render_cond.notify_all()
    threading.Thread(target=runner, daemon=True).start()
    return job


def queue_ahead(job) -> list[dict]:
    """Renders that will run before `job`: the running one and those queued earlier."""
    return [j for j in JOBS.values() if j["kind"] in RENDERS and j is not job and j["started"] <= job["started"]
            and j["status"] in ("queued", "running")]


# ---------------- filter helpers ----------------
def _esc(p) -> str:
    """Escape a path/value for use inside a quoted ffmpeg filter option."""
    return str(p).replace("\\", "/").replace(":", "\\:").replace("'", "'\\\\''")


def _scale(w, h) -> str:
    return (f"scale={w}:{h}:force_original_aspect_ratio=decrease,"
            f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1")


def _caption_size(h) -> int:
    return max(16, round(h / 26))


def _note_width(w, h) -> int:
    """Characters per note line so the caption box stays within ~60% of the frame width
    (Inter SemiBold averages a little over half its size per character)."""
    return max(20, int(w * 0.6 / (_caption_size(h) * 0.56)))


def _caption(textfile, h) -> str:
    if not FONT:
        return ""
    fs = _caption_size(h)
    m = round(fs * 1.1)  # margin from the frame edge, outside the box padding
    # Top-right corner; text_align=R right-aligns the note line under the caption line.
    return (f",drawtext=fontfile='{_esc(FONT)}':textfile='{_esc(textfile)}':expansion=none:"
            f"fontsize={fs}:fontcolor=white:box=1:boxcolor=black@0.62:boxborderw={round(fs * .45)}:"
            f"line_spacing={round(fs * .3)}:text_align=R:x=w-tw-{m}:y={m}")


WATERMARK = Path(__file__).parent / "assets" / "watermark.png"   # made from logo/2131.png, white removed


def _brand_caption(cap, tmp: Path, i: int, w, h) -> str:
    """Custom look, top-right: the info line UPPERCASE in the heading font, black on a white chip (shrunk, then
    split in two at a ' · ', to fit 70% of the width), and the notes under it in the body font, white on black."""
    info, notes = cap
    fs = _caption_size(h)
    m = round(fs * 1.1)
    out, y = "", m
    max_px = w * 0.7
    if info and (font := brand.font_for("heading", 800)):
        info = brand.fit_text(info.upper(), font)
        size = round(fs * 0.82)
        while size > fs * 0.62 and brand.text_width(info, font, size) > max_px:
            size -= 1
        lines = [info]
        if brand.text_width(info, font, size) > max_px and "  ·  " in info:
            parts = info.split("  ·  ")
            half = lambda k: abs(brand.text_width("  ·  ".join(parts[:k]), font, size)   # noqa: E731
                                 - brand.text_width("  ·  ".join(parts[k:]), font, size))
            cut = min(range(1, len(parts)), key=half)
            lines = ["  ·  ".join(parts[:cut]), "  ·  ".join(parts[cut:])]
        out += _drawtext(font, "\n".join(lines), tmp / f"capi{i:04d}.txt", size, "0x0A0A0A", "white", m, y)
        y += _box_height(font, size, len(lines)) + round(fs * 0.25)
    if notes and (font := brand.font_for("body", 400)):
        lines = [brand.fit_text(line, font) for line in notes.split("\n")]
        out += _drawtext(font, "\n".join(lines), tmp / f"capn{i:04d}.txt", _note_size(h), "white", "black@0.72", m, y)
    return out


def _note_size(h) -> int:
    return round(_caption_size(h) * 0.86)


def _box_pad(size) -> int:
    return round(size * 0.5)


def _box_height(font, size, n) -> int:
    """Height of a _drawtext box of `n` lines: drawtext's font-based line height plus the padding."""
    line = (font["asc"] - font["desc"]) * size / font["upm"]
    return round(n * line + (n - 1) * round(size * 0.3) + 2 * _box_pad(size))


def _drawtext(font, text, textfile: Path, size, color, box, m, y) -> str:
    """Right-aligned text block whose box's top-right corner sits `m` px in from the frame's right edge, at `y`."""
    textfile.write_text(text, encoding="utf-8", newline="\n")
    b = _box_pad(size)
    return (f",drawtext=fontfile='{_esc(font['path'])}':textfile='{_esc(textfile)}':expansion=none:"
            f"fontsize={size}:fontcolor={color}:box=1:boxcolor={box}:boxborderw={b}:line_spacing={round(size * .3)}:"
            f"text_align=R:y_align=font:x=w-tw-{m + b}:y={y + b}")


def _logo(index, h, look="mfl") -> str:
    """Overlay the transparent logo (input `index`) bottom-right at 85% opacity: the square MFL logo ~12% of the
    frame height, the custom wordmark (wide, its shadow padding included) ~6.6%, keeping its shape.
    Expects the main chain to end in [v0]; produces [v]."""
    m = round(h * 0.025)
    if look == "custom":
        size = max(24, round(h * 0.066))
        scale = f"scale=-2:{size - size % 2}"
    else:
        size = max(48, round(h * 0.12))
        size -= size % 2
        scale = f"scale={size}:{size}"
    return (f";[{index}:v]{scale}:flags=lanczos,format=rgba,colorchannelmixer=aa=0.85[lg];"
            f"[v0][lg]overlay=W-w-{m}:H-h-{m}[v]")


def watermark(look) -> Path | None:
    """The logo for exports in `look`: the MFL one, or your own wordmark (None if there isn't one)."""
    if look == "custom":
        return brand.logo("watermark")
    return WATERMARK if WATERMARK.exists() else None


# ---------------- background music ----------------
MUSIC = db.ROOT / "bgmusic"          # local tracks, not in git; played softly under freeze-frames
MUSIC_EXT = {".mp3", ".m4a", ".aac", ".wav", ".ogg", ".flac"}
MUSIC_LUFS = -25                     # every track is levelled to this gentle loudness under the freeze-frames
CARD_FADE = 0.4                      # seconds a story card takes to fade in from black, and out again
PLAYER_FADE_OUT = 1.0                # the closing player card fades to black more slowly
MUSIC_UNDER = {"quiet": -16.0, "medium": -10.0}   # dB under the freeze-frame level while clips play ("" = silent)
MUSIC_RAMP = 0.7                     # seconds the music takes to swell up for a freeze-frame, and to settle back


def _music_envelope(loud: list[tuple[float, float]], under_db: float) -> str:
    """ffmpeg volume expression (of t): 1 inside the `loud` intervals (freeze-frames and cards), `under_db` below
    that elsewhere, ramping over MUSIC_RAMP seconds at each edge. The intervals don't overlap, so their bumps add."""
    low = 10 ** (under_db / 20)
    bumps = "+".join(f"clip((t-{a:.3f})/{MUSIC_RAMP},0,1)*clip(({b:.3f}-t)/{MUSIC_RAMP},0,1)" for a, b in loud)
    return f"{low:.4f}+{1 - low:.4f}*({bumps})" if bumps else f"{low:.4f}"
_profiles: dict[tuple, tuple[float, float, float]] = {}


def music_tracks() -> list[str]:
    try:
        return sorted(f.name for f in MUSIC.iterdir() if f.is_file() and f.suffix.lower() in MUSIC_EXT)
    except OSError:
        return []


def _music_track(choice) -> Path | None:
    """'' = no music, 'random' = any track, otherwise a file name from music_tracks() (never a path)."""
    tracks = music_tracks()
    if not choice or not tracks:
        return None
    name = random.choice(tracks) if choice == "random" else choice
    return MUSIC / name if name in tracks else None


def music_profile(path: Path) -> tuple[float, float, float]:
    """(start, end, gain_db). start/end = the part where the song has built up: skips a quiet intro and the
    fade-out ending. Start = first point the momentary loudness stays within 8 LU of the song's median for
    2 s in a row. gain_db brings that median to MUSIC_LUFS, so every track sounds equally soft."""
    st = path.stat()
    key = (str(path), st.st_mtime, st.st_size)
    if key in _profiles:
        return _profiles[key]
    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(path), "-vn", "-af",
                        "ebur128=metadata=1,ametadata=mode=print:key=lavfi.r128.M:file=-", "-f", "null", "-"],
                       capture_output=True, text=True, encoding="utf-8", errors="replace", creationflags=FLAGS)
    pts, t = [], None
    for line in r.stdout.splitlines():
        if "pts_time:" in line:
            t = float(line.rsplit("pts_time:", 1)[1])
        elif line.startswith("lavfi.r128.M=") and t is not None:
            pts.append((t, float(line.split("=", 1)[1])))
    if pts:
        duration = pts[-1][0]
    else:  # scan failed: fall back to the whole track
        p = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
                           capture_output=True, text=True, creationflags=NO_WINDOW)
        try:
            duration = float(p.stdout.strip())
        except ValueError:
            raise ValueError(f"Can't read music track {path.name}") from None
    win, gain = (0.0, duration), MUSIC_LUFS + 18.0   # unknown loudness: assume a typical -18 LUFS master
    loud = sorted(m for _, m in pts if m > -70)
    if loud:
        median = loud[len(loud) // 2]
        gain, thr = max(-30.0, min(6.0, MUSIC_LUFS - median)), median - 8
        start = end = run = None
        for t, m in pts:
            if m >= thr:
                run = t if run is None else run
                if start is None and t - run >= 2:
                    start = run
                end = t
            else:
                run = None
        if start is not None and end - start >= 20:
            win = (start, end)
    if win[1] - win[0] < 20:
        win = (0.0, duration)
    _profiles[key] = (*win, gain)
    return _profiles[key]


def _out_size(info, resolution):
    target = {"1080": 1080, "720": 720, "480": 480}.get(str(resolution))
    h = min(info["height"], target) if target else info["height"]
    h -= h % 2
    w = round(info["width"] * h / info["height"])
    w -= w % 2
    return w, h


# ---------------- highlight export ----------------
def start_export(match_id: int, tag_ids: list[int], name: str, opts: dict, target: dict) -> dict:
    """One export job per target (preset + overrides); several targets queue up and render one after another."""
    label = PRESETS.get(target.get("preset"), PRESETS["whatsapp"])["suffix"]
    job = _new_job("export", f"{name} · {label}", target.get("estimate"), target.get("fast"),
                   preset=target.get("preset"))
    return _start(job, _export, match_id, tag_ids, name, opts, target)


def drawing_owner(d):
    """Whose drawing `d` is: ("p", player id), ("t", "A" / "B") for a team's, or None when shared."""
    if d.get("player_id") is not None:
        return ("p", d["player_id"])
    return ("t", d["team"]) if d.get("team") in ("A", "B") else None


def tag_owner(t):
    """Whose clip `t` is: its player's, its team's when it is a team moment, else nobody's (None)."""
    if t.get("player_id") is not None:
        return ("p", t["player_id"])
    return ("t", t["team"]) if t.get("for_team") and t.get("team") in ("A", "B") else None


def _export(job, match_id, tag_ids, name, opts, target):
    with db.conn() as c:
        match = db.one(c.execute("SELECT * FROM matches WHERE id=?", (match_id,)))
        tags = {t["id"]: t for t in db.get_tags(c, match_id, tag_ids)}
        players = {p["id"]: p for p in db.rows(c.execute("SELECT * FROM players WHERE match_id=?", (match_id,)))}
        drawings = db.rows(c.execute("SELECT * FROM drawings WHERE match_id=? AND deleted_at IS NULL ORDER BY t", (match_id,)))
    if not match or not match.get("video_path") or not Path(match["video_path"]).exists():
        raise ValueError("Match video not found — set the video path in Match settings.")
    src = match["video_path"]
    info = probe(src)
    st = resolve(info, target)
    enc, w, h, fps = st["enc"], st["w"], st["h"], st["fps"]
    job["message"] = f"Encoder: {enc}"
    captions = opts.get("captions", True)
    show_notes = opts.get("show_notes", True)
    use_drawings = opts.get("drawings", True)
    look = "custom" if opts.get("look") == "custom" and brand.fonts() else "mfl"
    logo_png = watermark(look) if opts.get("logo", True) else None
    use_logo = logo_png is not None
    body = brand.font_for("body") if look == "custom" else None
    # Note lines: wrapped by measured width in the custom body font, by character count in Inter.
    note_wrap = (lambda s: brand.wrap(s, body, _note_size(h), w * 0.6)) if body else _note_width(w, h)
    venc, aenc = export_venc(st), export_aenc(st)
    vtag = ["-tag:v", "hvc1"] if enc.startswith("hevc") else []   # stream copies keep the tag phones need

    # Build the segment list: plain spans and freeze-frames for drawings. A drawing's live shapes (end_t set)
    # carry on after its freeze: their rendered frames are laid over the spans (and other freezes) they overlap.
    lives = [{**d, "anim": a} for d in drawings
             if use_drawings and d.get("end_t") is not None and (a := load_anim(d["id"], "live"))]
    clips = [tags[i] for i in tag_ids if i in tags and tags[i].get("end") is not None]
    if not clips:
        raise ValueError("No finished clips to export.")
    # Story cards play before the clip they were placed in front of; the rest (None) after the last clip.
    story: dict = {}
    for cd in opts.get("cards") or []:
        if cd["pos"] == "story":
            story.setdefault(cd["before"] if cd["before"] in tags else None, []).append(
                {"type": "card", "hold": cd["dur"], "png": cd["png"], "cap": NO_CAP, "fade": CARD_FADE, "chap": "Story"})
    segs = []
    for n, t in enumerate(clips, 1):
        segs += story.pop(t["id"], [])
        s, e = max(0.0, t["start"]), min(info["duration"] or 1e12, t["end"])
        if e - s < 0.2:
            continue
        cap = _caption_text(t, match, players, n, len(clips), opts.get("notes", {}).get(t["id"]),
                            info=captions, notes=show_notes, wrap=note_wrap,
                            better=opts.get("better", {}).get(t["id"]), verdict=opts.get("verdicts", {}).get(t["id"]))
        # A player's drawing only shows on that player's clips, a team's on its team moments; a shared one on any.
        mine = lambda d, t=t: drawing_owner(d) in (None, tag_owner(t))   # noqa: E731
        pts = [d for d in drawings if use_drawings and s <= d["t"] < e and mine(d) and d.get("png_path")
               and Path(d["png_path"]).exists()]
        clip_lives = [L for L in lives if mine(L)]

        def span(a, b, cap=cap, clip_lives=clip_lives):
            return {"type": "span", "s": a, "e": b, "cap": cap,
                    "live": [L for L in clip_lives if L["t"] < b and L["end_t"] > a]}
        first = len(segs)
        cur = s
        for d in pts:
            if d["t"] - cur > 0.05:
                segs.append(span(cur, d["t"]))
            segs.append({"type": "freeze", "t": d["t"], "hold": max(0.5, d.get("hold") or 3),
                         "png": d["png_path"], "did": d["id"], "anim": load_anim(d["id"]), "cap": cap,
                         "live": [L for L in clip_lives if L["t"] <= d["t"] < L["end_t"] and L["id"] != d["id"]]})
            cur = d["t"]
        if e - cur > 0.05:
            segs.append(span(cur, e))
        if len(segs) > first:
            segs[first]["chap"] = _chapter_title(t, match, players, n, len(clips))
    segs += [sg for group in story.values() for sg in group]
    # Title cards (rendered by the browser): the intro before the first clip, the review after the last.
    cards = {cd["pos"]: cd for cd in opts.get("cards") or [] if cd["pos"] != "story"}
    n_story = sum(cd["pos"] == "story" for cd in opts.get("cards") or [])
    if "intro" in cards:
        segs.insert(0, {"type": "card", "hold": cards["intro"]["dur"], "png": cards["intro"]["png"], "cap": NO_CAP,
                        "chap": "Intro"})
    if "outro" in cards:
        segs.append({"type": "card", "hold": cards["outro"]["dur"], "png": cards["outro"]["png"], "cap": NO_CAP,
                     "chap": "Review"})
    # The player card closes the video: its build-in frames, the last one held, then a slow fade to black.
    if "player" in cards and (pc := card_frames(cards["player"]["pid"])):
        segs.append({"type": "card", "hold": cards["player"]["dur"], "frames": pc, "cap": NO_CAP,
                     "fade": CARD_FADE, "fade_out": PLAYER_FADE_OUT, "chap": "Player card"})
    total = sum((x["e"] - x["s"]) if x["type"] == "span" else x["hold"] for x in segs)
    # Music "under" clips: one track through the whole video, quiet under the clips and swelling for each
    # freeze-frame and card. Otherwise it only plays during the freeze-frames and cards.
    under = MUSIC_UNDER.get(opts.get("music_under") or "")
    has_breaks = any(x["type"] != "span" for x in segs)
    track = _music_track(opts.get("music")) if has_breaks or under is not None else None

    tmp = Path(tempfile.mkdtemp(prefix="vat_export_"))
    try:
        files, done = [], 0.0
        if track:
            # Cut the built-up part once, so looping it restarts there instead of at the quiet intro.
            job["message"] = f"Encoder: {enc} · preparing music"
            ms, me, music_gain = music_profile(track)
            music, music_len, music_pos = tmp / "music.wav", me - ms, 0.0
            _run_ffmpeg(job, ["-ss", f"{ms:.3f}", "-to", f"{me:.3f}", "-i", str(track), "-vn",
                              "-ar", "48000", "-ac", "2", str(music)], 0, 0, total)
        for i, sg in enumerate(segs):
            out = tmp / f"seg{i:04d}.mp4"
            if look == "custom":
                cap_f = _brand_caption(sg["cap"], tmp, i, w, h)
            elif text := "\n".join(x for x in sg["cap"] if x):
                capfile = tmp / f"cap{i:04d}.txt"
                # newline="\n": Windows "\r\n" would show up as an extra blank line in drawtext
                capfile.write_text(text, encoding="utf-8", newline="\n")
                cap_f = _caption(capfile, h)
            else:
                cap_f = ""
            if sg["type"] == "span":
                s0, dur = sg["s"], sg["e"] - sg["s"]
                inputs = ["-ss", f"{s0:.3f}", "-t", f"{dur:.3f}", "-i", src]
                # Live shapes: their frames start when their drawing's freeze ends, cut to the part inside this span.
                base, pre = "[0:v]", ""
                for k, L in enumerate(sg["live"]):
                    a_args, ov, _ = _anim_inputs(L["id"], L["anim"], inputs.count("-i"), "live")
                    inputs += a_args
                    a, off = max(0.0, s0 - L["t"]), max(0.0, L["t"] - s0)
                    length = min(sg["e"], L["end_t"]) - max(s0, L["t"])
                    pre += (f"{ov}format=rgba,scale={info['width']}:{info['height']},"
                            f"trim=start={a:.3f}:duration={length:.3f},setpts=PTS-STARTPTS+{off:.3f}/TB[l{k}];"
                            f"{base}[l{k}]overlay=0:0:eof_action=pass[b{k}];")
                    base = f"[b{k}]"
                if info["has_audio"]:
                    amap = ["-map", "0:a:0"]
                else:
                    amap = ["-map", f"{inputs.count('-i')}:a"]
                    inputs += ["-f", "lavfi", "-t", f"{dur:.3f}", "-i", "anullsrc=r=48000:cl=stereo"]
                vf = f"{pre}{base}{_scale(w, h)}{cap_f},fps={fps}"
                if use_logo:
                    vf += "[v0]" + _logo(inputs.count("-i"), h, look)
                    inputs += ["-i", str(logo_png)]
                else:
                    vf += "[v]"
                args = [*inputs, "-filter_complex", vf, "-map", "[v]", *amap, *venc, *aenc,
                        "-t", f"{dur:.3f}", str(out)]
            else:
                dur = sg["hold"]
                frame = tmp / f"frame{i:04d}.png"
                still = ["-loop", "1", "-framerate", f"{fps}", "-t", f"{dur:.3f}", "-i", str(frame)]
                if sg.get("frames"):
                    # Player card: play the build-in frames once, then clone the last one to the end.
                    pc = sg["frames"]
                    still = ["-framerate", str(pc["fps"]), "-start_number", "0", "-i", str(pc["dir"] / "f%04d.jpg")]
                    ov_in, a_in = [], 1
                    vf = (f"[0:v]tpad=stop_mode=clone:stop_duration={dur:.3f},format=rgb24,{_scale(w, h)},"
                          f"fps={fps},trim=duration={dur:.3f}")
                elif sg["type"] == "card":
                    save_image(sg["png"], frame)
                    ov_in, a_in = [], 1
                    vf = f"[0:v]format=rgb24,{_scale(w, h)},fps={fps}"
                else:
                    _run_ffmpeg(job, ["-ss", f"{sg['t']:.3f}", "-i", src, "-frames:v", "1", str(frame)], 0, done, total)
                    anim = sg["anim"]
                    if anim:
                        # Animated drawing: the intro frames play once, then the loop frames repeat to the end.
                        ov_in, ov, _ = _anim_inputs(sg["did"], anim, 1)
                    else:
                        ov_in, ov = ["-i", sg["png"]], "[1:v]"
                    # Another drawing's live shapes still moving at this moment stay on this frozen frame (underneath).
                    base, pre = "[0:v]", ""
                    for k, L in enumerate(sg["live"]):
                        idx = 1 + ov_in.count("-i")
                        ov_in += ["-i", str(_anim_frame(L["id"], L["anim"], sg["t"] - L["t"], "live"))]
                        pre += (f"[{idx}:v]format=rgba,scale={info['width']}:{info['height']}[l{k}];"
                                f"{base}[l{k}]overlay=0:0[b{k}];")
                        base = f"[b{k}]"
                    a_in = 1 + ov_in.count("-i")
                    # Drawing PNGs may come from the proxy, so scale them to the source frame size.
                    vf = (f"{pre}{ov}format=rgba,scale={info['width']}:{info['height']}[ov];{base}[ov]overlay=0:0,"
                          f"{_scale(w, h)}{cap_f},fps={fps}")
                logo_in = []
                if use_logo:
                    vf += "[v0]" + _logo(a_in + 1, h, look)
                    logo_in = ["-i", str(logo_png)]
                else:
                    vf += "[v]"
                if track and under is None:
                    # Music carries on from where the previous freeze stopped, with soft fades in and out.
                    # Trimmed in the filter: an input -ss with -stream_loop wraps to the wrong spot in ffmpeg 9.
                    a_src = ["-stream_loop", "-1", "-i", str(music)]
                    f = min(1.0, dur / 4)
                    vf += (f";[{a_in}:a]atrim=start={music_pos % music_len:.3f}:duration={dur:.3f},asetpts=PTS-STARTPTS,"
                           f"aformat=sample_rates=48000:channel_layouts=stereo,volume={music_gain:.1f}dB,"
                           f"afade=t=in:d={f:.3f},afade=t=out:st={dur - f:.3f}:d={f:.3f},apad[a]")
                    amap, music_pos = "[a]", music_pos + dur
                else:
                    a_src = ["-f", "lavfi", "-t", f"{dur:.3f}", "-i", "anullsrc=r=48000:cl=stereo"]
                    amap = f"{a_in}:a"
                vmap = "[v]"
                if sg.get("fade"):   # story cards (and the player card) dip from and to black
                    fd = min(sg["fade"], dur / 4)
                    fo = min(sg.get("fade_out", sg["fade"]), dur / 4)
                    vf += f";[v]fade=t=in:st=0:d={fd:.3f},fade=t=out:st={dur - fo:.3f}:d={fo:.3f}[vf]"
                    vmap = "[vf]"
                args = [*still, *ov_in, *a_src, *logo_in, "-filter_complex", vf, "-map", vmap, "-map", amap,
                        *venc, *aenc, "-t", f"{dur:.3f}", str(out)]
            job["message"] = f"Encoder: {enc} · segment {i + 1}/{len(segs)}"
            _run_ffmpeg(job, args, dur, done, total)
            done += dur
            files.append(out)

        listfile = tmp / "list.txt"
        listfile.write_text("".join(f"file '{f.as_posix()}'\n" for f in files), encoding="utf-8")
        safe = re.sub(r"[^\w\- ]+", "", name).strip() or "highlights"
        final = db.EXPORTS / f"{safe} · {st['suffix']} {time.strftime('%Y%m%d-%H%M%S')}.mp4"
        job["message"] = "Joining clips…"
        joined = tmp / "joined.mp4" if track and under is not None else final
        _run_ffmpeg(job, ["-f", "concat", "-safe", "0", "-i", str(listfile), "-c", "copy", *vtag,
                          "-movflags", "+faststart", str(joined)], 0, total, total)
        if joined != final:
            # Lay the music over the whole video: the envelope lifts it for each freeze-frame and card (back-to-back
            # ones count as one), it fades in at the start and out with the last second. Video is copied as is.
            loud, t = [], 0.0
            for x in segs:
                d = (x["e"] - x["s"]) if x["type"] == "span" else x["hold"]
                if x["type"] != "span":
                    if loud and abs(loud[-1][1] - t) < 1e-6:
                        loud[-1] = (loud[-1][0], t + d)
                    else:
                        loud.append((t, t + d))
                t += d
            fo = min(2.0, total / 4)
            job["message"] = "Adding music…"
            _run_ffmpeg(job, ["-i", str(joined), "-stream_loop", "-1", "-i", str(music), "-filter_complex",
                              f"[1:a]atrim=duration={total:.3f},asetpts=PTS-STARTPTS,"
                              f"aformat=sample_rates=48000:channel_layouts=stereo,volume={music_gain:.1f}dB,"
                              f"volume=eval=frame:volume='{_music_envelope(loud, under)}',"
                              f"afade=t=in:d={min(1.0, total / 4):.3f},afade=t=out:st={total - fo:.3f}:d={fo:.3f}[m];"
                              f"[0:a][m]amix=inputs=2:duration=first:normalize=0[a]",
                              "-map", "0:v", "-map", "[a]", "-c:v", "copy", *vtag, *aenc,
                              "-movflags", "+faststart", str(final)], 0, total, total)
        job["out"] = str(final)
        n_cards = len(cards) + n_story
        extra = f" + {n_cards} card{'s' if n_cards > 1 else ''}" if n_cards else ""
        job["message"] = f"Done · {len(clips)} clips{extra} · {enc}" + (f" · music: {track.stem}" if track else "")
        _record(final, st, job, total, match_id=match_id, playlist_id=opts.get("playlist_id"),
                chapters=_chapters(segs))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def _chapter_title(t, match, players, n, count) -> str:
    """YouTube chapter for a clip: '1/9 · Shot · 23:15 · #9 Spasojevic'."""
    parts = [f"{n}/{count}", t["code"], db.fmt_clock(db.match_clock(t["start"], match))]
    p = players.get(t.get("player_id"))
    if p:
        parts.append(f"#{p['number']} {p['name']}".strip() if p.get("number") else (p.get("name") or "").strip())
    return " · ".join(parts)


def _chapters(segs) -> list[list]:
    """[[start_seconds, title], …] following YouTube's rules: the first at 0:00, each at least 10 s long (a short
    one is merged into the next; a short last one into the one before), and at least 3 of them, otherwise none."""
    raw, t = [], 0.0
    for x in segs:
        if x.get("chap"):
            raw.append((t, x["chap"]))
        t += (x["e"] - x["s"]) if x["type"] == "span" else x["hold"]
    out, carry = [], None       # out: [start, [titles]]
    for i, (start, title) in enumerate(raw):
        end = raw[i + 1][0] if i + 1 < len(raw) else t
        start, titles = (carry[0], [*carry[1], title]) if carry else (start, [title])
        carry = None
        if end - start < 10:
            if i + 1 < len(raw):
                carry = (start, titles)
                continue
            if out:
                out[-1][1] += titles
                continue
        out.append([start, titles])
    if len(out) < 3:
        return []
    out[0][0] = 0.0
    name = lambda ts: ts[0] if len(ts) == 1 else f"{ts[0]} + {ts[1]}" if len(ts) == 2 else f"{ts[0]} (+{len(ts) - 1} more)"
    return [[round(a, 2), name(ts)] for a, ts in out]


def chapters_text(chapters) -> str:
    return "\n".join(f"{int(a // 60)}:{int(a % 60):02d} {b}" for a, b in chapters)


def _wrap2(text, wrap) -> list[str]:
    """At most two lines: `wrap` = characters per line, or a function that wraps by measured width."""
    if callable(wrap):
        return wrap(text)
    return textwrap.wrap(" ".join(text.split()), width=wrap, max_lines=2, placeholder=" …", break_on_hyphens=False)


def _caption_text(t, match, players, n, count, clip_note=None, *, info=True, notes=True, wrap=50,
                  better=None, verdict=None) -> tuple[str, str]:
    """(info line, note lines): verdict · n/count · clock · event · team · player · labels, and the note and its
    better option, each switched on separately ('' when off). Each text wraps to at most two lines."""
    lines = []
    note = (clip_note or t.get("note") or "").strip()  # playlist clip note wins over the tag note
    if notes and note:
        lines = _wrap2(note, wrap)
    if notes and (better or "").strip():
        lines += _wrap2(f"→ Better: {better.strip()}", wrap)
    if not info:
        return "", "\n".join(lines)
    team = {"A": match["team_a"], "B": match["team_b"]}.get(t.get("team") or "", "")
    parts = [f"{n}/{count}", db.fmt_clock(db.match_clock(t["start"], match)), t["code"]]
    if verdict in ("+", "-"):
        parts.insert(0, "✓ GOOD" if verdict == "+" else "✗ WORK ON")
    if team:
        parts.append(team)
    p = players.get(t.get("player_id"))
    if p:
        parts.append(f"#{p['number']} {p['name']}".strip() if p.get("number") else (p.get("name") or "").strip())
    labels = ", ".join(l["label"] for l in t.get("labels", []))
    if labels:
        parts.append(labels)
    return "  ·  ".join(parts), "\n".join(lines)


# ---------------- proxy ----------------
def start_proxy(match_id: int) -> dict:
    job = _new_job("proxy", f"Proxy for match {match_id}")
    return _start(job, _proxy, match_id)


def _proxy(job, match_id):
    with db.conn() as c:
        m = db.one(c.execute("SELECT * FROM matches WHERE id=?", (match_id,)))
    if not m or not m.get("video_path") or not Path(m["video_path"]).exists():
        raise ValueError("Match video not found.")
    info = probe(m["video_path"])
    enc = encoder("proxy")
    w, h = _out_size(info, "720")
    out = db.PROXIES / f"match{match_id}_720p.mp4"
    job["message"] = f"Encoder: {enc}"
    amap = ["-map", "0:a:0", "-c:a", "aac", "-b:a", "96k", "-ac", "2"] if info["has_audio"] else []
    # Keyframe every second -> very fast, precise seeking while tagging.
    _run_ffmpeg(job, ["-i", m["video_path"], "-map", "0:v:0", "-vf", f"scale={w}:{h},setsar=1",
                      *ENCODERS[enc], "-pix_fmt", PIX[enc], "-g", str(round(info["fps"])),
                      *amap, "-movflags", "+faststart", str(out)],
                info["duration"], 0, info["duration"])
    with db.conn() as c:
        c.execute("UPDATE matches SET proxy_path=? WHERE id=?", (str(out), match_id))
    job["out"] = str(out)


# ---------------- render-time estimates ----------------
SPEEDS = db.DATA / "export_speeds.json"   # last measured speed per kind of source and settings
STILL_FACTOR = 0.35                      # freeze-frames and cards: no source to decode, so cheaper than clips
_speeds: dict[tuple, dict] = {}
_speed_lock = threading.Lock()


def rendering() -> bool:
    return any(j["kind"] in RENDERS and j["status"] in ("queued", "running") for j in JOBS.values())


def speed_test(src: str, info: dict, at: float, st: dict, filters=True) -> dict:
    """How fast this machine renders `src` with settings `st`: {overhead: seconds per segment (start, seek,
    encoder set-up), per_sec: seconds per second of video, approx}. Times 0.3 s and 4 s of the real filter chain
    (scaling, a caption, the logo) at low priority. While a render runs, the last result for this kind of source
    and settings is returned instead (approx), so the test doesn't slow the render down."""
    key = (src, Path(src).stat().st_mtime, st["w"], st["h"], st["fps"], st["enc"], filters)
    pkey = f"{info['vcodec']}|{info['height']}|{round(info['fps'])}|{st['w']}x{st['h']}|{st['fps']}|{st['enc']}|{filters}"
    if key in _speeds:
        return _speeds[key]
    try:
        saved = json.loads(SPEEDS.read_text("utf-8"))
    except (OSError, ValueError):
        saved = {}
    if rendering():
        return {**saved.get(pkey, {"overhead": 1.0, "per_sec": 0.6}), "approx": True}
    with _speed_lock, tempfile.TemporaryDirectory(prefix="vat_speed_") as tmp:
        at = max(0.0, min(at, (info["duration"] or 10) - 5))
        inputs, vf = ["-i", src], f"[0:v]{_scale(st['w'], st['h'])}"
        if filters:
            capfile = Path(tmp) / "cap.txt"
            capfile.write_text("1/9  ·  23:15  ·  Shot  ·  Team  ·  #9 Player", encoding="utf-8")
            vf += _caption(capfile, st["h"])
        vf += f",fps={st['fps']}"
        if filters and WATERMARK.exists():
            vf += "[v0]" + _logo(1, st["h"])
            inputs += ["-i", str(WATERMARK)]
        else:
            vf += "[v]"

        # One 6 s run, timed from ffmpeg's own progress reports: the wait before the first frame is the overhead,
        # the pace after it the speed (more stable than timing two runs of different lengths).
        length, marks = 6.0, []
        t0 = time.perf_counter()
        p = subprocess.Popen(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1",
                              "-stats_period", "0.1", "-ss", f"{at:.3f}", "-t", f"{length}", *inputs,
                              "-filter_complex", vf, "-map", "[v]", *export_venc(st), "-an", "-f", "null", "-"],
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8",
                             errors="replace", creationflags=FLAGS)
        for line in p.stdout:
            m = re.match(r"out_time_us=(\d+)", line)
            if m and int(m.group(1)) > 0:
                marks.append((time.perf_counter() - t0, int(m.group(1)) / 1e6))
        err = p.stderr.read()
        p.wait()
        end = time.perf_counter() - t0
        if p.returncode != 0 or not marks:
            raise RuntimeError(err.strip()[-500:] or "speed test failed")
        (w0, o0), (w1, o1) = marks[0], (end, max(marks[-1][1], length - 0.05))
        per_sec = max(0.02, (w1 - w0) / max(0.5, o1 - o0))
        res = {"overhead": round(max(0.1, w0 - o0 * per_sec), 3), "per_sec": round(per_sec, 4), "approx": False}
    _speeds[key] = res
    saved[pkey] = {k: res[k] for k in ("overhead", "per_sec")}
    try:
        SPEEDS.write_text(json.dumps(saved, indent=1), "utf-8")
    except OSError:
        pass
    return res


# ---------------- exports folder: history, delivery, conversion ----------------
HISTORY = db.DATA / "export_history.json"   # preset, settings, time taken and chapters of each export
_hist_lock = threading.Lock()
_probed: dict[tuple, dict] = {}


def _history() -> dict:
    try:
        return json.loads(HISTORY.read_text("utf-8"))
    except (OSError, ValueError):
        return {}


def _save_history(h: dict):
    HISTORY.write_text(json.dumps(h, indent=1, ensure_ascii=False), "utf-8")


def _record(path: Path, st: dict, job: dict, duration: float, **extra):
    rec = {"preset": st["preset"], "label": st["label"], "w": st["w"], "h": st["h"], "fps": st["fps"],
           "codec": st["codec"], "duration": round(duration, 2), "took": round(time.time() - job["began"], 1),
           "created": time.time(), **extra}
    with _hist_lock:
        h = _history()
        h[path.name] = rec
        _save_history(h)


def export_file(name: str) -> Path:
    """A file in the exports folder by bare name (no folders, so nothing outside it can be reached)."""
    p = (db.EXPORTS / name).resolve()
    if not name or Path(name).name != name or p.parent != db.EXPORTS.resolve() or p.suffix.lower() != ".mp4":
        raise PermissionError("Only MP4 files in the exports folder")
    if not p.is_file():
        raise FileNotFoundError(name)
    return p


def list_exports() -> list[dict]:
    """MP4s in the exports folder, newest first, with what the history knows (preset, time taken, chapters).
    Older files are probed; ones ffprobe can't read (still being written) are `ok: False`."""
    files = sorted(db.EXPORTS.glob("*.mp4"), key=lambda f: -f.stat().st_mtime)
    names = {f.name for f in files}
    with _hist_lock:
        hist = _history()
        if set(hist) - names:      # forget files that were deleted or renamed
            hist = {k: v for k, v in hist.items() if k in names}
            _save_history(hist)
    out = []
    for f in files:
        stat = f.stat()
        item = {"name": f.name, "mb": round(stat.st_size / 1e6, 1), "modified": stat.st_mtime, "ok": False}
        key = (f.name, stat.st_mtime, stat.st_size)
        try:
            if key not in _probed:
                info = probe(str(f))
                _probed[key] = {"duration": info["duration"], "width": info["width"], "height": info["height"],
                                "fps": info["fps"], "vcodec": info["vcodec"]}
            item.update(ok=True, **_probed[key])
        except (ValueError, OSError):
            pass
        rec = hist.get(f.name, {})
        item.update({k: rec[k] for k in ("preset", "label", "took", "created") if k in rec},
                    has_chapters=bool(rec.get("chapters")))
        out.append(item)
    return out


def chapters_for(path: Path) -> str:
    return chapters_text(_history().get(path.name, {}).get("chapters") or [])


def _powershell(script: str, path: Path):
    """Run a one-line PowerShell script with the file path in $env:VAT_PATH (never pasted into the script)."""
    if sys.platform != "win32":
        raise RuntimeError("Only available on Windows")
    r = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], capture_output=True,
                       text=True, env={**os.environ, "VAT_PATH": str(path)}, creationflags=NO_WINDOW, timeout=60)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip()[-300:] or "PowerShell failed")


def copy_to_clipboard(path: Path):
    """Put the file itself on the clipboard, ready to paste into WhatsApp Desktop, a chat app or Explorer."""
    _powershell("Set-Clipboard -LiteralPath $env:VAT_PATH", path)


def recycle(path: Path):
    """Move the file to the Recycle Bin (so it can be restored), then forget its history."""
    _powershell("Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile("
                "$env:VAT_PATH, 'OnlyErrorDialogs', 'SendToRecycleBin')", path)
    with _hist_lock:
        h = _history()
        if h.pop(path.name, None) is not None:
            _save_history(h)


def start_convert(path: Path, target: dict) -> dict:
    label = PRESETS.get(target.get("preset"), PRESETS["whatsapp"])["suffix"]
    job = _new_job("convert", f"{path.stem} → {label}", target.get("estimate"), target.get("fast"),
                   preset=target.get("preset"))
    return _start(job, _convert, path, target)


def _convert(job, path, target):
    """Re-encode a finished export for another destination into '<name> · <preset>.mp4'; the original is kept."""
    info = probe(str(path))
    st = resolve(info, target)
    stem = re.sub(r" · [^·]+ \d{8}-\d{6}$", "", path.stem)     # drop the old preset + time stamp, keep the name
    out, n = path.with_name(f"{stem} · {st['suffix']}.mp4"), 2
    while out.exists():
        out, n = path.with_name(f"{stem} · {st['suffix']} ({n}).mp4"), n + 1
    job["message"] = f"Encoder: {st['enc']}"
    amap = ["-map", "0:a:0", *export_aenc(st)] if info["has_audio"] else []
    _run_ffmpeg(job, ["-i", str(path), "-map", "0:v:0", "-vf", f"scale={st['w']}:{st['h']},setsar=1,fps={st['fps']}",
                      *export_venc(st), *amap, "-movflags", "+faststart", str(out)],
                info["duration"], 0, info["duration"])
    job["out"] = str(out)
    job["message"] = (f"Done · {st['w']}×{st['h']} · {st['enc']} · {out.stat().st_size / 1e6:.0f} MB "
                      f"(was {path.stat().st_size / 1e6:.0f} MB)")
    _record(out, st, job, info["duration"], chapters=_history().get(path.name, {}).get("chapters") or [],
            source=path.name)


# ---------------- animated drawings ----------------
PNG_SIG = bytes.fromhex("89504e470d0a1a0a")


ANIM_KINDS = {"freeze": "anim", "live": "live"}   # the freeze-frame / live shapes after it


def anim_dir(did, kind="freeze") -> Path:
    return db.DRAWINGS / f"{did}_{ANIM_KINDS[kind]}"


def remove_anims(did):
    for kind in ANIM_KINDS:
        shutil.rmtree(anim_dir(did, kind), ignore_errors=True)


def save_anim(did, data: bytes, sizes: list[int], fps: int, intro: int, kind="freeze"):
    """Store a drawing's animation as i0000.png… (intro, played once) and l0000.png… (one loop cycle)."""
    dest = anim_dir(did, kind)
    tmp = dest.with_name(dest.name + ".new")
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir(parents=True)
    pos = 0
    for k, n in enumerate(sizes):
        png, pos = data[pos:pos + n], pos + n
        if not png.startswith(PNG_SIG):
            shutil.rmtree(tmp, ignore_errors=True)
            raise ValueError("Animation frame is not a PNG")
        (tmp / (f"i{k:04d}.png" if k < intro else f"l{k - intro:04d}.png")).write_bytes(png)
    (tmp / "anim.json").write_text(json.dumps({"fps": fps, "intro": intro, "loop": len(sizes) - intro}), "utf-8")
    shutil.rmtree(dest, ignore_errors=True)
    tmp.rename(dest)


def _anim_inputs(did, anim, first: int, kind="freeze") -> tuple[list, str, int]:
    """ffmpeg inputs for a stored animation (intro once, then the loop cycle forever), numbered from input
    `first`. Returns (args, filter prefix that yields one stream, number of inputs)."""
    ad, r = anim_dir(did, kind), str(anim["fps"])
    loop = ["-stream_loop", "-1", "-framerate", r, "-start_number", "0", "-i", str(ad / "l%04d.png")]
    if not anim["intro"]:
        return loop, f"[{first}:v]", 1
    return (["-framerate", r, "-start_number", "0", "-i", str(ad / "i%04d.png"), *loop],
            f"[{first}:v][{first + 1}:v]concat=n=2:v=1:a=0,", 2)


def _anim_frame(did, anim, u: float, kind="freeze") -> Path:
    """The stored frame showing an animation `u` seconds after it starts."""
    n, ad = max(0, round(u * anim["fps"])), anim_dir(did, kind)
    if n < anim["intro"]:
        return ad / f"i{n:04d}.png"
    return ad / f"l{(n - anim['intro']) % anim['loop']:04d}.png"


def load_anim(did, kind="freeze") -> dict | None:
    try:
        return json.loads((anim_dir(did, kind) / "anim.json").read_text("utf-8"))
    except (OSError, ValueError):
        return None


# ---------------- player card ----------------
JPEG_SIG = b"\xff\xd8\xff"


def card_dir(pid) -> Path:
    return db.CARDS / str(int(pid))


def remove_card_frames(pid):
    shutil.rmtree(card_dir(pid), ignore_errors=True)


def save_card_frames(pid, data: bytes, sizes: list[int], fps: int):
    """Store a playlist's player-card build-in as f0000.jpg…; export holds the last frame for the rest of the card."""
    dest = card_dir(pid)
    tmp = dest.with_name(dest.name + ".new")
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir(parents=True)
    pos = 0
    for k, n in enumerate(sizes):
        jpg, pos = data[pos:pos + n], pos + n
        if not jpg.startswith(JPEG_SIG):
            shutil.rmtree(tmp, ignore_errors=True)
            raise ValueError("Player card frame is not a JPEG")
        (tmp / f"f{k:04d}.jpg").write_bytes(jpg)
    (tmp / "anim.json").write_text(json.dumps({"fps": fps, "frames": len(sizes)}), "utf-8")
    shutil.rmtree(dest, ignore_errors=True)
    tmp.rename(dest)


def card_frames(pid) -> dict | None:
    """{dir, fps, frames} of the player card frames uploaded for playlist `pid`, or None."""
    try:
        meta = json.loads((card_dir(pid) / "anim.json").read_text("utf-8"))
    except (OSError, ValueError):
        return None
    return {**meta, "dir": card_dir(pid)}


def save_image(data_url: str, path: Path, mime="image/png"):
    head, _, b64 = data_url.partition(",")
    if mime not in head:
        raise ValueError(f"Expected {mime} data URL")
    path.write_bytes(base64.b64decode(b64))


def open_in_explorer(path: Path):
    if sys.platform == "win32":
        if path.is_file():
            subprocess.Popen(["explorer", "/select,", str(path)])
        else:
            os.startfile(str(path))  # noqa
