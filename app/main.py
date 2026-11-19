"""FastAPI backend: JSON API + video streaming + static UI. Bound to 127.0.0.1 only."""
import csv
import io
import json
import mimetypes
import subprocess
import sys
import time
from pathlib import Path

from fastapi import Body, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from . import addons, brand, db, export, heatmap, report, sportscode_xml, stats

STATIC = db.ROOT / "static"
app = FastAPI(title="MyFootballLens", docs_url=None, redoc_url=None, openapi_url=None)


@app.middleware("http")
async def no_stale_static(request: Request, call_next):
    resp = await call_next(request)
    if request.url.path.startswith("/static") or request.url.path == "/":
        resp.headers["Cache-Control"] = "no-cache"  # revalidate via ETag -> cheap 304s
    return resp


@app.exception_handler(ValueError)
async def value_error(_, exc):
    return JSONResponse({"detail": str(exc)}, status_code=400)


def _match(c, mid):
    m = db.one(c.execute("SELECT * FROM matches WHERE id=?", (mid,)))
    if not m:
        raise HTTPException(404, "Match not found")
    return m


def _template_for(c, m):
    tid = m.get("template_id") or (db.one(c.execute("SELECT id FROM templates ORDER BY id LIMIT 1")) or {}).get("id")
    return db.get_template(c, tid) if tid else None


# ---------------- UI ----------------
@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


@app.get("/heatmap")
def heatmap_page():
    return FileResponse(STATIC / "heatmap.html", headers={"Cache-Control": "no-cache"})


app.mount("/static", StaticFiles(directory=STATIC), name="static")

# Local add-ons (app/addons/, static/addons/; kept out of git): their API routes, and their browser modules.
for _router in addons.routers():
    app.include_router(_router)


@app.get("/api/addons")
def list_addons():
    return {"scripts": addons.scripts()}


# ---------------- system ----------------
@app.get("/api/info")
def info():
    ok = export.ffmpeg_ok()
    return {"ffmpeg": ok, "data_dir": str(db.DATA),
            "encoders": {"h264": export.encoder("h264"), "hevc": export.encoder("hevc")} if ok else None,
            "presets": export.PRESETS, "levels": list(export.LEVELS), "still_factor": export.STILL_FACTOR}


@app.get("/api/music")
def music():
    return {"tracks": export.music_tracks()}


# ---------------- custom look (fonts/ and my_logo/, kept out of git) ----------------
@app.get("/api/brand")
def brand_info():
    return brand.info()


@app.get("/api/brand/font/{name}")
def brand_font(name: str):
    try:
        p = brand.font_file(name)
    except PermissionError as e:
        raise HTTPException(403, str(e))
    except FileNotFoundError:
        raise HTTPException(404, "Font not found")
    return FileResponse(p, media_type="font/otf" if p.suffix.lower() == ".otf" else "font/ttf")


@app.get("/api/brand/logo/{role}")
def brand_logo(role: str):
    try:
        p = brand.logo(role) if role in ("watermark", "card") else None
    except RuntimeError as e:
        raise HTTPException(500, str(e))
    if not p:
        raise HTTPException(404, "No custom logo")
    return FileResponse(p, media_type="image/png")


PICKER = r"""
import sys, tkinter as tk
from tkinter import filedialog
root = tk.Tk(); root.withdraw(); root.attributes('-topmost', True)
kind = sys.argv[1]
types = {'video': [('Video', '*.mp4 *.mov *.mkv *.m4v *.avi *.webm *.mts *.ts'), ('All files', '*.*')],
         'xml': [('XML', '*.xml'), ('All files', '*.*')]}.get(kind, [('All files', '*.*')])
p = filedialog.askopenfilename(title='Select file', filetypes=types)
sys.stdout.buffer.write((p or '').encode('utf-8'))
"""


@app.get("/api/pick-file")
def pick_file(kind: str = "video"):
    # Separate process: Tk never loads into the server, and the dialog can't block it.
    # UTF-8 both ways: the Windows default code page mangles emoji/™ in file names into a path that doesn't exist.
    r = subprocess.run([sys.executable, "-c", PICKER, kind], capture_output=True, text=True,
                       encoding="utf-8", errors="replace", timeout=600)
    return {"path": r.stdout.strip() or None}


@app.get("/api/probe")
def probe(path: str):
    if not Path(path).is_file():
        raise HTTPException(404, "File not found")
    return export.probe(path)


@app.post("/api/reveal")
def reveal(body: dict = Body(...)):
    p = Path(body.get("path") or db.EXPORTS).resolve()
    if db.DATA.resolve() not in (p, *p.parents):
        raise HTTPException(403, "Only paths inside the data folder can be opened")
    export.open_in_explorer(p)
    return {"ok": True}


# ---------------- matches ----------------
MATCH_FIELDS = ("title", "date", "competition", "video_path", "proxy_path", "template_id", "team_a", "team_b",
                "color_a", "color_b", "half1_start", "half2_start", "a_right_h1", "notes", "stage", "score_a", "score_b")


def _match_data(body: dict) -> dict:
    data = {k: body[k] for k in MATCH_FIELDS if k in body}
    for k in ("score_a", "score_b"):   # goals 0-99, anything else = not given
        if k in data:
            try:
                data[k] = max(0, min(99, int(data[k])))
            except (TypeError, ValueError):
                data[k] = None
    return data


@app.get("/api/matches")
def list_matches():
    with db.conn() as c:
        return db.rows(c.execute(
            "SELECT m.id, m.title, m.date, m.team_a, m.team_b, m.video_path, "
            "(SELECT COUNT(*) FROM tags t WHERE t.match_id=m.id) AS n_tags FROM matches m ORDER BY m.id DESC"))


@app.post("/api/matches")
def create_match(body: dict = Body(...)):
    data = _match_data(body)
    data.setdefault("title", "New match")
    with db.conn() as c:
        if not data.get("template_id"):
            data["template_id"] = c.execute("SELECT id FROM templates ORDER BY id LIMIT 1").fetchone()[0]
        data["created"] = time.time()
        cols = ",".join(data)
        mid = c.execute(f"INSERT INTO matches({cols}) VALUES ({','.join('?' * len(data))})",
                        tuple(data.values())).lastrowid
    return get_match(mid)


@app.get("/api/matches/{mid}")
def get_match(mid: int):
    with db.conn() as c:
        m = _match(c, mid)
        m["players"] = db.rows(c.execute("SELECT * FROM players WHERE match_id=? ORDER BY team, CAST(number AS INTEGER)", (mid,)))
        m["template"] = _template_for(c, m)
    m["video_exists"] = bool(m.get("video_path")) and Path(m["video_path"]).is_file()
    m["proxy_exists"] = bool(m.get("proxy_path")) and Path(m["proxy_path"]).is_file()
    return m


