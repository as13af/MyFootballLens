"""Custom look: your own fonts (fonts/) and logos (my_logo/), kept out of git.

Fonts get a role each: heading (the heaviest family), body (a sans family, else the bundled
Inter) and quote (a serif family, else the body font). Logos: the most compact PNG becomes the watermark on clips,
the widest the logo on the title cards. fonts/brand.json can name them instead:
{"heading": "<family>", "body": "<family>", "quote": "<family>", "watermark": "<file>.png", "card": "<file>.png"}.
"""
import json
import os
import struct
import subprocess
import threading
from pathlib import Path

from . import db

FONTS = Path(os.environ.get("VAT_FONTS_DIR") or db.ROOT / "fonts")
LOGOS = Path(os.environ.get("VAT_LOGO_DIR") or db.ROOT / "my_logo")
INTER = Path(__file__).parent / "assets" / "fonts" / "Inter-600.ttf"
FONT_EXT = {".otf", ".ttf"}          # what ffmpeg's FreeType always reads (WOFF2 needs a brotli build)
SERIF_HINTS = ("serif", "baskerv", "garamond", "caslon", "times", "georgia", "playfair", "bodoni", "didot", "merriweather")
# Characters the captions use that some fonts lack: what to show instead ('' = leave out).
SUBSTITUTES = {"✓": "", "✗": "", "→": "–", "┃": "|", "–": "-", "…": "..."}
NO_WINDOW = 0x08000000 if os.name == "nt" else 0

_fonts: dict[tuple, dict | None] = {}
_logo_lock = threading.Lock()


# ---------------- fonts ----------------
def _u16(d, o):
    return struct.unpack_from(">H", d, o)[0]


def _read_font(path: Path) -> dict | None:
    """{file, path, family, weight, italic, cps, widths, upm, asc, desc} from the font's tables; None if unreadable."""
    st = path.stat()
    key = (str(path), st.st_mtime, st.st_size)
    if key in _fonts:
        return _fonts[key]
    try:
        d = path.read_bytes()
        tables = {d[12 + 16 * i:16 + 16 * i].decode("latin-1"): struct.unpack_from(">II", d, 20 + 16 * i)
                  for i in range(_u16(d, 4))}
        # name: Windows/English Unicode records, else Mac Roman ones
        off, _ = tables["name"]
        names, store = {}, off + _u16(d, off + 4)
        for i in range(_u16(d, off + 2)):
            plat, _, lang, nid, ln, o = struct.unpack_from(">6H", d, off + 6 + 12 * i)
            raw = d[store + o:store + o + ln]
            if plat == 3 and lang == 0x409:
                names[nid] = raw.decode("utf-16-be", "replace")
            elif plat == 1 and nid not in names:
                names[nid] = raw.decode("latin-1")
        family = (names.get(16) or names.get(1) or path.stem).strip()
        for suffix in (" Roman", " Regular"):
            family = family.removesuffix(suffix)
        off, _ = tables["OS/2"]
        weight, italic = _u16(d, off + 4), bool(_u16(d, off + 62) & 1)
        # cmap: the glyph of every code point that has a real one (formats 4 and 12)
        off, _ = tables["cmap"]
        glyph = {}
        for i in range(_u16(d, off + 2)):
            s = off + struct.unpack_from(">I", d, off + 8 + 8 * i)[0]
            fmt = _u16(d, s)
            if fmt == 4:
                n = _u16(d, s + 6) // 2
                ends, starts = s + 14, s + 16 + 2 * n
                deltas, ranges = starts + 2 * n, starts + 4 * n
                for k in range(n):
                    a, b = _u16(d, starts + 2 * k), _u16(d, ends + 2 * k)
                    delta, ro = _u16(d, deltas + 2 * k), _u16(d, ranges + 2 * k)
                    for c in range(a, min(b, 0xFFFE) + 1):
                        g = c if not ro else _u16(d, ranges + 2 * k + ro + 2 * (c - a))
                        if g and (g := (g + delta) & 0xFFFF):
                            glyph.setdefault(c, g)
            elif fmt == 12:
                for k in range(struct.unpack_from(">I", d, s + 12)[0]):
                    a, b, g0 = struct.unpack_from(">III", d, s + 16 + 12 * k)
                    for c in range(a, min(b, 0x10FFFF) + 1):
                        glyph.setdefault(c, g0 + c - a)
        # Advance widths (hmtx) and line metrics (hhea), in font units of `upm` per em, for measuring text.
        upm = _u16(d, tables["head"][0] + 18)
        hhea = tables["hhea"][0]
        asc, desc = struct.unpack_from(">hh", d, hhea + 4)
        n_metrics, hmtx = _u16(d, hhea + 34), tables["hmtx"][0]
        adv = [_u16(d, hmtx + 4 * g) for g in range(n_metrics)]
        widths = {c: adv[min(g, n_metrics - 1)] for c, g in glyph.items()}
        font = {"file": path.name, "path": path, "family": family, "weight": weight, "italic": italic,
                "cps": frozenset(glyph), "widths": widths, "upm": upm, "asc": asc, "desc": desc}
    except (OSError, KeyError, struct.error, IndexError):
        font = None
    _fonts[key] = font
    return font


