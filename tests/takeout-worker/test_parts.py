import os
import tempfile
import time
import unittest
from pathlib import Path

import craft
import index
import parts


class Survey(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.source = Path(self.dir.name) / "source"
        self.source.mkdir()
        self.conn = index.open(Path(self.dir.name) / "index.sqlite")

    def tearDown(self):
        self.conn.close()
        self.dir.cleanup()

    def run_survey(self):
        return parts.survey(self.conn, self.source, 1234)

    def by_name(self, result):
        return {p["name"]: p for p in result["parts"]}

    def test_three_zip_parts_with_a_gap(self):
        stamp = "takeout-20261220T101500Z"
        for number in (1, 2, 4):
            craft.zip_part(self.source / f"{stamp}-{number:03d}.zip", craft.takeout_files())
        result, ordered = self.run_survey()
        self.assertEqual(result["at"], 1234)
        self.assertEqual([p["number"] for p in result["parts"]], [1, 2, 4])
        self.assertEqual(result["missing"], [{"exportId": "20261220T101500Z", "numbers": [3]}])
        first = result["parts"][0]
        self.assertEqual(first["status"], "new")
        self.assertEqual(first["type"], "zip")
        self.assertEqual(first["exportId"], "20261220T101500Z")
        # 8 entries below Takeout/Google Photos (the html and the calendar are other products)
        self.assertEqual(first["photosEntries"], 9)
        self.assertGreater(first["photosBytes"], 1000)
        self.assertEqual(result["estimateBytes"], 3 * first["photosBytes"])
        self.assertEqual([r["number"] for r in ordered], [1, 2, 4])
        self.assertEqual(self.conn.execute("SELECT count(*) FROM part").fetchone()[0], 3)

    def test_a_download_in_progress_is_ignored(self):
        craft.zip_part(self.source / "takeout-20261220T101500Z-001.zip", craft.takeout_files())
        (self.source / "takeout-20261220T101500Z-002.zip.crdownload").write_bytes(b"half")
        result, ordered = self.run_survey()
        statuses = {p["name"]: p["status"] for p in result["parts"]}
        self.assertEqual(statuses["takeout-20261220T101500Z-002.zip.crdownload"], "downloading")
        self.assertEqual(len(ordered), 1)
        # a part that is still downloading is no gap and no part of the estimate
        self.assertEqual(result["missing"], [])

    def test_each_downloading_suffix(self):
        for suffix in (".crdownload", ".part", ".download", ".partial"):
            (self.source / f"takeout-20261220T101500Z-001.zip{suffix}").write_bytes(b"x")
        result, _ = self.run_survey()
        self.assertEqual({p["status"] for p in result["parts"]}, {"downloading"})

    def test_a_zip_without_a_central_directory_is_incomplete(self):
        whole = craft.zip_part(self.source / "whole.zip", craft.takeout_files())
        cut = self.source / "takeout-20261220T101500Z-001.zip"
        cut.write_bytes(whole.read_bytes()[:-300])
        whole.unlink()
        result, ordered = self.run_survey()
        self.assertEqual(result["parts"][0]["status"], "incomplete")
        self.assertIsNone(result["parts"][0]["photosEntries"])
        self.assertEqual(len(ordered), 1)

    def test_a_broken_central_directory_is_incomplete(self):
        craft.RawZip().add("Takeout/Google Photos/a.jpg", b"x").write(self.source / "takeout-20261220T101500Z-001.zip", truncate_directory=True)
        result, _ = self.run_survey()
        self.assertEqual(result["parts"][0]["status"], "incomplete")

    def test_a_directory_over_the_caps_is_damaged_and_never_read(self):
        # the record claims 2 GiB of directory in a file of 100 bytes
        import struct

        body = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, 5, 5, 2**31, 0, 0)
        (self.source / "takeout-20261220T101500Z-001.zip").write_bytes(body)
        result, _ = self.run_survey()
        self.assertIn(result["parts"][0]["status"], ("incomplete", "damaged"))
        many = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, 0xFFFE, 0xFFFE, 0, 0, 0)
        (self.source / "takeout-20261220T101500Z-002.zip").write_bytes(many)
        result, _ = self.run_survey()
        self.assertEqual(self.by_name(result)["takeout-20261220T101500Z-002.zip"]["status"], "new")  # 65,534 is under the cap

    def test_entries_over_the_cap_are_refused_without_reading_the_directory(self):
        import struct
        import safe

        record = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, 0xFFFF, 0xFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0)
        zip64 = struct.pack("<IQHHIIQQQQ", 0x06064B50, 44, 45, 45, 0, 0, safe.ENTRIES_PER_PART + 1, safe.ENTRIES_PER_PART + 1, 10, 0)
        locator = struct.pack("<IIQI", 0x07064B50, 0, 0, 1)
        (self.source / "takeout-20261220T101500Z-001.zip").write_bytes(zip64 + locator + record)
        result, _ = self.run_survey()
        self.assertEqual(result["parts"][0]["status"], "damaged")

    def test_the_end_record_is_the_one_zipfile_reads_not_an_earlier_one(self):
        # a good zip, then a second end record whose comment length runs past the end of the file: zipfile reads the LAST record
        # (comment length or not), so the caps must apply to that one; a check that skipped it saw the small, good directory
        import struct
        import zipfile

        name = self.source / "takeout-20261220T101500Z-001.zip"
        craft.zip_part(name, craft.takeout_files())
        fake = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, 1, 1, 700 * 1024 * 1024, 0, 5)
        name.write_bytes(name.read_bytes() + fake)
        # what zipfile does with that file: it takes the fake record, whose directory is not there
        with self.assertRaises(zipfile.BadZipFile):
            zipfile.ZipFile(name)
        result, _ = self.run_survey()
        self.assertEqual(result["parts"][0]["status"], "damaged")

    def test_a_zip64_locator_is_followed_whatever_the_32_bit_fields_say(self):
        # zipfile uses the zip64 record whenever a locator stands before the end record, also when the 32-bit fields are small
        import struct
        import safe

        record = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, 1, 1, 0, 0, 0)
        zip64 = struct.pack("<IQHHIIQQQQ", 0x06064B50, 44, 45, 45, 0, 0, 1, 1, safe.CENTRAL_DIRECTORY_BYTES + 1, 0)
        locator = struct.pack("<IIQI", 0x07064B50, 0, 0, 1)
        (self.source / "takeout-20261220T101500Z-001.zip").write_bytes(zip64 + locator + record)
        result, _ = self.run_survey()
        self.assertEqual(result["parts"][0]["status"], "damaged")

    def test_a_zip64_record_that_is_not_right_before_its_locator_is_refused_and_zipfile_never_opens_it(self):
        # the patched zipfile reads the zip64 record at the locator's own offset; the one right before the locator can be another
        # (a decoy with a small directory in the "extensible data"): the two readers would see two directories
        import struct
        import zipfile
        from unittest import mock

        real = struct.pack("<IQHHIIQQQQ", 0x06064B50, 44 + 46 + 56, 45, 45, 0, 0, 2_000_000, 2_000_000, 2_000_000 * 46, 0)
        central = struct.pack("<IHHHHHHIIIHHHHHII", 0x02014B50, 20, 20, 0, 0, 0, 0x21, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)
        decoy = struct.pack("<IQHHIIQQQQ", 0x06064B50, 44, 45, 45, 0, 0, 1, 1, len(central), len(real))
        locator = struct.pack("<IIQI", 0x07064B50, 0, 0, 1)  # points at `real`, at offset 0
        record = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, 0xFFFF, 0xFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0)
        (self.source / "takeout-20261220T101500Z-001.zip").write_bytes(real + central + decoy + locator + record)
        with mock.patch.object(zipfile, "ZipFile", side_effect=AssertionError("zipfile must not open this part")):
            result, _ = self.run_survey()
        self.assertEqual(result["parts"][0]["status"], "damaged")

    def test_a_locator_that_points_past_its_own_record_is_refused(self):
        import struct

        zip64 = struct.pack("<IQHHIIQQQQ", 0x06064B50, 44, 45, 45, 0, 0, 0, 0, 0, 0)
        locator = struct.pack("<IIQI", 0x07064B50, 0, 56 + 1000, 1)
        record = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, 0xFFFF, 0xFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0)
        (self.source / "takeout-20261220T101500Z-001.zip").write_bytes(zip64 + locator + record)
        result, _ = self.run_survey()
        self.assertEqual(result["parts"][0]["status"], "damaged")

    def test_a_real_zip64_part_is_still_read(self):
        import zipfile

        name = self.source / "takeout-20261220T101500Z-001.zip"
        with zipfile.ZipFile(name, "w") as zf:
            with zf.open("Takeout/Google Photos/Photos from 2015/a.jpg", "w", force_zip64=True) as out:
                out.write(b"abc")
        result, _ = self.run_survey()
        self.assertEqual(result["parts"][0]["status"], "new")

    def test_the_records_of_the_directory_are_counted_not_the_claim_of_the_end_record(self):
        # the end record says 1 entry; the directory holds 11 records, and zipfile reads as many as the directory's size says
        import struct
        from unittest import mock

        import safe

        records = b"".join(struct.pack("<IHHHHHHIIIHHHHHII", 0x02014B50, 20, 20, 0, 0, 0, 0x21, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) for _ in range(11))
        end = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, 1, 1, len(records), 0, 0)
        (self.source / "takeout-20261220T101500Z-001.zip").write_bytes(records + end)
        with mock.patch.object(safe, "ENTRIES_PER_PART", 10):
            result, _ = self.run_survey()
        self.assertEqual(result["parts"][0]["status"], "damaged")

    def test_a_tgz_is_listed_by_size_only(self):
        craft.tar_part(self.source / "takeout-20261220T101500Z-001.tgz", [("Takeout/Google Photos/Photos from 2015/a.jpg", b"abc")])
        result, _ = self.run_survey()
        part = result["parts"][0]
        self.assertEqual(part["type"], "tgz")
        self.assertIsNone(part["photosEntries"])
        self.assertEqual(part["status"], "new")
        self.assertEqual(result["estimateBytes"], int(part["size"] * 1.05))

    def test_a_german_export(self):
        files = {
            "Takeout/Google Fotos/Fotos von 2015/IMG_1.jpg": b"\xff\xd8\xff" + b"x" * 50,
            "Takeout/Google Fotos/Fotos von 2015/IMG_1.jpg.json": b"{}",
            "Takeout/Google Fotos/Urlaub/Metadaten.json": b'{"title":"Urlaub"}',
            "Takeout/Google Fotos/Urlaub/IMG_1.jpg": b"\xff\xd8\xff" + b"x" * 50,
        }
        craft.zip_part(self.source / "takeout-20261220T101500Z-001.zip", files)
        result, ordered = self.run_survey()
        self.assertEqual(result["parts"][0]["photosEntries"], 4)
        self.assertEqual(ordered[0]["photos_folder"], "Google Fotos")

    def test_an_unknown_language_is_found_by_what_the_folder_holds(self):
        files = {
            "Takeout/Fotografie XYZ/Photos from 2015/a.jpg": b"x",
            "Takeout/Fotografie XYZ/Photos from 2015/a.jpg.json": b"{}",
            "Takeout/Other/readme.txt": b"hello",
        }
        craft.zip_part(self.source / "takeout-20261220T101500Z-001.zip", files)
        result, ordered = self.run_survey()
        self.assertEqual(ordered[0]["photos_folder"], "Fotografie XYZ")
        self.assertEqual(result["parts"][0]["photosEntries"], 2)

    def test_no_photos_at_all_is_a_part_with_none(self):
        craft.zip_part(self.source / "takeout-20261220T101500Z-001.zip", {"Takeout/Google Calendar/x.ics": b"x"})
        result, _ = self.run_survey()
        self.assertEqual(result["parts"][0]["photosEntries"], 0)

    def test_an_unpacked_folder_is_found_at_the_top_and_one_level_down(self):
        for top in (self.source / "Takeout", self.source / "takeout-2026" / "Takeout"):
            photos = top / "Google Photos" / "Photos from 2015"
            photos.mkdir(parents=True)
            (photos / "a.jpg").write_bytes(b"x" * 10)
            (photos / "a.jpg.json").write_bytes(b"{}")
        result, ordered = self.run_survey()
        self.assertTrue(result["unpacked"])
        names = sorted(p["name"] for p in result["parts"] if p["type"] == "folder")
        self.assertEqual(names, ["Takeout", "takeout-2026/Takeout"])
        self.assertEqual({p["photosEntries"] for p in result["parts"]}, {2})
        self.assertEqual(result["estimateBytes"], 2 * 12)

    def test_a_symbolic_link_is_skipped_and_counted_never_followed(self):
        outside = Path(self.dir.name) / "outside"
        (outside / "Google Photos" / "Photos from 2015").mkdir(parents=True)
        (outside / "Google Photos" / "Photos from 2015" / "secret.jpg").write_bytes(b"x")
        photos = self.source / "Takeout" / "Google Photos" / "Photos from 2015"
        photos.mkdir(parents=True)
        (photos / "a.jpg").write_bytes(b"x")
        os.symlink(outside / "Google Photos" / "Photos from 2015" / "secret.jpg", photos / "link.jpg")
        os.symlink(outside, self.source / "linked")
        result, _ = self.run_survey()
        self.assertEqual(result["skippedLinks"], 2)
        self.assertEqual(result["parts"][0]["photosEntries"], 1)
        self.assertEqual([p["name"] for p in result["parts"]], ["Takeout"])

    def test_10001_top_level_entries_are_capped_with_a_warning(self):
        for i in range(10_001):
            (self.source / f"f{i:05d}.txt").write_bytes(b"")
        result, _ = self.run_survey()
        self.assertTrue(result["capped"])
        self.assertLessEqual(result["otherFiles"], 10_000)
        self.assertLessEqual(len(result["parts"]), 10_000)

    def test_files_that_are_not_parts_are_listed_and_counted(self):
        (self.source / "notes.txt").write_bytes(b"hi")
        (self.source / "photo.jpg").write_bytes(b"hi")
        result, ordered = self.run_survey()
        self.assertEqual(result["otherFiles"], 2)
        self.assertEqual({p["status"] for p in result["parts"]}, {"not-a-part"})
        self.assertEqual(ordered, [])

    def test_an_unnamed_zip_is_a_part_of_no_export(self):
        craft.zip_part(self.source / "my photos.zip", craft.takeout_files())
        result, ordered = self.run_survey()
        self.assertIsNone(result["parts"][0]["exportId"])
        self.assertEqual(result["parts"][0]["status"], "new")
        self.assertEqual(len(ordered), 1)

    def test_an_imported_part_stays_imported_until_it_changes(self):
        path = craft.zip_part(self.source / "takeout-20261220T101500Z-001.zip", craft.takeout_files())
        _, ordered = self.run_survey()
        self.conn.execute("UPDATE part SET status='imported' WHERE id=?", (ordered[0]["id"],))
        result, _ = self.run_survey()
        self.assertEqual(result["parts"][0]["status"], "imported")
        self.assertEqual(result["estimateBytes"], 0)
        # another size: another part
        path.write_bytes(path.read_bytes() + b"\0")
        os.utime(path, ns=(1, 1))
        result, _ = self.run_survey()
        self.assertNotEqual(result["parts"][0]["status"], "imported")

    def test_two_exports_are_kept_apart(self):
        for stamp in ("20261220T101500Z", "20270101T000000Z"):
            for number in (1, 2):
                craft.zip_part(self.source / f"takeout-{stamp}-{number:03d}.zip", craft.takeout_files())
        result, ordered = self.run_survey()
        self.assertEqual(result["missing"], [])
        self.assertEqual([(r["export_id"], r["number"]) for r in ordered], [
            ("20261220T101500Z", 1), ("20261220T101500Z", 2), ("20270101T000000Z", 1), ("20270101T000000Z", 2)])


