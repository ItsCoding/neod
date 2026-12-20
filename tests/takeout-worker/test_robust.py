"""A damaged or crafted part ends as that part (`damaged`, counted as `unreadable` when nobody foresaw it) and the run goes on; the
run's own failures (the machine, the share, the index, a Stop, memory) still end the run. The probes are the shapes review 5 found
(empty and cut tgz, bit rot in a name, in a version, in the directory's offset); the fuzz is a seeded sample of the same kind."""

import errno
import gzip
import io
import os
import random
import re
import sqlite3
import struct
import tarfile
import unittest
import zipfile
from unittest import mock

import craft
import errors
import test_unpack as base
import unpack

BASE = base.BASE
JPEG = base.JPEG
STEM = "takeout-20261220T101500Z-00"


class Run(base.Case):
    def runTest(self):  # lets the fuzz make cases without the unittest runner
        pass

    def put(self, number, ext, data):
        (self.source / f"{STEM}{number}.{ext}").write_bytes(data)

    def good(self, number, name="ok.jpg"):
        data = self.zip({f"{BASE}/Photos from 2015/{name}": JPEG + name.encode()}, number=number)
        return data

    def log(self):
        return self.out.getvalue()


def tgz_of(count=40):
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.GNU_FORMAT) as tf:
        for i in range(count):
            data = JPEG + os.urandom(20000)
            info = tarfile.TarInfo(f"{BASE}/Photos from 2015/p{i}.jpg")
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
    return gzip.compress(raw.getvalue())


def utf8_zip(flip_in):
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(f"{BASE}/Photos from 2015/a.jpg", JPEG)
        zf.writestr(f"{BASE}/Fotos Müller/b.jpg", JPEG + b"b")  # non-ASCII: zipfile sets the UTF-8 flag 0x800
    b = bytearray(out.getvalue())
    target = "Müller".encode()
    i = b.find(target) if flip_in == "local" else b.rfind(target)
    b[i + 1] ^= 0x40  # 0xC3 -> 0x83: a lone continuation byte, one bit of rot
    return bytes(b)


def plain_zip():
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as zf:
        zf.writestr(f"{BASE}/Photos from 2015/z.jpg", JPEG + b"z")
    return out.getvalue()


class Probes(Run):
    def test_an_empty_tgz_is_a_damaged_part_and_the_next_part_is_read(self):
        self.put(1, "tgz", b"")
        self.good(2)
        self.run_import()
        self.assertEqual(self.part_status(), ["damaged", "imported"])
        self.assertEqual(self.statuses(), {"kept": 1})

    def test_a_tgz_cut_in_its_first_block_is_a_part_to_download_again_and_the_next_part_is_read(self):
        self.put(1, "tgz", tgz_of()[:3000])
        self.good(2)
        self.run_import()
        self.assertEqual(self.part_status(), ["incomplete", "imported"])
        self.assertEqual(self.statuses(), {"kept": 1})

    def test_a_tgz_that_is_not_gzip_is_a_damaged_part(self):
        self.put(1, "tgz", b"this is not a gzip file" * 100)
        self.good(2)
        self.run_import()
        self.assertEqual(self.part_status(), ["damaged", "imported"])

    def test_a_bit_of_rot_in_a_utf8_name_of_the_directory_does_not_end_the_survey_or_the_run(self):
        self.put(1, "zip", utf8_zip("cd"))
        self.good(2)
        self.run_import()
        self.assertEqual(self.part_status()[1], "imported")
        self.assertIn(self.part_status()[0], ("incomplete", "damaged"))
        self.assertGreaterEqual(self.statuses().get("kept", 0), 2)

    def test_a_bit_of_rot_in_a_utf8_name_of_a_local_header_refuses_that_entry_only(self):
        self.put(1, "zip", utf8_zip("local"))
        self.good(2)
        self.run_import()
        self.assertEqual(self.part_status()[1], "imported")
        self.assertEqual(self.statuses().get("refused:name"), 1)
        self.assertEqual(self.statuses().get("kept"), 2)  # a.jpg and the other part's photo

    def test_a_version_above_6_3_in_the_directory_does_not_end_the_survey_or_the_run(self):
        z = bytearray(plain_zip())
        z[z.rfind(b"PK\x01\x02") + 6] = 0x40  # extract version 6.4
        self.put(1, "zip", bytes(z))
        self.good(2)
        self.run_import()
        self.assertEqual(self.part_status()[1], "imported")
        self.assertIn(self.part_status()[0], ("incomplete", "damaged"))

    def test_a_bit_flipped_in_the_directory_offset_is_a_part_to_leave_not_a_share_that_failed(self):
        for bit in (8, 12, 16, 20, 24, 28):
            with self.subTest(bit=bit):
                self.tearDown()
                self.setUp()
                z = bytearray(plain_zip())
                eocd = z.rfind(b"PK\x05\x06")
                (offset,) = struct.unpack("<I", z[eocd + 16 : eocd + 20])
                z[eocd + 16 : eocd + 20] = struct.pack("<I", offset ^ (1 << bit))
                self.put(1, "zip", bytes(z))
                self.good(2)
                self.run_import()  # no Fail("storage_unavailable"), no other exception
                self.assertEqual(self.part_status()[1], "imported")
                self.assertIn(self.part_status()[0], ("damaged", "incomplete", "imported"))