@app.patch("/api/matches/{mid}")
def update_match(mid: int, body: dict = Body(...)):
    data = _match_data(body)
    if "video_path" in data and data["video_path"] and not Path(data["video_path"]).is_file():
        raise HTTPException(400, "Video file not found at that path")
    with db.conn() as c:
        _match(c, mid)
        if data:
            c.execute(f"UPDATE matches SET {','.join(f'{k}=?' for k in data)} WHERE id=?", (*data.values(), mid))
    return get_match(mid)


@app.delete("/api/matches/{mid}")
def delete_match(mid: int):
    with db.conn() as c:
        for did, p in c.execute("SELECT id, png_path FROM drawings WHERE match_id=?", (mid,)).fetchall():
            _remove_drawing_files(did, p)
        pids = [r[0] for r in c.execute("SELECT id FROM playlists WHERE match_id=?", (mid,))]
        players = [r[0] for r in c.execute("SELECT id FROM players WHERE match_id=?", (mid,))]
        c.execute("DELETE FROM matches WHERE id=?", (mid,))
    for pid in pids:
        _remove_playlist_files(pid)
    for pid in players:
        _remove_player_files(pid)
    addons.match_deleted(mid)
    return {"ok": True}


def _player_id(c, mid, v):
    """A player id from a request body: None, or a player of match `mid`."""
    if v in (None, "", 0):
        return None
    try:
        v = int(v)
    except (TypeError, ValueError):
        raise HTTPException(400, "Bad player id")
    if not c.execute("SELECT 1 FROM players WHERE id=? AND match_id=?", (v, mid)).fetchone():
        raise HTTPException(400, "That player isn't in this match")
    return v


def _team(v):
    """A team from a request body: None, or 'A' / 'B'."""
    if v in (None, ""):
        return None
    if v not in ("A", "B"):
        raise HTTPException(400, "Team must be A or B")
    return v


def _owner(c, mid, body, row=None) -> tuple:
    """(player_id, team) for a drawing or playlist: a player's, a team's, or neither (shared / nobody's).
    Only the keys present in `body` change; setting one owner clears the other."""
    pid, team = (row or {}).get("player_id"), (row or {}).get("team")
    if "player_id" in body:
        pid = _player_id(c, mid, body["player_id"])
        if pid is not None:
            team = None
    if "team" in body:
        team = _team(body["team"])
        if team is not None:
            pid = None
    return pid, team


@app.put("/api/matches/{mid}/players")
def save_players(mid: int, body: dict = Body(...)):
    incoming = body.get("players", [])
    with db.conn() as c:
        _match(c, mid)
        keep = {p["id"] for p in incoming if p.get("id")}
        gone = [pid for (pid,) in c.execute("SELECT id FROM players WHERE match_id=?", (mid,)).fetchall() if pid not in keep]
        for pid in gone:
            c.execute("DELETE FROM players WHERE id=?", (pid,))
        for p in incoming:
            vals = (p.get("team", "A"), str(p.get("number") or ""), p.get("name") or "", p.get("position") or "")
            if p.get("id"):
                c.execute("UPDATE players SET team=?, number=?, name=?, position=? WHERE id=? AND match_id=?",
                          (*vals, p["id"], mid))
            else:
                c.execute("INSERT INTO players(match_id, team, number, name, position) VALUES (?,?,?,?,?)", (mid, *vals))
    for pid in gone:
        _remove_player_files(pid)
    return get_match(mid)["players"]


@app.post("/api/matches/{mid}/players")
def add_player(mid: int, body: dict = Body(...)):
    """One new player (e.g. from the Paste timestamps dialog); returns the match's players."""
    if body.get("team") not in ("A", "B") or not str(body.get("name") or "").strip():
        raise HTTPException(400, "A new player needs a team and a name")
    with db.conn() as c:
        _match(c, mid)
        c.execute("INSERT INTO players(match_id, team, number, name, position) VALUES (?,?,?,?,?)",
                  (mid, body["team"], str(body.get("number") or "").strip(), str(body["name"]).strip(),
                   str(body.get("position") or "").strip()))
    return get_match(mid)["players"]


@app.get("/video/{mid}")
def video(mid: int, original: int = 0):
    with db.conn() as c:
        m = _match(c, mid)
    path = m.get("video_path")
    if not original and m.get("proxy_path") and Path(m["proxy_path"]).is_file():
        path = m["proxy_path"]
    if not path or not Path(path).is_file():
        raise HTTPException(404, "Video not found")
    mt = mimetypes.guess_type(path)[0] or "video/mp4"
    if path.lower().endswith((".mkv", ".mts", ".ts")):
        mt = "video/mp4"  # let the browser sniff; Chromium plays H.264-in-MKV this way
    return FileResponse(path, media_type=mt)  # Starlette handles HTTP Range requests


@app.post("/api/matches/{mid}/proxy")
def make_proxy(mid: int):
    return export.public(export.start_proxy(mid))


@app.post("/api/matches/{mid}/proxy/clear")
def clear_proxy(mid: int):
    with db.conn() as c:
        m = _match(c, mid)
        if m.get("proxy_path"):
            Path(m["proxy_path"]).unlink(missing_ok=True)
        c.execute("UPDATE matches SET proxy_path=NULL WHERE id=?", (mid,))
    return {"ok": True}


# ---------------- tags ----------------
TAG_FIELDS = ("code", "team", "start", "end", "player_id", "x", "y", "x2", "y2", "note", "source", "live_half",
              "synced", "moment", "for_team")


@app.get("/api/matches/{mid}/tags")
def list_tags(mid: int):
    with db.conn() as c:
        return db.get_tags(c, mid)


def _insert_tag(c, mid, body):
    data = {k: body.get(k) for k in TAG_FIELDS if k in body}
    data.setdefault("source", "video")
    data.setdefault("synced", 1)
    data["created"] = time.time()
    tid = c.execute(f"INSERT INTO tags(match_id,{','.join(data)}) VALUES (?{',?' * len(data)})",
                    (mid, *data.values())).lastrowid
    db.set_labels(c, tid, body.get("labels") or [])
    return tid


@app.post("/api/matches/{mid}/tags")
def create_tag(mid: int, body: dict = Body(...)):
    if not body.get("code") or body.get("start") is None:
        raise HTTPException(400, "code and start are required")
    with db.conn() as c:
        _match(c, mid)
        tid = _insert_tag(c, mid, body)
        return db.get_tags(c, mid, [tid])[0]


