import calendar
import errno
import hashlib
import io
import json
import os
import random
import tempfile
import time
import tracemalloc
import unittest
from pathlib import Path
from unittest import mock

import craft
import errors
import files
import icloud
import index
import jsonstream
import media
import names
import safe

DIGEST = "d" * 20
FUZZ = int(os.environ.get("TAKEOUT_FUZZ", "400"))


def epoch(y, mo, d, h=0, mi=0, s=0):
    return calendar.timegm((y, mo, d, h, mi, s, 0, 0, 0))


XMP = (
    b'<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
    b'<rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/"'
    b' exif:DateTimeOriginal="2020-05-10T12:34:56+02:00" exif:GPSLatitude="47,30.5N" exif:GPSLongitude="8,30.0E">'
    b"<dc:description><rdf:Alt><rdf:li xml:lang=\"x-default\">Sunset</rdf:li></rdf:Alt></dc:description>"
    b"</rdf:Description></rdf:RDF></x:xmpmeta>"
)


class Archive:
    """An iCloud archive on disk the way the iCloud worker leaves it."""

    def __init__(self, tmp, digest=DIGEST):
        self.root = Path(tmp) / "icloud"
        (self.root / ".neo").mkdir(parents=True)
        (self.root / ".neo-account").write_text(json.dumps(digest))
        self.assets = {}
        self.files = {}

    def original(self, asset_id, name="IMG_0001.JPG", created="2020-05-10T12:34:56+02:00", data=None, month="2020/05", xmp=None, manifest=True, **extra):
        data = data if data is not None else craft.exif_jpeg(original="2020:05:10 12:34:56", offset="+02:00")
        stem = safe.digest(asset_id)
        relative = f"Photos/{month}/{stem}{Path(name).suffix}"
        (self.root / relative).parent.mkdir(parents=True, exist_ok=True)
        (self.root / relative).write_bytes(data)
        self.assets[asset_id] = {"path": relative, "name": name, "created": created, "favorite": False, **extra}
        if manifest:
            self.files[relative] = {"version": 1, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}
        if xmp is not None:
            (self.root / (relative + ".xmp")).write_bytes(xmp)
        return relative

    def extra_file(self, relative, data):
        (self.root / relative).parent.mkdir(parents=True, exist_ok=True)
        (self.root / relative).write_bytes(data)
        self.files[relative] = {"version": 1, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}

    def save(self):
        (self.root / ".neo" / "library.json").write_text(json.dumps({"assets": self.assets, "albums": {"a1": {"name": "Trip", "assets": list(self.assets)}}}))
        (self.root / ".neo" / "files.json").write_text(json.dumps(self.files))
        return self.root


