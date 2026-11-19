"""Team review: team moments, team-owned drawings and playlists, the shared team review and phase headings.
Runs against a throw-away data folder (VAT_DATA_DIR), never the real data/.

    .venv\\Scripts\\python -m unittest tests.test_team -v
"""
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

_TMP = tempfile.mkdtemp(prefix="vat-team-test-")
os.environ["VAT_DATA_DIR"] = _TMP
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from fastapi import HTTPException  # noqa: E402
from app import db, export, main  # noqa: E402  (after VAT_DATA_DIR is set)


def cols(table):
    with db.conn() as c:
        return {r[1] for r in c.execute(f"PRAGMA table_info({table})")}


class TeamTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init()
        m = main.create_match({"title": "Home Vs Away", "team_a": "Home", "team_b": "Away"})
        cls.mid = m["id"]
        players = main.save_players(cls.mid, {"players": [
            {"team": "A", "number": "7", "name": "Winger"}, {"team": "B", "number": "9", "name": "Striker"}]})
        cls.p7 = next(p["id"] for p in players if p["number"] == "7")
        cls.p9 = next(p["id"] for p in players if p["number"] == "9")

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(_TMP, ignore_errors=True)

    # ---------- schema ----------
    def test_migration_adds_team_columns(self):
        """An older database (no team columns, no team_profiles) gets them on start, keeping its rows."""
        with db.conn() as c:
            c.execute("INSERT INTO tags(match_id, code, team, start, end) VALUES (?,?,?,?,?)", (self.mid, "Old", "A", 1, 2))
        con = sqlite3.connect(db.DB_PATH)
        con.execute("PRAGMA foreign_keys = OFF")
        for table, col in (("tags", "for_team"), ("drawings", "team"), ("playlists", "team")):
            con.execute(f"ALTER TABLE {table} DROP COLUMN {col}")
        con.execute("DROP TABLE team_profiles")
        con.commit()
        con.close()
        self.assertNotIn("for_team", cols("tags"))
        db.init()
        self.assertIn("for_team", cols("tags"))
        self.assertIn("team", cols("drawings"))
        self.assertIn("team", cols("playlists"))
        self.assertIn("review", cols("team_profiles"))
        with db.conn() as c:
            row = db.one(c.execute("SELECT for_team FROM tags WHERE code='Old'"))
        self.assertEqual(row["for_team"], 0, "old tags are not team moments")

    # ---------- tags ----------
    def test_team_moment_keeps_its_flag(self):
        [t] = main.create_tags(self.mid, {"tags": [
            {"code": "Key moment", "team": "A", "player_id": None, "for_team": 1, "moment": 30, "start": 25, "end": 35,
             "note": "Build-up through the 6"}]})
        self.assertEqual(t["for_team"], 1)
        self.assertIsNone(t["player_id"])
        self.assertEqual(export.tag_owner(t), ("t", "A"))

    # ---------- drawings ----------
    def test_drawing_owner_is_player_team_or_shared(self):
        d = main.create_drawing(self.mid, {"t": 10, "shapes": "[]", "team": "A"})
        self.assertEqual((d["player_id"], d["team"]), (None, "A"))
        d = main.update_drawing(d["id"], {"player_id": self.p7})
        self.assertEqual((d["player_id"], d["team"]), (self.p7, None), "a player owner clears the team")
        d = main.update_drawing(d["id"], {"team": "B"})
        self.assertEqual((d["player_id"], d["team"]), (None, "B"), "a team owner clears the player")
        d = main.update_drawing(d["id"], {"player_id": None, "team": None})
        self.assertEqual((d["player_id"], d["team"]), (None, None))
        with self.assertRaises(HTTPException):
            main.create_drawing(self.mid, {"t": 11, "shapes": "[]", "team": "C"})

    def test_export_filter(self):
        """Which drawings a clip shows in exports: shared ones always, a player's on their clips, a team's on its
        team moments only (not on its players' clips, nor on ordinary tags of that team)."""
        shared = {"player_id": None, "team": None}
        mine = {"player_id": self.p7, "team": None}
        team_a = {"player_id": None, "team": "A"}
        team_b = {"player_id": None, "team": "B"}
        player_clip = {"player_id": self.p7, "team": "A", "for_team": 0}
        team_clip = {"player_id": None, "team": "A", "for_team": 1}
        plain_clip = {"player_id": None, "team": "A", "for_team": 0}   # e.g. an ordinary Possession tag
        shows = lambda d, t: export.drawing_owner(d) in (None, export.tag_owner(t))   # noqa: E731  (as in _export)
        self.assertEqual([shows(d, player_clip) for d in (shared, mine, team_a, team_b)], [True, True, False, False])
        self.assertEqual([shows(d, team_clip) for d in (shared, mine, team_a, team_b)], [True, False, True, False])
        self.assertEqual([shows(d, plain_clip) for d in (shared, mine, team_a, team_b)], [True, False, False, False])

    # ---------- playlists ----------
    def test_team_playlists_share_the_team_review(self):
        tags = main.create_tags(self.mid, {"tags": [
            {"code": "Key moment", "team": "B", "for_team": 1, "moment": m, "start": m - 5, "end": m + 5} for m in (60, 90)]})
        a = main.create_playlist(self.mid, {"name": "Away, Team review", "team": "B",
                                            "items": [{"tag_id": tags[0]["id"], "theme": "oop"},
                                                      {"tag_id": tags[1]["id"], "theme": "sp"},
                                                      {"tag_id": tags[1]["id"], "theme": "nonsense"}]})
        self.assertEqual((a["team"], a["player_id"]), ("B", None))
        self.assertEqual([it["theme"] for it in a["items"]], ["oop", "sp", ""])
        self.assertTrue(a["review_shared"])
        self.assertFalse(a["card_shared"])
        b = main.create_playlist(self.mid, {"name": "Away set pieces", "team": "B"})
        main.update_playlist(a["id"], {"review": {"summary": "Compact mid-block"}})
        b = next(p for p in main.list_playlists(self.mid) if p["id"] == b["id"])
        self.assertEqual(b["review"].get("summary"), "Compact mid-block", "the review is the team's, shared")
        # Handing a playlist to a player makes it the player's (and no longer the team's).
        b = main.update_playlist(b["id"], {"player_id": self.p9})
        self.assertEqual((b["player_id"], b["team"]), (self.p9, None))
        self.assertNotEqual(b["review"].get("summary"), "Compact mid-block")
        # A player's playlist still shares the player's review, as before.
        c = main.create_playlist(self.mid, {"name": "Striker moments", "player_id": self.p9})
        main.update_playlist(c["id"], {"review": {"summary": "Sharp in the box"}})
        b = next(p for p in main.list_playlists(self.mid) if p["id"] == b["id"])
        self.assertEqual(b["review"].get("summary"), "Sharp in the box")

    def test_deleting_the_match_removes_team_profiles(self):
        m = main.create_match({"title": "Throwaway"})
        p = main.create_playlist(m["id"], {"name": "T", "team": "A"})
        main.update_playlist(p["id"], {"review": {"summary": "x"}})
        main.delete_match(m["id"])
        with db.conn() as c:
            self.assertIsNone(c.execute("SELECT 1 FROM team_profiles WHERE match_id=?", (m["id"],)).fetchone())