@app.post("/api/matches/{mid}/tags/bulk")
def create_tags(mid: int, body: dict = Body(...)):
    """Many tags in one transaction (pasted timestamps); returns them in the order given."""
    items = body.get("tags") or []
    if any(not t.get("code") or t.get("start") is None for t in items):
        raise HTTPException(400, "code and start are required")
    with db.conn() as c:
        _match(c, mid)
        ids = [_insert_tag(c, mid, t) for t in items]
        by_id = {t["id"]: t for t in db.get_tags(c, mid, ids)} if ids else {}
        return [by_id[i] for i in ids]


@app.patch("/api/tags/{tid}")
def update_tag(tid: int, body: dict = Body(...)):
    data = {k: body[k] for k in TAG_FIELDS if k in body}
    with db.conn() as c:
        t = db.one(c.execute("SELECT match_id FROM tags WHERE id=?", (tid,)))
        if not t:
            raise HTTPException(404, "Tag not found")
        if data:
            c.execute(f"UPDATE tags SET {','.join(f'{k}=?' for k in data)} WHERE id=?", (*data.values(), tid))
        if "labels" in body:
            db.set_labels(c, tid, body["labels"] or [])
        return db.get_tags(c, t["match_id"], [tid])[0]


@app.delete("/api/tags/{tid}")
def delete_tag(tid: int):
    with db.conn() as c:
        c.execute("DELETE FROM tags WHERE id=?", (tid,))
    return {"ok": True}


@app.post("/api/matches/{mid}/tags/bulk-delete")
def bulk_delete(mid: int, body: dict = Body(...)):
    ids = [int(i) for i in body.get("ids", [])]
    with db.conn() as c:
        c.executemany("DELETE FROM tags WHERE id=? AND match_id=?", [(i, mid) for i in ids])
    return {"deleted": len(ids)}


@app.post("/api/matches/{mid}/sync-live")
def sync_live(mid: int, body: dict = Body(...)):
    """Convert live-clock tags (seconds since each half's kick-off) into video time."""
    h1 = float(body.get("half1_start") or 0)
    h2 = body.get("half2_start")
    with db.conn() as c:
        _match(c, mid)
        c.execute("UPDATE matches SET half1_start=?, half2_start=? WHERE id=?", (h1, h2, mid))
        n = 0
        for t in db.rows(c.execute("SELECT * FROM tags WHERE match_id=? AND source='live' AND synced=0", (mid,))):
            if t["live_half"] == 2 and h2 is None:
                continue
            base = float(h2) if t["live_half"] == 2 else h1
            c.execute("UPDATE tags SET start=?, end=?, synced=1 WHERE id=?",
                      (t["start"] + base, (t["end"] + base) if t["end"] is not None else None, t["id"]))
            n += 1
    return {"synced": n}


# ---------------- drawings ----------------
def _thumb(did) -> Path:
    return db.DRAWINGS / f"{did}_thumb.jpg"


def _drawing_out(c, did):
    d = db.one(c.execute("SELECT id, match_id, t, hold, shapes, reveal, end_t, player_id, team FROM drawings WHERE id=?", (did,)))
    if d:
        d["has_thumb"] = _thumb(did).exists()
    return d


def _save_drawing_files(c, did, body):
    """`png` = full-size transparent overlay for exports; `thumb` = small JPEG of frame + drawing for the list."""
    if body.get("png"):
        p = db.DRAWINGS / f"{did}.png"
        export.save_image(body["png"], p)
        c.execute("UPDATE drawings SET png_path=? WHERE id=?", (str(p), did))
    if body.get("thumb"):
        export.save_image(body["thumb"], _thumb(did), "image/jpeg")


LIVE_MAX = 60  # seconds a live shape may stay on the playing video after the freeze


def _end_t(t, v):
    """When the drawing's last live shape is gone (None = no live shapes)."""
    if v is None:
        return None
    v = float(v)
    if not (t < v <= t + LIVE_MAX + 1e-6):
        raise HTTPException(400, f"Live shapes stay between 0 and {LIVE_MAX} seconds after the freeze")
    return v


@app.get("/api/matches/{mid}/drawings")
def list_drawings(mid: int):
    with db.conn() as c:
        out = db.rows(c.execute("SELECT id, match_id, t, hold, shapes, reveal, end_t, player_id, team FROM drawings "
                                "WHERE match_id=? AND deleted_at IS NULL ORDER BY t", (mid,)))
    for d in out:
        d["has_thumb"] = _thumb(d["id"]).exists()
    return out


@app.post("/api/matches/{mid}/drawings")
def create_drawing(mid: int, body: dict = Body(...)):
    with db.conn() as c:
        _match(c, mid)
        t = float(body["t"])
        did = c.execute("INSERT INTO drawings(match_id, t, hold, shapes, reveal, end_t, player_id, team) "
                        "VALUES (?,?,?,?,?,?,?,?)",
                        (mid, t, float(body.get("hold") or 3), body.get("shapes") or "[]",
                         1 if body.get("reveal") else 0, _end_t(t, body.get("end_t")),
                         *_owner(c, mid, body))).lastrowid
        _save_drawing_files(c, did, body)
        return _drawing_out(c, did)


@app.get("/api/drawings/{did}/thumb.jpg")
def drawing_thumb(did: int):
    p = _thumb(did)
    if not p.exists():
        raise HTTPException(404, "No thumbnail")
    return FileResponse(p, media_type="image/jpeg")


@app.put("/api/drawings/{did}")
def update_drawing(did: int, body: dict = Body(...)):
    with db.conn() as c:
        d = db.one(c.execute("SELECT * FROM drawings WHERE id=?", (did,)))
        if not d:
            raise HTTPException(404, "Drawing not found")
        t = float(body.get("t", d["t"]))
        end_t = _end_t(t, body["end_t"]) if "end_t" in body else d["end_t"]
        c.execute("UPDATE drawings SET t=?, hold=?, shapes=?, reveal=?, end_t=? WHERE id=?",
                  (t, float(body.get("hold", d["hold"])), body.get("shapes", d["shapes"]),
                   (1 if body["reveal"] else 0) if "reveal" in body else d["reveal"], end_t, did))
        if "player_id" in body or "team" in body:
            c.execute("UPDATE drawings SET player_id=?, team=? WHERE id=?", (*_owner(c, d["match_id"], body, d), did))
        if "shapes" in body:  # old animation frames no longer match; the client uploads new ones if it animates
            export.remove_anims(did)
        _save_drawing_files(c, did, body)
        return _drawing_out(c, did)


