"""Make match videos smooth to edit: a keyframe every second and the index at the front of the file.

    python prepare.py "match1.mp4" "match2.mp4"            -> "match1 - fixed.mp4", "match2 - fixed.mp4"
    python prepare.py --height 720 "match.mp4"             (smaller, lighter to play)
    python prepare.py --encoder libx264 --quality 20 "match.mp4"

Broadcast/YouTube downloads often have a keyframe only every 5-6 s, so every seek, frame step or clip jump
makes the browser decode seconds of video before it can show a frame. This re-encodes the video with a keyframe
every second (audio is copied as is when it's already AAC) and puts the MP4 index at the start (+faststart).
Needs only Python and ffmpeg/ffprobe on PATH. The output is written as .part first and renamed when complete.
prepare_gui.py (what prepare.bat opens) is a window around this with a file picker and a live log.
"""
import argparse
import json
import shutil
import subprocess
import sys
import time
from pathlib import Path

NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

# Constant quality: lower number = better quality and bigger file. Same encoders, in the same order, as the app.
ENCODERS = {
    "h264_qsv": lambda q: ["-c:v", "h264_qsv", "-preset", "medium", "-global_quality", str(q)],
    "h264_nvenc": lambda q: ["-c:v", "h264_nvenc", "-preset", "p4", "-rc", "vbr", "-cq", str(q), "-b:v", "0"],
    "libx264": lambda q: ["-c:v", "libx264", "-preset", "veryfast", "-crf", str(q)],
}
PIX = {"h264_qsv": "nv12", "h264_nvenc": "yuv420p", "libx264": "yuv420p"}


def pick_encoder() -> str:
    for name in ("h264_qsv", "h264_nvenc"):
        r = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
                            "color=c=black:s=640x360:d=0.2", *ENCODERS[name](23), "-pix_fmt", PIX[name],
                            "-f", "null", "-"], capture_output=True, creationflags=NO_WINDOW)
        if r.returncode == 0:
            return name
    return "libx264"