def fonts() -> list[dict]:
    try:
        files = sorted(f for f in FONTS.iterdir() if f.is_file() and f.suffix.lower() in FONT_EXT)
    except OSError:
        return []
    return [f for f in map(_read_font, files) if f]


def _config() -> dict:
    try:
        cfg = json.loads((FONTS / "brand.json").read_text("utf-8"))
        return cfg if isinstance(cfg, dict) else {}
    except (OSError, ValueError):
        return {}


def roles() -> dict:
    """{heading, body, quote}: a family in fonts/, or None for body = the bundled Inter (quote falls back to body)."""
    fams: dict[str, list] = {}
    for f in fonts():
        fams.setdefault(f["family"], []).append(f)
    if not fams:
        return {"heading": None, "body": None, "quote": None}
    cfg = _config()
    pick = lambda k: cfg.get(k) if cfg.get(k) in fams else None   # noqa: E731
    serif = lambda name: "sans" not in name.lower() and any(h in name.lower() for h in SERIF_HINTS)   # noqa: E731
    heading = pick("heading") or max(fams, key=lambda n: max(f["weight"] for f in fams[n]))
    body = pick("body") or next((n for n in fams if n != heading and not serif(n)), None)
    quote = pick("quote") or next((n for n in fams if n not in (heading, body) and serif(n)), None) or body
    return {"heading": heading, "body": body, "quote": quote}


def font_for(role: str, weight=400) -> dict | None:
    """The file of `role` closest to `weight` (non-italic first), as from _read_font; body falls back to Inter."""
    family = roles().get(role)
    if role == "quote" and not family:
        family = roles()["body"]
    cands = [f for f in fonts() if f["family"] == family]
    if not cands:
        return _read_font(INTER) if INTER.exists() else None
    return min(cands, key=lambda f: (f["italic"], abs(f["weight"] - weight)))


def font_file(name: str) -> Path:
    """A font in fonts/ by bare file name (nothing outside the folder can be reached)."""
    p = (FONTS / name).resolve()
    if not name or Path(name).name != name or p.parent != FONTS.resolve() or p.suffix.lower() not in FONT_EXT:
        raise PermissionError("Only fonts in the fonts folder")
    if not p.is_file():
        raise FileNotFoundError(name)
    return p


def fit_text(s: str, font: dict | None) -> str:
    """`s` with the characters `font` has no glyph for swapped (✓ ✗ dropped, → as a dash…) or shown as '?'."""
    if not font:
        return s
    cps = font["cps"]
    has = lambda t: all(ord(c) in cps for c in t)   # noqa: E731
    out = []
    for ch in s:
        if ch in "\n " or ord(ch) in cps:
            out.append(ch)
        elif ch in SUBSTITUTES:
            sub = SUBSTITUTES[ch]
            out.append(sub if has(sub) else SUBSTITUTES.get(sub, "") if has(SUBSTITUTES.get(sub, "")) else "")
        else:
            out.append("?")
    return "\n".join(line.strip() for line in "".join(out).split("\n"))


def text_width(s: str, font: dict, size: float) -> float:
    """Width in pixels of one line of `s` at `size` px (advance widths, no kerning: a little wide, which is safe)."""
    w, fallback = font["widths"], font["upm"] * 0.6
    return sum(w.get(ord(c), fallback) for c in s) * size / font["upm"]