@app.post("/api/drawings/{did}/frames")
async def save_drawing_frames(did: int, request: Request, fps: int, intro: int, loop: int, sizes: str,
                              kind: str = "freeze"):
    """Animated drawing for exports: the body is `intro` + `loop` PNGs back to back, split by `sizes`.
    kind "freeze" = the freeze-frame; "live" = the live shapes over the playing video after it."""
    if kind not in export.ANIM_KINDS:
        raise HTTPException(400, "Unknown animation kind")
    with db.conn() as c:
        if not c.execute("SELECT 1 FROM drawings WHERE id=?", (did,)).fetchone():
            raise HTTPException(404, "Drawing not found")
    data = await request.body()
    try:
        lens = [int(n) for n in sizes.split(",")]
    except ValueError:
        raise HTTPException(400, "Bad frame sizes")
    if not (1 <= fps <= 60 and intro >= 0 and loop >= 1 and len(lens) == intro + loop and sum(lens) == len(data)):
        raise HTTPException(400, "Frame data doesn't match its description")
    try:
        export.save_anim(did, data, lens, fps, intro, kind)
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"ok": True}


def _remove_drawing_files(did, png_path):
    """The overlay PNG, list thumbnail and animation frames a drawing leaves on disk."""
    if png_path:
        Path(png_path).unlink(missing_ok=True)
    _thumb(did).unlink(missing_ok=True)
    export.remove_anims(did)


@app.delete("/api/drawings/{did}")
def delete_drawing(did: int):
    with db.conn() as c:
        d = db.one(c.execute("SELECT png_path FROM drawings WHERE id=?", (did,)))
        _remove_drawing_files(did, d and d["png_path"])
        c.execute("DELETE FROM drawings WHERE id=?", (did,))
    return {"ok": True}


# Bulk deletes go to a per-match "Recently deleted" bin (deleted_at set) instead of being removed outright.
# Bin endpoints only touch ids that belong to the match, so a stray id from another match is ignored.
BIN_DAYS = 7  # binned drawings are removed for good after this long (checked at startup)


def _bin_ids(c, mid, body, binned):
    ids = body.get("ids")
    if not isinstance(ids, list) or not all(isinstance(i, int) and not isinstance(i, bool) for i in ids):
        raise HTTPException(400, "ids must be a list of drawing ids")
    _match(c, mid)
    if not ids:
        return []
    state = "IS NOT NULL" if binned else "IS NULL"
    return c.execute(f"SELECT id, png_path FROM drawings WHERE match_id=? AND deleted_at {state} "
                     f"AND id IN ({','.join('?' * len(ids))})", (mid, *ids)).fetchall()


def _purge(c, found):
    """Delete the rows now; returns a callback that removes their files — run it after the commit,
    so a failed delete never leaves rows without their files."""
    c.executemany("DELETE FROM drawings WHERE id=?", [(did,) for did, _ in found])
    return lambda: [_remove_drawing_files(did, p) for did, p in found]


@app.post("/api/matches/{mid}/drawings/delete")
def delete_drawings(mid: int, body: dict = Body(...)):
    """Move drawings to the bin, in one transaction."""
    with db.conn() as c:
        found = _bin_ids(c, mid, body, binned=False)
        now = time.time()   # one stamp per batch, so the bin lists a batch in video order
        c.executemany("UPDATE drawings SET deleted_at=? WHERE id=?", [(now, did) for did, _ in found])
    return {"deleted": [did for did, _ in found]}


@app.get("/api/matches/{mid}/drawings/bin")
def drawing_bin(mid: int):
    with db.conn() as c:
        _match(c, mid)
        out = db.rows(c.execute("SELECT id, match_id, t, hold, shapes, reveal, end_t, player_id, team, deleted_at FROM drawings "
                                "WHERE match_id=? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC, t", (mid,)))
    for d in out:
        d["has_thumb"] = _thumb(d["id"]).exists()
        d["purge_at"] = d["deleted_at"] + BIN_DAYS * 86400
    return out


@app.post("/api/matches/{mid}/drawings/restore")
def restore_drawings(mid: int, body: dict = Body(...)):
    """Take drawings out of the bin; returns them as the drawings list has them."""
    with db.conn() as c:
        found = _bin_ids(c, mid, body, binned=True)
        c.executemany("UPDATE drawings SET deleted_at=NULL WHERE id=?", [(did,) for did, _ in found])
        return [_drawing_out(c, did) for did, _ in found]


@app.post("/api/matches/{mid}/drawings/purge")
def purge_drawings(mid: int, body: dict = Body(...)):
    """Permanently delete binned drawings (only binned ones; live drawings are never touched here)."""
    with db.conn() as c:
        found = _bin_ids(c, mid, body, binned=True)
        remove_files = _purge(c, found)
    remove_files()
    return {"purged": [did for did, _ in found]}


def purge_drawing_bin():
    """At startup: drop drawings that have sat in the bin longer than BIN_DAYS."""
    with db.conn() as c:
        found = c.execute("SELECT id, png_path FROM drawings WHERE deleted_at < ?",
                          (time.time() - BIN_DAYS * 86400,)).fetchall()
        remove_files = _purge(c, found)
    remove_files()


# ---------------- playlists ----------------
VERDICTS = ("+", "-")
THEMES = ("ip", "oop", "at", "dt", "sp")   # in/out of possession, attacking/defensive transition, set piece
REVIEW_FIELDS = ("subtitle", "position", "minutes", "rating", "summary", "strengths", "improve")
CARD_FIELDS = ("label", "headline", "body", "dur")   # story card text and its seconds on screen
CARD_MIN_S, CARD_MAX_S = 2.0, 30.0


def _json(v) -> dict:
    try:
        return json.loads(v or "{}")
    except ValueError:
        return {}


def _shares(p) -> tuple[bool, bool]:
    """Does playlist row `p` use its player's review / player card (with photo)? A player's playlist does,
    unless it has its own (playlists set up before they belonged to a player keep theirs).
    A team's playlist shares its team's review the same way; the player card stays its own."""
    if p.get("team") and not p.get("player_id"):
        return not p.get("review"), False
    if not p.get("player_id"):
        return False, False
    return not p.get("review"), not p.get("player_card") and not _photo(p["id"])


def _set_team_review(c, p, value):
    c.execute("INSERT OR IGNORE INTO team_profiles(match_id, team) VALUES (?,?)", (p["match_id"], p["team"]))
    c.execute("UPDATE team_profiles SET review=? WHERE match_id=? AND team=?", (value, p["match_id"], p["team"]))


def _set_profile(c, player_id, col, value):
    c.execute("INSERT OR IGNORE INTO player_profiles(player_id) VALUES (?)", (player_id,))
    c.execute(f"UPDATE player_profiles SET {col}=? WHERE player_id=?", (value, player_id))


