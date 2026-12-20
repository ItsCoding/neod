import json
import os
from unittest import mock

import overrides
import photos
from archive import Archive, digest
from fakes import Case, library, photo

CONTENT = {"photos": True, "sharedLibrary": False, "hidden": False, "sharedAlbums": False, "edited": False}
WHEN = 1_433_160_000  # 2015-06-01T12:00:00Z


class Loading(Case):
    def put(self, text):
        meta = self.root / ".neo"
        meta.mkdir(exist_ok=True)
        (meta / "overrides.json").write_text(text if isinstance(text, str) else json.dumps(text))
        return str(meta)

    def lines(self):
        seen = []
        return seen, seen.append

    def test_no_file_is_no_corrections_and_no_line(self):
        seen, log = self.lines()
        (self.root / ".neo").mkdir()
        self.assertEqual(overrides.load(str(self.root / ".neo"), log), {})
        self.assertEqual(seen, [])

    def test_an_entry_is_read_with_its_fields_and_the_rest_is_dropped(self):
        meta = self.put(
            {
                "version": 1,
                "assets": {
                    "a": {"date": WHEN, "offset": 7200, "apply": "x", "other": 1},
                    "b": {"date": WHEN},
                    "c": {"lat": 1.5, "lon": 2.5, "description": "d"},
                    "d": {"date": "now", "offset": 0},
                    "e": 5,
                    "f": {},
                },
            }
        )
        self.assertEqual(
            overrides.load(meta),
            {"a": {"date": WHEN, "offset": 7200}, "c": {"lat": 1.5, "lon": 2.5, "description": "d"}},
        )

    def test_a_damaged_or_oversized_or_misshapen_file_is_one_line_and_no_corrections(self):
        for text in ("{not json", "[]", json.dumps({"assets": []}), "x" * (overrides.FILE_CAP + 1), "[" * 100_000):
            with self.subTest(text=text[:20]):
                seen, log = self.lines()
                meta = self.put(text)
                self.assertEqual(overrides.load(meta, log), {})
                self.assertEqual(len(seen), 1)
                self.assertNotIn("assets", seen[0])

    def test_a_link_is_not_followed(self):
        meta = self.root / ".neo"
        meta.mkdir()
        secret = self.base / "secret.json"
        secret.write_text(json.dumps({"assets": {"a": {"date": WHEN, "offset": 0}}}))
        (meta / "overrides.json").symlink_to(secret)
        seen, log = self.lines()
        self.assertEqual(overrides.load(str(meta), log), {})
        self.assertEqual(len(seen), 1)

    def test_too_many_entries_are_ignored(self):
        meta = self.put({"assets": {}})
        with mock.patch.object(overrides, "ENTRIES", 2):
            self.put({"assets": {"a": {"date": WHEN, "offset": 0}, "b": {"date": WHEN, "offset": 0}, "c": {"date": WHEN, "offset": 0}}})
            self.assertEqual(overrides.load(meta), {})


class Honouring(Case):
    def export(self, items):
        archive = Archive(self.root, "a", sleep=lambda s: None, reserve=0)
        try:
            photos.export(archive, library(items), CONTENT, "Europe/Berlin")
            archive.checkpoint()
        finally:
            archive.close()

    def xmp_of(self, ident):
        entry = json.loads((self.root / ".neo/library.json").read_text())["assets"][ident]
        return self.root / (entry["path"] + ".xmp")

    def write_overrides(self, assets):
        (self.root / ".neo" / "overrides.json").write_text(json.dumps({"version": 1, "assets": assets}))

    def test_a_run_after_a_repair_makes_the_corrected_xmp_and_leaves_it_alone_the_run_after(self):
        self.export([photo("1"), photo("2", filename="IMG2.HEIC")])
        plain = self.xmp_of("1").read_bytes()
        other = self.xmp_of("2").read_bytes()
        self.write_overrides({digest("1"): {"date": WHEN, "offset": 7200}})
        self.export([photo("1"), photo("2", filename="IMG2.HEIC")])
        fixed = self.xmp_of("1").read_bytes()
        self.assertNotEqual(fixed, plain)
        self.assertIn(b"2015-06-01T14:00:00+02:00", fixed)
        # an asset without a correction is as it was
        self.assertEqual(self.xmp_of("2").read_bytes(), other)
        # the next run does not write it again
        before = os.stat(self.xmp_of("1")).st_mtime_ns
        inode = os.stat(self.xmp_of("1")).st_ino
        self.export([photo("1"), photo("2", filename="IMG2.HEIC")])
        self.assertEqual((os.stat(self.xmp_of("1")).st_mtime_ns, os.stat(self.xmp_of("1")).st_ino), (before, inode))
        self.assertEqual(self.xmp_of("1").read_bytes(), fixed)

    def test_an_asset_without_a_correction_behaves_as_before(self):
        self.export([photo("1")])
        first = self.xmp_of("1").read_bytes()
        self.write_overrides({digest("other"): {"date": WHEN, "offset": 0}})
        self.export([photo("1")])
        self.assertEqual(self.xmp_of("1").read_bytes(), first)

    def test_a_file_that_cannot_be_read_is_ignored_and_the_run_does_not_fail(self):
        self.export([photo("1")])
        first = self.xmp_of("1").read_bytes()
        (self.root / ".neo" / "overrides.json").write_text("x" * (overrides.FILE_CAP + 1))
        self.export([photo("1")])
        self.assertEqual(self.xmp_of("1").read_bytes(), first)

    def test_a_correction_that_cannot_be_applied_leaves_the_xmp_as_pyicloud_made_it(self):
        self.export([photo("1")])
        first = self.xmp_of("1").read_bytes()
        self.write_overrides({digest("1"): {"date": WHEN, "offset": 7200}})
        with mock.patch.object(overrides, "patch", side_effect=ValueError("no")):
            self.export([photo("1")])
        self.assertEqual(self.xmp_of("1").read_bytes(), first)