class SurveyThatFailed(Run):
    """R6-I1: what an earlier look did not manage never makes a part be skipped whole."""

    def three(self):
        self.zip({f"{BASE}/Photos from 2015/{i}.jpg": JPEG + bytes([i]) for i in range(3)})

    def survey_fails_once(self, error):
        real = unpack.parts_module.survey_zip
        with mock.patch.object(unpack.parts_module, "survey_zip", side_effect=error):
            ordered = self.survey()
        self.assertEqual([(p["status"], p["photos_folder"]) for p in ordered], [("damaged", None)])
        copy = self.archive()
        try:
            unpack.import_parts(self.conn, copy, ordered, self.stop)
        finally:
            copy.close()
        self.assertIs(real, unpack.parts_module.survey_zip)

    def test_a_survey_that_failed_on_the_share_does_not_lose_the_photos(self):
        self.three()
        self.survey_fails_once(OSError(errno.EIO, "Input/output error"))
        self.assertEqual(self.part_status(), ["imported"])
        self.assertEqual(self.statuses(), {"kept": 3})
        self.run_import()  # the next run, with a survey that works
        self.assertEqual(self.part_status(), ["imported"])
        self.assertEqual(self.statuses(), {"kept": 3})

    def test_a_survey_that_failed_in_the_reader_does_not_lose_the_photos(self):
        self.three()
        self.survey_fails_once(KeyError("x"))
        self.assertEqual(self.part_status(), ["imported"])
        self.assertEqual(self.statuses(), {"kept": 3})

    def test_a_zip_with_no_photos_folder_is_imported_with_nothing_and_says_so(self):
        self.zip({"Takeout/Drive/doc.txt": b"hello", "Takeout/Calendar/a.ics": b"x"})
        self.run_import()
        self.assertEqual(self.part_status(), ["imported"])
        self.assertEqual(self.statuses(), {})
        self.assertIn('"code":"part_no_photos"', self.log())