def _playlists(c, mid):
    pls = db.rows(c.execute("SELECT * FROM playlists WHERE match_id=? ORDER BY sort, id", (mid,)))
    profiles = {r["player_id"]: r for r in db.rows(c.execute(
        "SELECT f.* FROM player_profiles f JOIN players p ON p.id=f.player_id WHERE p.match_id=?", (mid,)))}
    teams = {r["team"]: r for r in db.rows(c.execute("SELECT * FROM team_profiles WHERE match_id=?", (mid,)))}
    for p in pls:
        p["review_shared"], p["card_shared"] = _shares(p)
        prof = (teams.get(p["team"]) if p.get("team") and not p.get("player_id") else profiles.get(p["player_id"])) or {}
        p["review"] = _json(prof.get("review") if p["review_shared"] else p.get("review"))
        p["player_card"] = _json(prof.get("player_card") if p["card_shared"] else p.get("player_card"))
        ph = _player_photo(p["player_id"]) if p["card_shared"] else _photo(p["id"])
        p["photo"] = int(ph.stat().st_mtime) if ph else 0   # 0 = none; else a version for cache busting
        clips = db.rows(c.execute(
            "SELECT pos, tag_id, note, verdict, theme, better FROM playlist_items WHERE playlist_id=?", (p["id"],)))
        cards = [{"pos": r["pos"], "card": {k: r[k] for k in CARD_FIELDS}} for r in db.rows(c.execute(
            "SELECT pos, label, headline, body, dur FROM playlist_cards WHERE playlist_id=?", (p["id"],)))]
        p["items"] = [{k: v for k, v in it.items() if k != "pos"} for it in sorted(clips + cards, key=lambda r: r["pos"])]
    return pls


@app.get("/api/matches/{mid}/playlists")
def list_playlists(mid: int):
    with db.conn() as c:
        return _playlists(c, mid)


def _card_dur(v) -> float:
    try:
        return max(CARD_MIN_S, min(CARD_MAX_S, float(v)))
    except (TypeError, ValueError):
        return 6.0


def _save_items(c, pid, items):
    """Clips and story cards ({"card": {...}}) share one order, kept in their `pos` columns."""
    c.execute("DELETE FROM playlist_items WHERE playlist_id=?", (pid,))
    c.execute("DELETE FROM playlist_cards WHERE playlist_id=?", (pid,))
    c.executemany(
        "INSERT INTO playlist_items(playlist_id, tag_id, pos, note, verdict, theme, better) VALUES (?,?,?,?,?,?,?)",
        [(pid, int(it["tag_id"]), i, it.get("note") or "",
          it.get("verdict") if it.get("verdict") in VERDICTS else "",
          it.get("theme") if it.get("theme") in THEMES else "", it.get("better") or "")
         for i, it in enumerate(items) if not isinstance(it.get("card"), dict)])
    c.executemany(
        "INSERT INTO playlist_cards(playlist_id, pos, label, headline, body, dur) VALUES (?,?,?,?,?,?)",
        [(pid, i, str(cd.get("label") or ""), str(cd.get("headline") or ""), str(cd.get("body") or ""),
          _card_dur(cd.get("dur")))
         for i, it in enumerate(items) if isinstance(cd := it.get("card"), dict)])


def _review_json(review) -> str:
    if not isinstance(review, dict):
        return ""
    r = {k: review.get(k) for k in REVIEW_FIELDS if review.get(k) not in (None, "")}
    if "rating" in r:
        try:
            r["rating"] = max(1, min(10, int(r["rating"])))
        except (TypeError, ValueError):
            del r["rating"]
    if "minutes" in r:   # minutes played
        try:
            r["minutes"] = max(1, min(150, int(r["minutes"])))
        except (TypeError, ValueError):
            del r["minutes"]
    return json.dumps({k: (v if k in ("rating", "minutes") else str(v)) for k, v in r.items()}) if r else ""


PC_MAX_STATS = 6
PC_MAX_BYTES = 200_000


def _player_card_json(pc) -> str:
    """Player card settings: the imported stats (`source`, trimmed by the browser), up to PC_MAX_STATS chosen
    stats [{key, label}] and `flip` (mirror the heatmap). Empty when nothing was imported."""
    if not isinstance(pc, dict) or not isinstance(pc.get("source"), dict):
        return ""
    src = pc["source"]
    if not isinstance(src.get("stats"), dict) or not isinstance(src.get("player"), dict):
        raise HTTPException(400, "Player card data is missing its player or stats")
    keys = set(src["stats"])
    chosen = [{"key": str(x["key"]), "label": str(x.get("label") or "")[:60]} for x in pc.get("stats") or []
              if isinstance(x, dict) and x.get("key") in keys][:PC_MAX_STATS]
    out = json.dumps({"source": src, "stats": chosen, "flip": bool(pc.get("flip"))}, ensure_ascii=False)
    if len(out) > PC_MAX_BYTES:
        raise HTTPException(400, "Player card data is too large")
    return out


PHOTO_TYPES = {b"\x89PNG\r\n\x1a\n": ".png", b"\xff\xd8\xff": ".jpg", b"RIFF": ".webp"}
PHOTO_MAX_BYTES = 15 * 1024 * 1024


def _photo(pid) -> Path | None:
    """The player photo uploaded for playlist `pid`, if any."""
    return next((f for f in db.PHOTOS.glob(f"{int(pid)}.*") if f.suffix in PHOTO_TYPES.values()), None)


def _player_photo(player_id) -> Path | None:
    """The photo all of a player's playlists share, if any."""
    return next((f for f in db.PHOTOS.glob(f"p{int(player_id)}.*") if f.suffix in PHOTO_TYPES.values()), None)


def _photo_slot(pid) -> tuple[str, Path | None]:
    """Where playlist `pid`'s photo lives (file stem, current file): its own, or its player's when it shares
    the player's card."""
    with db.conn() as c:
        p = db.one(c.execute("SELECT * FROM playlists WHERE id=?", (pid,)))
    if not p:
        raise HTTPException(404, "Playlist not found")
    if _shares(p)[1]:
        return f"p{p['player_id']}", _player_photo(p["player_id"])
    return str(int(pid)), _photo(pid)


def _unlink(path: Path, tries=5) -> bool:
    """Delete a file; on Windows a file still being served can be locked for a moment, so retry briefly."""
    for i in range(tries):
        try:
            path.unlink(missing_ok=True)
            return True
        except PermissionError:
            time.sleep(0.1 * (i + 1))
    return False


def _remove_playlist_files(pid):
    """Best effort: the playlist is already gone, so a locked file is left behind rather than failing."""
    if (ph := _photo(pid)):
        _unlink(ph)
    export.remove_card_frames(pid)


def _remove_player_files(player_id):
    if (ph := _player_photo(player_id)):
        _unlink(ph)


