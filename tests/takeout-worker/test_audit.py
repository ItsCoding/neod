import os
import random
import sqlite3
import tempfile
import threading
import time
import unicodedata
import unittest
import zoneinfo
from pathlib import Path
from unittest import mock

import audit
import best
import errors
import index
import names

FUZZ = int(os.environ.get("TAKEOUT_FUZZ", "400"))
NOW = 1_800_000_000


class Spy:
    """A connection that counts what is fetched: nothing that grows with the library may come back as one list."""

    def __init__(self, conn):
        self.conn = conn
        self.biggest = 0

    def execute(self, sql, args=()):
        return Cursor(self.conn.execute(sql, args), self)

    def executemany(self, sql, rows):
        return self.conn.executemany(sql, rows)

    def seen(self, count):
        self.biggest = max(self.biggest, count)

    @property
    def in_transaction(self):
        return self.conn.in_transaction


class Cursor:
    def __init__(self, cursor, spy):
        self.cursor = cursor
        self.spy = spy

    def fetchone(self):
        return self.cursor.fetchone()

    def fetchmany(self, size=None):
        rows = self.cursor.fetchmany(size) if size is not None else self.cursor.fetchmany()
        self.spy.seen(len(rows))
        return rows

    def fetchall(self):
        rows = self.cursor.fetchall()
        self.spy.seen(len(rows))
        return rows

    def __iter__(self):
        raise AssertionError("a cursor is walked with fetchmany")