class Boundary(Run):
    """One exception boundary around a part."""

    def test_an_unexpected_exception_ends_that_part_as_damaged_counted_and_the_run_goes_on(self):
        self.good(1, "one.jpg")
        self.good(2, "two.jpg")
        real = unpack.import_zip

        def import_zip(ing, part):
            if part["path"].endswith("001.zip"):
                raise KeyError("holiday 2019/IMG_1.jpg")
            return real(ing, part)

        with mock.patch.object(unpack, "import_zip", import_zip):
            self.run_import()
        self.assertEqual(self.part_status(), ["damaged", "imported"])
        self.assertEqual(self.statuses(), {"kept": 1, "refused:unreadable": 1})
        said = self.log()
        self.assertIn("A part could not be read: KeyError at ", said)
        self.assertIn('"event":"refused","reason":"unreadable"', said)
        self.assertNotIn("holiday", said)
        self.assertNotIn("IMG_1", said)

    def test_what_a_part_kept_before_it_broke_stays(self):
        self.zip({f"{BASE}/Photos from 2015/{i}.jpg": JPEG + bytes([i]) for i in range(3)}, number=1)
        real = unpack.Ingestor.keep
        calls = []

        def keep(ing, *args, **kw):
            calls.append(1)
            if len(calls) == 3:
                raise ValueError("secret name.jpg")
            return real(ing, *args, **kw)

        with mock.patch.object(unpack.Ingestor, "keep", keep):
            self.run_import()
        self.assertEqual(self.part_status(), ["damaged"])
        self.assertEqual(self.statuses(), {"kept": 2, "refused:unreadable": 1})
        self.assertNotIn("secret", self.log())

    def test_the_other_kinds_of_part_have_the_same_boundary(self):
        for kind, name in (("tgz", "import_tgz"), ("folder", "import_folder")):
            with self.subTest(kind=kind):
                self.tearDown()
                self.setUp()
                if kind == "tgz":
                    self.tar([(f"{BASE}/Photos from 2015/a.jpg", JPEG)])
                else:
                    folder = self.source / "Takeout" / "Google Photos" / "Photos from 2015"
                    folder.mkdir(parents=True)
                    (folder / "a.jpg").write_bytes(JPEG)
                    (folder / "a.jpg.json").write_bytes(b"{}")
                with mock.patch.object(unpack, name, side_effect=IndexError("x")):
                    self.run_import()
                self.assertEqual(self.part_status(), ["damaged"])

    def test_the_survey_goes_on_after_a_part_that_breaks_the_reader(self):
        self.good(1, "one.jpg")
        self.good(2, "two.jpg")
        real = unpack.parts_module.survey_zip

        def survey_zip(path):
            if str(path).endswith("001.zip"):
                raise UnicodeDecodeError("utf-8", b"\xc3", 0, 1, "secret name")
            return real(path)

        with mock.patch.object(unpack.parts_module, "survey_zip", survey_zip):
            result = self.survey()
        self.assertEqual([p["status"] for p in result], ["damaged", "new"])
        self.assertNotIn("secret", self.log())


class RecoveredZipFailures(Run):
    """R6-I2: in a cut zip, the destination's failures end the run and the source's are `storage_unavailable`; a part that ends
    inside an entry, or an entry that does not inflate, ends the part."""

    def cut(self, files):
        (self.source / f"{STEM}1.zip").write_bytes(base.streamed_zip(files))

    def test_a_destination_that_fails_ends_the_run(self):
        self.zip_cut = self.cut({f"{BASE}/Photos from 2015/a.jpg": JPEG})
        for number in (errno.EIO, errno.EACCES, errno.EROFS):
            with self.subTest(errno=number):
                with mock.patch.object(base.archive_module.Archive, "publish", side_effect=OSError(number, os.strerror(number))):
                    with self.assertRaises(OSError):
                        self.run_import()
                self.assertEqual(self.rows("SELECT count(*) FROM file")[0][0], 0)

    def test_a_temporary_folder_that_is_gone_ends_the_run(self):
        self.cut({f"{BASE}/Photos from 2015/a.jpg": JPEG})
        missing = self.root.parent / "gone" / "tmp"
        with mock.patch.object(base.archive_module.Archive, "new_temp", return_value=missing):
            with self.assertRaises(OSError):
                self.run_import()

    def test_a_full_destination_ends_the_run_as_storage_full(self):
        self.cut({f"{BASE}/Photos from 2015/a.jpg": JPEG})

        def full(fd, data):
            raise OSError(errno.ENOSPC, "No space left on device")

        with mock.patch.object(os, "write", full):
            with self.assertRaises(errors.Fail) as raised:
                self.run_import()
        self.assertEqual(raised.exception.code, "storage_full")

    def test_a_source_that_fails_while_the_scan_reads_through_an_entry_ends_the_run_as_storage_unavailable(self):
        self.cut({"Takeout/Calendar/big.ics": os.urandom(3000), f"{BASE}/Photos from 2015/a.jpg": JPEG})

        def read(raw, size):
            raise OSError(errno.EIO, "Input/output error")

        with mock.patch.object(unpack._Raw, "read", read):
            with self.assertRaises(errors.Fail) as raised:
                self.run_import()
        self.assertEqual(raised.exception.code, "storage_unavailable")

    def test_a_part_that_ends_inside_an_entry_is_still_a_part_to_download_again(self):
        data = base.streamed_zip({f"{BASE}/Photos from 2015/a.jpg": JPEG, f"{BASE}/Photos from 2015/b.jpg": JPEG + os.urandom(5000)})
        (self.source / f"{STEM}1.zip").write_bytes(data[: len(data) - 800])
        self.run_import()
        self.assertEqual(self.part_status(), ["incomplete"])
        self.assertEqual(self.statuses(), {"kept": 1})


