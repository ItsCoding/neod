import calendar
import errno
import os
import random
import struct
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import craft
import errors
import files
import index
import media


def epoch(y, mo, d, h=0, mi=0, s=0):
    return calendar.timegm((y, mo, d, h, mi, s, 0, 0, 0))


class Parsers(unittest.TestCase):
    def test_exif_dates(self):
        self.assertEqual(media.parse_exif_date("2019:05:10 12:34:56"), epoch(2019, 5, 10, 12, 34, 56))
        self.assertEqual(media.parse_exif_date("2019-05-10 12:34:56"), epoch(2019, 5, 10, 12, 34, 56))
        for bad in ("0000:00:00 00:00:00", "2019:13:10 12:34:56", "2019:05:32 12:34:56", "2019:05:10 25:00:00", "", None, "garbage garbage garbage", "2019:05:10", 5):
            self.assertIsNone(media.parse_exif_date(bad), bad)

    def test_offsets(self):
        self.assertEqual(media.parse_offset("+02:00"), 7200)
        self.assertEqual(media.parse_offset("-0530"), -19800)
        self.assertEqual(media.parse_offset("Z"), 0)
        for bad in ("", "02:00", "+99:00", "+02:75", None, "+2", "x" * 10):
            self.assertIsNone(media.parse_offset(bad), bad)

    def test_iso8601_with_apple_offsets(self):
        self.assertEqual(media.parse_iso8601("2019-05-10T12:34:56+0200"), (epoch(2019, 5, 10, 12, 34, 56), 7200))
        self.assertEqual(media.parse_iso8601("2019-05-10T12:34:56.123-07:00"), (epoch(2019, 5, 10, 12, 34, 56), -25200))
        self.assertEqual(media.parse_iso8601("2019-05-10T12:34:56"), (epoch(2019, 5, 10, 12, 34, 56), None))
        self.assertIsNone(media.parse_iso8601("not a date at all!!"))

    def test_iso6709(self):
        self.assertEqual(media.parse_iso6709("+37.7749-122.4194+012.3/"), (37.7749, -122.4194))
        self.assertEqual(media.parse_iso6709("-33.8688+151.2093/"), (-33.8688, 151.2093))
        lat, lon = media.parse_iso6709("+4730.0+00830.0/")
        self.assertAlmostEqual(lat, 47.5)
        self.assertAlmostEqual(lon, 8.5)
        for bad in ("", "x", "+0.0+0.0/", "+95.0+10.0/", "+10.0/", "+a.b+c.d/"):
            self.assertIsNone(media.parse_iso6709(bad), bad)