class Case(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.conn = index.open(Path(self._tmp.name) / "index.sqlite")
        self.conn.execute("INSERT INTO part(id, name, size, mtime_ns, head_sha256, type, status) VALUES(1,'p',1,1,'h','zip','imported')")
        self.occurrence = 0
        self.stem = 0

    def tearDown(self):
        self.conn.close()
        self._tmp.cleanup()

    def google(self, sha, name, size=100, kind="photo", width=None, height=None, duration_ms=None, date=None, title=None, taken=None, created=None):
        self.conn.execute(
            "INSERT INTO file(sha256, sha1, size, path, path_key, kind, width, height, duration_ms, embedded_date) VALUES(?,?,?,?,?,?,?,?,?,?)",
            (sha, sha, size, f"Library/{sha}", f"library/{sha}", kind, width, height, duration_ms, date),
        )
        self.occurrence += 1
        self.conn.execute(
            "INSERT INTO occurrence(id, file_sha256, part_id, entry_name, folder, name) VALUES(?,?,1,'x','',?)", (self.occurrence, sha, name)
        )
        if title is not None:
            self.conn.execute(
                "INSERT INTO sidecar(id, path, folder, base, title, taken, created, raw_status) VALUES(?,?,?,?,?,?,?,'ok')",
                (self.occurrence, f"{sha}.json", "", sha, title, taken, created),
            )
            self.conn.execute("INSERT INTO pairing(sidecar_id, occurrence_id, file_sha256, rule, ambiguous) VALUES(?,?,?,1,0)", (self.occurrence, self.occurrence, sha))

    def lonely(self, title, folder=""):
        """A JSON that no file claims."""
        self.google(f"json-{title}", f"{title}.json", kind="json")
        self.conn.execute(
            "INSERT INTO sidecar(id, path, folder, base, title, raw_status) VALUES(?,?,?,?,?,'ok')", (self.occurrence, f"{title}.json", folder, title, title)
        )

    def asset(self, key, name, size=100, kind="photo", sha=None, width=None, height=None, duration_ms=None, date=None, created=1_600_000_000, status="ok", has_file=True):
        self.stem += 1
        stem = f"Photos/{key}"
        name_key, ext = names.key(name)
        meta = f"meta-{key}"
        self.conn.execute(
            "INSERT INTO icloud_meta(meta_key, width, height, duration_ms, embedded_date, read_status) VALUES(?,?,?,?,?,?)",
            (meta, width, height, duration_ms, date, status),
        )
        self.conn.execute(
            "INSERT INTO icloud_asset(asset_key, path, stem, name, name_key, ext, kind, created, sha256, size, meta_key, xmp_status)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,'none')",
            (key, stem + ".JPG", stem, name, name_key, ext, kind, created, sha, size if has_file else None, meta),
        )
        if sha:
            self.conn.execute("INSERT INTO icloud_file(path, sha256, size, stem) VALUES(?,?,?,?)", (stem + ".JPG", sha, size, stem))
        return self.conn.execute("SELECT id FROM icloud_asset WHERE asset_key=?", (key,)).fetchone()[0]

    def extra_file(self, key, suffix, sha):
        self.conn.execute("INSERT INTO icloud_file(path, sha256, size, stem) VALUES(?,?,10,?)", (f"Photos/{key}{suffix}", sha, f"Photos/{key}"))

    def audit(self):
        audit.register(self.conn, zoneinfo.ZoneInfo("UTC"))
        audit.build_names(self.conn)
        audit.companions(self.conn)
        audit.match(self.conn)
        audit.clusters(self.conn)
        audit.cross_counts(self.conn)

    def matches(self):
        return {sha: (asset, rule, amb) for sha, asset, rule, amb in self.conn.execute("SELECT file_sha256, asset_id, rule, ambiguous FROM match")}

    def meta(self, key):
        return self.conn.execute("SELECT value FROM audit_meta WHERE key=?", (key,)).fetchone()[0]


class Rules(Case):
    def test_rule_1_the_same_bytes(self):
        a = self.asset("A", "IMG_1.JPG", sha="aa")
        self.google("aa", "totally-different.jpg", size=100)
        self.audit()
        self.assertEqual(self.matches(), {"aa": (a, 1, 0)})
        self.assertEqual(self.conn.execute("SELECT matched FROM icloud_asset").fetchone()[0], 1)

    def test_rule_1_also_matches_the_video_the_edit_and_the_second_original_of_an_asset(self):
        a = self.asset("A", "IMG_1.HEIC", sha="aa")
        self.extra_file("A", ".MOV", "vv")
        self.extra_file("A", "-edited.JPG", "ee")
        self.google("aa", "IMG_1.HEIC")
        self.google("vv", "IMG_1.MOV", kind="video")
        self.google("ee", "IMG_1-edited.JPG")
        self.audit()
        self.assertEqual({k: v[0] for k, v in self.matches().items()}, {"aa": a, "vv": a, "ee": a})

    def test_rule_2_the_name_and_the_size_when_the_bytes_differ(self):
        a = self.asset("A", "img_0001.jpg", size=500, sha="zz")
        self.google("g1", "IMG_0001.JPG", size=500)
        self.audit()
        self.assertEqual(self.matches(), {"g1": (a, 2, 0)})

    def test_rule_2_needs_the_size_too(self):
        self.asset("A", "IMG_0001.JPG", size=500, sha="zz")
        self.google("g1", "IMG_0001.JPG", size=501)
        self.audit()
        self.assertEqual(self.matches(), {})

    def test_rule_2_by_the_title_of_the_json(self):
        a = self.asset("A", "IMG_0001.JPG", size=500, sha="zz")
        self.google("g1", "something else.jpg", size=500, title="IMG_0001.JPG")
        self.audit()
        self.assertEqual(self.matches(), {"g1": (a, 2, 0)})

    def test_rule_2_ignores_the_edited_suffix_and_the_case(self):
        a = self.asset("A", "IMG_0001.jpeg", size=500, sha="zz")
        self.google("g1", "img_0001-edited.JPG", size=500)
        self.audit()
        self.assertEqual(self.matches(), {"g1": (a, 2, 0)})

    def test_rule_3_videos_within_a_second(self):
        near = self.asset("N", "MOV_1.MP4", kind="video", size=900, duration_ms=10_000, sha="n")
        far = self.asset("F", "MOV_2.MP4", kind="video", size=901, duration_ms=10_000, sha="f")
        self.google("g1", "MOV_1.MP4", kind="video", size=1, duration_ms=10_999)
        self.google("g2", "MOV_2.MP4", kind="video", size=1, duration_ms=11_001)
        self.audit()
        self.assertEqual(self.matches(), {"g1": (near, 3, 0)})
        self.assertEqual(self.conn.execute("SELECT matched FROM icloud_asset WHERE id=?", (far,)).fetchone()[0], 0)

    def test_rule_3_is_for_videos_only(self):
        self.asset("A", "X_1.JPG", kind="photo", size=900, duration_ms=10_000, sha="a")
        self.google("g1", "X_1.JPG", kind="photo", size=1, duration_ms=10_000)
        self.audit()
        self.assertEqual(self.matches(), {})

    def test_rule_4_name_pixels_and_the_embedded_date(self):
        a = self.asset("A", "IMG_7.JPG", size=900, width=4000, height=3000, date=1_600_000_000, sha="a")
        self.google("g1", "IMG_7.JPG", size=1, width=4000, height=3000, date=1_600_000_000)
        self.asset("B", "IMG_8.JPG", size=900, width=4000, height=3000, date=1_600_000_000, sha="b")
        self.google("g2", "IMG_8.JPG", size=1, width=4000, height=3000, date=1_600_000_001)
        self.asset("C", "IMG_9.JPG", size=900, width=4000, height=3000, date=1_600_000_000, sha="c")
        self.google("g3", "IMG_9.JPG", size=1, width=4000, height=2999, date=1_600_000_000)
        self.audit()
        self.assertEqual(self.matches(), {"g1": (a, 4, 0)})

    def test_equal_dates_and_sizes_but_different_names_never_match(self):
        self.asset("A", "IMG_1.JPG", size=900, width=4000, height=3000, date=1_600_000_000, sha="a")
        self.google("g1", "DSC_9999.JPG", size=900, width=4000, height=3000, date=1_600_000_000)
        self.audit()
        self.assertEqual(self.matches(), {})

    def test_two_candidates_make_the_file_and_both_assets_ambiguous(self):
        a, b = self.asset("A", "IMG_1.JPG", size=900, sha="a"), self.asset("B", "img_1.jpg", size=900, sha="b")
        self.google("g1", "IMG_1.JPG", size=900)
        self.audit()
        self.assertEqual(self.matches(), {"g1": (None, 2, 1)})
        self.assertEqual([r[0] for r in self.conn.execute("SELECT ambiguous FROM icloud_asset ORDER BY id")], [1, 1])
        self.assertEqual(self.meta("only.icloud"), "0")
        self.assertEqual(self.meta("match.ambiguous"), "1")
        self.assertEqual(self.meta("only.google"), "0")  # the page lists it as ambiguous, not as only here
        self.assertIsNotNone((a, b))

    def test_two_files_that_want_one_asset_are_both_ambiguous(self):
        self.asset("A", "IMG_1.JPG", size=900, sha="a")
        self.google("g1", "IMG_1.JPG", size=900)
        self.google("g2", "img_1.jpg", size=900)
        self.audit()
        self.assertEqual(self.matches(), {"g1": (None, 2, 1), "g2": (None, 2, 1)})

    def test_an_ambiguous_asset_is_not_matched_by_a_later_rule(self):
        self.asset("A", "V_1.MP4", kind="video", size=900, duration_ms=1000, sha="a")
        self.asset("B", "V_1.MP4", kind="video", size=900, duration_ms=1000, sha="b")
        self.google("g1", "V_1.MP4", kind="video", size=900, duration_ms=1000)
        self.google("g2", "V_1.MP4", kind="video", size=1, duration_ms=1000)
        self.audit()
        self.assertEqual(self.matches()["g1"], (None, 2, 1))
        self.assertNotIn("g2", self.matches())

    def test_the_first_rule_that_decides_wins_and_a_matched_asset_is_not_offered_again(self):
        a = self.asset("A", "IMG_1.JPG", size=900, sha="same")
        self.google("same", "other.jpg", size=900)
        self.google("g2", "IMG_1.JPG", size=900)
        self.audit()
        self.assertEqual(self.matches(), {"same": (a, 1, 0)})

    def test_an_asset_without_a_file_is_never_matched(self):
        self.asset("A", "IMG_1.JPG", size=900, has_file=False)
        self.google("g1", "IMG_1.JPG", size=900)
        self.audit()
        self.assertEqual(self.matches(), {})
        self.assertEqual(self.meta("only.icloud"), "0")

    def test_the_counts(self):
        self.asset("A", "A.JPG", sha="a")
        self.asset("B", "B.JPG", size=7, sha="b")
        self.asset("C", "C.JPG", size=8, sha="c")
        self.google("a", "x.jpg")
        self.google("g2", "B.JPG", size=7)
        self.google("g3", "nothing.jpg", size=1)
        self.audit()
        self.assertEqual(
            {k: self.meta(k) for k in ("match.both", "match.rule1", "match.rule2", "only.google", "only.icloud", "icloud.assets")},
            {"match.both": "2", "match.rule1": "1", "match.rule2": "1", "only.google": "1", "only.icloud": "1", "icloud.assets": "3"},
        )

    def test_a_second_run_gives_the_same_answer(self):
        self.asset("A", "A.JPG", sha="a")
        self.google("g", "A.JPG", size=100)
        self.audit()
        first = self.matches()
        self.audit()
        self.assertEqual(self.matches(), first)


class Clusters(Case):
    def fill(self, count, minute=1_600_000_020, tag="K", **kw):
        for number in range(count):
            self.asset(f"{tag}{minute}-{number}", f"IMG_{number}.JPG", created=minute + number % 40, **kw)

    def clusters(self):
        return [tuple(r) for r in self.conn.execute("SELECT sort, extra FROM report_row WHERE category='icloud_cluster' ORDER BY sort")]

    def test_20_in_a_minute_is_a_cluster_and_19_is_not(self):
        self.fill(19, minute=1_600_000_020)
        self.fill(20, minute=1_600_100_040)
        self.audit()
        minute = 1_600_100_040 // 60 * 60
        self.assertEqual(self.clusters(), [(minute, 20)])
        self.assertEqual(self.conn.execute("SELECT count(*) FROM icloud_asset WHERE in_cluster=1").fetchone()[0], 20)
        self.assertEqual(self.meta("icloud.clusters"), "1")
        self.assertEqual(self.meta("icloud.in_clusters"), "20")
        self.assertEqual(self.meta("icloud.cluster_threshold"), "20")

    def test_assets_with_an_embedded_date_do_not_count(self):
        self.fill(19)
        self.fill(5, tag="D", date=1_500_000_000)
        self.audit()
        self.assertEqual(self.clusters(), [])

    def test_unreadable_files_are_not_known_to_lack_a_date(self):
        self.fill(19)
        self.asset("U", "IMG_U.JPG", created=1_600_000_030, status="unreadable")
        self.audit()
        self.assertEqual(self.clusters(), [])

    def test_a_minute_boundary_splits(self):
        for number in range(30):
            self.asset(f"B{number}", f"I_{number}.JPG", created=1_600_000_065 + number // 2 * 2)  # 15 s before a minute turns, 15 after
        self.audit()
        self.assertEqual(self.clusters(), [])

    def test_assets_without_a_file_do_not_count(self):
        self.fill(19)
        self.asset("N", "N.JPG", created=1_600_000_030, has_file=False)
        self.audit()
        self.assertEqual(self.clusters(), [])


class Scale(Case):
    def test_a_hundred_thousand_files_are_matched_in_time_and_in_constant_memory(self):
        total = 100_000
        self.conn.execute("BEGIN")
        self.conn.executemany(
            "INSERT INTO file(sha256, sha1, size, path, path_key, kind, width, height, embedded_date) VALUES(?,?,?,?,?,'photo',?,?,?)",
            [(f"g{n:08}", "s", 1000 + n, f"Library/{n}", f"library/{n}", 100, 100, 1_500_000_000 + n) for n in range(total)],
        )
        self.conn.executemany(
            "INSERT INTO occurrence(file_sha256, part_id, entry_name, folder, name) VALUES(?,1,'x','',?)",
            [(f"g{n:08}", f"IMG_{n}.JPG") for n in range(total)],
        )
        # an edited copy of every tenth photo, all in the one folder
        self.conn.executemany(
            "INSERT INTO file(sha256, sha1, size, path, path_key, kind, width, height, embedded_date) VALUES(?,?,?,?,?,'photo',?,?,?)",
            [(f"e{n:08}", "s", 9_000_000 + n, f"Library/e{n}", f"library/e{n}", 100, 100, 1_500_000_000 + n) for n in range(0, total, 10)],
        )
        self.conn.executemany(
            "INSERT INTO occurrence(file_sha256, part_id, entry_name, folder, name) VALUES(?,1,'x','',?)",
            [(f"e{n:08}", f"IMG_{n}-edited.JPG") for n in range(0, total, 10)],
        )
        self.conn.executemany(
            "INSERT INTO icloud_meta(meta_key, width, height, embedded_date, read_status) VALUES(?,?,?,?,'ok')",
            [(f"m{n}", 100, 100, 1_500_000_000 + n if n % 3 else None) for n in range(total)],
        )
        # a third by bytes, a third by name and size, a third by nothing
        assets = []
        files = []
        for n in range(total):
            sha = f"g{n:08}" if n % 3 == 0 else f"x{n}"
            size = 1000 + n if n % 3 == 1 else 5
            name = f"IMG_{n}.JPG" if n % 3 != 2 else f"OTHER_{n}.JPG"
            assets.append((f"k{n}", f"Photos/{n}.JPG", f"Photos/{n}", name, name.lower().rsplit(".", 1)[0], "jpg", "photo", 1_600_000_000 + n // 7, sha, size, f"m{n}"))
            files.append((f"Photos/{n}.JPG", sha, size, f"Photos/{n}"))
        self.conn.executemany(
            "INSERT INTO icloud_asset(asset_key, path, stem, name, name_key, ext, kind, created, sha256, size, meta_key, xmp_status) VALUES(?,?,?,?,?,?,?,?,?,?,?,'none')",
            assets,
        )
        self.conn.executemany("INSERT INTO icloud_file(path, sha256, size, stem) VALUES(?,?,?,?)", files)
        self.conn.execute("COMMIT")
        spy = Spy(self.conn)
        audit.register(self.conn, zoneinfo.ZoneInfo("UTC"))
        started = time.monotonic()
        audit.build_names(spy)
        audit.companions(spy)
        audit.match(spy)
        audit.clusters(spy)
        audit.cross_counts(spy)
        elapsed = time.monotonic() - started
        self.assertLess(elapsed, 30, elapsed)
        self.assertLessEqual(spy.biggest, audit.BATCH)
        self.assertEqual(self.meta("match.rule1"), str(len(range(0, total, 3))))
        self.assertEqual(self.meta("match.rule2"), str(len(range(1, total, 3))))
        self.assertEqual(self.meta("only.google"), str(len(range(2, total, 3))))
        self.assertEqual(self.conn.execute("SELECT count(*) FROM companion").fetchone()[0], len(range(0, total, 10)))


def cross_check(conn, zone):
    """The audit's steps after the iCloud archive was read (the rows are in the index already)."""
    audit.register(conn, zoneinfo.ZoneInfo(zone))
    audit.build_names(conn)
    audit.companions(conn)
    audit.match(conn)
    audit.clusters(conn)
    best.run(conn, zone, NOW)
    audit.rows(conn, True)
    audit.cross_counts(conn)
    audit.takeout_counts(conn, {})
    audit.list_counts(conn)


class Report(Case):
    def build(self):
        return audit.build(self.conn, zone="UTC", now=NOW, icloud_root=None, digest=None, copying=False, counts={})

    def categories(self):
        return {c: n for c, n in self.conn.execute("SELECT category, count(*) FROM report_row GROUP BY category")}

    def test_a_name_on_the_page_is_text_without_control_or_direction_characters(self):
        hostile = "a\u202eb\nc\x00<img src=x onerror=alert(1)>" + "x" * 500 + ".jpg"
        self.google("g1", hostile)
        self.build()
        name = self.conn.execute("SELECT name FROM report_row WHERE category='google_no_date'").fetchone()[0]
        self.assertLessEqual(len(name), 200)
        self.assertFalse([c for c in name if unicodedata.category(c) in ("Cc", "Cf", "Cs", "Zl", "Zp")])
        self.assertIn("<img", name)  # still the owner's text: the page shows it as text

    def test_the_takeout_alone_has_its_lists_and_no_cross_check_lists(self):
        self.google("g1", "IMG_20200510_123456.jpg")
        self.google("g2", "x.jpg", date=1_500_000_000)
        self.lonely("Lonely", "F")
        got = self.build()
        self.assertEqual(got, {"icloud": "none", "copying": False, "zoneFallback": False})
        self.assertEqual(self.categories(), {"google_no_date": 1, "json_unmatched": 1})
        self.assertEqual(self.meta("complete"), "1")
        self.assertEqual(self.meta("takeout.undated"), "0")
        self.assertEqual(self.meta("year.2020"), "1")

    def test_files_that_were_not_read_are_counted_for_the_report(self):
        self.google("g1", "a.jpg")
        self.google("g2", "b.jpg")
        self.google("g3", "c.jpg")
        self.conn.execute("UPDATE file SET read_status='ok' WHERE sha256='g1'")
        self.build()
        self.assertEqual(self.meta("takeout.unread"), "2")

    def test_conflicts_are_listed(self):
        self.google("g1", "x.jpg", date=1_589_106_000, title="x.jpg", taken=1_589_106_000 + 7200, created=1_600_000_000)
        self.conn.execute("UPDATE file SET embedded_source='DateTimeOriginal', embedded_offset=0 WHERE sha256='g1'")
        self.build()
        self.assertEqual(self.conn.execute("SELECT extra, confidence FROM report_row WHERE category='conflict'").fetchone(), (7200, "high"))
        self.assertEqual(self.meta("takeout.conflicts"), "1")

    def test_the_cross_check_lists(self):
        self.asset("A", "IMG_1.JPG", sha="aa", created=1_500_000_000)
        self.google("aa", "IMG_1.JPG", date=1_500_000_000 + 10 * 3600)
        self.conn.execute("UPDATE file SET embedded_source='DateTimeOriginal', embedded_offset=0 WHERE sha256='aa'")
        self.asset("B", "ONLY.JPG", sha="bb", size=5, created=1_500_000_500)
        self.google("gg", "ONLYG.JPG", size=7)
        self.asset("C1", "AMB.JPG", sha="c1", size=9)
        self.asset("C2", "AMB.JPG", sha="c2", size=9)
        self.google("amb", "AMB.JPG", size=9)
        cross_check(self.conn, "UTC")
        self.assertEqual(
            self.categories(),
            {"both": 1, "only_icloud": 1, "only_google": 1, "ambiguous": 1, "date_differs": 1, "google_no_date": 2},
        )
        self.assertEqual(self.conn.execute("SELECT extra, confidence, rule FROM report_row WHERE category='date_differs'").fetchone(), (10 * 3600, "high", 1))
        self.assertEqual(self.meta("differs.high"), "1")


class Companions(Case):
    """An edited copy and a Live video belong to their original: they neither make it ambiguous nor land in "only in Google"."""

    def folder(self, sha, folder):
        self.conn.execute("UPDATE occurrence SET folder=? WHERE file_sha256=?", (folder, sha))

    def lists(self):
        out = {}
        for category, name, extra in self.conn.execute("SELECT category, name, extra FROM report_row WHERE category IN ('both','only_google','variant','ambiguous') ORDER BY name"):
            out.setdefault(category, []).append((name, extra))
        return out

    def test_an_edited_copy_does_not_make_its_original_ambiguous_and_is_a_variant_of_the_match(self):
        a = self.asset("A", "IMG_1.JPG", size=500, width=4000, height=3000, date=1_600_000_000, sha="zz")
        # a storage-saver original: other bytes, same pixels and date; the edit has the same name key
        self.google("orig", "IMG_1.JPG", size=1, width=4000, height=3000, date=1_600_000_000)
        self.google("edit", "IMG_1-edited.JPG", size=2, width=4000, height=3000, date=1_600_000_000)
        cross_check(self.conn, "UTC")
        self.assertEqual(self.matches(), {"orig": (a, 4, 0)})
        self.assertEqual(self.lists(), {"both": [("IMG_1.JPG", None)], "variant": [("IMG_1-edited.JPG", 1)]})
        self.assertEqual((self.meta("only.google"), self.meta("match.variants"), self.meta("only.variants"), self.meta("match.ambiguous")), ("0", "1", "0", "0"))

    def test_an_edited_copy_of_an_original_matched_by_size_is_not_only_in_google(self):
        self.asset("A", "IMG_1.JPG", size=500, sha="zz")
        self.google("orig", "IMG_1.JPG", size=500)
        self.google("edit", "IMG_1-edited.JPG", size=777)
        cross_check(self.conn, "UTC")
        self.assertNotIn("only_google", self.lists())
        self.assertEqual(self.lists()["variant"], [("IMG_1-edited.JPG", 1)])

    def test_the_localized_suffixes_count_too(self):
        self.asset("A", "IMG_1.JPG", size=500, sha="zz")
        self.google("orig", "IMG_1.JPG", size=500)
        self.google("edit", "IMG_1-bearbeitet.JPG", size=777)
        cross_check(self.conn, "UTC")
        self.assertEqual(self.lists()["variant"], [("IMG_1-bearbeitet.JPG", 1)])

    def test_an_original_that_is_not_in_icloud_is_one_google_only_item_with_its_variant(self):
        self.asset("A", "OTHER.JPG", size=500, sha="zz")
        self.google("orig", "IMG_5.JPG", size=10)
        self.google("edit", "IMG_5-edited.JPG", size=11)
        cross_check(self.conn, "UTC")
        self.assertEqual(self.lists(), {"only_google": [("IMG_5.JPG", 1)]})
        self.assertEqual((self.meta("only.google"), self.meta("only.variants"), self.meta("match.variants")), ("1", "1", "0"))

    def test_an_edit_in_another_folder_is_not_a_companion(self):
        self.asset("A", "OTHER.JPG", size=500, sha="zz")
        self.google("orig", "IMG_5.JPG", size=10)
        self.google("edit", "IMG_5-edited.JPG", size=11)
        self.folder("edit", "Elsewhere")
        cross_check(self.conn, "UTC")
        self.assertEqual(sorted(n for n, _ in self.lists()["only_google"]), ["IMG_5-edited.JPG", "IMG_5.JPG"])

    def test_a_live_video_follows_its_still(self):
        self.asset("A", "IMG_9.HEIC", size=500, sha="zz")
        self.google("still", "IMG_9.HEIC", size=500)
        self.google("clip", "IMG_9.MP4", size=300, kind="video", duration_ms=1500)
        self.conn.execute("INSERT INTO live_pair(image_sha256, video_sha256) VALUES('still','clip')")
        cross_check(self.conn, "UTC")
        self.assertEqual(self.lists(), {"both": [("IMG_9.HEIC", None)], "variant": [("IMG_9.MP4", 3)]})

    def test_a_long_video_that_only_shares_the_stem_of_a_matched_photo_is_not_hidden(self):
        self.asset("A", "IMG_1234.HEIC", size=500, sha="zz")
        self.google("still", "IMG_1234.HEIC", size=500)
        self.google("long", "IMG_1234.MOV", size=9_000_000, kind="video", duration_ms=60_000)
        self.conn.execute("INSERT INTO live_pair(image_sha256, video_sha256) VALUES('still','long')")
        cross_check(self.conn, "UTC")
        self.assertEqual(self.lists(), {"both": [("IMG_1234.HEIC", None)], "only_google": [("IMG_1234.MOV", 0)]})
        self.assertEqual((self.meta("only.google"), self.meta("match.variants")), ("1", "0"))

    def test_a_long_video_that_icloud_has_too_is_still_matched_by_its_length(self):
        self.asset("A", "IMG_1234.HEIC", size=500, sha="zz")
        video = self.asset("V", "IMG_1234.MOV", kind="video", size=7_000_000, sha="vv", duration_ms=60_000)
        self.google("still", "IMG_1234.HEIC", size=500)
        self.google("long", "IMG_1234.MOV", size=9_000_000, kind="video", duration_ms=60_500)
        self.conn.execute("INSERT INTO live_pair(image_sha256, video_sha256) VALUES('still','long')")
        cross_check(self.conn, "UTC")
        self.assertEqual(self.matches()["long"], (video, 3, 0))
        self.assertNotIn("variant", self.lists())
        self.assertEqual(self.meta("only.icloud"), "0")

    def test_a_video_of_unknown_length_is_an_ordinary_file(self):
        self.asset("A", "IMG_1234.HEIC", size=500, sha="zz")
        self.google("still", "IMG_1234.HEIC", size=500)
        self.google("clip", "IMG_1234.MOV", size=300, kind="video", duration_ms=None)
        self.conn.execute("INSERT INTO live_pair(image_sha256, video_sha256) VALUES('still','clip')")
        cross_check(self.conn, "UTC")
        self.assertEqual(self.lists()["only_google"], [("IMG_1234.MOV", 0)])

    def test_a_live_clip_of_four_seconds_is_a_companion_and_one_of_five_is_not(self):
        self.asset("A", "IMG_1.HEIC", size=500, sha="zz")
        self.asset("B", "IMG_2.HEIC", size=600, sha="yy")
        for n, (stem, length) in enumerate((("IMG_1", 4000), ("IMG_2", 4001))):
            self.google(f"s{n}", f"{stem}.HEIC", size=500 + 100 * n)
            self.google(f"v{n}", f"{stem}.MOV", size=300, kind="video", duration_ms=length)
            self.conn.execute("INSERT INTO live_pair(image_sha256, video_sha256) VALUES(?,?)", (f"s{n}", f"v{n}"))
        cross_check(self.conn, "UTC")
        self.assertEqual(self.lists()["variant"], [("IMG_1.MOV", 3)])
        self.assertEqual(self.lists()["only_google"], [("IMG_2.MOV", 0)])

    def live(self, still_date, clip_date, still_offset=0, clip_offset=0):
        self.asset("A", "IMG_7.HEIC", size=500, sha="zz")
        self.google("still", "IMG_7.HEIC", size=500, date=still_date)
        self.google("clip", "IMG_7.MOV", size=300, kind="video", duration_ms=2900, date=clip_date)
        self.conn.execute("UPDATE file SET embedded_offset=? WHERE sha256='still'", (still_offset,))
        self.conn.execute("UPDATE file SET embedded_offset=? WHERE sha256='clip'", (clip_offset,))
        self.conn.execute("INSERT INTO live_pair(image_sha256, video_sha256) VALUES('still','clip')")
        cross_check(self.conn, "UTC")

    def test_a_clip_made_within_seconds_of_the_still_is_a_checked_live_video(self):
        self.live(1_600_000_000, 1_600_000_004)
        self.assertEqual(self.lists()["variant"], [("IMG_7.MOV", 2)])

    def test_a_short_clip_of_another_moment_is_not_the_live_video_of_the_still(self):
        self.live(1_600_000_000, 1_600_000_000 + 3600)
        self.assertNotIn("variant", self.lists())
        self.assertEqual(self.lists()["only_google"], [("IMG_7.MOV", 0)])

    def test_dates_that_cannot_be_compared_leave_the_clip_a_companion_that_is_said_to_be_unchecked(self):
        self.live(1_600_000_000, 1_600_000_000 + 3600, still_offset=None)
        self.assertEqual(self.lists()["variant"], [("IMG_7.MOV", 3)])

    def test_a_live_video_of_an_edited_still_goes_to_the_original(self):
        self.asset("A", "IMG_9.HEIC", size=500, sha="zz")
        self.google("still", "IMG_9.HEIC", size=500)
        self.google("edit", "IMG_9-edited.JPG", size=600)
        self.google("clip", "IMG_9-edited.MP4", size=300, kind="video", duration_ms=1500)
        self.conn.execute("INSERT INTO live_pair(image_sha256, video_sha256) VALUES('edit','clip')")
        cross_check(self.conn, "UTC")
        self.assertEqual(sorted(self.conn.execute("SELECT file_sha256, primary_sha256 FROM companion")), [("clip", "still"), ("edit", "still")])
        self.assertEqual(sorted(n for n, _ in self.lists()["variant"]), ["IMG_9-edited.JPG", "IMG_9-edited.MP4"])
        self.assertNotIn("only_google", self.lists())

    def test_an_edit_that_has_the_bytes_of_an_icloud_edit_is_matched_by_them(self):
        a = self.asset("A", "IMG_1.JPG", size=500, sha="zz")
        self.extra_file("A", "-edited.JPG", "ee")
        self.google("orig", "IMG_1.JPG", size=500)
        self.google("ee", "IMG_1-edited.JPG", size=600)
        cross_check(self.conn, "UTC")
        self.assertEqual(self.matches(), {"orig": (a, 5, 0), "ee": (a, 1, 0)})
        self.assertNotIn("variant", self.lists())

    def test_a_live_video_with_the_bytes_of_icloud_s_brings_its_recompressed_still(self):
        a = self.asset("A", "IMG_9.HEIC", size=500, sha="zz")
        self.extra_file("A", ".MOV", "vv")
        self.google("still", "IMG_9.JPG", size=1)
        self.google("vv", "IMG_9.MOV", kind="video", size=10, duration_ms=1500)
        self.conn.execute("INSERT INTO live_pair(image_sha256, video_sha256) VALUES('still','vv')")
        cross_check(self.conn, "UTC")
        self.assertEqual(self.matches(), {"vv": (a, 1, 0), "still": (a, 5, 0)})
        self.assertEqual(self.meta("match.rule5"), "1")
        self.assertNotIn("only_google", self.lists())

    def test_companions_of_an_ambiguous_original_are_not_listed_as_only_in_google(self):
        self.asset("A", "IMG_1.JPG", size=900, sha="a")
        self.asset("B", "IMG_1.JPG", size=900, sha="b")
        self.google("orig", "IMG_1.JPG", size=900)
        self.google("edit", "IMG_1-edited.JPG", size=901)
        cross_check(self.conn, "UTC")
        self.assertEqual(self.lists(), {"ambiguous": [("IMG_1.JPG", None)]})
        self.assertEqual(self.meta("only.variants"), "1")

    def test_the_edit_alone_is_matched_like_any_file(self):
        a = self.asset("A", "IMG_1.JPG", size=500, sha="zz")
        self.google("edit", "IMG_1-edited.JPG", size=500)
        self.audit()
        self.assertEqual(self.matches(), {"edit": (a, 2, 0)})


class StopInAStatement(Case):
    HEAVY = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<400000000) SELECT count(*) FROM c"

    def build(self, stop):
        return audit.build(self.conn, zone="UTC", now=NOW, icloud_root=None, digest=None, copying=False, counts={}, stop=stop)

    def test_a_stop_ends_one_long_statement_and_leaves_the_connection_usable(self):
        stop = errors.StopFlag()
        timer = threading.Timer(0.3, lambda: setattr(stop, "set", True))
        started = time.monotonic()
        timer.start()
        with mock.patch.object(audit, "rows", side_effect=lambda conn, with_icloud, stop=None: conn.execute(self.HEAVY).fetchone()):
            with self.assertRaises(errors.Stopped):
                self.build(stop)
        timer.cancel()
        self.assertLess(time.monotonic() - started, 10)
        self.assertFalse(self.conn.in_transaction)
        self.assertEqual(self.conn.execute("SELECT count(*) FROM audit_meta WHERE key='complete'").fetchone()[0], 0)
        # the next run works, and the handler is gone: a long statement is not cut any more
        stop.set = False
        self.build(None)
        self.assertEqual(self.meta("complete"), "1")

    def test_an_error_of_the_database_that_is_not_a_stop_is_not_called_one(self):
        stop = errors.StopFlag()
        with mock.patch.object(audit, "rows", side_effect=sqlite3.OperationalError("disk I/O error")):
            with self.assertRaises(sqlite3.OperationalError):
                self.build(stop)


class Fuzz(Case):
    def test_odd_contents_never_stop_the_audit(self):
        rng = random.Random(20261224)
        alphabet = "IMG_-0123456789abcXYZ.jpgmp4 \n\t\u202e\u200b\x00\u00e9\u0301<>&\"'"
        numbers = [None, 0, -1, 1, 2**31, 2**40, 2**62, -(2**62), 631152000, 1_500_000_000, NOW, NOW + 10**6]
        escaped = []
        last = None
        for round_ in range(FUZZ // 20 + 1):
            self.conn.execute("BEGIN")
            for n in range(40):
                sha = f"f{round_}-{n}"
                name = "".join(rng.choice(alphabet) for _ in range(rng.randint(0, 60)))
                if last and rng.random() < 0.3:
                    # an edited copy of the file before it (any of Google's suffixes), in the same folder
                    name = last[1].rpartition(".")[0] + rng.choice(["-edited.jpg", "-bearbeitet.JPG", "-edited", "-modifié.mp4"])
                self.google(
                    sha,
                    name,
                    size=rng.choice([0, 1, 100, 10**12]),
                    kind=rng.choice(["photo", "video"]),
                    width=rng.choice([None, 0, 100]),
                    height=rng.choice([None, 0, 100]),
                    duration_ms=rng.choice(numbers),
                    date=rng.choice(numbers),
                    title=rng.choice([None, name, "".join(rng.choice(alphabet) for _ in range(20))]),
                )
                last = (sha, name)
                if rng.random() < 0.5:
                    key = f"A{round_}-{n}"
                    self.asset(
                        key,
                        rng.choice([name, "".join(rng.choice(alphabet) for _ in range(20))]),
                        size=rng.choice([0, 1, 100, 10**12]),
                        kind=rng.choice(["photo", "video"]),
                        sha=rng.choice([None, sha, f"x{key}"]),
                        width=rng.choice([None, 0, 100]),
                        height=rng.choice([None, 0, 100]),
                        duration_ms=rng.choice(numbers),
                        date=rng.choice(numbers),
                        created=rng.choice([c for c in numbers if c is not None]),
                        status=rng.choice(["ok", "none", "unreadable"]),
                        has_file=rng.random() < 0.9,
                    )
            self.conn.execute("COMMIT")
        # Live pairs between random photos and videos
        shas = [r[0] for r in self.conn.execute("SELECT sha256 FROM file")]
        for _ in range(len(shas) // 10):
            self.conn.execute("INSERT OR IGNORE INTO live_pair(image_sha256, video_sha256) VALUES(?,?)", (rng.choice(shas), rng.choice(shas)))
        try:
            cross_check(self.conn, "Europe/Zurich")
        except BaseException as error:  # noqa: BLE001 - this is what is counted
            escaped.append(f"{type(error).__name__}: {error}")
        self.assertEqual(escaped, [])
        for (name,) in self.conn.execute("SELECT name FROM report_row"):
            self.assertLessEqual(len(name), 200)
            self.assertFalse([c for c in name if unicodedata.category(c) in ("Cc", "Cf", "Cs", "Zl", "Zp")])
        # every photo and video is in exactly one of: both, only Google, ambiguous, a variant of a match, or a companion that
        # goes with its original (counted, not listed)
        total = self.conn.execute("SELECT count(*) FROM file").fetchone()[0]
        parts = sum(self.conn.execute("SELECT count(*) FROM report_row WHERE category=?", (c,)).fetchone()[0] for c in ("both", "only_google", "ambiguous", "variant"))
        self.assertEqual(parts + int(self.meta("only.variants")), total)


if __name__ == "__main__":
    unittest.main()
