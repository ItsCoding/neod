import calendar
import os
import random
import tempfile
import time
import unittest
import zoneinfo
from pathlib import Path

import best
import index

FUZZ = int(os.environ.get("TAKEOUT_FUZZ", "400"))
ZONE = zoneinfo.ZoneInfo("Europe/Zurich")
NOW = calendar.timegm((2026, 12, 18, 12, 0, 0, 0, 0, 0))


def epoch(y, mo, d, h=0, mi=0, s=0):
    return calendar.timegm((y, mo, d, h, mi, s, 0, 0, 0))


def pick(**row):
    return best.choose(row, ZONE, NOW)


class Rules(unittest.TestCase):
    def test_rule_1_the_original_date_is_high(self):
        got = pick(embedded_date=epoch(2020, 5, 10, 10, 34, 56), embedded_offset=7200, embedded_source="DateTimeOriginal", taken=epoch(2020, 5, 10, 11), created=epoch(2020, 5, 11))
        self.assertEqual((got["date"], got["offset"], got["source"], got["confidence"], got["conflict"]), (epoch(2020, 5, 10, 10, 34, 56), 7200, "DateTimeOriginal", "high", 0))

    def test_rule_1_a_quicktime_creationdate_counts_too(self):
        got = pick(embedded_date=epoch(2020, 5, 10, 10), embedded_offset=3600, embedded_source="quicktime.creationdate")
        self.assertEqual((got["source"], got["confidence"]), ("quicktime.creationdate", "high"))

    def test_a_date_without_an_offset_is_read_in_the_host_zone(self):
        summer = pick(embedded_date=epoch(2020, 7, 1, 12), embedded_offset=None, embedded_source="DateTimeOriginal")
        winter = pick(embedded_date=epoch(2020, 1, 1, 12), embedded_offset=None, embedded_source="DateTimeOriginal")
        self.assertEqual((summer["date"], summer["offset"]), (epoch(2020, 7, 1, 10), 7200))
        self.assertEqual((winter["date"], winter["offset"]), (epoch(2020, 1, 1, 11), 3600))

    def test_rule_2_google_is_high_and_medium_when_it_is_the_upload_time(self):
        high = pick(taken=epoch(2020, 5, 10), created=epoch(2020, 5, 12))
        self.assertEqual((high["date"], high["source"], high["confidence"]), (epoch(2020, 5, 10), "google", "high"))
        self.assertEqual(pick(taken=epoch(2020, 5, 10), created=epoch(2020, 5, 10) + 60)["confidence"], "medium")
        self.assertEqual(pick(taken=epoch(2020, 5, 10), created=epoch(2020, 5, 10) + 61)["confidence"], "high")
        self.assertEqual(pick(taken=epoch(2020, 5, 10))["confidence"], "high")

    def test_rule_1_beats_rule_2_and_rule_3_comes_after_both(self):
        self.assertEqual(pick(embedded_date=epoch(2020, 5, 10, 10), embedded_offset=0, embedded_source="CreateDate", taken=epoch(2020, 5, 10, 10), created=epoch(2020, 6, 1))["source"], "google")
        got = pick(embedded_date=epoch(2020, 5, 10, 10), embedded_offset=0, embedded_source="CreateDate")
        self.assertEqual((got["source"], got["confidence"]), ("CreateDate", "medium"))
        self.assertEqual(pick(embedded_date=epoch(2020, 5, 10, 10), embedded_offset=0, embedded_source="mvhd")["confidence"], "medium")

    def test_rule_4_and_5_the_file_name(self):
        got = pick(names=[None, "IMG_20200510_123456.jpg"])
        self.assertEqual((got["date"], got["source"], got["confidence"]), (epoch(2020, 5, 10, 10, 34, 56), "filename", "medium"))
        got = pick(names=["IMG-20200510-WA0001.jpg"])
        self.assertEqual((got["date"], got["source"], got["confidence"]), (epoch(2020, 5, 10, 10), "filename-day", "low"))  # noon in Zurich

    def test_a_pixel_name_is_utc_whatever_the_host_zone(self):
        got = pick(names=["PXL_20200510_123456789.jpg"])  # the host is in Zurich: 14:34:56 there
        self.assertEqual((got["date"], got["offset"], got["source"], got["confidence"]), (epoch(2020, 5, 10, 12, 34, 56), 0, "filename", "medium"))

    def test_rule_6_the_modification_time_of_an_unpacked_folder(self):
        export = "20261220T101500Z"
        base = dict(created=epoch(2020, 5, 11), export_id=export)
        got = pick(mtime=epoch(2020, 5, 10, 8), **base)
        self.assertEqual((got["date"], got["source"], got["confidence"]), (epoch(2020, 5, 10, 8), "mtime", "low"))
        # newer than the upload: not a capture date
        self.assertIsNone(pick(mtime=epoch(2020, 5, 12), **base)["date"])
        # in the week before the export: the time the export was made (A11)
        window = dict(created=epoch(2026, 12, 19, 12), export_id=export)
        self.assertIsNone(pick(mtime=epoch(2026, 12, 15), **window)["date"])
        self.assertIsNone(pick(mtime=epoch(2026, 12, 21, 10), **window)["date"])
        # no Google creationTime, or not an unpacked folder: never
        self.assertIsNone(pick(mtime=epoch(2020, 5, 10), export_id=export)["date"])
        self.assertIsNone(pick(created=epoch(2020, 5, 11), export_id=export)["date"])
        self.assertIsNone(pick(mtime=epoch(2020, 5, 10), created=epoch(2020, 5, 11))["date"])

    def test_rule_7_the_icloud_date_is_the_last_resort(self):
        got = pick(icloud=epoch(2020, 5, 10))
        self.assertEqual((got["date"], got["source"], got["confidence"]), (epoch(2020, 5, 10), "icloud", "low"))
        self.assertEqual(pick(icloud=epoch(2020, 5, 10), names=["IMG_20200101_000000.jpg"])["source"], "filename")

    def test_nothing_at_all(self):
        self.assertEqual(pick()["date"], None)
        self.assertEqual(pick(names=[None, "holiday.jpg", ""])["date"], None)

    def test_a_capture_after_the_upload_is_dropped(self):
        got = pick(embedded_date=epoch(2020, 5, 12, 12), embedded_offset=0, embedded_source="DateTimeOriginal", taken=epoch(2020, 5, 10), created=epoch(2020, 5, 11))
        self.assertEqual((got["source"], got["date"]), ("google", epoch(2020, 5, 10)))
        within_a_day = pick(embedded_date=epoch(2020, 5, 12, 0), embedded_offset=0, embedded_source="DateTimeOriginal", created=epoch(2020, 5, 11))
        self.assertEqual(within_a_day["source"], "DateTimeOriginal")

    def test_before_1990_and_after_now_are_dropped(self):
        got = pick(embedded_date=epoch(1989, 12, 31, 23), embedded_offset=0, embedded_source="DateTimeOriginal", taken=epoch(2020, 1, 1))
        self.assertEqual(got["source"], "google")
        self.assertEqual(pick(embedded_date=epoch(1990, 1, 1), embedded_offset=0, embedded_source="DateTimeOriginal")["source"], "DateTimeOriginal")
        self.assertIsNone(pick(embedded_date=NOW + 1, embedded_offset=0, embedded_source="DateTimeOriginal")["date"])
        self.assertEqual(pick(embedded_date=NOW, embedded_offset=0, embedded_source="DateTimeOriginal")["date"], NOW)

    def test_a_conflict_over_an_hour_keeps_rule_1_and_remembers_google(self):
        base = dict(embedded_offset=0, embedded_source="DateTimeOriginal", created=epoch(2020, 6, 1))
        got = pick(embedded_date=epoch(2020, 5, 10, 10), taken=epoch(2020, 5, 10, 11, 0, 1), **base)
        self.assertEqual((got["source"], got["conflict"], got["other_date"], got["other_source"]), ("DateTimeOriginal", 1, epoch(2020, 5, 10, 11, 0, 1), "google"))
        self.assertEqual(pick(embedded_date=epoch(2020, 5, 10, 10), taken=epoch(2020, 5, 10, 11), **base)["conflict"], 0)
        self.assertEqual(pick(embedded_date=epoch(2020, 5, 10, 10), taken=epoch(2020, 5, 10, 9), **base)["conflict"], 0)

    def test_new_years_eve_with_an_offset(self):
        # 2021-01-01 00:30 in +02:00 is still 2020 in UTC; the year of the photo is the year on its own clock
        instant = epoch(2020, 12, 31, 22, 30)
        got = pick(embedded_date=instant, embedded_offset=7200, embedded_source="DateTimeOriginal")
        self.assertEqual(best.year_of(got["date"], got["offset"], ZONE), 2021)
        self.assertEqual(best.year_of(instant, None, ZONE), 2020)  # Zurich is +01:00 in winter: 23:30, still 2020
        self.assertEqual(best.year_of(epoch(2020, 12, 31, 23, 30), None, ZONE), 2021)
        self.assertEqual(best.year_of(epoch(2020, 12, 31, 22, 30), 0, ZONE), 2020)

    def test_values_the_calendar_cannot_hold_never_raise(self):
        for value in (2**62, -(2**62), 10**30, True, 1.5, "x"):
            pick(embedded_date=value, embedded_offset=None, embedded_source="DateTimeOriginal", taken=value, created=value, icloud=value, mtime=value, export_id="20261220T101500Z")
        self.assertIsNone(best.year_of(2**62, None, ZONE))


