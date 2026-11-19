"""Heatmap clip encoding, against a throw-away data folder (VAT_DATA_DIR), never the real data/.

    .venv\\Scripts\\python -m unittest tests.test_heatmap -v

Needs ffmpeg/ffprobe on PATH (the app needs them anyway).
"""
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import zipfile
import zlib
from pathlib import Path

_TMP = tempfile.mkdtemp(prefix="vat-heatmap-test-")
os.environ["VAT_DATA_DIR"] = _TMP
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import db, export, heatmap  # noqa: E402  (after VAT_DATA_DIR is set)

W, H = 64, 36


def png(w, h, k):
    """A tiny RGBA PNG: transparent with an orange square that moves with frame k."""
    rows = []
    for y in range(h):
        row = bytearray([0])
        for x in range(w):
            on = k * 4 <= x < k * 4 + 12 and 10 <= y < 22
            row += bytes((247, 127, 0, 235) if on else (0, 0, 0, 0))
        rows.append(bytes(row))
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return (export.PNG_SIG + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"".join(rows))) + chunk(b"IEND", b""))


def probe(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_streams", "-of", "json", str(path)],
                         capture_output=True, text=True, check=True).stdout
    return json.loads(out)["streams"][0]


def wait(job, timeout=120):
    t0 = time.time()
    while job["status"] in ("queued", "running"):
        if time.time() - t0 > timeout:
            raise TimeoutError(job)
        time.sleep(0.1)
    return job


class HeatmapEncode(unittest.TestCase):
    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(_TMP, ignore_errors=True)

    def test_data_dir_is_the_temp_one(self):
        self.assertEqual(db.DATA.resolve(), Path(_TMP).resolve())

    def upload(self, variants, frames=3, fps=30):
        r = heatmap.new_render({"w": W, "h": H, "fps": fps, "frames": frames, "variants": variants,
                                "name": 'Test: "Player" · A 1–0 B', "aspect": "16x9", "bg": "#0d0221"})
        for s in r["sets"]:
            pngs = [png(W, H, k) for k in range(frames)]
            heatmap.save_frames(r["rid"], s, 0, b"".join(pngs), [len(p) for p in pngs])
        return r

    def test_all_variants(self):
        r = self.upload(["full", "green", "alpha", "png"])
        self.assertEqual(r["sets"], ["a", "b"])
        job = wait(export.JOBS[heatmap.start_encode(r["rid"])["id"]])
        self.assertEqual(job["status"], "done", job.get("error"))
        files = job["files"]
        self.assertEqual(len(files), 7)   # full + (green, alpha, png) × (lines, no lines)
        folder = heatmap.out_dir()
        for name in files:
            self.assertTrue((folder / name).is_file(), name)
            self.assertNotIn('"', name)
            self.assertNotIn(":", name)
        mp4s = [f for f in files if f.endswith(".mp4")]
        self.assertEqual(len(mp4s), 3)
        for f in mp4s:
            s = probe(folder / f)
            self.assertEqual(s["codec_name"], "h264")
            self.assertEqual(s["pix_fmt"], "yuv420p")
            self.assertEqual(s["r_frame_rate"], "30/1")
            self.assertEqual(int(s["nb_frames"]), 3)
            for k in ("color_space", "color_transfer", "color_primaries"):
                self.assertEqual(s.get(k), "bt709", k)
        movs = [f for f in files if f.endswith(".mov")]
        self.assertEqual(len(movs), 2)
        for f in movs:
            s = probe(folder / f)
            self.assertEqual(s["codec_name"], "prores")
            self.assertTrue(s["pix_fmt"].startswith("yuva444"), s["pix_fmt"])
        zips = [f for f in files if f.endswith(".zip")]
        self.assertEqual(len(zips), 2)
        with zipfile.ZipFile(folder / zips[0]) as z:
            names = z.namelist()
            self.assertEqual(len(names), 3)
            self.assertTrue(names[0].endswith("frame_0000.png"))
        # scratch frames are cleaned up
        self.assertFalse((db.DATA / "heatmap_renders" / r["rid"]).exists())

    def test_full_only_needs_one_set_and_never_overwrites(self):
        r1 = self.upload(["full"], frames=2)
        self.assertEqual(r1["sets"], ["a"])
        j1 = wait(export.JOBS[heatmap.start_encode(r1["rid"])["id"]])
        r2 = self.upload(["full"], frames=2)
        j2 = wait(export.JOBS[heatmap.start_encode(r2["rid"])["id"]])
        self.assertEqual(j2["status"], "done", j2.get("error"))
        self.assertNotEqual(j1["files"][0], j2["files"][0])

    def test_rejects_bad_uploads(self):
        r = heatmap.new_render({"w": W, "h": H, "fps": 30, "frames": 2, "variants": ["full"]})
        p = png(W, H, 0)
        with self.assertRaises(ValueError):   # sizes don't add up
            heatmap.save_frames(r["rid"], "a", 0, p, [len(p) + 1])
        with self.assertRaises(ValueError):   # not a PNG
            heatmap.save_frames(r["rid"], "a", 0, b"x" * 20, [20])
        with self.assertRaises(ValueError):   # past the last frame
            heatmap.save_frames(r["rid"], "a", 1, p + p, [len(p), len(p)])
        with self.assertRaises(ValueError):   # set b wasn't asked for
            heatmap.save_frames(r["rid"], "b", 0, p, [len(p)])
        with self.assertRaises(ValueError):   # frames missing
            heatmap.start_encode(r["rid"])
        with self.assertRaises(KeyError):
            heatmap.save_frames("nope", "a", 0, p, [len(p)])

    def test_rejects_bad_meta(self):
        for meta in ({"w": 63, "h": 36, "fps": 30, "frames": 2, "variants": ["full"]},
                     {"w": 64, "h": 36, "fps": 30, "frames": 99999, "variants": ["full"]},
                     {"w": 64, "h": 36, "fps": 30, "frames": 2, "variants": []},
                     {"w": 64, "h": 36, "fps": 30, "frames": 2, "variants": ["full"], "bg": "red"}):
            with self.assertRaises(ValueError):
                heatmap.new_render(meta)

    def test_presets(self):
        heatmap.save_preset("Reels dark", {"sigma": 4, "aspects": ["9x16"]})
        self.assertEqual(heatmap.list_presets()["Reels dark"]["sigma"], 4)
        heatmap.delete_preset("Reels dark")
        self.assertNotIn("Reels dark", heatmap.list_presets())
        with self.assertRaises(ValueError):
            heatmap.save_preset("", {})


if __name__ == "__main__":
    unittest.main()