class TgzSourceFailures(Run):
    def test_a_source_that_fails_while_a_header_is_read_ends_the_run_as_storage_unavailable(self):
        self.tar([(f"{BASE}/Photos from 2015/a.jpg", JPEG), (f"{BASE}/Photos from 2015/b.jpg", JPEG + b"b")])
        real = tarfile.TarFile.next
        calls = []

        def next_(tf):
            calls.append(1)
            if len(calls) > 1:
                raise OSError(errno.EIO, "Input/output error")
            return real(tf)

        with mock.patch.object(tarfile.TarFile, "next", next_):
            with self.assertRaises(errors.Fail) as raised:
                self.run_import()
        self.assertEqual(raised.exception.code, "storage_unavailable")

    def test_an_empty_file_is_damaged_at_the_open_and_after_it(self):
        self.tar([(f"{BASE}/Photos from 2015/a.jpg", JPEG)])
        real = tarfile.TarFile.next
        calls = []

        def next_(tf):
            calls.append(1)
            if len(calls) > 1:
                raise tarfile.ReadError("empty file")
            return real(tf)

        with mock.patch.object(tarfile.TarFile, "next", next_):
            self.run_import()
        self.assertEqual(self.part_status(), ["damaged"])


class StaleRefusals(Run):
    def test_the_row_of_a_part_that_was_refused_goes_when_the_part_imports(self):
        self.good(1)
        real = unpack.import_zip

        def import_zip(ing, part):
            raise KeyError("x")

        with mock.patch.object(unpack, "import_zip", import_zip):
            self.run_import()
        self.assertEqual(self.statuses(), {"refused:unreadable": 1})
        self.run_import()
        self.assertEqual(self.part_status(), ["imported"])
        self.assertEqual(self.statuses(), {"kept": 1})
        self.assertIs(real, unpack.import_zip)

    def test_a_part_over_the_cap_is_stored_like_the_other_refusals_of_a_part(self):
        record = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, 0xFFFF, 0xFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0)
        zip64 = struct.pack("<IQHHIIQQQQ", 0x06064B50, 44, 45, 45, 0, 0, 10**7, 10**7, 10, 0)
        locator = struct.pack("<IIQI", 0x07064B50, 0, 0, 1)
        (self.source / f"{STEM}1.zip").write_bytes(zip64 + locator + record)
        self.run_import()
        self.assertEqual(self.part_status(), ["damaged"])
        self.assertEqual(self.statuses(), {"refused:too_many": 1})