@unittest.skipUnless(shutil.which("node"), "needs node to run the browser's note parser")
class PhaseHeadingTests(unittest.TestCase):
    """parseNotes() from static/js/moments.js, run in node: phase headings set the phase of the lines below."""

    def parse(self, text):
        src = (ROOT / "static/js/moments.js").read_text("utf-8")
        start, end = src.index("// ---------- parsing ----------"), src.index("// ---------- paste dialog ----------")
        state = (ROOT / "static/js/state.js").read_text("utf-8")
        themes = state[state.index("export const THEMES"):]
        themes = themes[:themes.index("]];") + 3].replace("export ", "")
        js = f"{themes}\n{src[start:end]}\nconsole.log(JSON.stringify(parseNotes({json.dumps(text)})));"
        out = subprocess.run(["node", "--input-type=module", "-e", js], capture_output=True, text=True, check=True)
        return json.loads(out.stdout)

    def test_headings(self):
        r = self.parse("Persebaya team review\n1st Half\nIn possession\nBuild-up through the 6 (12:40)\nWide overload (30:10)\n"
                       "Out of possession:\n• Back line too high (33:10)\n## Attacking transition\nCounter after regain (8:00)\n"
                       "Defensive transition\nSlow to counter-press (50:00)\nSet pieces\nCorner routine (1:02:30)\n"
                       "IP\nSwitch of play (70:00)")
        self.assertEqual(r["title"], "Persebaya team review")
        self.assertEqual(r["phases"], 6)
        self.assertEqual([m["phase"] for m in r["moments"]], ["ip", "ip", "oop", "at", "dt", "sp", "ip"])
        # A new phase may go back in time without being flagged; within one phase it still is.
        self.assertFalse(any("before" in m for m in r["moments"]))
        r = self.parse("In possession\nA (20:00)\nB (10:00)")
        self.assertIn("before", r["moments"][1])

    def test_player_notes_unchanged(self):
        r = self.parse("Luke Vickery Moments\n1st Half\n0 – 5\nLV pressed very well (17:38)\nLV helping defense (1:00:21)")
        self.assertEqual(r["title"], "Luke Vickery Moments")
        self.assertEqual(r["phases"], 0)
        self.assertEqual([m["phase"] for m in r["moments"]], [None, None])
        self.assertEqual(r["moments"][1]["t"], 3621)

    def test_lines_that_only_start_like_a_phase(self):
        """'Attacking' alone, or a line that mentions a phase mid-sentence, is not a heading."""
        r = self.parse("Attacking play\nGood (1:00)\nThey were out of possession a lot\nX (2:00)")
        self.assertEqual(r["phases"], 0)
        self.assertEqual(r["title"], "Attacking play")


if __name__ == "__main__":
    unittest.main()