class Case(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.conn = index.open(self.tmp / "index.sqlite")
        self.archive = Archive(self.tmp)

    def tearDown(self):
        self.conn.close()
        self._tmp.cleanup()

    def read(self, **kw):
        return icloud.read_archive(self.conn, self.archive.save(), DIGEST, **kw)

    def one(self, sql, *args):
        return self.conn.execute(sql, args).fetchone()


class Archives(Case):
    def test_an_archive_is_read_with_its_files_dates_and_xmp(self):
        self.archive.original("A1", xmp=XMP)
        self.archive.original("A2", name="IMG_0002.MOV", created="2020-06-01T10:00:00+00:00", data=craft.mp4(created_unix=epoch(2020, 6, 1, 10), duration=5000), month="2020/06")
        got = self.read()
        self.assertEqual(got["status"], "ok")
        self.assertEqual((got["assets"], got["files"], got["no_file"]), (2, 2, 0))
        row = self.one("SELECT name, name_key, ext, kind, created, size, sha256 IS NOT NULL, xmp_status, xmp_date, xmp_lat, xmp_lon, xmp_description FROM icloud_asset WHERE name='IMG_0001.JPG'")
        self.assertEqual(row[:4], ("IMG_0001.JPG", "img_0001", "jpg", "photo"))
        self.assertEqual(row[4], epoch(2020, 5, 10, 10, 34, 56))
        self.assertEqual(row[7:9], ("ok", epoch(2020, 5, 10, 10, 34, 56)))
        self.assertAlmostEqual(row[9], 47.5083, places=3)
        self.assertEqual((row[10], row[11]), (8.5, "Sunset"))
        meta = self.one("SELECT embedded_date, embedded_source, read_status FROM icloud_meta m JOIN icloud_asset a ON a.meta_key=m.meta_key WHERE a.name='IMG_0001.JPG'")
        self.assertEqual(meta, (epoch(2020, 5, 10, 12, 34, 56) - 7200, "DateTimeOriginal", "ok"))
        self.assertEqual(self.one("SELECT kind FROM icloud_asset WHERE name='IMG_0002.MOV'")[0], "video")

    def test_an_archive_that_holds_no_asset_is_empty_not_ok(self):
        self.assertEqual(self.read()["status"], "empty")

    def test_an_archive_whose_originals_are_not_on_the_share_is_incomplete(self):
        for n in range(10):
            self.archive.original(f"A{n}", name=f"IMG_{n}.JPG", data=craft.exif_jpeg(original=f"2020:05:1{n} 12:34:56"), manifest=n != 0)
        got = self.read()
        self.assertEqual((got["assets"], got["no_file"], got["status"]), (10, 1, "incomplete"))

    def test_one_missing_original_in_thirty_is_still_ok(self):
        for n in range(30):
            self.archive.original(f"A{n}", name=f"IMG_{n}.JPG", data=craft.exif_jpeg(original="2020:05:10 12:34:56") + bytes([n]), manifest=n != 0)
        got = self.read()
        self.assertEqual((got["no_file"], got["status"]), (1, "ok"))

    def test_damaged_entries_make_it_incomplete_when_they_are_many(self):
        for n in range(10):
            self.archive.original(f"A{n}", name=f"IMG_{n}.JPG", data=craft.exif_jpeg(original="2020:05:10 12:34:56") + bytes([n]))
        for n in range(3):
            self.archive.assets[f"bad{n}"] = "text"
        got = self.read()
        self.assertEqual((got["assets"], got["assets_damaged"], got["status"]), (10, 3, "incomplete"))

    def test_an_archive_without_its_index_files_yet_is_not_damaged_but_not_there_yet(self):
        self.archive.original("A1")
        self.archive.save()
        (self.archive.root / ".neo" / "library.json").unlink()
        self.assertEqual(icloud.read_archive(self.conn, self.archive.root, DIGEST)["status"], "no_index")

    def test_a_missing_xmp_is_none_and_not_an_error(self):
        self.archive.original("A1")
        self.read()
        self.assertEqual(self.one("SELECT xmp_status, xmp_date FROM icloud_asset")[0:2], ("none", None))

    def test_an_xmp_with_a_dtd_or_entities_is_refused_and_the_asset_stays(self):
        bomb = b'<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;&a;&a;">]><x>&b;</x>'
        external = b'<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><x>&e;</x>'
        self.archive.original("A1", xmp=bomb)
        self.archive.original("A2", name="B.JPG", xmp=external, data=craft.exif_jpeg(original="2020:05:11 12:34:56"))
        self.read()
        self.assertEqual([r[0] for r in self.conn.execute("SELECT xmp_status FROM icloud_asset ORDER BY id")], ["unreadable", "unreadable"])
        self.assertEqual(self.one("SELECT count(*) FROM icloud_asset")[0], 2)

    def test_an_oversized_or_broken_xmp_is_unreadable(self):
        self.archive.original("A1", xmp=b"<x>" + b"a" * (icloud.XMP_BYTES + 1) + b"</x>")
        self.archive.original("A2", name="B.JPG", xmp=b"<x><y></x>", data=craft.exif_jpeg(original="2020:05:11 12:34:56"))
        self.archive.original("A3", name="C.JPG", xmp=b"<x>" + b"<a/>" * (icloud.XMP_ELEMENTS + 5) + b"</x>", data=craft.exif_jpeg(original="2020:05:12 12:34:56"))
        got = self.read()
        self.assertEqual(got["xmp_unreadable"], 3)

    def test_an_xmp_that_is_a_link_or_a_pipe_is_not_read(self):
        relative = self.archive.original("A1")
        secret = self.tmp / "secret.xmp"
        secret.write_bytes(XMP)
        (self.archive.root / (relative + ".xmp")).symlink_to(secret)
        self.read()
        self.assertEqual(self.one("SELECT xmp_status, xmp_date FROM icloud_asset")[0:2], ("unreadable", None))

    def test_an_asset_without_a_file_is_counted_and_has_no_size(self):
        self.archive.original("A1", manifest=False)
        got = self.read()
        self.assertEqual((got["assets"], got["no_file"]), (1, 1))
        self.assertEqual(self.one("SELECT size, sha256, meta_key FROM icloud_asset"), (None, None, None))

    def test_a_file_that_is_in_the_manifest_but_gone_is_counted_and_not_remembered(self):
        relative = self.archive.original("A1")
        self.archive.save()
        (self.archive.root / relative).unlink()
        got = icloud.read_archive(self.conn, self.archive.root, DIGEST)
        self.assertEqual((got["missing"], got["no_file"]), (1, 1))
        self.assertEqual(self.one("SELECT count(*) FROM icloud_meta")[0], 0)

    def test_a_link_as_an_original_is_unreadable_and_never_remembered_under_its_sha(self):
        relative = self.archive.original("A1")
        real = self.tmp / "real.jpg"
        real.write_bytes((self.archive.root / relative).read_bytes())
        (self.archive.root / relative).unlink()
        (self.archive.root / relative).symlink_to(real)
        self.read()
        self.assertEqual(self.one("SELECT m.meta_key, m.read_status FROM icloud_meta m")[1], "unreadable")
        self.assertTrue(self.one("SELECT m.meta_key FROM icloud_meta m")[0].startswith("a:"))

    def test_the_machine_failing_ends_the_run_and_remembers_nothing(self):
        self.archive.original("A1")
        with mock.patch.object(media, "read", side_effect=OSError(errno.EIO, "Input/output error")):
            with self.assertRaises(errors.Fail) as raised:
                self.read()
        self.assertEqual(raised.exception.code, "storage_unavailable")
        self.assertEqual(self.one("SELECT count(*) FROM icloud_meta")[0], 0)

    def test_one_damaged_original_does_not_end_the_audit(self):
        import test_media

        self.archive.original("A1", name="IMG_0001.HEIC", data=test_media.heic_running_past_any_file())
        self.archive.original("A2", name="IMG_0002.JPG", month="2020/06")
        with test_media.picky():
            got = self.read()
        self.assertEqual((got["status"], got["assets"], got["read"]), ("ok", 2, 2))
        self.assertEqual(self.one("SELECT read_status FROM icloud_meta m JOIN icloud_asset a ON a.meta_key=m.meta_key WHERE a.name='IMG_0001.HEIC'")[0], "unreadable")

    def many(self, count, album='Summer \\"2019\\"'):
        """An archive of `count` assets that all hold the same bytes (one read of them), with an album whose name has quotes."""
        data = craft.exif_jpeg(original="2020:05:10 12:34:56", offset="+02:00")
        for n in range(count):
            self.archive.original(f"A{n}", name=f"IMG_{n}.JPG", data=data, month="2020/05")
        root = self.archive.save()
        library = root / ".neo" / "library.json"
        library.write_text(library.read_text().replace('"name": "Trip"', '"name": "' + album + '"', 1))
        return root, library

    def test_one_flipped_quote_that_swallows_thousands_of_assets_is_not_ok(self):
        root, library = self.many(10_000)
        text = library.read_text()
        at = text.index('"A1000": {"path": ') + len('"A1000": {"path": ')
        self.assertEqual(text[at], '"')
        library.write_text(text[:at] + "#" + text[at + 1 :] + " " * (jsonstream.ITEM_BYTES + 10))
        got = icloud.read_archive(self.conn, root, DIGEST)
        # the walker lost its place and stopped at the quote of the album's name: about 9,000 entries went and one was counted
        self.assertLess(got["assets"], 1100)
        self.assertEqual(got["assets_damaged"], 1)
        self.assertEqual(got["status"], "incomplete")
        self.assertGreater(got["skipped_chars"] * 20, got["library_chars"])
        self.assertGreater(got["orphans"], 8000)

    def test_a_small_loss_is_not_ok_either(self):
        # only a few entries were swallowed: too few for a part of the file, but the walk was longer than the entries around it
        got, lost = self.flip_before_a_quote(400, flip=100, quote=102)
        self.assertGreaterEqual(lost, 2)
        self.assertEqual(got["status"], "incomplete")

    def flip_before_a_quote(self, count, flip, quote):
        """Turns the opening quote of the path of entry `flip` into a `#`, with a quote inside the name of entry `quote`, which
        turns the walker's quote parity back. Returns the read and how many entries went without being counted."""
        root, library = self.many(count)
        text = library.read_text()
        name = f'"name": "IMG_{quote}.JPG"'
        self.assertIn(name, text)
        text = text.replace(name, f'"name": "IMG_\\"{quote}.JPG"', 1)
        at = text.index(f'"A{flip}": {{"path": ') + len(f'"A{flip}": {{"path": ')
        self.assertEqual(text[at], '"')
        library.write_text(text[:at] + "#" + text[at + 1 :] + " " * (jsonstream.ITEM_BYTES + 10))
        got = icloud.read_archive(self.conn, root, DIGEST)
        return got, count - got["assets"] - got["assets_damaged"]

    def test_a_flip_in_one_of_the_first_three_entries_is_not_ok_either(self):
        # until three entries are known there is no length to compare a walk with: every guess is uncertain
        for flip in (0, 1, 2):
            with self.subTest(flip=flip):
                self.conn.close()
                self.conn = index.open(self.tmp / f"first{flip}.sqlite")
                got, lost = self.flip_before_a_quote(1000, flip=flip, quote=flip + 9)
                self.assertGreaterEqual(lost, 2)
                self.assertEqual(got["status"], "incomplete")

    def add_files(self, root, names):
        manifest = root / ".neo" / "files.json"
        files = json.loads(manifest.read_text())
        for name in names:
            files[name] = {"version": 1, "size": 10, "sha256": hashlib.sha256(name.encode()).hexdigest()}
        manifest.write_text(json.dumps(files))

    def test_deleted_moved_and_drive_files_do_not_make_a_clean_archive_incomplete(self):
        # files.json never drops an entry, library.json holds the current assets: a tenth of the files are of deleted or moved
        # photos, and a tenth are photos of an iCloud Drive folder
        root, _ = self.many(400)
        self.add_files(
            root,
            [f"Photos/2019/01/old{n}.JPG" for n in range(30)]
            + [f"Hidden/2019/01/old{n}.JPG" for n in range(5)]
            + [f"Shared Albums/Trip/old{n}.JPG" for n in range(5)]
            + [f"Drive/Pictures/IMG_{n}.JPG" for n in range(200)],
        )
        got = icloud.read_archive(self.conn, root, DIGEST)
        self.assertEqual((got["status"], got["reasons"]), ("ok", []))
        self.assertEqual(got["orphans"], 40)  # Drive is not counted

    def test_orphans_count_when_the_library_showed_damage(self):
        root, library = self.many(400)
        text = library.read_text()
        # one entry whose path is not a string: damaged, and its file has no entry any more
        text = text.replace('"A5": {"path": "', '"A5": {"path": 5, "was": "', 1)
        library.write_text(text)
        self.add_files(root, [f"Photos/2019/01/old{n}.JPG" for n in range(40)])
        got = icloud.read_archive(self.conn, root, DIGEST)
        self.assertEqual(got["assets_damaged"], 1)
        self.assertEqual((got["status"], got["reasons"]), ("incomplete", ["orphans"]))

    def test_a_few_orphans_with_a_damaged_entry_are_still_ok(self):
        root, library = self.many(400)
        library.write_text(library.read_text().replace('"A5": {"path": "', '"A5": {"path": 5, "was": "', 1))
        self.add_files(root, [f"Photos/2019/01/old{n}.JPG" for n in range(5)])
        got = icloud.read_archive(self.conn, root, DIGEST)
        self.assertEqual((got["assets_damaged"], got["status"], got["reasons"]), (1, "ok", []))

    def test_a_flipped_byte_never_loses_two_or_more_entries_while_the_status_is_ok(self):
        rng = random.Random(20261227)
        count = 40
        root, library = self.many(count)
        original = library.read_text()
        head_end = original.index('"albums"')
        pad = ' ' * (jsonstream.ITEM_BYTES + 10)
        lost_and_flagged = ok_and_whole = 0
        bad = []
        for number in range(max(FUZZ // 4, 200)):
            position = rng.randrange(head_end)
            replacement = rng.choice('#" {}[]:,\\0tn')
            library.write_text(original[:position] + replacement + original[position + 1 :] + pad)
            conn = index.open(self.tmp / f"fuzz{number % 4}.sqlite")
            try:
                got = icloud.read_archive(conn, root, DIGEST)
            except BaseException as error:  # noqa: BLE001 - this is what is counted
                bad.append((position, replacement, type(error).__name__))
                continue
            finally:
                conn.close()
            if got["status"] in ("unreadable", "empty", "no_index"):
                continue
            lost = count - got["assets"] - got["assets_damaged"]
            if lost >= 2 and got["status"] == "ok":
                bad.append((position, replacement, f"lost {lost} and ok"))
            elif lost >= 2:
                lost_and_flagged += 1
            else:
                ok_and_whole += 1
        self.assertEqual(bad, [])
        self.assertGreater(lost_and_flagged, 0)  # the fuzz did reach the case
        self.assertGreater(ok_and_whole, 0)

    def test_a_folder_of_the_share_that_is_a_link_is_not_followed(self):
        relative = self.archive.original("A1", month="2020/05")
        outside = self.tmp / "outside"
        outside.mkdir()
        (outside / Path(relative).name).write_bytes((self.archive.root / relative).read_bytes())
        self.archive.save()
        folder = self.archive.root / "Photos" / "2020" / "05"
        for item in folder.iterdir():
            item.rename(outside / item.name) if not (outside / item.name).exists() else item.unlink()
        folder.rmdir()
        folder.symlink_to(outside)
        got = icloud.read_archive(self.conn, self.archive.root, DIGEST)
        self.assertEqual(got["read"], 1)
        self.assertEqual(self.one("SELECT m.read_status, m.embedded_date FROM icloud_meta m JOIN icloud_asset a ON a.meta_key=m.meta_key")[0], "unreadable")

    def test_an_original_is_read_once_per_sha(self):
        data = craft.exif_jpeg(original="2020:05:10 12:34:56")
        self.archive.original("A1", data=data)
        self.archive.original("A2", name="IMG_0002.JPG", data=data, month="2020/06")
        with mock.patch.object(media, "read", wraps=media.read) as spy:
            self.read()
        self.assertEqual(spy.call_count, 1)
        self.assertEqual(self.one("SELECT count(*) FROM icloud_meta")[0], 1)
        # and the second audit reads nothing
        self.conn.execute("DELETE FROM icloud_asset")
        self.conn.execute("DELETE FROM icloud_file")
        with mock.patch.object(media, "read", wraps=media.read) as spy:
            icloud.read_archive(self.conn, self.archive.root, DIGEST)
        self.assertEqual(spy.call_count, 0)

    def test_the_second_original_the_edit_and_the_video_belong_to_their_asset(self):
        relative = self.archive.original("A1", name="IMG_0001.HEIC")
        stem = relative.rsplit(".", 1)[0]
        self.archive.extra_file(stem + "-alt.JPG", b"alt")
        self.archive.extra_file(stem + "-edited.JPG", b"edited")
        self.archive.extra_file(stem + ".MOV", b"video")
        self.archive.extra_file(relative + ".xmp", b"x")
        self.read()
        files_of = [r[0] for r in self.conn.execute("SELECT f.path FROM icloud_file f JOIN icloud_asset a ON a.stem=f.stem ORDER BY f.path")]
        self.assertEqual(sorted(files_of), sorted([relative, stem + "-alt.JPG", stem + "-edited.JPG", stem + ".MOV"]))

    def test_the_wrong_account_or_no_marker_is_not_read(self):
        self.archive.original("A1")
        root = self.archive.save()
        self.assertEqual(icloud.read_archive(self.conn, root, "e" * 20)["status"], "other")
        self.assertEqual(self.one("SELECT count(*) FROM icloud_asset")[0], 0)
        (root / ".neo-account").unlink()
        self.assertEqual(icloud.read_archive(self.conn, root, DIGEST)["status"], "absent")
        self.assertEqual(icloud.read_archive(self.conn, self.tmp / "nothing", DIGEST)["status"], "absent")
        (root / ".neo-account").symlink_to(self.tmp / "elsewhere")
        self.assertEqual(icloud.read_archive(self.conn, root, DIGEST)["status"], "unreadable")
        (root / ".neo-account").unlink()
        (root / ".neo-account").write_text("[1, 2")
        self.assertEqual(icloud.read_archive(self.conn, root, DIGEST)["status"], "unreadable")

    def test_a_library_over_512_mib_is_refused_before_it_is_read(self):
        self.archive.original("A1")
        root = self.archive.save()
        with open(root / ".neo" / "library.json", "r+b") as fp:
            fp.truncate(512 * 2**20 + 1)
        started = time.monotonic()
        got = icloud.read_archive(self.conn, root, DIGEST)
        self.assertEqual(got["status"], "unreadable")
        self.assertIn("larger", got["reason"])
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(self.one("SELECT count(*) FROM icloud_meta")[0], 0)

    def test_the_manifest_over_the_cap_is_refused_too(self):
        self.archive.original("A1")
        root = self.archive.save()
        with open(root / ".neo" / "files.json", "r+b") as fp:
            fp.truncate(512 * 2**20 + 1)
        self.assertEqual(icloud.read_archive(self.conn, root, DIGEST)["status"], "unreadable")

    def test_a_cap_that_the_stream_counts_also_holds_for_a_file_that_grows(self):
        data = b'{"assets": {}, "albums": {}}' + b" " * (2 * 2**20)
        with mock.patch.object(jsonstream, "FILE_BYTES", 1024 * 1024):
            stream = jsonstream.Stream(io.BytesIO(data))
            with self.assertRaises(jsonstream.JsonDamaged) as raised:
                for _ in jsonstream.members(stream):
                    stream.skip()
                jsonstream.finish(stream)
            self.assertIn("larger", str(raised.exception))

    def test_a_library_that_is_a_link_or_a_folder_or_broken_is_unreadable_not_an_exception(self):
        self.archive.original("A1")
        root = self.archive.save()
        library = root / ".neo" / "library.json"
        for damage in (
            b"",
            b"[]",
            b'{"assets": [',
            b'{"assets": {"a": {"path": "x"}} "albums": {}}',
            b'{"assets": {"a": NaN}}',
            b'{"assets": {"a": ' + b"[" * 5000 + b"]" * 5000 + b"}}",
            b'{"assets": {"\xff": {}}}',
            b'{"assets": {"a": {"x": "' + b"a" * (jsonstream.ITEM_BYTES + 10) + b'"}}}',
            b'{"assets": {"a": {}}} trailing',
        ):
            library.write_bytes(damage)
            got = icloud.read_archive(self.conn, root, DIGEST)
            self.assertEqual(got["status"], "unreadable", damage[:30])
        library.unlink()
        library.symlink_to(self.tmp / "elsewhere")
        self.assertEqual(icloud.read_archive(self.conn, root, DIGEST)["status"], "unreadable")

    def test_one_asset_over_a_limit_is_counted_and_the_library_is_still_read(self):
        self.archive.original("A1")
        self.archive.original("A2", name="IMG_0002.JPG", data=craft.exif_jpeg(original="2020:05:11 12:34:56"), month="2020/06")
        root = self.archive.save()
        library = root / ".neo" / "library.json"
        text = library.read_text()
        big = '"big": {"path": "Photos/x.jpg", "name": "' + "x" * (jsonstream.ITEM_BYTES + 5) + '"}, '
        deep = '"deep": ' + "[" * 4000 + "]" * 4000 + ", "
        library.write_text(text.replace('"assets": {', '"assets": {' + big + deep, 1))
        manifest = root / ".neo" / "files.json"
        manifest.write_text(manifest.read_text().replace("{", '{"Photos/y.jpg": {"sha256": "' + "z" * (jsonstream.ITEM_BYTES + 5) + '"}, ', 1))
        got = icloud.read_archive(self.conn, root, DIGEST)
        self.assertEqual((got["status"], got["assets"], got["assets_damaged"], got["files"], got["files_damaged"]), ("incomplete", 2, 2, 2, 1))

    def test_assets_with_bad_entries_are_counted_and_the_rest_is_kept(self):
        self.archive.original("A1")
        self.archive.assets["B"] = {"path": "../../etc/passwd", "name": "x", "created": "2020-01-01T00:00:00+00:00"}
        self.archive.assets["C"] = {"path": "Photos/x.jpg", "name": 7, "created": "not a date"}
        self.archive.assets["D"] = "text"
        self.archive.assets["E" * 300] = {"path": "Photos/y.jpg"}
        got = self.read()
        self.assertEqual((got["assets"], got["assets_damaged"]), (2, 3))
        self.assertIsNone(self.one("SELECT created FROM icloud_asset WHERE path='Photos/x.jpg'")[0])

    def test_names_are_made_safe_for_a_page(self):
        self.archive.original("A1", name="a‮b\nc<img src=x>.jpg")
        self.read()
        shown = self.one("SELECT name FROM icloud_asset")[0]
        self.assertNotIn("‮", shown)
        self.assertNotIn("\n", shown)

    def test_a_big_library_is_read_in_bounded_memory(self):
        assets = {f"id{n}": {"path": f"Photos/2020/05/{n:08}.JPG", "name": f"IMG_{n}.JPG", "created": "2020-05-10T12:34:56+02:00", "favorite": False} for n in range(80_000)}
        listing = {p["path"]: {"version": 1, "size": 10, "sha256": f"{n:064x}"} for n, p in enumerate(assets.values())}
        root = self.archive.root
        (root / ".neo" / "library.json").write_text(json.dumps({"assets": assets, "albums": {"x": {"assets": list(assets)}}}))
        (root / ".neo" / "files.json").write_text(json.dumps(listing))
        size = (root / ".neo" / "library.json").stat().st_size
        del assets, listing
        tracemalloc.start()
        self.conn.execute("BEGIN")
        library = icloud._read_library(self.conn, root, None)
        manifest = icloud._read_manifest(self.conn, root, None)
        self.conn.execute("COMMIT")
        peak = tracemalloc.get_traced_memory()[1]
        tracemalloc.stop()
        self.assertEqual((library[0], manifest[0]), (80_000, 80_000))
        self.assertGreater(size, 10_000_000)
        self.assertLess(peak, 3_000_000)

    def test_a_stop_ends_the_read(self):
        for n in range(3):
            self.archive.original(f"A{n}", name=f"IMG_{n}.JPG", month=f"2020/0{n + 1}")
        stop = errors.StopFlag()
        stop.set = True
        with self.assertRaises(errors.Stopped):
            self.read(stop=stop)


class Streams(unittest.TestCase):
    def walk(self, text, chunk=7):
        with mock.patch.object(jsonstream, "CHUNK", chunk):
            stream = jsonstream.Stream(io.BytesIO(text.encode()))
            seen = {}
            for key in jsonstream.members(stream):
                if key.startswith("skip"):
                    stream.skip()
                else:
                    seen[key] = stream.value()
            jsonstream.finish(stream)
            return seen

    def test_members_and_skips_across_tiny_chunks(self):
        text = json.dumps({"a": {"x": [1, 2, {"y": "q\"uo\\te}]"}]}, "skip1": {"z": ["}", "\\\\", "\\\"", {"d": {}}]}, "b": -12.5e3, "skip2": "s\\\"}", "c": None, "d": True, "skip3": 12345, "e": "ü "}, ensure_ascii=False)
        for chunk in (1, 2, 3, 7, 64):
            seen = self.walk(text, chunk)
            self.assertEqual(seen["a"], {"x": [1, 2, {"y": 'q"uo\\te}]'}]}, chunk)
            self.assertEqual((seen["b"], seen["c"], seen["d"], seen["e"]), (-12500.0, None, True, "ü "), chunk)

    def test_a_number_that_ends_the_chunk_is_not_cut(self):
        seen = self.walk('{"a": 1234567890, "b": true, "c": null, "d": -0.5}', 3)
        self.assertEqual(seen, {"a": 1234567890, "b": True, "c": None, "d": -0.5})

    def test_a_value_that_was_not_read_is_refused(self):
        stream = jsonstream.Stream(io.BytesIO(b'{"a": 1}'))
        with self.assertRaises(jsonstream.JsonDamaged):
            for _ in jsonstream.members(stream):
                pass

    def test_nesting_over_32_is_refused_when_skipped(self):
        stream = jsonstream.Stream(io.BytesIO(b'{"skip": ' + b"[" * 40 + b"]" * 40 + b"}"))
        with self.assertRaises(jsonstream.JsonDamaged):
            for _ in jsonstream.members(stream):
                stream.skip()

    def test_white_space_and_long_escaped_strings_are_walked_in_c_not_a_step_at_a_time(self):
        started = time.monotonic()
        stream = jsonstream.Stream(io.BytesIO(b" " * (64 << 20) + b'{"a": 1}'), cap=100 << 20)
        self.assertEqual(stream.peek(), "{")
        self.assertLess(time.monotonic() - started, 2)
        started = time.monotonic()
        stream = jsonstream.Stream(io.BytesIO(b'{"skip": "' + b"\\n" * (24 << 20) + b'", "b": 1}'), cap=100 << 20)
        for key in jsonstream.members(stream):
            stream.skip() if key == "skip" else stream.value()
        jsonstream.finish(stream)
        self.assertLess(time.monotonic() - started, 3)

    def test_a_stop_ends_the_read_between_chunks(self):
        stop = errors.StopFlag()
        stream = jsonstream.Stream(io.BytesIO(b" " * (8 << 20) + b"{}"), stop=stop)
        stop.set = True
        with self.assertRaises(errors.Stopped):
            stream.peek()

    def test_a_reader_that_gives_a_few_bytes_at_a_time_does_not_make_a_value_quadratic(self):
        class Drip(io.RawIOBase):
            def __init__(self, data):
                self.data = io.BytesIO(data)

            def readable(self):
                return True

            def read(self, size=-1):
                return self.data.read(1)

        text = json.dumps({"a": {"x": "y" * 60_000}}).encode()
        started = time.monotonic()
        stream = jsonstream.Stream(Drip(text))
        for _ in jsonstream.members(stream):
            for _ in jsonstream.members(stream):
                self.assertEqual(len(stream.value()), 60_000)
        self.assertLess(time.monotonic() - started, 1)

    def assets_of(self, data, chunk=None):
        """What `icloud._read_library` does with the stream, without the index: assets read, assets dropped (ItemDamaged)."""
        with mock.patch.object(jsonstream, "CHUNK", chunk or jsonstream.CHUNK):
            stream = jsonstream.Stream(io.BytesIO(data))
            read = dropped = 0
            for section in jsonstream.members(stream):
                if section != "assets":
                    stream.skip()
                    continue
                for _key in jsonstream.members(stream):
                    try:
                        stream.value()
                        read += 1
                    except jsonstream.ItemDamaged:
                        dropped += 1
            jsonstream.finish(stream)
            return read, dropped

    TAIL = b'"pad": "' + b"x" * (jsonstream.ITEM_BYTES + 1000) + b'"'

    def test_a_broken_scalar_with_more_than_a_megabyte_after_it_does_not_recurse(self):
        for broken in (b'"a": tru,', b'"a": 12345678901234567890' + b"9" * 5000 + b",", b'"a": #,', b'"a": nul,'):
            data = b'{"assets": {' + broken + b' "b": 2}, ' + self.TAIL + b"}"
            try:
                got = self.assets_of(data)
            except jsonstream.JsonDamaged:
                got = "damaged"
            # the broken asset is dropped and counted and the next one is read: never a RecursionError
            self.assertEqual(got, (1, 1), broken[:20])

    def test_a_key_whose_quote_was_flipped_is_a_damaged_file_not_a_crash(self):
        for flipped in (b"#", b" "):
            data = b'{"assets": {' + flipped + b'a": 1, "b": 2}, ' + self.TAIL + b"}"
            with self.assertRaises(jsonstream.JsonDamaged):
                self.assets_of(data)

    def test_a_value_nested_a_hundred_thousand_deep_is_dropped_or_refused_without_recursing(self):
        deep = b"[" * 100_000 + b"]" * 100_000
        self.assertEqual(self.assets_of(b'{"assets": {"a": ' + deep + b', "b": 2}}'), (1, 1))
        # a section that is skipped and is too deep is a damaged file, said as such
        with self.assertRaises(jsonstream.JsonDamaged):
            self.assets_of(b'{"albums": ' + deep + b', "assets": {"b": 2}}')
        # unbalanced: the file ends inside it
        with self.assertRaises(jsonstream.JsonDamaged):
            self.assets_of(b'{"assets": {"a": ' + b"[" * 100_000)

    def test_a_value_over_a_limit_is_dropped_alone_and_the_stream_goes_on(self):
        big = '"' + "x" * (jsonstream.ITEM_BYTES + 5) + '"'
        deep = "[" * 5000 + "]" * 5000
        text = '{"a": 1, "big": ' + big + ', "b": 2, "deep": ' + deep + ', "keys": {' + ",".join(f'"k{n}": 0' for n in range(1100)) + '}, "c": 3}'
        stream = jsonstream.Stream(io.BytesIO(text.encode()))
        seen, dropped = {}, []
        for key in jsonstream.members(stream):
            try:
                seen[key] = stream.value()
            except jsonstream.ItemDamaged:
                dropped.append(key)
        jsonstream.finish(stream)
        self.assertEqual((seen, dropped), ({"a": 1, "b": 2, "c": 3}, ["big", "deep", "keys"]))

    def test_a_jsonstream_is_fast_enough(self):
        text = json.dumps({"a": {f"k{n}": {"v": n, "s": "x" * 20} for n in range(50_000)}})
        started = time.monotonic()
        stream = jsonstream.Stream(io.BytesIO(text.encode()))
        count = 0
        for _ in jsonstream.members(stream):
            for _ in jsonstream.members(stream):
                stream.value()
                count += 1
        self.assertEqual(count, 50_000)
        self.assertLess(time.monotonic() - started, 5)


class Parsing(unittest.TestCase):
    def test_xmp_dates(self):
        self.assertEqual(icloud.xmp_time("2020-05-10T12:34:56+02:00"), epoch(2020, 5, 10, 10, 34, 56))
        self.assertEqual(icloud.xmp_time("2020:05:10 12:34:56"), epoch(2020, 5, 10, 12, 34, 56))
        self.assertEqual(icloud.xmp_time("2020-05-10"), epoch(2020, 5, 10))
        for bad in ("", None, "x" * 100, "0000-00-00T00:00:00", "9999-12-31T00:00:00", "2020-13-01", 5):
            self.assertIsNone(icloud.xmp_time(bad), bad)

    def test_an_xmp_time_without_an_offset_is_the_wall_clock_of_the_host_zone(self):
        import zoneinfo

        zurich = zoneinfo.ZoneInfo("Europe/Zurich")
        self.assertEqual(icloud.xmp_time("2020-05-10T12:34:56", zurich), epoch(2020, 5, 10, 10, 34, 56))
        self.assertEqual(icloud.xmp_time("2020:05:10 12:34:56", zurich), epoch(2020, 5, 10, 10, 34, 56))
        self.assertEqual(icloud.xmp_time("2020-05-10T12:34:56+02:00", zurich), epoch(2020, 5, 10, 10, 34, 56))
        self.assertEqual(icloud.xmp_time("2020-05-10T12:34:56"), epoch(2020, 5, 10, 12, 34, 56))

    def test_xmp_coordinates(self):
        self.assertAlmostEqual(icloud._coordinate("47,30.5N"), 47.508333, places=5)
        self.assertAlmostEqual(icloud._coordinate("8,30E"), 8.5, places=5)
        self.assertAlmostEqual(icloud._coordinate("33,52S"), -33.866667, places=5)
        self.assertEqual(icloud._coordinate("-12.5"), -12.5)
        for bad in ("", "x", "1,2,3,4", "nan", "1" * 50, None):
            self.assertIsNone(icloud._coordinate(bad), bad)

    def test_names_compare_by_what_they_say(self):
        self.assertEqual(names.key("IMG_0001-edited.JPG"), ("img_0001", "jpg"))
        self.assertEqual(names.key("img_0001.jpeg"), ("img_0001", "jpg"))
        self.assertEqual(names.key("Café.PNG"), names.key("Café.png"))
        self.assertEqual(names.key("IMG_0001-bearbeitet.JPG"), ("img_0001", "jpg"))
        self.assertEqual(names.key("-edited.jpg"), ("-edited", "jpg"))
        self.assertEqual(names.key(""), ("", ""))
        self.assertEqual(names.key(None), ("", ""))
        self.assertEqual(names.key("a/b/c.TIFF"), ("c", "tif"))
        self.assertEqual(names.key("x" * 5000 + ".jpg")[1], "")  # cut at 1,024 bytes: the extension is gone, not read


class Fuzz(unittest.TestCase):
    """Nothing but `JsonDamaged` or a status leaves the readers, whatever the bytes."""

    def mutate(self, rng, data):
        data = bytearray(data)
        for _ in range(rng.randint(1, 6)):
            kind = rng.randint(0, 4)
            at = rng.randrange(len(data) + 1)
            if kind == 0 and data:
                data[min(at, len(data) - 1)] = rng.randrange(256)
            elif kind == 1:
                data[at:at] = bytes(rng.choice(b'{}[]",:\\ \n0-9aE') for _ in range(rng.randint(1, 8)))
            elif kind == 2 and data:
                del data[at : at + rng.randint(1, 20)]
            elif kind == 3:
                data = data[: at or 1]
            else:
                data[at:at] = bytes(rng.randrange(256) for _ in range(rng.randint(1, 5)))
        return bytes(data)

    def test_a_mutated_library_never_escapes(self):
        rng = random.Random(20261221)
        library = json.dumps(
            {"assets": {f"id{n}": {"path": f"Photos/2020/05/{n}.JPG", "name": f"IMG_{n}.JPG", "created": "2020-05-10T12:34:56+02:00", "favorite": n % 2 == 0, "edited": f"Photos/2020/05/{n}-edited.JPG"} for n in range(30)}, "albums": {"a": {"name": "x\"y", "assets": ["id1", "id2"]}}}
        ).encode()
        manifest = json.dumps({f"Photos/2020/05/{n}.JPG": {"version": 1, "size": n, "sha256": f"{n:064x}"} for n in range(30)}).encode()
        escaped = []
        statuses = set()
        for number in range(FUZZ):
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                (root / ".neo").mkdir()
                (root / ".neo-account").write_text(json.dumps(DIGEST))
                (root / ".neo" / "library.json").write_bytes(self.mutate(rng, library) if number % 2 == 0 else library)
                (root / ".neo" / "files.json").write_bytes(self.mutate(rng, manifest) if number % 2 == 1 else manifest)
                conn = index.open(root / "index.sqlite")
                try:
                    with mock.patch.object(jsonstream, "CHUNK", rng.choice([1, 5, 64, 4096])):
                        statuses.add(icloud.read_archive(conn, root, DIGEST)["status"])
                except BaseException as error:  # noqa: BLE001 - this is what is counted
                    escaped.append((number, type(error).__name__))
                finally:
                    conn.close()
        self.assertEqual(escaped, [])
        self.assertLessEqual(statuses, {"ok", "unreadable", "incomplete", "empty", "no_index"})
        self.assertTrue({"incomplete", "unreadable"} <= statuses, statuses)

    def test_a_single_byte_changed_anywhere_in_a_library_never_escapes(self):
        # the library has more than a megabyte after the part that is changed, so that the branch that walks past a broken value runs
        rng = random.Random(20261225)
        head = json.dumps(
            {"assets": {f"id{n}": {"path": f"Photos/2020/05/{n}.JPG", "name": f"IMG_{n}.JPG", "created": "2020-05-10T12:34:56+02:00", "favorite": n % 2 == 0, "edited": 7 if n == 3 else None} for n in range(12)}, "albums": {"a": {"name": "x", "assets": ["id1", "id2"]}}}
        ).encode()
        tail = b', "pad": "' + b"y" * (jsonstream.ITEM_BYTES + 5000) + b'"}'
        document = head[:-1] + tail
        manifest = json.dumps({f"Photos/2020/05/{n}.JPG": {"version": 1, "size": n, "sha256": f"{n:064x}"} for n in range(12)}).encode()
        manifest = manifest[:-1] + b', "pad": {"sha256": "' + b"z" * (jsonstream.ITEM_BYTES + 5000) + b'"}}'
        replacements = [b"#", b" ", b'"', b"0", b"{", b"[", b"}", b"]", b",", b":", b"\\", b"t", b"\x00", b"9"]
        escaped = []

        def walk(data, section):
            stream = jsonstream.Stream(io.BytesIO(data))
            if section == "library":
                for name in jsonstream.members(stream):
                    if name != "assets":
                        stream.skip()
                        continue
                    for _key in jsonstream.members(stream):
                        try:
                            stream.value()
                        except jsonstream.ItemDamaged:
                            pass
            else:
                for _key in jsonstream.members(stream):
                    try:
                        stream.value()
                    except jsonstream.ItemDamaged:
                        pass
            jsonstream.finish(stream)

        # every position of the first part of both files with a few replacements, then random ones over the whole file
        cases = []
        for section, data, limit in (("library", document, len(head)), ("manifest", manifest, 1200)):
            for position in range(0, limit, 1 if FUZZ >= 2000 else 3):
                for replacement in rng.sample(replacements, 3):
                    cases.append((section, data, position, replacement))
            for _ in range(FUZZ):
                cases.append((section, data, rng.randrange(len(data)), rng.choice(replacements)))
        for section, data, position, replacement in cases:
            changed = data[:position] + replacement + data[position + 1 :]
            try:
                walk(changed, section)
            except jsonstream.JsonDamaged:
                pass
            except BaseException as error:  # noqa: BLE001 - this is what is counted
                escaped.append((section, position, replacement, type(error).__name__))
        self.assertEqual(escaped, [])

    def test_a_mutated_library_with_a_megabyte_after_the_damage_never_escapes_the_reader(self):
        rng = random.Random(20261226)
        head = json.dumps(
            {"assets": {f"id{n}": {"path": f"Photos/2020/05/{n}.JPG", "name": f"IMG_{n}.JPG", "created": "2020-05-10T12:34:56+02:00", "favorite": n % 2 == 0} for n in range(12)}}
        ).encode()[:-1]
        pad = b', "pad": "' + b"y" * (jsonstream.ITEM_BYTES + 2000) + b'"}'
        manifest = json.dumps({f"Photos/2020/05/{n}.JPG": {"version": 1, "size": n, "sha256": f"{n:064x}"} for n in range(12)}).encode()[:-1]
        mpad = b', "pad": {"sha256": "' + b"z" * (jsonstream.ITEM_BYTES + 2000) + b'"}}'
        escaped = []
        statuses = set()
        for number in range(FUZZ // 4):
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                (root / ".neo").mkdir()
                (root / ".neo-account").write_text(json.dumps(DIGEST))
                bytes_ = bytearray(head)
                manifest_ = bytearray(manifest)
                target = bytes_ if number % 2 == 0 else manifest_
                target[rng.randrange(len(target))] = rng.choice(b'#"{[}]:,\\ 0t\x00')
                (root / ".neo" / "library.json").write_bytes(bytes(bytes_) + pad)
                (root / ".neo" / "files.json").write_bytes(bytes(manifest_) + mpad)
                conn = index.open(root / "index.sqlite")
                try:
                    with mock.patch.object(jsonstream, "CHUNK", rng.choice([64, 4096, 65536])):
                        statuses.add(icloud.read_archive(conn, root, DIGEST)["status"])
                except BaseException as error:  # noqa: BLE001 - this is what is counted
                    escaped.append((number, type(error).__name__))
                finally:
                    conn.close()
        self.assertEqual(escaped, [])
        self.assertLessEqual(statuses, {"ok", "unreadable", "incomplete", "empty", "no_index"})

    def test_a_mutated_xmp_never_escapes_and_is_quick(self):
        rng = random.Random(20261222)
        escaped = []
        started = time.monotonic()
        outcomes = set()
        for number in range(FUZZ * 5):
            data = self.mutate(rng, XMP)
            try:
                parsed = icloud.parse_xmp(data)
                outcomes.add("ok")
                self.assertEqual(set(parsed), {"date", "lat", "lon", "description"})
            except ValueError:
                outcomes.add("refused")
            except BaseException as error:  # noqa: BLE001
                escaped.append((number, type(error).__name__))
        self.assertEqual(escaped, [])
        self.assertEqual(outcomes, {"ok", "refused"})
        self.assertLess(time.monotonic() - started, 30)

    def test_a_large_xmp_is_parsed_within_a_budget(self):
        for body in (b"<a>" * 80_000, b"<a b='1'/>" * 20_000, b"<a>" + b"x" * 250_000 + b"</a>"):
            data = (b"<x>" + body + b"</x>")[: icloud.XMP_BYTES]
            started = time.monotonic()
            try:
                icloud.parse_xmp(data)
            except ValueError:
                pass
            self.assertLess(time.monotonic() - started, 2)


if __name__ == "__main__":
    unittest.main()