class TheRunsOwnFailures(Run):
    """The other direction: what is the machine's, the index's or the run's own still ends the run."""

    def raising(self, error):
        self.good(1, "one.jpg")
        self.good(2, "two.jpg")
        real = unpack.import_zip

        def import_zip(ing, part):
            if part["path"].endswith("001.zip"):
                raise error
            return real(ing, part)

        with mock.patch.object(unpack, "import_zip", import_zip):
            return self.run_import()

    def test_a_classified_failure_ends_the_run(self):
        with self.assertRaises(errors.Fail) as raised:
            self.raising(errors.Fail("storage_unavailable", "the share"))
        self.assertEqual(raised.exception.code, "storage_unavailable")
        self.assertEqual(self.rows("SELECT count(*) FROM file")[0][0], 0)

    def test_a_full_disk_or_an_io_error_ends_the_run(self):
        for number in (errno.ENOSPC, errno.EIO, errno.EACCES):
            with self.subTest(errno=number):
                self.tearDown()
                self.setUp()
                with self.assertRaises(OSError):
                    self.raising(OSError(number, os.strerror(number)))

    def test_an_index_error_ends_the_run(self):
        with self.assertRaises(sqlite3.OperationalError):
            self.raising(sqlite3.OperationalError("database or disk is full"))

    def test_memory_and_a_stop_end_the_run(self):
        with self.assertRaises(MemoryError):
            self.raising(MemoryError())
        self.tearDown()
        self.setUp()
        with self.assertRaises(errors.Stopped):
            self.raising(errors.Stopped())

    def test_the_rule_by_type(self):
        yes = [KeyError("x"), ValueError("x"), UnicodeDecodeError("utf-8", b"\xc3", 0, 1, "x"), struct.error("x"), EOFError("x")]
        yes += [zipfile.BadZipFile("x"), tarfile.TarError("x"), OverflowError("x"), IndexError("x"), gzip.BadGzipFile("x"), NotImplementedError("x")]
        no = [errors.Fail("internal"), errors.Stopped(), MemoryError(), sqlite3.DatabaseError("x"), OSError(errno.ENOSPC, "x"), PermissionError("x")]
        for error in yes:
            self.assertTrue(errors.is_part_damage(error), repr(error))
        for error in no:
            self.assertFalse(errors.is_part_damage(error), repr(error))
        self.assertFalse(errors.is_part_damage(KeyboardInterrupt()))
        self.assertFalse(errors.is_part_damage(SystemExit()))


# ---- a seeded fuzz of small parts ----


def mutate(rng, base_bytes):
    b = bytearray(base_bytes)
    kind = rng.choice(["trunc", "flip", "flip", "hole", "poke", "flip+trunc"])
    if kind in ("trunc", "flip+trunc"):
        del b[rng.randrange(1, len(b)) :]
    if kind in ("flip", "flip+trunc"):
        for _ in range(rng.randint(1, 8)):
            if b:
                b[rng.randrange(len(b))] = rng.randrange(256)
    if kind == "hole":
        start = rng.randrange(len(b))
        end = min(len(b), start + rng.randint(1, 4096))
        b[start:end] = bytes(end - start)
    if kind == "poke":
        heads = [i for i in range(len(b) - 30) if b[i : i + 4] == b"PK\x03\x04"]
        if heads:
            h = rng.choice(heads)
            off, width = rng.choice([(6, 2), (8, 2), (14, 4), (18, 4), (22, 4), (26, 2), (28, 2)])
            val = rng.choice([0, 1, 0xFF, 0xFFFF, 0xFFFFFFFF, 0x7FFFFFFF, 0x80000000, 8, 9, 12, 99])
            val &= (1 << (8 * width)) - 1
            b[h + off : h + off + width] = val.to_bytes(width, "little")
    return bytes(b)