def wrap(text: str, font: dict, size: float, max_px: float, max_lines=2, placeholder=" …") -> list[str]:
    """Greedy word wrap of `text` into lines at most `max_px` wide; past `max_lines` the last line ends in `placeholder`."""
    lines: list[str] = []
    for word in " ".join(text.split()).split(" "):
        if lines and text_width(f"{lines[-1]} {word}", font, size) <= max_px:
            lines[-1] += f" {word}"
        else:
            lines.append(word)
    if len(lines) > max_lines:
        last = lines[max_lines - 1]
        while last and text_width(last + placeholder, font, size) > max_px:
            last = last.rsplit(" ", 1)[0] if " " in last else last[:-1]
        lines = [*lines[:max_lines - 1], last + placeholder]
    return lines if text.strip() else []


# ---------------- logos ----------------
def _png_size(path: Path) -> tuple[int, int] | None:
    try:
        with open(path, "rb") as f:
            head = f.read(24)
        return struct.unpack(">II", head[16:24]) if head[:8] == b"\x89PNG\r\n\x1a\n" else None
    except OSError:
        return None


def logo_sources() -> dict:
    """{watermark, card}: source PNGs in my_logo/. The most compact one is the watermark, the widest the card logo."""
    try:
        pngs = [(f, s) for f in sorted(LOGOS.iterdir()) if f.is_file() and f.suffix.lower() == ".png"
                and (s := _png_size(f))]
    except OSError:
        pngs = []
    if not pngs:
        return {"watermark": None, "card": None}
    cfg = _config()
    named = {f.name: f for f, _ in pngs}
    aspect = lambda p: p[1][0] / max(1, p[1][1])   # noqa: E731
    return {"watermark": named.get(cfg.get("watermark")) or min(pngs, key=aspect)[0],
            "card": named.get(cfg.get("card")) or max(pngs, key=aspect)[0]}


# watermark: white, with a soft dark shadow so it reads on grass and crowd; card: plain white, for the black cards.
# Both are downscaled once from the (very large) source files.
LOGO_RENDER = {
    "watermark": "scale=-2:360:flags=lanczos,format=rgba,lutrgb=r=255:g=255:b=255,split[w][s];"
                 "[s]lutrgb=r=0:g=0:b=0,colorchannelmixer=aa=0.6,pad=iw+60:ih+60:30:30:color=black@0,"
                 "boxblur=luma_radius=14:luma_power=2[sh];[sh][w]overlay=30:26",
    "card": "scale=-2:160:flags=lanczos,format=rgba,lutrgb=r=255:g=255:b=255",
}


def logo(role: str) -> Path | None:
    """The prepared logo for `role` ('watermark' / 'card'), made on first use and kept in my_logo/.cache."""
    src = logo_sources().get(role)
    if not src or role not in LOGO_RENDER:
        return None
    st = src.stat()
    stamp = f"{src.name}|{st.st_mtime}|{st.st_size}|{LOGO_RENDER[role]}"
    cache = LOGOS / ".cache"
    out, key = cache / f"{role}.png", cache / f"{role}.key"
    with _logo_lock:
        try:
            if out.exists() and key.read_text("utf-8") == stamp:
                return out
        except OSError:
            pass
        cache.mkdir(exist_ok=True)
        r = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(src),
                            "-filter_complex", f"[0:v]{LOGO_RENDER[role]}", "-frames:v", "1", str(out)],
                           capture_output=True, text=True, creationflags=NO_WINDOW)
        if r.returncode != 0:
            raise RuntimeError(f"Can't prepare logo {src.name}: {r.stderr.strip()[-300:]}")
        key.write_text(stamp, "utf-8")
        return out


def info() -> dict:
    """What the browser needs for the Custom look: fonts to load, their roles, and which logos exist."""
    fs = fonts()
    logos = logo_sources()
    return {"available": bool(fs), **roles(),
            "fonts": [{k: f[k] for k in ("file", "family", "weight", "italic")} for f in fs],
            "logos": {r: (int(p.stat().st_mtime) if p else None) for r, p in logos.items()}}