@app.post("/api/matches/{mid}/playlists")
def create_playlist(mid: int, body: dict = Body(...)):
    with db.conn() as c:
        _match(c, mid)
        sort = c.execute("SELECT COALESCE(MAX(sort), 0) + 1 FROM playlists WHERE match_id=?", (mid,)).fetchone()[0]
        pid = c.execute("INSERT INTO playlists(match_id, name, review, notes, sort, player_id, team) VALUES (?,?,?,?,?,?,?)",
                        (mid, body.get("name") or "Playlist", _review_json(body.get("review")),
                         str(body.get("notes") or ""), sort, *_owner(c, mid, body))).lastrowid
        _save_items(c, pid, body.get("items") or [])
        return next(p for p in _playlists(c, mid) if p["id"] == pid)


@app.put("/api/playlists/{pid}")
def update_playlist(pid: int, body: dict = Body(...)):
    with db.conn() as c:
        p = db.one(c.execute("SELECT * FROM playlists WHERE id=?", (pid,)))
        if not p:
            raise HTTPException(404, "Playlist not found")
        if "player_id" in body or "team" in body:
            c.execute("UPDATE playlists SET player_id=?, team=? WHERE id=?", (*_owner(c, p["match_id"], body, p), pid))
            p = db.one(c.execute("SELECT * FROM playlists WHERE id=?", (pid,)))
        # A player's playlist without its own review / card edits the one all the player's playlists share.
        review_shared, card_shared = _shares(p)
        if "name" in body:
            c.execute("UPDATE playlists SET name=? WHERE id=?", (body["name"], pid))
        if "review" in body:
            if review_shared and not p.get("player_id"):
                _set_team_review(c, p, _review_json(body["review"]))
            elif review_shared:
                _set_profile(c, p["player_id"], "review", _review_json(body["review"]))
            else:
                c.execute("UPDATE playlists SET review=? WHERE id=?", (_review_json(body["review"]), pid))
        if "notes" in body:
            c.execute("UPDATE playlists SET notes=? WHERE id=?", (str(body["notes"] or ""), pid))
        if "player_card" in body:
            if card_shared:
                _set_profile(c, p["player_id"], "player_card", _player_card_json(body["player_card"]))
            else:
                c.execute("UPDATE playlists SET player_card=? WHERE id=?", (_player_card_json(body["player_card"]), pid))
        if "items" in body:
            _save_items(c, pid, body["items"])
        return next(x for x in _playlists(c, p["match_id"]) if x["id"] == pid)


@app.put("/api/matches/{mid}/playlists/order")
def order_playlists(mid: int, body: dict = Body(...)):
    """body = {"ids": [playlist ids in the new order]}; ids of other matches are ignored."""
    with db.conn() as c:
        c.executemany("UPDATE playlists SET sort=? WHERE id=? AND match_id=?",
                      [(i + 1, int(pid), mid) for i, pid in enumerate(body.get("ids") or [])])
        return _playlists(c, mid)


@app.delete("/api/playlists/{pid}")
def delete_playlist(pid: int):
    with db.conn() as c:
        c.execute("DELETE FROM playlists WHERE id=?", (pid,))
    _remove_playlist_files(pid)
    return {"ok": True}


def _playlist_exists(pid):
    with db.conn() as c:
        if not c.execute("SELECT 1 FROM playlists WHERE id=?", (pid,)).fetchone():
            raise HTTPException(404, "Playlist not found")


@app.get("/api/playlists/{pid}/photo")
def get_photo(pid: int):
    _, ph = _photo_slot(pid)
    if not ph:
        raise HTTPException(404, "No photo")
    return FileResponse(ph, media_type=mimetypes.guess_type(ph.name)[0] or "application/octet-stream")


@app.put("/api/playlists/{pid}/photo")
async def put_photo(pid: int, request: Request):
    """Player photo for the closing player card: the raw PNG / JPEG / WebP file as the body."""
    stem, old = _photo_slot(pid)
    data = await request.body()
    ext = next((e for sig, e in PHOTO_TYPES.items() if data.startswith(sig)), None)
    if ext == ".webp" and data[8:12] != b"WEBP":
        ext = None
    if not ext:
        raise HTTPException(400, "Photo must be a PNG, JPEG or WebP image")
    if len(data) > PHOTO_MAX_BYTES:
        raise HTTPException(400, "Photo is larger than 15 MB")
    if old and not _unlink(old):
        raise HTTPException(409, "The old photo is still in use — try again in a moment")
    (db.PHOTOS / f"{stem}{ext}").write_bytes(data)
    return {"photo": int(time.time())}


@app.delete("/api/playlists/{pid}/photo")
def delete_photo(pid: int):
    if (ph := _photo_slot(pid)[1]) and not _unlink(ph):
        raise HTTPException(409, "The photo is in use — try again in a moment")
    return {"ok": True}


@app.post("/api/playlists/{pid}/card_frames")
async def save_card_frames(pid: int, request: Request, fps: int, sizes: str):
    """The player card's build-in for exports: JPEG frames back to back, split by `sizes`; the last one is held."""
    _playlist_exists(pid)
    data = await request.body()
    try:
        lens = [int(n) for n in sizes.split(",")]
    except ValueError:
        raise HTTPException(400, "Bad frame sizes")
    if not (1 <= fps <= 60 and 1 <= len(lens) <= 400 and sum(lens) == len(data)):
        raise HTTPException(400, "Frame data doesn't match its description")
    try:
        export.save_card_frames(pid, data, lens, fps)
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"ok": True}


# ---------------- templates ----------------
@app.get("/api/templates")
def list_templates():
    with db.conn() as c:
        return db.rows(c.execute(
            "SELECT t.id, t.name, (SELECT COUNT(*) FROM buttons b WHERE b.template_id=t.id) AS n_buttons, "
            "(SELECT COUNT(*) FROM matches m WHERE m.template_id=t.id) AS n_matches FROM templates t ORDER BY t.id"))


@app.get("/api/templates/{tid}")
def get_template(tid: int):
    with db.conn() as c:
        t = db.get_template(c, tid)
    if not t:
        raise HTTPException(404, "Template not found")
    return t


@app.post("/api/templates")
def create_template(body: dict = Body(...)):
    with db.conn() as c:
        tid = c.execute("INSERT INTO templates(name) VALUES (?)", (body.get("name") or "New template",)).lastrowid
        src = db.get_template(c, body["from_id"]) if body.get("from_id") else None
        if src:
            db.save_template_items(c, tid, src["buttons"], src["descriptors"])
        return db.get_template(c, tid)