class Names(unittest.TestCase):
    CASES = {
        "IMG_20200510_123456.jpg": ("time", (2020, 5, 10, 12, 34, 56)),
        "VID_20200510_123456.mp4": ("time", (2020, 5, 10, 12, 34, 56)),
        "MVIMG_20200510_123456.jpg": ("time", (2020, 5, 10, 12, 34, 56)),
        "img_20200510_123456(1).jpg": ("time", (2020, 5, 10, 12, 34, 56)),
        "PXL_20200510_123456789.jpg": ("utc", (2020, 5, 10, 12, 34, 56)),
        "PXL_20200510_123456789.MP.jpg": ("utc", (2020, 5, 10, 12, 34, 56)),
        "Screenshot_20200510-123456.png": ("time", (2020, 5, 10, 12, 34, 56)),
        "Screenshot_2020-05-10-12-34-56.png": ("time", (2020, 5, 10, 12, 34, 56)),
        "signal-2020-05-10-123456.jpg": ("time", (2020, 5, 10, 12, 34, 56)),
        "signal-2020-05-10-123456-2.jpg": ("time", (2020, 5, 10, 12, 34, 56)),
        "20200510_123456.jpg": ("time", (2020, 5, 10, 12, 34, 56)),
        "PANO_20200510_123456.jpg": ("time", (2020, 5, 10, 12, 34, 56)),
        "IMG-20200510-WA0001.jpg": ("day", (2020, 5, 10, 12)),
        "VID-20200510-WA0099.mp4": ("day", (2020, 5, 10, 12)),
        "PANO_20200510.jpg": ("day", (2020, 5, 10, 12)),
    }
    NOT = ("IMG_20201340_123456.jpg", "IMG_20200230_123456.jpg", "IMG_20200510_256161.jpg", "photo 20200510_123456.jpg", "IMG_2020051_123456.jpg", "IMG-20200510-123.jpg", "", "x" * 2000)

    def test_every_pattern(self):
        for name, (kind, wall) in self.CASES.items():
            self.assertEqual(best.filename_date(name), (kind, epoch(*wall)), name)

    def test_what_is_not_a_date_is_not(self):
        for name in self.NOT:
            self.assertIsNone(best.filename_date(name), name)
        self.assertIsNone(best.filename_date(None))
        self.assertIsNone(best.filename_date(b"IMG_20200510_123456.jpg"))

    def test_digits_are_ascii_digits(self):
        self.assertIsNone(best.filename_date("IMG_٢٠٢٠٠٥١٠_123456.jpg"))

    def test_every_pattern_is_fast_on_hostile_input(self):
        # the limit catches backtracking (minutes at these sizes) and leaves a busy machine room
        pieces = ["1" * 8 + "_", "_" * 8, "IMG_" * 4, "2020" * 4, "-", "0", "WA", "PXL_20200510_12345", "Screenshot_", "signal-2020-05-"]
        for size in (64 * 1024, 4 * 1024 * 1024):
            for piece in pieces + ["IMG_20200510_12345"]:
                text = (piece * (size // len(piece) + 1))[:size]
                for pattern in best.TIME + best.DAY_ONLY:
                    started = time.perf_counter()
                    pattern.match(text)
                    self.assertLess(time.perf_counter() - started, 1.0, (pattern.pattern, piece, size))
                started = time.perf_counter()
                best.filename_date(text)
                self.assertLess(time.perf_counter() - started, 1.0, (piece, size))

    def test_the_end_of_a_long_input_is_never_looked_at(self):
        self.assertIsNone(best.filename_date("x" * 5000 + "IMG_20200510_123456.jpg"))
        self.assertIsNotNone(best.filename_date("IMG_20200510_123456" + "x" * 5000))


class Run(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.conn = index.open(Path(self._tmp.name) / "index.sqlite")
        self.conn.execute("INSERT INTO part(id, name, size, mtime_ns, head_sha256, type, export_id, status) VALUES(1,'p',1,1,'h','zip','20261220T101500Z','imported')")
        self.count = 0

    def tearDown(self):
        self.conn.close()
        self._tmp.cleanup()

    def add(self, sha, name, kind="photo", embedded=None, offset=None, source=None, taken=None, created=None, mtime_ns=None, title=None, ambiguous=0):
        self.count += 1
        self.conn.execute(
            "INSERT INTO file(sha256, sha1, size, path, path_key, kind, embedded_date, embedded_offset, embedded_source) VALUES(?,?,1,?,?,?,?,?,?)",
            (sha, sha, f"L/{sha}", f"l/{sha}", kind, embedded, offset, source),
        )
        self.conn.execute("INSERT INTO occurrence(id, file_sha256, part_id, entry_name, folder, name, mtime_ns) VALUES(?,?,1,'x','',?,?)", (self.count, sha, name, mtime_ns))
        if taken is not None or created is not None or title is not None:
            self.conn.execute("INSERT INTO sidecar(id, path, folder, base, title, taken, created, raw_status) VALUES(?,?,?,?,?,?,?,'ok')", (self.count, f"{sha}.json", "", sha, title, taken, created))
            self.conn.execute("INSERT INTO pairing(sidecar_id, occurrence_id, file_sha256, rule, ambiguous) VALUES(?,?,?,1,?)", (self.count, self.count, sha, ambiguous))

    def rows(self):
        return {r[0]: r[1:] for r in self.conn.execute("SELECT file_sha256, date, source, confidence, conflict, year FROM best")}

    def test_every_photo_and_video_gets_a_row_and_json_does_not(self):
        self.add("a", "IMG_20200510_123456.jpg")
        self.add("b", "holiday.mp4", kind="video", taken=epoch(2020, 6, 1), created=epoch(2020, 6, 2))
        self.add("c", "x.json", kind="json")
        self.add("d", "none.jpg")
        self.assertFalse(best.run(self.conn, "Europe/Zurich", NOW))
        self.assertEqual(
            self.rows(),
            {
                "a": (epoch(2020, 5, 10, 10, 34, 56), "filename", "medium", 0, 2020),
                "b": (epoch(2020, 6, 1), "google", "high", 0, 2020),
                "d": (None, None, None, 0, None),
            },
        )

    def test_the_title_of_the_json_is_read_before_the_name_in_the_archive(self):
        self.add("a", "renamed.jpg", taken=None, created=epoch(2020, 6, 1), title="IMG_20200510_123456.jpg")
        best.run(self.conn, "Europe/Zurich", NOW)
        self.assertEqual(self.rows()["a"][1], "filename")

    def test_an_ambiguous_pairing_gives_no_google_date(self):
        self.add("a", "x.jpg", taken=epoch(2020, 6, 1), created=epoch(2020, 6, 2), ambiguous=1)
        best.run(self.conn, "Europe/Zurich", NOW)
        self.assertIsNone(self.rows()["a"][0])

    def test_the_matched_icloud_asset_gives_the_last_rule(self):
        self.add("a", "x.jpg")
        self.conn.execute("INSERT INTO icloud_asset(id, asset_key, path, stem, name, name_key, ext, kind, created, size, xmp_status) VALUES(1,'k','p','p','x.jpg','x','jpg','photo',?,1,'none')", (epoch(2020, 7, 1),))
        self.conn.execute("INSERT INTO match(file_sha256, asset_id, rule, ambiguous) VALUES('a',1,2,0)")
        best.run(self.conn, "Europe/Zurich", NOW)
        self.assertEqual(self.rows()["a"], (epoch(2020, 7, 1), "icloud", "low", 0, 2020))

    def test_the_modification_time_counts_only_for_an_unpacked_folder(self):
        self.add("a", "x.jpg", taken=None, created=epoch(2020, 5, 11), mtime_ns=epoch(2020, 5, 10, 8) * 1_000_000_000)
        self.add("b", "y.jpg", taken=None, created=epoch(2020, 5, 11))
        best.run(self.conn, "Europe/Zurich", NOW)
        self.assertEqual(self.rows()["a"][1:3], ("mtime", "low"))
        self.assertIsNone(self.rows()["b"][0])

    def test_an_unknown_zone_falls_back_to_utc_and_says_so(self):
        self.add("a", "IMG_20200510_123456.jpg")
        self.assertTrue(best.run(self.conn, "Not/AZone", NOW))
        self.assertEqual(self.rows()["a"][0], epoch(2020, 5, 10, 12, 34, 56))

    def test_a_second_run_replaces_the_first(self):
        self.add("a", "IMG_20200510_123456.jpg")
        best.run(self.conn, "Europe/Zurich", NOW)
        best.run(self.conn, "Europe/Zurich", NOW)
        self.assertEqual(self.conn.execute("SELECT count(*) FROM best").fetchone()[0], 1)

    def test_many_files_are_paged(self):
        for n in range(1300):
            self.add(f"s{n:05}", f"IMG_20200510_{n % 24:02}0000.jpg")
        seen = []
        best.run(self.conn, "UTC", NOW, tick=lambda done, total: seen.append((done, total)))
        self.assertEqual(self.conn.execute("SELECT count(*) FROM best").fetchone()[0], 1300)
        self.assertEqual(seen[-1], (1300, 1300))


class Fuzz(unittest.TestCase):
    def test_nothing_escapes_odd_names_and_numbers(self):
        rng = random.Random(20261223)
        alphabet = "IMGVD_-0123456789PXLScreenshotsignalWAPNO.jpg٢ \n\x00\ud800".replace("\ud800", "")
        numbers = [None, 0, -1, 1, 2**31, 2**40, 2**63, -(2**63), 10**20, 1.5, True, "5", epoch(2020, 1, 1), NOW, 631152000]
        escaped = []
        for number in range(FUZZ * 20):
            row = {
                "embedded_date": rng.choice(numbers),
                "embedded_offset": rng.choice([None, 0, 3600, -43200, 10**9, "x"]),
                "embedded_source": rng.choice([None, "DateTimeOriginal", "CreateDate", "mvhd", "other"]),
                "taken": rng.choice(numbers),
                "created": rng.choice(numbers),
                "names": [None, "".join(rng.choice(alphabet) for _ in range(rng.randint(0, 40)))],
                "mtime": rng.choice(numbers),
                "export_id": rng.choice([None, "20261220T101500Z", "x" * 16, "99999999T999999Z"]),
                "icloud": rng.choice(numbers),
            }
            try:
                best.choose(row, ZONE, NOW)
            except BaseException as error:  # noqa: BLE001 - this is what is counted
                escaped.append((number, type(error).__name__))
        self.assertEqual(escaped, [])


if __name__ == "__main__":
    unittest.main()