def fuzz_bases():
    import zlib

    def deflate(data):
        c = zlib.compressobj(9, zlib.DEFLATED, -15)
        return c.compress(data) + c.flush()

    raw = craft.RawZip()
    raw.add(f"{BASE}/Photos from 2015/a.jpg", JPEG)
    raw.add("Takeout/Drive/doc.txt", b"hello world " * 300, method=8)
    raw.add(f"{BASE}/Photos from 2015/b.jpg", JPEG + b"b" * 2000, method=8)
    raw.add(f"{BASE}/Photos from 2015/b.jpg.json", b'{"title":"b.jpg","photoTakenTime":{"timestamp":"1420070400"}}', method=8)
    data = JPEG + b"descriptor" * 500
    packed = deflate(data)
    raw.add(
        f"{BASE}/Photos from 2016/c.jpg",
        data,
        method=8,
        flags=0x808,
        crc=0,
        csize=0,
        usize=0,
        raw=packed + struct.pack("<IIII", 0x08074B50, zlib.crc32(data), len(packed), len(data)),
    )
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(f"{BASE}/Photos from 2015/a.jpg", JPEG)
        zf.writestr(f"{BASE}/Fotos Müller/b.jpg", JPEG + b"b" * 2000)
        zf.writestr(f"{BASE}/Photos from 2015/b.jpg.json", b'{"title":"b.jpg"}')
    members = io.BytesIO()
    with tarfile.open(fileobj=members, mode="w", format=tarfile.GNU_FORMAT) as tf:
        for name, content in [
            (f"{BASE}/Photos from 2015/a.jpg", JPEG),
            ("Takeout/Drive/doc.txt", b"hello world " * 300),
            (f"{BASE}/Photos from 2015/b.jpg", JPEG + b"b" * 2000),
        ]:
            info = tarfile.TarInfo(name)
            info.size = len(content)
            tf.addfile(info, io.BytesIO(content))
    return [
        ("recovered", raw.build(truncate_directory=True), "zip"),
        ("rawfull", raw.build(), "zip"),
        ("pyzip", out.getvalue(), "zip"),
        ("tgz", gzip.compress(members.getvalue()), "tgz"),
    ]


HOSTILE_NAMES = ["a" * 240 + ".jpg", "x‮y.jpg", "con.jpg", "tab\tname.jpg", "sp ace .jpg", "é́.jpg", "-rf.jpg", "photo.JPG.json"]


def fuzz_case(case, rng, bases):
    """One mutated part (or a folder of odd names) imported; returns the part statuses."""
    if rng.random() < 0.15:
        folder = case.source / "Takeout" / "Google Photos" / "Photos from 2015"
        folder.mkdir(parents=True)
        for name in rng.sample(HOSTILE_NAMES, 3):
            (folder / name).write_bytes(mutate(rng, JPEG + os.urandom(rng.randint(0, 3000))) if rng.random() < 0.5 else b"")
        if rng.random() < 0.5:
            os.symlink("/nonexistent", folder / "link.jpg")
        if rng.random() < 0.3:
            os.mkfifo(folder / "pipe.jpg")
    else:
        _label, data, ext = rng.choice(bases)
        (case.source / f"{STEM}1.{ext}").write_bytes(mutate(rng, data))
    case.run_import()
    # the specific handlers cover these shapes: the generic boundary must not be the one that catches them (the offset check is
    # an explicit `PartDamaged` and logs itself)
    generic = [
        line
        for line in re.findall(r"A part could not be read: [^\"]*", case.out.getvalue())
        if not line.startswith("A part could not be read: PartDamaged at parts.py")
    ]
    if generic:
        raise AssertionError(f"the generic boundary caught: {generic}")
    return case.part_status()


class Fuzz(unittest.TestCase):
    CASES = 250

    def test_nothing_escapes_a_mutated_part(self):
        rng = random.Random(20261220)
        bases = fuzz_bases()
        escaped = []
        outcomes = set()
        for number in range(self.CASES):
            case = Run()
            case.setUp()
            try:
                outcomes.update(fuzz_case(case, rng, bases))
            except BaseException as error:  # noqa: BLE001 - this is what is counted
                escaped.append((number, type(error).__name__, getattr(error, "code", "")))
            finally:
                case.tearDown()
        self.assertEqual(escaped, [])
        self.assertTrue(outcomes <= {"imported", "damaged", "incomplete"}, outcomes)
        self.assertIn("imported", outcomes)  # the sample has parts that are fine, and parts that are not
        self.assertTrue({"damaged", "incomplete"} & outcomes)


if __name__ == "__main__":

    unittest.main()