@app.put("/api/templates/{tid}")
def save_template(tid: int, body: dict = Body(...)):
    buttons = body.get("buttons") or []
    keys = [b.get("hotkey") for b in buttons if b.get("hotkey")] + \
           [d.get("hotkey") for d in body.get("descriptors") or [] if d.get("hotkey")]
    dup = {k for k in keys if keys.count(k) > 1}
    if dup:
        raise HTTPException(400, f"Duplicate hotkeys: {', '.join(sorted(dup))}")
    codes = [b.get("code") for b in buttons]
    if len(codes) != len(set(codes)) or not all(codes):
        raise HTTPException(400, "Every button needs a unique, non-empty name")
    with db.conn() as c:
        if not db.one(c.execute("SELECT id FROM templates WHERE id=?", (tid,))):
            raise HTTPException(404, "Template not found")
        c.execute("UPDATE templates SET name=? WHERE id=?", (body.get("name") or "Template", tid))
        db.save_template_items(c, tid, buttons, body.get("descriptors") or [])
        return db.get_template(c, tid)


@app.delete("/api/templates/{tid}")
def delete_template(tid: int):
    with db.conn() as c:
        if c.execute("SELECT COUNT(*) FROM templates").fetchone()[0] <= 1:
            raise HTTPException(400, "Can't delete the last template")
        c.execute("DELETE FROM templates WHERE id=?", (tid,))
    return {"ok": True}


# ---------------- stats / report / exchange ----------------
def _bundle(mid):
    with db.conn() as c:
        m = _match(c, mid)
        return m, db.get_tags(c, mid), db.rows(c.execute("SELECT * FROM players WHERE match_id=?", (mid,))), _template_for(c, m)


@app.get("/api/matches/{mid}/stats")
def match_stats(mid: int, half: int = 0):
    m, tags, players, tpl = _bundle(mid)
    return stats.compute(m, tags, players, tpl, half or None)


@app.get("/report/{mid}", response_class=HTMLResponse)
def match_report(mid: int, half: int = 0):
    m, tags, players, tpl = _bundle(mid)
    return report.render(m, tags, players, stats.compute(m, tags, players, tpl, half or None))


def _download(content: str, filename: str, media: str):
    return Response(content, media_type=media,
                    headers={"Content-Disposition": f'attachment; filename="{filename}"'})


def _fname(m, ext):
    import re
    return (re.sub(r"[^\w\- ]+", "", m["title"]).strip() or "match") + ext


@app.get("/api/matches/{mid}/export.xml")
def export_xml(mid: int):
    m, tags, players, tpl = _bundle(mid)
    return _download(sportscode_xml.export_xml(m, tags, players, tpl), _fname(m, ".xml"), "application/xml")


@app.post("/api/matches/{mid}/import-xml")
def import_xml(mid: int, body: dict = Body(...)):
    m, _, players, tpl = _bundle(mid)
    parsed = sportscode_xml.parse_xml(body.get("xml") or "", m, players, (tpl or {}).get("descriptors", []))
    with db.conn() as c:
        for t in parsed:
            _insert_tag(c, mid, t)
    return {"imported": len(parsed)}


@app.get("/api/matches/{mid}/export.csv")
def export_csv(mid: int):
    m, tags, players, _ = _bundle(mid)
    pl = {p["id"]: p for p in players}
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["id", "clock", "half", "start", "end", "duration", "code", "team", "team_name", "player_number",
                "player_name", "labels", "x", "y", "x2", "y2", "note", "source"])
    for t in tags:
        p = pl.get(t["player_id"]) or {}
        w.writerow([t["id"], db.fmt_clock(stats.tag_clock(t, m)), db.tag_half(t, m), round(t["start"], 2),
                    round(t["end"], 2) if t["end"] is not None else "",
                    round(t["end"] - t["start"], 2) if t["end"] is not None else "",
                    t["code"], t["team"] or "", {"A": m["team_a"], "B": m["team_b"]}.get(t["team"] or "", ""),
                    p.get("number", ""), p.get("name", ""), "; ".join(f"{l['grp']}:{l['label']}" for l in t["labels"]),
                    *(round(t[k], 2) if t[k] is not None else "" for k in ("x", "y", "x2", "y2")),
                    t["note"] or "", t["source"]])
    return _download("﻿" + buf.getvalue(), _fname(m, ".csv"), "text/csv")  # BOM so Excel reads UTF-8


# ---------------- jobs ----------------
def _cards(cards, pid=None) -> list[dict]:
    """Title cards rendered by the browser, 2–30 s on screen: at most one intro and one outro, plus story cards
    that each play before the clip of tag `before` (None = after the last clip). The player card ("player") has
    no PNG: its frames were uploaded for playlist `pid` beforehand."""
    out, story = {}, []
    for cd in cards or []:
        if isinstance(cd, dict) and cd.get("pos") == "player":
            if pid is None or not export.card_frames(pid):
                raise HTTPException(400, "The player card's frames are missing — try the export again")
            try:
                dur = max(CARD_MIN_S, min(CARD_MAX_S, float(cd.get("dur") or 15)))
            except (TypeError, ValueError):
                dur = 15.0
            out["player"] = {"pos": "player", "pid": int(pid), "dur": dur}
            continue
        if not (isinstance(cd, dict) and str(cd.get("png", "")).startswith("data:image/png")):
            continue
        try:
            dur = max(CARD_MIN_S, min(CARD_MAX_S, float(cd.get("dur") or 5)))
        except (TypeError, ValueError):
            dur = 5.0
        if cd.get("pos") in ("intro", "outro"):
            out[cd["pos"]] = {"pos": cd["pos"], "png": cd["png"], "dur": dur}
        elif cd.get("pos") == "story" and len(story) < 100:
            before = cd.get("before")
            story.append({"pos": "story", "png": cd["png"], "dur": dur,
                          "before": int(before) if isinstance(before, (int, float)) else None})
    return [*out.values(), *story]


def _targets(body) -> list[dict]:
    """Export targets: each a preset with its overrides. An old single-target body (just `resolution`) still works."""
    keep = ("preset", "resolution", "fps", "codec", "level", "video_kbps", "estimate")
    ts = [{k: t.get(k) for k in keep} for t in body.get("targets") or [] if isinstance(t, dict)]
    ts = ts or [{"preset": "whatsapp", "resolution": body.get("resolution")}]
    for t in ts:
        t["fast"] = bool(body.get("fast"))
    return ts[:8]


def _source(body) -> tuple[str, dict, bool]:
    """The video a dialog is estimating: the match video (with captions and logo to draw) or an export file."""
    if body.get("export_name"):
        try:
            path = str(export.export_file(str(body["export_name"])))
        except PermissionError as e:
            raise HTTPException(403, str(e))
        except FileNotFoundError:
            raise HTTPException(404, "File not found")
        return path, export.probe(path), False
    with db.conn() as c:
        m = _match(c, int(body.get("match_id") or 0))
    if not m.get("video_path") or not Path(m["video_path"]).is_file():
        raise HTTPException(404, "Match video not found")
    return m["video_path"], export.probe(m["video_path"]), True