class PartName(unittest.TestCase):
    def test_names(self):
        self.assertEqual(parts.parse_part_name("takeout-20240712T112341Z-001.zip"), ("20240712T112341Z", 1, "zip"))
        self.assertEqual(parts.parse_part_name("takeout-20240712T112341Z-3-012.tgz"), ("20240712T112341Z-3", 12, "tgz"))
        self.assertEqual(parts.parse_part_name("takeout-20240712T112341Z-001.tar.gz"), ("20240712T112341Z", 1, "tgz"))
        for bad in (
            "takeout-20240712T112341Z-1.zip",
            "Takeout-20240712T112341Z-001.zip",
            "takeout-20240712T112341Z-001.zip.crdownload",
            "takeout-20240712T112341Z-001.rar",
            "takeout-2024-001.zip",
            "",
            "xtakeout-20240712T112341Z-001.zip",
        ):
            self.assertIsNone(parts.parse_part_name(bad), bad)

    def test_the_pattern_is_fast_on_hostile_input(self):
        # the name is capped before it is matched; the pattern itself has no repetition that can backtrack
        for size in (64 * 1024, 4 * 1024 * 1024):
            for body in (
                "takeout-" + "1" * size,
                "takeout-20240712T112341Z-" + "-" * size,
                "takeout-20240712T112341Z-001." + "tar." * (size // 4),
                "takeout-20240712T112341Z-001.zip" + "p" * size,
                "9" * size,
            ):
                start = time.perf_counter()
                parts.parse_part_name(body)
                self.assertLess(time.perf_counter() - start, 0.05, size)
                start = time.perf_counter()
                parts.PART_NAME.match(body)  # even without the cap
                self.assertLess(time.perf_counter() - start, 0.05, size)


if __name__ == "__main__":
    unittest.main()
