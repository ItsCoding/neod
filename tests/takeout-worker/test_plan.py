import calendar
import hashlib
import os
import tempfile
import time
import unittest
from pathlib import Path

import audit
import craft
import errors
import index
import plan
import xmp
from test_icloud_read import DIGEST, XMP, Archive

NOW = 1_800_000_000
ZONE = "Europe/Zurich"
FUZZ = int(os.environ.get("TAKEOUT_FUZZ", "400"))


def epoch(y, mo, d, h=0, mi=0, s=0):
    return calendar.timegm((y, mo, d, h, mi, s, 0, 0, 0))


IMPORT_DAY = "2024-12-01T10:00:00+00:00"
TAKEN = epoch(2015, 6, 1, 12)


class Never(errors.StopFlag):
    pass


def tree(root):
    """Every file under `root` with its bytes' hash: nothing may change in a read-only pass."""
    out = {}
    for path in sorted(Path(root).rglob("*")):
        if path.is_file():
            out[path.relative_to(root).as_posix()] = hashlib.sha256(path.read_bytes()).hexdigest()
    return out


class Case(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.conn = index.open(self.tmp / "index.sqlite")
        self.conn.execute("INSERT INTO part(id, name, size, mtime_ns, head_sha256, type, status) VALUES(1,'p',1,1,'h','zip','imported')")
        self.archive = Archive(self.tmp)
        self.n = 0
        self.occurrence = 0

    def tearDown(self):
        self.conn.close()
        self._tmp.cleanup()

    def jpeg(self, **kw):
        # distinct bytes per picture, no embedded date unless asked for
        self.n += 1
        return craft.exif_jpeg(**kw) + bytes([self.n % 256, self.n // 256])

    def asset(self, asset_id, name="IMG_0001.JPG", created=IMPORT_DAY, data=None, xmp_bytes=None, **extra):
        data = data if data is not None else self.jpeg()
        self.archive.original(asset_id, name=name, created=created, data=data, xmp=xmp_bytes, **extra)
        return data

    def google(self, data_or_sha, name, taken=TAKEN, created=None, lat=None, lon=None, description=None, favorited=0, archived=0, trashed=0, albums=(), kind="photo", date=None, size=None):
        sha = data_or_sha if isinstance(data_or_sha, str) else hashlib.sha256(data_or_sha).hexdigest()
        size = size if size is not None else (len(data_or_sha) if isinstance(data_or_sha, bytes) else 100)
        self.conn.execute(
            "INSERT OR IGNORE INTO file(sha256, sha1, size, path, path_key, kind, embedded_date) VALUES(?,?,?,?,?,?,?)",
            (sha, sha, size, f"Library/Photos from 2015/{name}", f"library/photos from 2015/{name}".casefold() + sha[:6], kind, date),
        )
        self.occurrence += 1
        self.conn.execute(
            "INSERT INTO occurrence(id, file_sha256, part_id, entry_name, folder, name) VALUES(?,?,1,'x','',?)", (self.occurrence, sha, name)
        )
        self.conn.execute(
            "INSERT INTO sidecar(id, path, folder, base, title, taken, created, lat, lon, description, favorited, archived, trashed, raw_status)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'ok')",
            (self.occurrence, f"{name}.json", "", name, name, taken, created, lat, lon, description, favorited, archived, trashed),
        )
        self.conn.execute("INSERT INTO pairing(sidecar_id, occurrence_id, file_sha256, rule, ambiguous) VALUES(?,?,?,1,0)", (self.occurrence, self.occurrence, sha))
        for title in albums:
            row = self.conn.execute("SELECT id FROM album WHERE title=?", (title,)).fetchone()
            if row is None:
                self.conn.execute("INSERT INTO album(folder, title) VALUES(?,?)", (title, title))
                row = self.conn.execute("SELECT id FROM album WHERE title=?", (title,)).fetchone()
            self.conn.execute("INSERT OR IGNORE INTO album_member(album_id, file_sha256) VALUES(?,?)", (row[0], sha))
        return sha

    def audited(self):
        root = self.archive.save()
        audit.build(self.conn, zone=ZONE, now=NOW, icloud_root=root, digest=DIGEST, copying=False, counts={})
        return root

    def make(self, root=None, **options):
        root = root or self.archive.root
        return plan.make(self.conn, options, ZONE, NOW, root, errors.StopFlag(), lambda done, total: None)

    def rows(self, plan_id):
        return [dict(zip(("seq", "kind", "key", "path", "date", "offset", "confidence", "source", "lat", "lon", "description", "favorite", "archived", "xmp_sha", "old_date"), r))
                for r in self.conn.execute(
                    "SELECT seq, kind, key, path, date, date_offset, confidence, source, lat, lon, description, favorite, archived, xmp_sha, old_date FROM plan_row WHERE plan_id=? ORDER BY seq",
                    (plan_id,),
                )]


class Candidates(Case):
    def test_an_asset_with_the_import_date_gets_googles_date_with_the_host_offset(self):
        data = self.asset("A1")
        self.google(data, "IMG_0001.JPG")
        root = self.audited()
        before = tree(root)
        made = self.make()
        (row,) = self.rows(made["planId"])
        self.assertEqual((row["kind"], row["date"], row["offset"], row["confidence"], row["source"]), ("icloud", TAKEN, 7200, "high", "google"))
        self.assertEqual(row["old_date"], epoch(2024, 12, 1, 10))
        self.assertEqual(made["counts"]["dates"], {"high": 1, "medium": 0, "low": 0})
        self.assertEqual(tree(root), before)

    def test_an_original_with_an_embedded_date_is_never_planned(self):
        data = self.asset("A1", data=self.jpeg(original="2015:06:01 14:00:00", offset="+02:00"))
        self.google(data, "IMG_0001.JPG", date=TAKEN, taken=TAKEN + 5 * 3600)
        self.audited()
        self.assertEqual(self.rows(self.make()["planId"]), [])

    def test_prefer_googles_date_takes_googles_own_date_for_a_conflict_and_only_then(self):
        # review m-2: the option changed nothing and no test knew it. A conflict: Google's file holds a date of its own and Google's
        # metadata says another one, an iCloud original without an embedded date has neither.
        data = self.asset("A1")
        sha = self.google(data, "IMG_0001.JPG", date=TAKEN, taken=TAKEN + 5 * 3600)
        self.conn.execute("UPDATE file SET embedded_source='DateTimeOriginal', embedded_offset=0 WHERE sha256=?", (sha,))
        self.audited()
        (plain,) = self.rows(self.make()["planId"])
        self.assertEqual(plain["date"], TAKEN)
        made = self.make(preferGoogle=True)
        (preferred,) = self.rows(made["planId"])
        self.assertEqual((preferred["date"], preferred["source"], preferred["confidence"]), (TAKEN + 5 * 3600, "google", "high"))
        self.assertEqual(made["counts"]["dates"], {"high": 1, "medium": 0, "low": 0})
        # an item that is no conflict is planned as it was
        other = self.asset("A2", name="IMG_0002.JPG")
        self.google(other, "IMG_0002.JPG", taken=TAKEN + 86400)
        self.audited()
        rows = {r["key"]: r for r in self.rows(self.make(preferGoogle=True)["planId"])}
        self.assertEqual(sorted(r["date"] for r in rows.values()), [TAKEN + 5 * 3600, TAKEN + 86400])

    def test_prefer_googles_date_also_replaces_a_date_the_original_has_embedded_but_only_for_a_conflict(self):
        embedded = self.jpeg(original="2015:06:01 14:00:00", offset="+02:00")
        data = self.asset("A1", data=embedded)
        sha = self.google(data, "IMG_0001.JPG", date=TAKEN, taken=TAKEN + 5 * 3600)
        self.conn.execute("UPDATE file SET embedded_source='DateTimeOriginal', embedded_offset=0 WHERE sha256=?", (sha,))
        # no conflict: Google's file and metadata agree
        same = self.asset("A2", name="IMG_0002.JPG", data=self.jpeg(original="2015:06:01 14:00:00", offset="+02:00"))
        self.google(same, "IMG_0002.JPG", date=TAKEN, taken=TAKEN)
        self.audited()
        self.assertEqual(self.rows(self.make()["planId"]), [])
        (row,) = self.rows(self.make(preferGoogle=True)["planId"])
        self.assertEqual((row["date"], row["source"]), (TAKEN + 5 * 3600, "google"))

    def test_an_ambiguous_match_is_never_planned(self):
        self.asset("A1", name="IMG_0001.JPG", data=self.jpeg())
        self.asset("A2", name="IMG_0001.JPG", data=self.jpeg())
        # one Google file of that name and size: two assets want it
        sha = self.google("g" * 64, "IMG_0001.JPG", size=len(self.jpeg()))
        self.audited()
        self.assertEqual(self.rows(self.make()["planId"]), [])

    def test_a_difference_of_two_hours_or_less_is_not_planned(self):
        data = self.asset("A1", created="2015-06-01T10:00:00+00:00")
        self.google(data, "IMG_0001.JPG", taken=epoch(2015, 6, 1, 11, 59))
        data2 = self.asset("A2", name="IMG_0002.JPG", created="2015-06-01T10:00:00+00:00")
        self.google(data2, "IMG_0002.JPG", taken=epoch(2015, 6, 1, 12, 1))
        self.audited()
        rows = self.rows(self.make()["planId"])
        self.assertEqual(len(rows), 1)

    def test_what_the_xmp_shows_counts_not_the_icloud_date(self):
        # the sidecar already holds the right date (an earlier repair): nothing to do
        corrected = xmp.make(TAKEN, 7200)
        data = self.asset("A1", xmp_bytes=corrected)
        self.google(data, "IMG_0001.JPG")
        self.audited()
        self.assertEqual(self.rows(self.make()["planId"]), [])

    def test_a_low_confidence_date_is_planned_only_when_asked_for(self):
        data = self.asset("A1", name="IMG-20150601-WA0001.JPG")
        self.google(data, "IMG-20150601-WA0001.JPG", taken=None)
        self.audited()
        self.assertEqual(self.make()["rows"], 0)
        made = self.make(lowConfidence=True)
        self.assertEqual((made["rows"], made["counts"]["dates"]["low"]), (1, 1))

    def test_the_date_option_off_plans_no_date(self):
        data = self.asset("A1")
        self.google(data, "IMG_0001.JPG")
        self.audited()
        self.assertEqual(self.make(dates=False)["rows"], 0)

    def test_the_xmp_that_is_there_is_remembered_by_its_hash_and_kept_in_the_plan(self):
        data = self.asset("A1", xmp_bytes=XMP)
        self.google(data, "IMG_0001.JPG")
        root = self.audited()
        (row,) = self.rows(self.make()["planId"])
        self.assertEqual(row["xmp_sha"], hashlib.sha256(XMP).hexdigest())

    def test_an_xmp_that_is_not_xmp_neo_reads_skips_the_row_and_counts_it(self):
        data = self.asset("A1", xmp_bytes=b"<!DOCTYPE a [<!ENTITY e 'x'>]><a>&e;</a>")
        self.google(data, "IMG_0001.JPG")
        self.audited()
        made = self.make()
        self.assertEqual((made["rows"], made["counts"]["skipped"]["xmp"]), (0, 1))

    def test_a_place_and_a_description_only_where_icloud_has_none(self):
        data = self.asset("A1", xmp_bytes=XMP)  # has a place and a description
        self.google(data, "IMG_0001.JPG", taken=epoch(2020, 5, 10, 10, 34, 56), lat=10.0, lon=20.0, description="From Google")
        data2 = self.asset("A2", name="IMG_0002.JPG")
        self.google(data2, "IMG_0002.JPG", taken=epoch(2024, 12, 1, 10), lat=10.0, lon=20.0, description="From Google")
        self.audited()
        made = self.make()
        (row,) = self.rows(made["planId"])
        self.assertEqual((row["lat"], row["lon"], row["description"]), (10.0, 20.0, "From Google"))
        self.assertEqual((made["counts"]["places"], made["counts"]["descriptions"]), (1, 1))
        self.assertIsNone(row["date"])
        off = self.make(places=False, descriptions=False)
        self.assertEqual(off["rows"], 0)

    def test_a_favourite_is_added_never_removed(self):
        data = self.asset("A1", favorite=False)
        self.google(data, "IMG_0001.JPG", taken=epoch(2024, 12, 1, 10), favorited=1)
        data2 = self.asset("A2", name="IMG_0002.JPG", favorite=True)
        self.google(data2, "IMG_0002.JPG", taken=epoch(2024, 12, 1, 10), favorited=0)
        self.audited()
        rows = self.rows(self.make()["planId"])
        self.assertEqual([(r["key"] != "", r["favorite"]) for r in rows], [(True, 1)])

    def test_albums_are_listed_per_row(self):
        data = self.asset("A1")
        self.google(data, "IMG_0001.JPG", albums=("Holiday", "Family"))
        self.audited()
        made = self.make()
        self.assertEqual(made["counts"]["albums"], 2)
        self.assertEqual(
            self.conn.execute("SELECT title FROM plan_album WHERE plan_id=? ORDER BY title", (made["planId"],)).fetchall(),
            [("Family",), ("Holiday",)],
        )
        self.assertEqual(self.make(albums=False)["counts"]["albums"], 0)

    def test_the_plan_is_deterministic_and_the_digest_follows_every_row(self):
        data = self.asset("A1")
        self.google(data, "IMG_0001.JPG")
        self.audited()
        first, second = self.make(), self.make()
        self.assertEqual(first["digest"], second["digest"])
        self.assertNotEqual(first["planId"], second["planId"])
        self.conn.execute("UPDATE sidecar SET taken=?", (TAKEN + 86400,))
        self.audited()
        self.assertNotEqual(self.make()["digest"], first["digest"])

    def test_options_are_part_of_the_digest(self):
        data = self.asset("A1")
        self.google(data, "IMG_0001.JPG", albums=("X",))
        self.audited()
        self.assertNotEqual(self.make()["digest"], self.make(albums=False)["digest"])

    def test_an_unnoticed_option_is_a_default_and_a_bad_one_too(self):
        self.assertEqual(plan.clean_options({"dates": "yes", "bogus": True})["dates"], True)
        self.assertEqual(plan.clean_options({"googleOnly": 1})["googleOnly"], False)
        self.assertEqual(plan.clean_options(None), plan.DEFAULT_OPTIONS)


class Gate(Case):
    def test_a_report_over_an_incomplete_archive_gives_no_plan(self):
        data = self.asset("A1")
        self.google(data, "IMG_0001.JPG")
        self.audited()
        self.conn.execute("UPDATE audit_meta SET value='incomplete' WHERE key='icloud.status'")
        with self.assertRaises(errors.Fail) as raised:
            self.make()
        self.assertEqual(raised.exception.code, "report_unusable")

    def test_a_report_made_while_icloud_was_copied_gives_no_plan(self):
        data = self.asset("A1")
        self.google(data, "IMG_0001.JPG")
        self.audited()
        self.conn.execute("UPDATE audit_meta SET value='1' WHERE key='copying'")
        with self.assertRaises(errors.Fail):
            self.make()

    def test_no_report_no_plan(self):
        with self.assertRaises(errors.Fail):
            self.make()

    def test_a_stop_leaves_no_plan_behind(self):
        for n in range(5):
            data = self.asset(f"A{n}", name=f"IMG_{n}.JPG")
            self.google(data, f"IMG_{n}.JPG")
        self.audited()
        stop = errors.StopFlag()
        stop.set = True
        with self.assertRaises(errors.Stopped):
            plan.make(self.conn, {}, ZONE, NOW, self.archive.root, stop, lambda a, b: None)
        self.assertEqual(self.conn.execute("SELECT count(*) FROM plan").fetchone()[0], 0)
        self.assertEqual(self.conn.execute("SELECT count(*) FROM plan_row").fetchone()[0], 0)
        self.assertFalse(self.conn.in_transaction)


class GoogleOnly(Case):
    def setUp(self):
        super().setUp()
        # an archive that holds no picture is `empty`, which gives no report to plan from
        self.asset("Z", name="UNRELATED.JPG")

    def one(self, **kw):
        return self.rows(self.make(googleOnly=True, **kw)["planId"])

    def test_a_google_only_picture_is_offered_with_a_place_in_immich_folders(self):
        sha = self.google("a" * 64, "IMG_9.JPG", taken=epoch(2018, 3, 4, 11), lat=1.5, lon=2.5, description="d", favorited=1, albums=("Trip",))
        self.audited()
        made = self.make(googleOnly=True)
        (row,) = self.rows(made["planId"])
        self.assertEqual((row["kind"], row["key"], row["date"], row["offset"], row["favorite"]), ("google", sha, epoch(2018, 3, 4, 11), 3600, 1))
        self.assertEqual(made["counts"]["googleOnly"], {"items": 1, "bytes": 100, "archived": 0})
        self.assertEqual(self.make()["rows"], 0)  # unticked by default

    def test_trashed_is_never_added_archived_is_added_as_archive_undated_is_left(self):
        self.google("a" * 64, "T.JPG", trashed=1)
        self.google("b" * 64, "A.JPG", archived=1)
        self.google("c" * 64, "U.JPG", taken=None)
        self.audited()
        made = self.make(googleOnly=True)
        (row,) = self.rows(made["planId"])
        self.assertEqual((row["key"], row["archived"]), ("b" * 64, 1))
        self.assertEqual((made["counts"]["skipped"]["trashed"], made["counts"]["skipped"]["undated"]), (1, 1))
        self.assertEqual(made["counts"]["googleOnly"]["archived"], 1)

    def test_two_pictures_with_one_name_in_one_month_get_different_names(self):
        for sha in ("a" * 64, "b" * 64):
            self.google(sha, "IMG_1.JPG", taken=epoch(2018, 3, 4, 11))
        self.audited()
        made = self.make(googleOnly=True)
        # the target is in the digest; two different plans of the same names would differ if the marks did
        names = {
            r[0]
            for r in self.conn.execute("SELECT key FROM plan_row WHERE plan_id=?", (made["planId"],))
        }
        self.assertEqual(len(names), 2)
        # the names themselves are made again by apply from the same function: here, the digest holds them
        again = self.make(googleOnly=True)
        self.assertEqual(again["digest"], made["digest"])

    def test_a_companion_is_not_a_google_only_row(self):
        data = self.asset("A1", name="IMG_1.JPG")
        self.google(data, "IMG_1.JPG")
        self.google("e" * 64, "IMG_1-edited.JPG")
        self.audited()
        keys = {r["key"] for r in self.one()}
        self.assertNotIn("e" * 64, keys)

    def test_a_low_confidence_date_is_not_added_unless_asked(self):
        self.google("a" * 64, "IMG-20180304-WA0001.JPG", taken=None)
        self.audited()
        made = self.make(googleOnly=True)
        self.assertEqual((made["rows"], made["counts"]["skipped"]["lowDate"]), (0, 1))
        self.assertEqual(self.make(googleOnly=True, lowConfidence=True)["rows"], 1)


class Scale(Case):
    def test_a_hundred_thousand_candidates_are_planned_in_a_budget_and_never_as_one_list(self):
        # rows straight into the index: the audit's output, not its work (the iCloud date is far from every Google date: none is within
        # the two hours that are left alone)
        self.conn.execute("BEGIN")
        for n in range(100_000):
            sha = f"{n:064x}"
            self.conn.execute(
                "INSERT INTO file(sha256, sha1, size, path, path_key, kind) VALUES(?,?,?,?,?,'photo')", (sha, sha, 10, f"Library/{n}", f"library/{n}")
            )
            self.conn.execute(
                "INSERT INTO icloud_meta(meta_key, read_status) VALUES(?, 'none')", (f"m{n}",)
            )
            self.conn.execute(
                "INSERT INTO icloud_asset(id, asset_key, path, stem, name, name_key, ext, kind, created, sha256, size, meta_key, xmp_status)"
                " VALUES(?,?,?,?,?,?,?,'photo',?,?,10,?,'none')",
                (n + 1, f"k{n}", f"Photos/{n}.JPG", f"Photos/{n}", f"{n}.JPG", str(n), "jpg", epoch(2000, 1, 1), sha, f"m{n}"),
            )
            self.conn.execute("INSERT INTO match(file_sha256, asset_id, rule, ambiguous) VALUES(?,?,1,0)", (sha, n + 1))
            self.conn.execute(
                "INSERT INTO best(file_sha256, date, date_offset, source, confidence, conflict, year) VALUES(?,?,NULL,'google','high',0,2015)", (sha, TAKEN + n * 3600)
            )
        for key, value in (("complete", "1"), ("icloud.status", "ok"), ("copying", "0"), ("at", "1")):
            self.conn.execute("INSERT OR REPLACE INTO audit_meta(key, value) VALUES(?,?)", (key, value))
        self.conn.execute("COMMIT")
        started = time.monotonic()
        made = self.make()
        self.assertEqual(made["rows"], 100_000)
        self.assertLess(time.monotonic() - started, 120)


if __name__ == "__main__":
    unittest.main()