def probe(path: Path) -> dict:
    r = subprocess.run(["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(path)],
                       capture_output=True, text=True, encoding="utf-8", errors="replace", creationflags=NO_WINDOW)
    if r.returncode != 0:
        raise ValueError(r.stderr.strip() or "ffprobe failed")
    info = json.loads(r.stdout)
    v = next((s for s in info["streams"] if s.get("codec_type") == "video"), None)
    a = next((s for s in info["streams"] if s.get("codec_type") == "audio"), None)
    if not v:
        raise ValueError("no video stream")
    num, den = (v.get("avg_frame_rate") or v.get("r_frame_rate") or "25/1").split("/")
    fps = float(num) / float(den) if float(den) else 25.0
    return {"duration": float(info["format"].get("duration") or 0), "fps": fps or 25.0,
            "width": int(v["width"]), "height": int(v["height"]), "audio": a and a.get("codec_name")}


def fmt(sec: float) -> str:
    sec = int(max(0, sec))
    return f"{sec // 3600}:{sec % 3600 // 60:02d}:{sec % 60:02d}"


def size(n: int) -> str:
    return f"{n / 1e9:.2f} GB" if n >= 1e9 else f"{n / 1e6:.0f} MB"


def cli_progress(pct: float, done: float, total: float, speed: float, eta: float):
    print(f"\r  {pct:5.1f}%  {fmt(done)} / {fmt(total)}  {speed:4.1f}x  ETA {fmt(eta)}   ", end="", flush=True)


def prepare(src: Path, args, enc: str, log=print, on_progress=cli_progress, should_stop=lambda: False) -> str:
    """Returns "done", "skipped", "failed" or "stopped". log/on_progress/should_stop let the window (prepare_gui.py) reuse this."""
    out = src.with_name(f"{src.stem}{args.suffix}.mp4")
    if out.exists() and not args.force:
        log(f"  skip: {out.name} already exists (tick 'Redo' in the window, or use --force, to redo)")
        return "skipped"
    info = probe(src)
    gop = max(1, round(info["fps"] * args.keyframe))
    vf = ["-vf", f"scale=-2:{args.height}"] if args.height and args.height < info["height"] else []
    if info["audio"] == "aac":
        aud = ["-map", "0:a:0?", "-c:a", "copy"]
    else:
        aud = ["-map", "0:a:0?", "-c:a", "aac", "-b:a", "160k", "-ac", "2"]
    part = out.with_name(out.name + ".part")
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostats", "-y", "-i", str(src),
           "-map", "0:v:0", *vf, *ENCODERS[enc](args.quality), "-pix_fmt", PIX[enc],
           "-g", str(gop),  # not -force_key_frames: h264_qsv then drops back to one keyframe per file
           *aud, "-movflags", "+faststart", "-f", "mp4", "-progress", "pipe:1", str(part)]
    h = args.height if vf else info["height"]
    log(f"  {info['width']}x{info['height']} {info['fps']:g} fps, {fmt(info['duration'])}, audio {info['audio'] or 'none'}"
        f"  ->  {h}p, keyframe every {args.keyframe:g}s, {enc}")
    log(f"  writing {part.name}")
    t0 = time.time()
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8",
                         errors="replace", creationflags=NO_WINDOW)

    def abort(msg: str) -> str:
        p.kill()
        p.wait()
        part.unlink(missing_ok=True)
        log(msg)
        return "stopped"

    try:
        for line in p.stdout:
            if should_stop():
                return abort("  stopped; partial file removed")
            if line.startswith("out_time_us="):
                try:
                    done = int(line.split("=", 1)[1]) / 1e6
                except ValueError:
                    continue
                if info["duration"] and done > 0:
                    el = max(time.time() - t0, 1e-6)
                    on_progress(min(100.0, 100 * done / info["duration"]), done, info["duration"],
                                done / el, el * (info["duration"] - done) / done)
        p.wait()
    except KeyboardInterrupt:
        abort("\n  stopped; partial file removed")
        raise
    if on_progress is cli_progress:
        print()
    if p.returncode != 0:
        part.unlink(missing_ok=True)
        log("  FAILED: " + (p.stderr.read() or "").strip()[-800:])
        return "failed"
    got = probe(part)["duration"]
    if info["duration"] and abs(got - info["duration"]) > 2:
        log(f"  FAILED: output is {fmt(got)} long, source is {fmt(info['duration'])}; kept as {part.name}")
        return "failed"
    part.replace(out)
    log(f"  done in {fmt(time.time() - t0)}: {out.name} ({size(out.stat().st_size)})")
    return "done"


def main():
    ap = argparse.ArgumentParser(description="Re-encode match videos so seeking and clip jumps are instant.")
    ap.add_argument("files", nargs="+", type=Path)
    ap.add_argument("--height", type=int, default=0, help="downscale to this height, e.g. 720 (default: keep)")
    ap.add_argument("--keyframe", type=float, default=1.0, help="seconds between keyframes (default 1)")
    ap.add_argument("--quality", type=int, default=25, help="constant quality, lower = better/bigger (default 25)")
    ap.add_argument("--encoder", choices=list(ENCODERS), help="default: QSV, then NVENC, then libx264")
    ap.add_argument("--suffix", default=" - fixed", help='added to the file name (default " - fixed")')
    ap.add_argument("--force", action="store_true", help="overwrite an existing output")
    args = ap.parse_args()
    if not (shutil.which("ffmpeg") and shutil.which("ffprobe")):
        sys.exit("ffmpeg and ffprobe must be on PATH")
    enc = args.encoder or pick_encoder()
    ok = True
    for i, src in enumerate(args.files, 1):
        print(f"[{i}/{len(args.files)}] {src.name}")
        if not src.is_file():
            print("  not found")
            ok = False
            continue
        try:
            ok = prepare(src, args, enc) != "failed" and ok
        except ValueError as e:
            print("  FAILED:", e)
            ok = False
        except KeyboardInterrupt:
            sys.exit(130)
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