@app.post("/api/export/plan")
def export_plan(body: dict = Body(...)):
    """The concrete settings (size, frame rate, codec, bitrates) of each target, for the dialog's size estimates."""
    if not export.ffmpeg_ok():
        raise HTTPException(400, "ffmpeg/ffprobe not found on PATH")
    _, info, _ = _source(body)
    return {"source": {k: info[k] for k in ("width", "height", "fps", "duration", "vcodec")},
            "plans": [export.resolve(info, t) for t in _targets(body)]}


@app.post("/api/export/speedtest")
def export_speedtest(body: dict = Body(...)):
    """Measure how fast one target renders on this machine (a few seconds; cached, approx while rendering)."""
    if not export.ffmpeg_ok():
        raise HTTPException(400, "ffmpeg/ffprobe not found on PATH")
    src, info, filters = _source(body)
    at = float(body.get("at") or info["duration"] / 2)
    try:
        return export.speed_test(src, info, at, export.resolve(info, _targets(body)[0]), filters)
    except RuntimeError as e:
        raise HTTPException(500, str(e))


@app.post("/api/export")
def start_export(body: dict = Body(...)):
    if not export.ffmpeg_ok():
        raise HTTPException(400, "ffmpeg/ffprobe not found on PATH")
    ids = [int(i) for i in body.get("tag_ids", [])]
    if not ids:
        raise HTTPException(400, "No clips selected")
    opts = {"captions": body.get("captions", True), "show_notes": body.get("show_notes", True),
            "drawings": body.get("drawings", True), "logo": body.get("logo", True),
            "look": "custom" if body.get("look") == "custom" else "mfl",
            "music": str(body.get("music") or ""), "music_under": str(body.get("music_under") or ""),
            "notes": {int(k): str(v) for k, v in (body.get("notes") or {}).items()},
            "better": {int(k): str(v) for k, v in (body.get("better") or {}).items()},
            "verdicts": {int(k): v for k, v in (body.get("verdicts") or {}).items() if v in VERDICTS},
            "playlist_id": int(body["playlist_id"]) if body.get("playlist_id") else None,
            "cards": _cards(body.get("cards"), int(body["playlist_id"]) if body.get("playlist_id") else None)}
    jobs = [export.start_export(int(body["match_id"]), ids, body.get("name") or "Highlights", opts, t)
            for t in _targets(body)]
    return [export.public(j) for j in jobs]


def _export_file(name) -> Path:
    try:
        return export.export_file(str(name or ""))
    except PermissionError as e:
        raise HTTPException(403, str(e))
    except FileNotFoundError:
        raise HTTPException(404, "File not found")


@app.get("/api/exports")
def exports():
    if not export.ffmpeg_ok():
        raise HTTPException(400, "ffmpeg/ffprobe not found on PATH")
    return export.list_exports()


@app.post("/api/exports/convert")
def convert_export(body: dict = Body(...)):
    """Re-encode a file from the exports folder (by bare name only) for one or more destinations."""
    if not export.ffmpeg_ok():
        raise HTTPException(400, "ffmpeg/ffprobe not found on PATH")
    p = _export_file(body.get("name"))
    return [export.public(export.start_convert(p, t)) for t in _targets(body)]


@app.post("/api/exports/copy")
def copy_export(body: dict = Body(...)):
    try:
        export.copy_to_clipboard(_export_file(body.get("name")))
    except RuntimeError as e:
        raise HTTPException(500, str(e))
    return {"ok": True}


@app.post("/api/exports/delete")
def delete_export(body: dict = Body(...)):
    """Send an export to the Recycle Bin."""
    try:
        export.recycle(_export_file(body.get("name")))
    except RuntimeError as e:
        raise HTTPException(500, str(e))
    return {"ok": True}


@app.get("/api/exports/chapters")
def export_chapters(name: str):
    return {"text": export.chapters_for(_export_file(name))}


# ---------------- heatmap animation (/heatmap page) ----------------
@app.post("/api/heatmap/renders")
def heatmap_render(body: dict = Body(...)):
    """Start a clip: the page then uploads its frames and asks for the encode."""
    return {**heatmap.new_render(body), "folder": str(heatmap.out_dir())}


@app.post("/api/heatmap/renders/{rid}/frames")
async def heatmap_frames(rid: str, request: Request, sizes: str, start: int = 0, set: str = "a"):
    """A chunk of transparent PNG frames back to back, split by `sizes`, numbered from `start`."""
    data = await request.body()
    try:
        lens = [int(n) for n in sizes.split(",")]
    except ValueError:
        raise HTTPException(400, "Bad frame sizes")
    try:
        heatmap.save_frames(rid, set, start, data, lens)
    except KeyError as e:
        raise HTTPException(404, str(e.args[0]))
    return {"ok": True}


@app.post("/api/heatmap/renders/{rid}/encode")
def heatmap_encode(rid: str):
    try:
        return heatmap.start_encode(rid)
    except KeyError as e:
        raise HTTPException(404, str(e.args[0]))


@app.post("/api/heatmap/reveal")
def heatmap_reveal(body: dict = Body(default={})):
    """Open exports/heatmaps (or select a file in it)."""
    folder = heatmap.out_dir()
    folder.mkdir(parents=True, exist_ok=True)
    name = Path(str(body.get("name") or "")).name
    target = folder / name if name and (folder / name).is_file() else folder
    export.open_in_explorer(target)
    return {"ok": True}


@app.get("/api/heatmap/presets")
def heatmap_presets():
    return heatmap.list_presets()


@app.put("/api/heatmap/presets/{name}")
def heatmap_save_preset(name: str, body: dict = Body(...)):
    return heatmap.save_preset(name, body)


@app.delete("/api/heatmap/presets/{name}")
def heatmap_delete_preset(name: str):
    return heatmap.delete_preset(name)


@app.post("/api/jobs/{jid}/priority")
def job_priority(jid: str, body: dict = Body(...)):
    if jid not in export.JOBS:
        raise HTTPException(404, "Job not found")
    export.set_priority(jid, bool(body.get("fast")))
    return export.public(export.JOBS[jid])


@app.get("/api/jobs")
def jobs():
    return [export.public(j) for j in sorted(export.JOBS.values(), key=lambda j: -j["started"])][:20]


@app.get("/api/jobs/{jid}")
def job(jid: str):
    j = export.JOBS.get(jid)
    if not j:
        raise HTTPException(404, "Job not found")
    return export.public(j)


@app.post("/api/jobs/{jid}/cancel")
def cancel_job(jid: str):
    export.cancel(jid)
    return {"ok": True}