class Files(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.root = Path(self.dir.name)

    def tearDown(self):
        self.dir.cleanup()

    def write(self, name, data):
        path = self.root / name
        path.write_bytes(data)
        return path

    def test_a_jpeg_with_original_date_offset_place_description_and_size(self):
        path = self.write(
            "a.jpg",
            craft.exif_jpeg(
                original="2019:05:10 12:34:56",
                offset="+02:00",
                lat=("S", (33.0, 52.0, 7.0)),
                lon=("W", (70.0, 40.0, 0.0)),
                description="Sunset at the lake",
                size=(4000, 3000),
            ),
        )
        got = media.read(path, "jpeg", "a.jpg")
        self.assertEqual(got["status"], "ok")
        self.assertEqual(got["date"], epoch(2019, 5, 10, 12, 34, 56) - 7200)
        self.assertEqual(got["offset"], 7200)
        self.assertEqual(got["source"], "DateTimeOriginal")
        self.assertAlmostEqual(got["lat"], -(33 + 52 / 60 + 7 / 3600), places=3)
        self.assertAlmostEqual(got["lon"], -(70 + 40 / 60), places=3)
        self.assertEqual(got["description"], "Sunset at the lake")
        self.assertEqual((got["width"], got["height"]), (4000, 3000))

    def test_a_date_without_an_offset_is_the_wall_clock_with_no_offset(self):
        got = media.read(self.write("a.jpg", craft.exif_jpeg(original="2019:12:31 23:59:59")), "jpeg", "a.jpg")
        self.assertEqual(got["date"], epoch(2019, 12, 31, 23, 59, 59))
        self.assertIsNone(got["offset"])

    def test_the_digitized_date_is_used_when_there_is_no_original(self):
        got = media.read(self.write("a.jpg", craft.exif_jpeg(digitized="2018:01:02 03:04:05")), "jpeg", "a.jpg")
        self.assertEqual((got["date"], got["source"]), (epoch(2018, 1, 2, 3, 4, 5), "CreateDate"))

    def test_a_zero_date_is_none_and_the_size_comes_from_the_frame(self):
        got = media.read(self.write("a.jpg", craft.exif_jpeg(original="0000:00:00 00:00:00", frame=(800, 600))), "jpeg", "a.jpg")
        self.assertIsNone(got["date"])
        self.assertEqual((got["width"], got["height"]), (800, 600))

    def test_a_png_without_exif_has_a_size_and_no_date(self):
        png = b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + (1280).to_bytes(4, "big") + (720).to_bytes(4, "big") + b"\x08\x06\x00\x00\x00" + b"\x00" * 20
        got = media.read(self.write("a.png", png), "png", "a.png")
        self.assertEqual((got["width"], got["height"], got["date"]), (1280, 720, None))
        self.assertEqual(got["status"], "ok")

    def test_a_gif_has_its_size(self):
        gif = b"GIF89a" + (320).to_bytes(2, "little") + (200).to_bytes(2, "little") + b"\x00" * 10
        self.assertEqual(media.read(self.write("a.gif", gif), "gif", "a.gif")["width"], 320)

    def test_a_heic_has_date_and_pixel_size(self):
        data = craft.heic(width=4032, height=3024, original="2020:02:29 08:00:00", offset="+01:00")
        got = media.read(self.write("a.heic", data), "heic", "a.heic")
        self.assertEqual(got["date"], epoch(2020, 2, 29, 8, 0, 0) - 3600)
        self.assertEqual((got["width"], got["height"]), (4032, 3024))

    def test_a_heic_without_exif_still_has_its_size(self):
        data = craft.heic(width=100, height=50)
        got = media.read(self.write("a.heic", data), "heic", "a.heic")
        self.assertEqual((got["width"], got["height"], got["date"]), (100, 50, None))

    def test_a_motion_photo_is_marked_by_its_xmp_or_its_name(self):
        marked = craft.exif_jpeg(original="2019:05:10 12:34:56", extra_xmp=b'<x:xmpmeta GCamera:MicroVideo="1"/>')
        self.assertEqual(media.read(self.write("a.jpg", marked), "jpeg", "a.jpg")["motion"], 1)
        plain = craft.exif_jpeg(original="2019:05:10 12:34:56")
        self.assertEqual(media.read(self.write("b.jpg", plain), "jpeg", "b.jpg")["motion"], 0)
        self.assertEqual(media.read(self.write("c.jpg", plain), "jpeg", "MVIMG_2019.jpg")["motion"], 1)
        self.assertEqual(media.read(self.write("d.jpg", plain), "jpeg", "PXL_1.MP.jpg")["motion"], 1)

    def test_garbage_is_unreadable_or_empty_never_an_exception(self):
        for data in (b"", b"\xff\xd8\xff", b"\xff\xd8" + b"\xff\xe1\xff\xff" + b"Exif\x00\x00" + b"x" * 100, b"\x00" * 1000, b"II*\x00" + b"\xff" * 100):
            got = media.read(self.write("g.jpg", data), "jpeg", "g.jpg")
            self.assertIn(got["status"], ("none", "ok", "unreadable", "refused"))
        # a file that is gone is the machine's failure, not a fact about the file: it is raised, never remembered
        with self.assertRaises(FileNotFoundError):
            media.read(self.root / "missing.jpg", "jpeg", "m.jpg")

    def test_the_read_budget_of_a_jpeg_is_enforced(self):
        # an APP1 segment that claims more than the budget
        app1 = b"Exif\x00\x00" + b"II*\x00\x08\x00\x00\x00" + b"\x00" * 20
        data = b"\xff\xd8\xff\xe1" + (60000).to_bytes(2, "big") + app1 + b"\x00" * 70000
        path = self.write("a.jpg", data)
        with mock.patch.object(media, "JPEG_BUDGET", 1000):
            got = media.read(path, "jpeg", "a.jpg")
        self.assertIn(got["status"], ("refused", "none", "unreadable"))

    def test_a_reader_spy_sees_no_more_than_the_budget(self):
        used = []
        real = media.Budget

        class Spy(real):
            def __init__(self, fp, limit):
                super().__init__(fp, limit)
                used.append(self)

        data = craft.exif_jpeg(original="2019:05:10 12:34:56") + b"\x00" * (3 * 1024 * 1024)
        with mock.patch.object(media, "Budget", Spy):
            media.read(self.write("a.jpg", data), "jpeg", "a.jpg")
        self.assertTrue(used)
        for spy in used:
            self.assertLessEqual(spy.used, media.JPEG_BUDGET)
        self.assertLess(max(spy.used for spy in used), 100_000)  # the file is 3 MiB

    def test_a_parser_that_never_ends_is_stopped(self):
        import exifread

        def forever(*a, **k):
            while True:
                pass

        with mock.patch.object(exifread, "process_file", forever), mock.patch.object(media, "SECONDS_PER_READ", 0.2):
            got = media.read(self.write("a.jpg", craft.exif_jpeg(original="2019:05:10 12:34:56")), "jpeg", "a.jpg")
        # not "refused": that is remembered for good, and a slow share is not a fact about the file
        self.assertEqual(got["status"], "slow")


class Videos(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.root = Path(self.dir.name)

    def tearDown(self):
        self.dir.cleanup()

    def read(self, data, name="a.mp4"):
        path = self.root / name
        path.write_bytes(data)
        return media.read(path, "bmff", name)

    def test_a_quicktime_creation_date_with_offset_and_location(self):
        got = self.read(craft.mp4(created_unix=epoch(2019, 5, 10, 10, 34, 56), creationdate="2019-05-10T12:34:56+0200", location="+47.5-008.5+400.0/"), "a.mov")
        self.assertEqual(got["source"], "quicktime.creationdate")
        self.assertEqual(got["date"], epoch(2019, 5, 10, 12, 34, 56) - 7200)
        self.assertEqual(got["offset"], 7200)
        self.assertEqual((got["lat"], got["lon"]), (47.5, -8.5))
        self.assertEqual(got["duration_ms"], 5000)

    def test_the_mvhd_creation_time_is_utc_and_medium(self):
        got = self.read(craft.mp4(created_unix=epoch(2018, 3, 4, 5, 6, 7)))
        self.assertEqual((got["date"], got["offset"], got["source"]), (epoch(2018, 3, 4, 5, 6, 7), 0, "mvhd"))

    def test_a_version_1_mvhd(self):
        got = self.read(craft.mp4(created_unix=epoch(2018, 3, 4, 5, 6, 7), version=1))
        self.assertEqual(got["date"], epoch(2018, 3, 4, 5, 6, 7))

    def test_a_duration_that_no_video_has_is_none_and_the_index_takes_the_file(self):
        for duration, timescale in ((2**63, 1), (2**64 - 1, 1), (10**18, 7)):
            data = craft.mp4(created_unix=epoch(2018, 3, 4, 5, 6, 7), version=1, duration=duration)
            self.assertIsNone(self.read(data)["duration_ms"], (duration, timescale))
        self.assertEqual(self.read(craft.mp4(created_unix=epoch(2018, 3, 4, 5, 6, 7), duration=5000))["duration_ms"], 5000)

    def test_mvhd_zero_or_before_1990_is_no_date(self):
        self.assertIsNone(self.read(craft.mp4(created_unix=None))["date"])
        self.assertIsNone(self.read(craft.mp4(created_unix=epoch(1985, 1, 1)))["date"])
        self.assertEqual(self.read(craft.mp4(created_unix=epoch(1985, 1, 1)))["duration_ms"], 5000)

    def test_a_moov_at_the_end_is_reached_by_seeking_not_by_reading_through(self):
        used = []
        real = media.Budget

        class Spy(real):
            def __init__(self, fp, limit):
                super().__init__(fp, limit)
                used.append(self)

        data = craft.mp4(created_unix=epoch(2018, 3, 4, 5, 6, 7), moov_last=True, filler=6 * 1024 * 1024)
        with mock.patch.object(media, "Budget", Spy):
            got = self.read(data)
        self.assertEqual(got["date"], epoch(2018, 3, 4, 5, 6, 7))
        self.assertLess(max(s.used for s in used), 4096)

    def test_a_location_in_the_user_data_box(self):
        got = self.read(craft.mp4(created_unix=epoch(2018, 3, 4), xyz="+37.7749-122.4194/"))
        self.assertEqual((got["lat"], got["lon"]), (37.7749, -122.4194))

    def test_box_depth_17_is_refused_and_16_is_not(self):
        self.assertEqual(self.read(craft.mp4(created_unix=epoch(2018, 3, 4), nest=14))["status"], "ok")
        got = self.read(craft.mp4(created_unix=epoch(2018, 3, 4), nest=20))
        self.assertEqual(got["status"], "refused")
        self.assertIsNone(got["date"])

    def test_10001_boxes_are_refused(self):
        got = self.read(craft.mp4(created_unix=epoch(2018, 3, 4), many=10_001))
        self.assertEqual(got["status"], "refused")
        self.assertEqual(self.read(craft.mp4(created_unix=epoch(2018, 3, 4), many=5_000))["status"], "ok")

    def test_the_read_budget_is_enforced(self):
        with mock.patch.object(media, "BOX_BUDGET", 64):
            got = self.read(craft.mp4(created_unix=epoch(2018, 3, 4), many=100))
        self.assertEqual(got["status"], "refused")

    def test_garbage_boxes_do_not_raise(self):
        for data in (b"", b"\x00\x00\x00\x08moov", b"\xff\xff\xff\xff" + b"moov" + b"\x00" * 100, b"\x00\x00\x00\x00moov" + b"\x00" * 50, b"\x00\x00\x00\x01moov" + b"\xff" * 8):
            self.assertIn(self.read(data)["status"], ("none", "ok", "refused", "unreadable"))


class Picky:
    """A file the way the kernel sees it on a Linux filesystem: a seek to a negative offset or to one no file can have is `EINVAL`
    (on macOS APFS the same seek just works, so the test makes it picky); `fail_after` reads, then the disk fails with `EIO`."""

    def __init__(self, real, fail_after=None, fail_close=False):
        self.real = real
        self.reads = 0
        self.fail_after = fail_after
        self.fail_close = fail_close

    def read(self, size=-1):
        self.reads += 1
        if self.fail_after is not None and self.reads > self.fail_after:
            raise OSError(errno.EIO, "Input/output error")
        return self.real.read(size)

    def seek(self, offset, whence=0):
        if offset < 0 or offset > 2**40:
            raise OSError(errno.EINVAL, "Invalid argument")
        return self.real.seek(offset, whence)

    def tell(self):
        return self.real.tell()

    def fileno(self):
        return self.real.fileno()

    def close(self):
        self.real.close()
        if self.fail_close:
            raise OSError(errno.ENOTCONN, "Transport endpoint is not connected")

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


def picky(fail_after=None, fail_close=False):
    real = files.open_regular
    return mock.patch.object(files, "open_regular", lambda path, root=None: Picky(real(path, root), fail_after, fail_close))


def heic_running_past_any_file(size64=2**62):
    """A HEIC with a `free` box in front of `meta` that says it is 2^62 bytes long: the parser skips it by seeking, and the
    kernel says `EINVAL` (this is how a bit flip in a box size reached exifread's seek)."""
    base = craft.heic(original="2019:05:10 12:34:56")
    ftyp = struct.unpack(">I", base[:4])[0]
    return base[:ftyp] + struct.pack(">I", 1) + b"free" + struct.pack(">Q", size64) + base[ftyp:]


FUZZ = int(os.environ.get("TAKEOUT_FUZZ", "400"))


class TheFileSystemAndTheFile(unittest.TestCase):
    """An `OSError` raised under a parser by the file's own bytes is that file's damage; one that comes from reading the source
    (the disk, the share) is the machine's. Told by where it was raised (spec lesson 1)."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.root = Path(self.dir.name)

    def tearDown(self):
        self.dir.cleanup()

    def write(self, name, data):
        path = self.root / name
        path.write_bytes(data)
        return path

    def test_a_heic_that_makes_the_parser_seek_where_no_file_goes_is_unreadable(self):
        for size64 in (2**62, 2**41, 2**63 - 100):
            for name, family in (("a.heic", "heic"), ("a.jpg", None)):
                path = self.write(name, heic_running_past_any_file(size64))
                with picky():
                    got = media.read(path, family, name)
                self.assertIn(got["status"], ("unreadable", "none"), (size64, name))

    def test_a_negative_or_absurd_offset_is_a_value_error_not_an_oserror(self):
        path = self.write("a.bin", b"x" * 100)
        with picky(), files.open_regular(path) as raw:
            guard = media.Guard(raw)
            for offset in (-1, -(2**40), 2**63, 2**41):
                with self.assertRaises(ValueError):
                    guard.seek(offset)
            self.assertEqual(guard.seek(10), 10)
            self.assertIsNone(guard.failed)

    def test_the_disk_failing_under_the_parser_is_the_machines_even_when_the_parser_keeps_going(self):
        path = self.write("a.jpg", craft.exif_jpeg(original="2019:05:10 12:34:56"))
        for after in (0, 1, 2):
            with picky(fail_after=after), self.assertRaises(OSError) as raised:
                media.read(path, "jpeg", "a.jpg")
            self.assertEqual(raised.exception.errno, errno.EIO, after)
        mp4 = self.write("a.mp4", craft.mp4(created_unix=1589106896, duration=5000))
        with picky(fail_after=0), self.assertRaises(OSError) as raised:
            media.read(mp4, "bmff", "a.mp4")
        self.assertEqual(raised.exception.errno, errno.EIO)

    def test_flipped_bits_never_make_an_oserror_of_the_files_own_bytes(self):
        rng = random.Random(20261223)
        bases = [
            craft.mp4(created_unix=1589106896, duration=5000, creationdate="2020-05-10T12:34:56+0200", location="+47.5+008.5/"),
            craft.mp4(created_unix=1589106896, version=1, nest=3, many=5),
            craft.exif_jpeg(original="2020:05:10 12:34:56", offset="+02:00"),
            craft.heic(),
            heic_running_past_any_file(),
        ]
        escaped = []
        path = self.root / "f.bin"
        with picky():
            for number in range(FUZZ * 10):
                data = bytearray(rng.choice(bases))
                for _ in range(rng.randint(1, 6)):
                    at = rng.randrange(len(data))
                    if rng.random() < 0.7:
                        data[at] ^= 1 << rng.randrange(8)
                    else:
                        data[at : at + 8] = rng.choice([b"\xff" * 8, b"\x00" * 8, b"\x7f" + b"\xff" * 7, b"\x80" + b"\x00" * 7])
                path.write_bytes(bytes(data))
                try:
                    media.read(path, None, rng.choice(["a.mp4", "a.jpg", "a.heic", "a.mov"]))
                except BaseException as error:  # noqa: BLE001 - this is what is counted
                    escaped.append((number, type(error).__name__))
        self.assertEqual(escaped, [])

    def test_a_folder_that_is_a_link_is_not_walked_when_a_root_is_named(self):
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "a.jpg").write_bytes(craft.exif_jpeg(original="2019:05:10 12:34:56"))
        share = self.root / "share"
        (share / "Photos").mkdir(parents=True)
        (share / "Photos" / "2020").symlink_to(outside)
        got = media.read(share / "Photos" / "2020" / "a.jpg", "jpeg", "a.jpg", share)
        self.assertEqual(got["status"], "unreadable")
        self.assertIsNone(got["date"])
        # the same file through a real folder is read
        (share / "Photos" / "2021").mkdir()
        (share / "Photos" / "2021" / "a.jpg").write_bytes((outside / "a.jpg").read_bytes())
        self.assertEqual(media.read(share / "Photos" / "2021" / "a.jpg", "jpeg", "a.jpg", share)["status"], "ok")
        with self.assertRaises(FileNotFoundError):
            media.read(share / "Photos" / "2022" / "a.jpg", "jpeg", "a.jpg", share)
        with self.assertRaises(files.NotRegular):
            files.open_regular(share / ".." / "outside" / "a.jpg", share)

    def test_a_file_that_fails_to_close_after_it_was_parsed_is_the_machines_not_unreadable(self):
        path = self.write("a.jpg", craft.exif_jpeg(original="2019:05:10 12:34:56"))
        with picky(fail_close=True), self.assertRaises(OSError) as raised:
            media.read(path, "jpeg", "a.jpg")
        self.assertEqual(raised.exception.errno, errno.ENOTCONN)

    def test_a_close_that_fails_is_not_remembered_by_the_run(self):
        (self.root / "Library").mkdir()
        conn = index.open(self.root / "index.sqlite")
        conn.execute("INSERT INTO part(id, name, size, mtime_ns, head_sha256, type, status) VALUES(1,'p',1,1,'h','zip','new')")
        (self.root / "Library" / "a.jpg").write_bytes(craft.exif_jpeg(original="2019:05:10 12:34:56"))
        conn.execute("INSERT INTO file(sha256, sha1, size, path, path_key, kind, family) VALUES('aa','a',1,'Library/a.jpg','library/a.jpg','photo','jpeg')")
        conn.execute("INSERT INTO occurrence(file_sha256, part_id, entry_name, folder, name) VALUES('aa',1,'x','','a.jpg')")
        with picky(fail_close=True), self.assertRaises(errors.Fail) as raised:
            media.run(conn, self.root)
        self.assertEqual(raised.exception.code, "storage_unavailable")
        self.assertIsNone(conn.execute("SELECT read_status FROM file").fetchone()[0])
        self.assertEqual(media.run(conn, self.root), 1)  # the next run reads it
        self.assertEqual(conn.execute("SELECT read_status FROM file").fetchone()[0], "ok")
        conn.close()

    def test_a_file_that_was_too_slow_is_not_remembered_and_is_tried_again(self):
        (self.root / "Library").mkdir()
        conn = index.open(self.root / "index.sqlite")
        conn.execute("INSERT INTO part(id, name, size, mtime_ns, head_sha256, type, status) VALUES(1,'p',1,1,'h','zip','new')")
        (self.root / "Library" / "a.jpg").write_bytes(craft.exif_jpeg(original="2019:05:10 12:34:56"))
        conn.execute("INSERT INTO file(sha256, sha1, size, path, path_key, kind, family) VALUES('aa','a',1,'Library/a.jpg','library/a.jpg','photo','jpeg')")
        conn.execute("INSERT INTO occurrence(file_sha256, part_id, entry_name, folder, name) VALUES('aa',1,'x','','a.jpg')")
        import exifread

        def forever(*a, **k):
            while True:
                pass

        with mock.patch.object(exifread, "process_file", forever), mock.patch.object(media, "SECONDS_PER_READ", 0.2):
            media.run(conn, self.root)
        self.assertIsNone(conn.execute("SELECT read_status FROM file").fetchone()[0])
        self.assertEqual(media.run(conn, self.root), 1)
        self.assertEqual(conn.execute("SELECT read_status FROM file").fetchone()[0], "ok")
        conn.close()

    def test_a_share_that_is_gone_is_still_the_machines(self):
        with self.assertRaises(FileNotFoundError):
            media.read(self.root / "gone.jpg", "jpeg", "gone.jpg")

    def test_one_damaged_heic_does_not_fail_the_run(self):
        root = self.root
        (root / "Library").mkdir()
        conn = index.open(root / "index.sqlite")
        conn.execute("INSERT INTO part(id, name, size, mtime_ns, head_sha256, type, status) VALUES(1,'p',1,1,'h','zip','new')")
        for n, data in enumerate((heic_running_past_any_file(), craft.exif_jpeg(original="2019:05:10 12:34:56"))):
            name = f"{n}.heic" if n == 0 else f"{n}.jpg"
            (root / "Library" / name).write_bytes(data)
            conn.execute("INSERT INTO file(sha256, sha1, size, path, path_key, kind) VALUES(?,?,1,?,?,'photo')", (f"a{n}", f"a{n}", f"Library/{name}", f"library/{name}"))
            conn.execute("INSERT INTO occurrence(file_sha256, part_id, entry_name, folder, name) VALUES(?,1,'x','',?)", (f"a{n}", name))
        with picky():
            self.assertEqual(media.run(conn, root), 2)
        self.assertEqual(conn.execute("SELECT read_status FROM file ORDER BY sha256").fetchall(), [("unreadable",), ("ok",)])
        conn.close()


class Library(unittest.TestCase):
    def test_files_are_read_once_in_their_life(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "Library").mkdir()
            (root / "Library" / "a.jpg").write_bytes(craft.exif_jpeg(original="2019:05:10 12:34:56"))
            (root / "Library" / "b.json").write_bytes(b"{}")
            conn = index.open(root / "index.sqlite")
            conn.execute("INSERT INTO part(id, name, size, mtime_ns, head_sha256, type, status) VALUES(1,'p',1,1,'h','zip','new')")
            conn.execute("INSERT INTO file(sha256, sha1, size, path, path_key, kind, family) VALUES('aa','a',1,'Library/a.jpg','library/a.jpg','photo','jpeg')")
            conn.execute("INSERT INTO file(sha256, sha1, size, path, path_key, kind) VALUES('bb','b',1,'Library/b.json','library/b.json','json')")
            conn.execute("INSERT INTO occurrence(file_sha256, part_id, entry_name, folder, name) VALUES('aa',1,'x','','a.jpg')")
            self.assertEqual(media.run(conn, root), 1)
            row = conn.execute("SELECT embedded_date, embedded_source, read_status FROM file WHERE sha256='aa'").fetchone()
            self.assertEqual(row, (epoch(2019, 5, 10, 12, 34, 56), "DateTimeOriginal", "ok"))
            self.assertIsNone(conn.execute("SELECT read_status FROM file WHERE sha256='bb'").fetchone()[0])
            self.assertEqual(media.run(conn, root), 0)
            conn.close()

    def _one(self, tmp, make):
        root = Path(tmp)
        (root / "Library").mkdir()
        make(root / "Library" / "a.jpg")
        conn = index.open(root / "index.sqlite")
        conn.execute("INSERT INTO part(id, name, size, mtime_ns, head_sha256, type, status) VALUES(1,'p',1,1,'h','zip','new')")
        conn.execute("INSERT INTO file(sha256, sha1, size, path, path_key, kind, family) VALUES('aa','a',1,'Library/a.jpg','library/a.jpg','photo','jpeg')")
        conn.execute("INSERT INTO occurrence(file_sha256, part_id, entry_name, folder, name) VALUES('aa',1,'x','','a.jpg')")
        return root, conn

    def test_a_symlink_in_the_copy_is_unreadable_not_followed(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "elsewhere.jpg"
            target.write_bytes(craft.exif_jpeg(original="2019:05:10 12:34:56"))
            root, conn = self._one(tmp, lambda p: p.symlink_to(target))
            media.run(conn, root)
            self.assertEqual(conn.execute("SELECT read_status, embedded_date FROM file").fetchone(), ("unreadable", None))
            conn.close()

    def test_a_file_that_is_gone_fails_the_run_and_is_not_remembered(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, conn = self._one(tmp, lambda p: None)
            with self.assertRaises(errors.Fail) as raised:
                media.run(conn, root)
            self.assertEqual(raised.exception.code, "storage_unavailable")
            self.assertIsNone(conn.execute("SELECT read_status FROM file").fetchone()[0])
            conn.close()

    def test_a_stop_keeps_what_was_read(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "Library").mkdir()
            conn = index.open(root / "index.sqlite")
            conn.execute("INSERT INTO part(id, name, size, mtime_ns, head_sha256, type, status) VALUES(1,'p',1,1,'h','zip','new')")
            for i in range(5):
                (root / "Library" / f"{i}.jpg").write_bytes(craft.exif_jpeg(original=f"2019:05:1{i} 12:34:56"))
                conn.execute("INSERT INTO file(sha256, sha1, size, path, path_key, kind, family) VALUES(?,?,1,?,?,'photo','jpeg')", (f"a{i}", f"a{i}", f"Library/{i}.jpg", f"library/{i}.jpg"))
                conn.execute("INSERT INTO occurrence(file_sha256, part_id, entry_name, folder, name) VALUES(?,1,'x','',?)", (f"a{i}", f"{i}.jpg"))
            stop = errors.StopFlag()

            def tick(done, total):
                if done == 2:
                    stop.set = True

            with self.assertRaises(errors.Stopped):
                media.run(conn, root, stop, tick)
            self.assertEqual(conn.execute("SELECT count(*) FROM file WHERE read_status IS NOT NULL").fetchone()[0], 2)
            self.assertEqual(media.run(conn, root), 3)
            conn.close()


if __name__ == "__main__":
    unittest.main()
