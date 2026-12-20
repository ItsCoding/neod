import contextlib
import gzip
import io
import os
import stat
import tarfile
import tempfile
import threading
import time
import unittest
import zipfile
import zlib
from pathlib import Path
from unittest import mock

import archive as archive_module
import craft
import errors
import index
import parts
import safe
import unpack

BASE = "Takeout/Google Photos"
JPEG = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00" + b"A" * 400 + b"\xff\xd9"


class Case(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        root = Path(self.dir.name)
        self.source = root / "source"
        self.root = root / "copy"
        self.state = root / "state"
        for d in (self.source, self.root, self.state):
            d.mkdir()
        self.conn = index.open(self.state / "index.sqlite")
        self.stop = errors.StopFlag()
        self.archive_id = None
        self.out = io.StringIO()
        self._redirect = contextlib.redirect_stdout(self.out)
        self._redirect.__enter__()

    def tearDown(self):
        self._redirect.__exit__(None, None, None)
        try:
            self.conn.close()
        except Exception:
            pass
        self.dir.cleanup()

    # ---- helpers ----
    def archive(self, **kw):
        # what the settings remember after the first run: the id the marker got
        kw.setdefault("archive_id", self.archive_id)
        copy = archive_module.Archive(self.root, **kw)
        self.archive_id = copy.id
        return copy

    def survey(self):
        return parts.survey(self.conn, self.source, 1)[1]

    def run_import(self, **kw):
        copy = self.archive(**kw.pop("archive", {}))
        try:
            return unpack.import_parts(self.conn, copy, self.survey(), self.stop, **kw)
        finally:
            copy.close()

    def zip(self, files, number=1, **kw):
        return craft.zip_part(self.source / f"takeout-20261220T101500Z-{number:03d}.zip", files, **kw)

    def raw_zip(self, raw, number=1, **kw):
        return raw.write(self.source / f"takeout-20261220T101500Z-{number:03d}.zip", **kw)

    def tar(self, members, number=1, gz=True):
        return craft.tar_part(self.source / f"takeout-20261220T101500Z-{number:03d}.tgz", members, gz=gz)

    def rows(self, sql, *args):
        return self.conn.execute(sql, args).fetchall()

    def statuses(self):
        return dict(self.rows("SELECT status, count(*) FROM entry GROUP BY status"))

    def part_status(self):
        return [r[0] for r in self.rows("SELECT status FROM part ORDER BY id")]

    def tree(self):
        return sorted(p.relative_to(self.root).as_posix() for p in self.root.rglob("*") if p.is_file() and ".neo" not in p.parts[len(self.root.parts) :] and p.name != ".neo-takeout")

    def leftovers(self):
        return list((self.root / ".neo" / "tmp").iterdir())


class Basics(Case):
    def test_a_takeout_is_kept_once_per_content_with_its_occurrences(self):
        self.zip(craft.takeout_files())
        ing = self.run_import()
        self.assertEqual(self.part_status(), ["imported"])
        kinds = dict(self.rows("SELECT kind, count(*) FROM file GROUP BY kind"))
        # 2 photos + 1 video; 3 sidecars + the album's metadata file; IMG_0001.jpg is in a year folder and in the album
        self.assertEqual(kinds["photo"], 2)
        self.assertEqual(kinds["video"], 1)
        self.assertEqual(self.rows("SELECT count(*) FROM occurrence o JOIN file f ON f.sha256=o.file_sha256 WHERE f.kind<>'json'")[0][0], 4)
        self.assertEqual(
            self.tree()[:3],
            [
                "Library/Photos from 2015/IMG_0001.jpg",
                "Library/Photos from 2015/IMG_0001.jpg.json",
                "Library/Photos from 2015/IMG_0002.jpg",
            ],
        )
        # everything outside Takeout/Google Photos was skipped without a row
        self.assertEqual(self.rows("SELECT count(*) FROM entry WHERE name LIKE '%Calendar%' OR name LIKE '%archive_browser%'")[0][0], 0)
        self.assertEqual(ing.written > 0, True)
        self.assertEqual(self.leftovers(), [])

    def test_files_are_group_readable_and_folders_are_not_world_readable(self):
        os.umask(0o027)
        self.zip(craft.takeout_files())
        self.run_import()
        path = self.root / "Library" / "Photos from 2015" / "IMG_0001.jpg"
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o640)
        self.assertEqual(stat.S_IMODE(path.parent.stat().st_mode), 0o750)

    def test_the_hashes_are_of_the_bytes_written(self):
        import hashlib

        self.zip({f"{BASE}/Photos from 2015/a.jpg": JPEG})
        self.run_import()
        sha256, sha1, size = self.rows("SELECT sha256, sha1, size FROM file")[0]
        self.assertEqual(sha256, hashlib.sha256(JPEG).hexdigest())
        self.assertEqual(sha1, hashlib.sha1(JPEG).hexdigest())
        self.assertEqual(size, len(JPEG))

    def test_duplicate_content_across_two_parts_is_stored_once_with_two_occurrences(self):
        self.zip({f"{BASE}/Photos from 2015/a.jpg": JPEG}, number=1)
        self.zip({f"{BASE}/Holiday/a.jpg": JPEG}, number=2)
        self.run_import()
        self.assertEqual(self.rows("SELECT count(*) FROM file")[0][0], 1)
        self.assertEqual(self.rows("SELECT count(*) FROM occurrence")[0][0], 2)
        self.assertEqual(sorted(self.statuses().items()), [("dup", 1), ("kept", 1)])
        self.assertEqual(len(self.tree()), 1)

    def test_same_name_different_content_is_two_files_with_a_digest_mark(self):
        self.zip({f"{BASE}/Photos from 2015/a.jpg": JPEG}, number=1)
        self.zip({f"{BASE}/Photos from 2015/a.jpg": JPEG + b"B"}, number=2)
        self.run_import()
        names = sorted(Path(p).name for (p,) in self.rows("SELECT path FROM file"))
        self.assertEqual(len(names), 2)
        self.assertEqual(names[0], "a.jpg")
        self.assertRegex(names[1], r"^a~[0-9a-f]{8}\.jpg$")

    def test_case_folding_paths_do_not_collide(self):
        self.zip({f"{BASE}/Photos from 2015/IMG.JPG": JPEG, f"{BASE}/Photos from 2015/img.jpg": JPEG + b"x"})
        self.run_import()
        paths = [p for (p,) in self.rows("SELECT path FROM file")]
        self.assertEqual(len({p.casefold() for p in paths}), 2)

    def test_what_is_kept_is_decided_by_magic_bytes_then_by_extension(self):
        self.zip(
            {
                f"{BASE}/Photos from 2015/noext": JPEG,
                f"{BASE}/Photos from 2015/readme.txt": b"hello",
                f"{BASE}/Photos from 2015/fake.jpg": b"<html>not a picture</html>",
                f"{BASE}/Photos from 2015/clip.mov": b"\x00\x00\x00\x14ftypqt  \x00\x00\x00\x00qt  ",
            }
        )
        self.run_import()
        kept = {Path(p).name: k for p, k in self.rows("SELECT path, kind FROM file")}
        self.assertEqual(kept, {"noext": "photo", "fake.jpg": "photo", "clip.mov": "video"})
        self.assertEqual(self.statuses().get("other"), 1)

    def test_a_json_over_1_mib_is_refused_and_not_kept(self):
        self.zip({f"{BASE}/Photos from 2015/a.jpg.json": b'{"title":"' + b"x" * (1024 * 1024) + b'"}'})
        self.run_import()
        self.assertEqual(self.statuses(), {"refused:too_big": 1})
        self.assertEqual(self.rows("SELECT count(*) FROM file")[0][0], 0)

    def test_the_sidecar_is_parsed_into_the_index(self):
        self.zip(craft.takeout_files())
        self.run_import()
        row = self.rows("SELECT title, taken, lat, lon FROM sidecar WHERE base='IMG_0001.jpg'")[0]
        self.assertEqual(row, ("IMG_0001.jpg", 1420070400, 47.5, 8.5))


class Names(Case):
    def test_zip_slip_names_are_refused_and_nothing_is_written_outside(self):
        raw = craft.RawZip()
        for name in ("Takeout/Google Photos/../../x.jpg", "/abs/x.jpg", "a/../../b.jpg", "Takeout\\Google Photos\\x.jpg", "../x.jpg"):
            raw.add(name, JPEG)
        raw.add(f"{BASE}/ok.jpg", JPEG)
        self.raw_zip(raw)
        outside = {p.name for p in Path(self.dir.name).iterdir()}
        self.run_import()
        self.assertEqual({p.name for p in Path(self.dir.name).iterdir()}, outside)
        self.assertEqual(self.statuses().get("refused:name"), 5)
        self.assertEqual([Path(p).name for (p,) in self.rows("SELECT path FROM file")], ["ok.jpg"])
        self.assertFalse((Path(self.dir.name) / "x.jpg").exists())
        # the refused names are not stored: a digest stands for them
        names = [n for (n,) in self.rows("SELECT name FROM entry WHERE status='refused:name'")]
        self.assertTrue(all(n.startswith("#") for n in names), names)

    def test_name_length_and_depth_rules(self):
        raw = craft.RawZip()
        raw.add(f"{BASE}/" + "x" * 1025 + ".jpg", JPEG)
        raw.add(f"{BASE}/" + "y" * 256 + ".jpg", JPEG)
        raw.add(BASE + "/a" * 12 + "/b.jpg", JPEG)  # depth 15
        raw.add(f"{BASE}/ok.jpg", JPEG)
        self.raw_zip(raw)
        self.run_import()
        self.assertEqual(self.statuses().get("refused:name"), 3)
        self.assertEqual(len(self.rows("SELECT 1 FROM file")), 1)

    def test_control_characters_are_refused_and_bidi_controls_are_removed(self):
        raw = craft.RawZip()
        raw.add(f"{BASE}/a\x01b.jpg", JPEG)
        raw.add(f"{BASE}/c\nd.jpg", JPEG)
        raw.add(f"{BASE}/e‮fdp.jpg", JPEG + b"1")
        self.raw_zip(raw)
        self.run_import()
        self.assertEqual(self.statuses().get("refused:name"), 2)
        self.assertEqual([Path(p).name for (p,) in self.rows("SELECT path FROM file")], ["efdp.jpg"])

    def test_a_name_with_a_nul_is_cut_by_the_zip_reader_and_stays_inside(self):
        raw = craft.RawZip()
        raw.add(b"Takeout/Google Photos/Photos from 2015/a.jpg\x00.exe", JPEG)
        self.raw_zip(raw)
        self.run_import()
        self.assertEqual([Path(p).name for (p,) in self.rows("SELECT path FROM file")], ["a.jpg"])

    def test_a_tar_name_that_is_not_utf8_is_kept_with_replacement_characters(self):
        self.tar([(f"{BASE}/Photos from 2015/caf\udce9.jpg", JPEG)])
        self.run_import()
        (name,) = [r[0] for r in self.rows("SELECT name FROM occurrence")]
        self.assertEqual(name, "caf�.jpg")
        self.assertEqual(len(self.rows("SELECT 1 FROM file")), 1)

    def test_names_that_need_a_safer_form_on_a_share_get_one(self):
        self.zip({f"{BASE}/Trip: Rome/IMG?1.jpg": JPEG, f"{BASE}/CON/NUL.jpg": JPEG + b"1"})
        self.run_import()
        paths = sorted(p for (p,) in self.rows("SELECT path FROM file"))
        self.assertEqual(paths, ["Library/Trip_ Rome/IMG_1.jpg", "Library/_CON/_NUL.jpg"])


class Types(Case):
    def test_zip_links_devices_encrypted_and_unknown_compression(self):
        raw = craft.RawZip()
        raw.add(f"{BASE}/link.jpg", b"../../etc/passwd", mode=stat.S_IFLNK | 0o777)
        raw.add(f"{BASE}/dev.jpg", b"", mode=stat.S_IFCHR | 0o600)
        raw.add(f"{BASE}/fifo.jpg", b"", mode=stat.S_IFIFO | 0o600)
        raw.add(f"{BASE}/secret.jpg", JPEG, flags=0x801)
        raw.add(f"{BASE}/bz.jpg", JPEG, method=12)
        raw.add(f"{BASE}/ok.jpg", JPEG, mode=stat.S_IFREG | 0o644)
        self.raw_zip(raw)
        self.run_import()
        self.assertEqual(
            self.statuses(),
            {"refused:link": 1, "refused:special": 2, "refused:encrypted": 1, "refused:compression": 1, "kept": 1},
        )

    def test_tar_links_hard_links_devices_fifos_and_sparse_files(self):
        self.tar(
            [
                (f"{BASE}/sym.jpg", {"type": tarfile.SYMTYPE, "link": "/etc/passwd"}),
                (f"{BASE}/hard.jpg", {"type": tarfile.LNKTYPE, "link": f"{BASE}/ok.jpg"}),
                (f"{BASE}/dev.jpg", {"type": tarfile.CHRTYPE}),
                (f"{BASE}/fifo.jpg", {"type": tarfile.FIFOTYPE}),
                (f"{BASE}/ok.jpg", JPEG),
            ]
        )
        self.run_import()
        self.assertEqual(self.statuses(), {"refused:link": 2, "refused:special": 2, "kept": 1})

    def test_a_gnu_sparse_member(self):
        craft.sparse_tar(self.source / "takeout-20261220T101500Z-001.tgz")
        self.run_import()
        self.assertEqual(self.statuses(), {"refused:special": 1})

    def test_a_pax_sparse_member_that_looks_regular_is_refused(self):
        raw = io.BytesIO()
        with tarfile.open(fileobj=raw, mode="w", format=tarfile.PAX_FORMAT) as tf:
            info = tarfile.TarInfo(f"{BASE}/Photos from 2015/sparse.jpg")
            info.size = 4
            info.pax_headers = {"GNU.sparse.map": "0,4", "GNU.sparse.size": str(2**40), "GNU.sparse.major": "0", "GNU.sparse.minor": "1"}
            tf.addfile(info, io.BytesIO(b"abcd"))
        (self.source / "takeout-20261220T101500Z-001.tgz").write_bytes(gzip.compress(raw.getvalue()))
        self.run_import()
        self.assertEqual(self.statuses(), {"refused:special": 1})

    def test_the_headers_of_a_stream_are_not_kept_in_memory(self):
        seen = []
        real = tarfile.TarFile.next

        def spy(self_):
            seen.append(len(self_.members))
            return real(self_)

        self.tar([(f"{BASE}/Photos from 2015/{i}.jpg", JPEG + bytes([i])) for i in range(6)])
        with mock.patch.object(tarfile.TarFile, "next", spy):
            self.run_import()
        self.assertEqual(max(seen), 1)

    def test_a_pax_header_over_1_mib_refuses_the_part(self):
        craft.pax_tar(self.source / "takeout-20261220T101500Z-001.tgz", 2 * 1024 * 1024)
        self.run_import()
        self.assertEqual(self.part_status(), ["damaged"])
        self.assertEqual(self.rows("SELECT count(*) FROM file")[0][0], 0)

    def test_directories_are_skipped_without_a_row(self):
        self.tar([(f"{BASE}/Photos from 2015", {"type": tarfile.DIRTYPE}), (f"{BASE}/Photos from 2015/a.jpg", JPEG)])
        self.run_import()
        self.assertEqual(self.statuses(), {"kept": 1})


class Bombs(Case):
    def test_overlapping_entries_are_refused(self):
        raw = craft.RawZip()
        raw.add(f"{BASE}/a.jpg", JPEG)
        raw.add(f"{BASE}/b.jpg", JPEG, share=0)
        raw.add(f"{BASE}/c.jpg", JPEG + b"2")
        self.raw_zip(raw)
        self.run_import()
        self.assertEqual(self.statuses().get("refused:bomb"), 2)
        self.assertEqual(self.statuses().get("kept"), 1)
        self.assertEqual(self.part_status(), ["damaged"])

    def test_a_high_ratio_entry_over_10_mib_is_refused_without_being_read(self):
        data = b"\x00" * (11 * 1024 * 1024)
        raw = craft.RawZip()
        raw.add(f"{BASE}/zeros.jpg", data, method=8)
        raw.add(f"{BASE}/ok.jpg", JPEG)
        self.raw_zip(raw)
        reads = []
        real = zipfile.ZipFile.open

        def spy(self_, info, *a, **k):
            reads.append(info.filename)
            return real(self_, info, *a, **k)

        with mock.patch.object(zipfile.ZipFile, "open", spy):
            self.run_import()
        self.assertEqual(self.statuses(), {"refused:bomb": 1, "kept": 1})
        self.assertEqual([Path(n).name for n in reads], ["ok.jpg"])

    def test_a_small_entry_with_a_high_ratio_is_not_a_bomb(self):
        raw = craft.RawZip().add(f"{BASE}/zeros.jpg", b"\xff\xd8\xff" + b"\x00" * (5 * 1024 * 1024), method=8)
        self.raw_zip(raw)
        self.run_import()
        self.assertEqual(self.statuses(), {"kept": 1})

    def test_declared_size_smaller_than_the_data_is_refused(self):
        raw = craft.RawZip().add(f"{BASE}/a.jpg", JPEG, usize=10)
        self.raw_zip(raw)
        self.run_import()
        self.assertEqual(len(self.rows("SELECT 1 FROM file")), 0)
        self.assertTrue(any(s.startswith("refused:") for s in self.statuses()), self.statuses())

    def test_declared_size_larger_than_the_data_is_refused(self):
        raw = craft.RawZip().add(f"{BASE}/a.jpg", JPEG, usize=len(JPEG) + 50)
        self.raw_zip(raw)
        self.run_import()
        self.assertEqual(len(self.rows("SELECT 1 FROM file")), 0)
        self.assertTrue(any(s.startswith("refused:") for s in self.statuses()), self.statuses())
        self.assertEqual(self.leftovers(), [])

    def test_a_crc_mismatch_refuses_the_entry_and_marks_the_part_damaged(self):
        raw = craft.RawZip()
        raw.add(f"{BASE}/a.jpg", JPEG, crc=12345)
        raw.add(f"{BASE}/b.jpg", JPEG + b"b")
        self.raw_zip(raw)
        self.run_import()
        self.assertEqual(self.statuses(), {"refused:crc": 1, "kept": 1})
        self.assertEqual(self.part_status(), ["damaged"])
        self.assertEqual(self.leftovers(), [])

    def test_a_zip_over_the_entry_cap_is_refused_by_its_directory_alone(self):
        import struct

        record = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, 0xFFFF, 0xFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0)
        zip64 = struct.pack("<IQHHIIQQQQ", 0x06064B50, 44, 45, 45, 0, 0, 1_000_001, 1_000_001, 10, 0)
        locator = struct.pack("<IIQI", 0x07064B50, 0, 0, 1)
        (self.source / "takeout-20261220T101500Z-001.zip").write_bytes(zip64 + locator + record)
        self.run_import()
        self.assertEqual(self.part_status(), ["damaged"])
        self.assertEqual(self.rows("SELECT count(*) FROM file")[0][0], 0)

    def test_a_tar_over_the_member_cap_stops_without_reading_the_rest(self):
        members = [(f"{BASE}/Photos from 2015/{i}.jpg", JPEG + bytes([i])) for i in range(8)]
        self.tar(members)
        with mock.patch.object(safe, "ENTRIES_PER_PART", 3):
            self.run_import()
        self.assertEqual(self.part_status(), ["damaged"])
        self.assertEqual(self.statuses().get("kept"), 3)

    def test_the_import_as_a_whole_has_an_entry_cap(self):
        self.zip({f"{BASE}/Photos from 2015/{i}.jpg": JPEG + bytes([i]) for i in range(6)})
        with mock.patch.object(safe, "ENTRIES_PER_IMPORT", 4):
            self.run_import()
        self.assertEqual(self.statuses(), {"kept": 4, "refused:too_many": 2})

    def test_a_tgz_that_expands_far_beyond_its_size_is_refused(self):
        big = JPEG + b"\x00" * (8 * 1024 * 1024)
        self.tar([(f"{BASE}/Photos from 2015/a.jpg", big)])
        with mock.patch.object(unpack, "PART_RATIO", 1), mock.patch.object(unpack, "PART_EXTRA", 1024):
            self.run_import()
        self.assertEqual(self.part_status(), ["damaged"])
        self.assertEqual(self.rows("SELECT count(*) FROM file")[0][0], 0)
        self.assertEqual(self.leftovers(), [])

    def test_a_media_file_over_the_size_cap_is_refused_without_being_read(self):
        self.zip({f"{BASE}/Photos from 2015/huge.mp4": b"x" * 200})
        with mock.patch.object(safe, "MEDIA_BYTES", 100):
            self.run_import()
        self.assertEqual(self.statuses(), {"refused:too_big": 1})


class Truncated(Case):
    def test_a_truncated_zip_keeps_the_entries_before_the_cut_and_is_incomplete(self):
        files = {f"{BASE}/Photos from 2015/{i}.jpg": JPEG + os.urandom(3000) for i in range(5)}
        whole = craft.zip_part(self.source / "whole.zip", files)
        data = whole.read_bytes()
        whole.unlink()
        (self.source / "takeout-20261220T101500Z-001.zip").write_bytes(data[: int(len(data) * 0.55)])
        self.run_import()
        self.assertEqual(self.part_status(), ["incomplete"])
        kept = self.statuses().get("kept", 0)
        self.assertTrue(0 < kept < 5, kept)
        # every kept file is whole
        for (path, size) in self.rows("SELECT path, size FROM file"):
            self.assertEqual((self.root / path).stat().st_size, size)
        self.assertEqual(self.leftovers(), [])

    def test_a_streamed_zip_with_data_descriptors_is_recovered_too(self):
        class Sink(io.RawIOBase):
            def __init__(self):
                self.parts = []

            def writable(self):
                return True

            def write(self, b):
                self.parts.append(bytes(b))
                return len(b)

        sink = Sink()
        with zipfile.ZipFile(sink, "w", zipfile.ZIP_DEFLATED) as zf:
            for i in range(4):
                zf.writestr(f"{BASE}/Photos from 2015/{i}.jpg", JPEG + bytes([i]) * 3000)
        data = b"".join(sink.parts)
        self.assertTrue(data.count(b"PK\x07\x08") >= 1)
        (self.source / "takeout-20261220T101500Z-001.zip").write_bytes(data[: int(len(data) * 0.6)])
        self.run_import()
        self.assertEqual(self.part_status(), ["incomplete"])
        self.assertTrue(self.statuses().get("kept", 0) >= 1)

    def test_a_truncated_tgz_keeps_the_members_before_the_cut(self):
        members = [(f"{BASE}/Photos from 2015/{i}.jpg", JPEG + os.urandom(3000)) for i in range(6)]
        whole = craft.tar_part(self.source / "x.tgz", members)
        data = whole.read_bytes()
        whole.unlink()
        (self.source / "takeout-20261220T101500Z-001.tgz").write_bytes(data[: int(len(data) * 0.6)])
        self.run_import()
        self.assertEqual(self.part_status(), ["incomplete"])
        self.assertTrue(0 < self.statuses().get("kept", 0) < 6)

    def test_downloading_the_part_again_adds_only_what_is_new(self):
        files = {f"{BASE}/Photos from 2015/{i}.jpg": JPEG + os.urandom(2000) for i in range(5)}
        whole = craft.zip_part(self.source / "whole.zip", files)
        data = whole.read_bytes()
        target = self.source / "takeout-20261220T101500Z-001.zip"
        target.write_bytes(data[: int(len(data) * 0.5)])
        whole.unlink()
        self.run_import()
        first = self.rows("SELECT count(*) FROM file")[0][0]
        target.write_bytes(data)
        self.run_import()
        self.assertEqual(self.rows("SELECT count(*) FROM file")[0][0], 5)
        self.assertLess(first, 5)
        self.assertEqual(self.part_status()[-1], "imported")


class Resume(Case):
    def test_a_second_run_reads_no_data_of_a_done_zip_entry(self):
        self.zip(craft.takeout_files())
        self.run_import()
        before = self.statuses()
        self.conn.execute("UPDATE part SET status='new'")
        opened = []
        real = zipfile.ZipFile.open

        def spy(self_, info, *a, **k):
            opened.append(info.filename)
            return real(self_, info, *a, **k)

        with mock.patch.object(zipfile.ZipFile, "open", spy):
            self.run_import()
        self.assertEqual(opened, [])
        self.assertEqual(self.statuses(), before)

    def test_a_second_run_writes_nothing_for_a_done_tgz_member(self):
        self.tar([(f"{BASE}/Photos from 2015/{i}.jpg", JPEG + bytes([i])) for i in range(3)])
        self.run_import()
        self.conn.execute("UPDATE part SET status='new'")
        with mock.patch.object(unpack.Ingestor, "_write", side_effect=AssertionError("written")):
            self.run_import()
        self.assertEqual(self.statuses(), {"kept": 3})

    def test_an_imported_part_is_not_read_again(self):
        self.zip(craft.takeout_files())
        self.run_import()
        with mock.patch.object(unpack, "import_zip", side_effect=AssertionError("read again")):
            self.run_import()

    def test_a_part_that_stopped_halfway_goes_on_where_it_was(self):
        files = {f"{BASE}/Photos from 2015/{i}.jpg": JPEG + bytes([i]) for i in range(10)}
        self.zip(files)
        calls = []
        real = unpack.Ingestor._write

        def stopping(self_, *a, **k):
            result = real(self_, *a, **k)
            calls.append(1)
            if len(calls) == 4:
                self_.stop.set = True
            return result

        with mock.patch.object(unpack.Ingestor, "_write", stopping):
            with self.assertRaises(errors.Stopped):
                self.run_import()
        self.assertEqual(self.rows("PRAGMA integrity_check"), [("ok",)])
        done = self.rows("SELECT count(*) FROM entry")[0][0]
        self.assertTrue(0 < done < 10, done)
        self.assertEqual(self.leftovers(), [])
        self.stop.set = False
        self.run_import()
        self.assertEqual(self.rows("SELECT count(*) FROM file")[0][0], 10)
        self.assertEqual(self.part_status(), ["imported"])


class Stopping(Case):
    def test_a_stop_in_the_middle_of_a_file_deletes_the_partial_and_keeps_the_index_whole(self):
        big = JPEG + os.urandom(3 * 1024 * 1024)
        self.zip({f"{BASE}/Photos from 2015/a.jpg": JPEG + b"1", f"{BASE}/Photos from 2015/b.jpg": big}, method=zipfile.ZIP_STORED)
        real = unpack.Ingestor._read
        seen = []

        def reader(self_, stream, size=unpack.CHUNK):
            data = real(self_, stream, size)
            seen.append(len(data))
            if len(seen) == 3:  # inside b.jpg
                self_.stop.set = True
            return data

        with mock.patch.object(unpack.Ingestor, "_read", reader):
            with self.assertRaises(errors.Stopped):
                self.run_import()
        self.assertEqual(self.leftovers(), [])
        self.assertEqual(self.rows("PRAGMA integrity_check"), [("ok",)])
        self.assertEqual(self.rows("SELECT count(*) FROM file")[0][0], 1)
        self.assertEqual(self.rows("SELECT count(*) FROM occurrence")[0][0], 1)
        # committed, not rolled back
        other = index.open(self.state / "index.sqlite")
        self.assertEqual(other.execute("SELECT count(*) FROM file").fetchone()[0], 1)
        other.close()


def streamed_zip(files):
    """A zip written to a sink that cannot seek, so every entry ends in a data descriptor; returns the bytes before the directory."""

    class Sink(io.RawIOBase):
        def __init__(self):
            self.parts = []

        def writable(self):
            return True

        def write(self, b):
            self.parts.append(bytes(b))
            return len(b)

    sink = Sink()
    with zipfile.ZipFile(sink, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, data in files.items():
            zf.writestr(name, data)
    data = b"".join(sink.parts)
    return data[: data.index(b"PK\x01\x02")]


class DescriptorEntries(Case):
    """A cut zip's entries carry their size in a data descriptor, so no cap can be checked before the data is read (I6)."""

    def cut(self, files):
        data = streamed_zip(files)
        self.assertTrue(b"PK\x07\x08" in data)
        (self.source / "takeout-20261220T101500Z-001.zip").write_bytes(data)

    def test_a_cut_zip_with_a_zeros_entry_is_refused_as_a_bomb_and_the_rest_is_kept(self):
        self.cut({f"{BASE}/Photos from 2015/ok.jpg": JPEG, f"{BASE}/Photos from 2015/zeros.jpg": b"\xff\xd8\xff" + b"\x00" * (24 * 2**20)})
        self.run_import()
        self.assertEqual(self.statuses().get("refused:bomb"), 1, self.statuses())
        self.assertEqual(self.statuses().get("kept"), 1, self.statuses())
        self.assertEqual(self.leftovers(), [])

    def test_a_descriptor_entry_cannot_outgrow_the_budget_of_its_part(self):
        data = (b"\xff\xd8\xff" + bytes(range(256)) * 16) * 600  # ~2.4 MiB, packs to much less
        self.cut({f"{BASE}/Photos from 2015/big.jpg": data})
        with mock.patch.object(unpack, "PART_RATIO", 1), mock.patch.object(unpack, "PART_EXTRA", 1024):
            self.run_import()
        # the entry, and the part that was not read on (one row of its own)
        self.assertEqual(self.statuses(), {"refused:bomb": 2})
        self.assertEqual(self.leftovers(), [])

    def test_a_descriptor_entry_checks_the_free_space_as_it_is_written(self):
        data = b"\xff\xd8\xff" + os.urandom(300_000)
        self.cut({f"{BASE}/Photos from 2015/big.jpg": data})
        checked = []

        def room_for(copy, size):
            checked.append(size)
            return len(checked) < 3

        with mock.patch.object(unpack, "ROOM_STEP", 100_000), mock.patch.object(archive_module.Archive, "room_for", room_for):
            with self.assertRaises(errors.Fail) as raised:
                self.run_import()
        self.assertEqual(raised.exception.code, "storage_full")
        self.assertEqual(self.rows("SELECT count(*) FROM file")[0][0], 0)
        self.assertEqual(self.leftovers(), [])


    def test_a_file_that_packs_very_well_outside_the_photos_is_skipped_and_the_part_goes_on(self):
        # a real file of the owner's (zeros, padding) is only read to find where it ends: no ratio applies, the rest is recovered
        # and the part is `incomplete` (download it again), not `damaged`
        self.cut(
            {
                f"{BASE}/Photos from 2015/ok.jpg": JPEG,
                "Takeout/Calendar/zeros.ics": bytes(40 * 2**20),
                f"{BASE}/Photos from 2015/after.jpg": JPEG + b"after",
            }
        )
        self.run_import()
        self.assertEqual(self.statuses(), {"kept": 2})
        self.assertEqual(self.part_status(), ["incomplete"])

    def test_a_stop_is_heard_while_an_entry_is_skipped(self):
        self.cut({f"{BASE}/Photos from 2015/ok.jpg": JPEG, "Takeout/Calendar/big.ics": os.urandom(6 * 2**20)})
        real = unpack._Raw.read
        stop = self.stop

        def read(raw, size):
            data = real(raw, size)
            if raw.produced > 2 * 2**20:
                stop.set = True
            return data

        with mock.patch.object(unpack._Raw, "read", read):
            with self.assertRaises(errors.Stopped):
                self.run_import()

    def test_the_budget_of_the_part_is_spent_by_what_is_skipped(self):
        self.cut({f"{BASE}/Photos from 2015/ok.jpg": JPEG, "Takeout/Calendar/big.ics": bytes(range(256)) * 16 * 1024})
        with mock.patch.object(unpack, "PART_RATIO", 1), mock.patch.object(unpack, "PART_EXTRA", 1024):
            self.run_import()
        self.assertEqual(self.part_status(), ["damaged"])


    def test_an_entry_of_a_method_neo_does_not_read_is_refused_and_does_not_end_the_run(self):
        # Deflate64 (9), bzip2 (12), LZMA (14), zstd (93) and a made-up value, inside and outside the photos folder, no descriptor
        raw = craft.RawZip()
        for method in (9, 12, 14, 93, 1234):
            raw.add(f"Takeout/Calendar/odd{method}.bin", b"x" * 100, method=method, raw=b"y" * 100)
            raw.add(f"{BASE}/Photos from 2015/odd{method}.jpg", b"x" * 100, method=method, raw=b"y" * 100)
        raw.add(f"{BASE}/Photos from 2015/ok.jpg", JPEG)
        self.raw_zip(raw, truncate_directory=True)
        self.run_import()
        self.assertEqual(self.statuses(), {"refused:compression": 5, "kept": 1})
        self.assertEqual(self.part_status(), ["incomplete"])

    def test_an_entry_of_a_method_neo_does_not_read_with_a_descriptor_ends_the_scan_without_a_crash(self):
        raw = craft.RawZip()
        raw.add(f"{BASE}/Photos from 2015/ok.jpg", JPEG)
        raw.add(f"{BASE}/Photos from 2015/odd.jpg", b"x" * 100, method=12, raw=b"y" * 100, flags=0x808)
        raw.add(f"{BASE}/Photos from 2015/later.jpg", JPEG + b"later")
        self.raw_zip(raw, truncate_directory=True)
        self.run_import()
        self.assertEqual(self.statuses(), {"kept": 1})
        self.assertEqual(self.part_status(), ["incomplete"])

    def test_a_stream_of_empty_blocks_shows_progress_and_hears_a_stop_as_it_is_read(self):
        # an empty stored deflate block is 5 bytes and inflates to nothing: 3 MiB of them is one long read without any output
        empty = b"\x00\x00\x00\xff\xff" * (3 * 2**20 // 5)
        raw = craft.RawZip().add("Takeout/Calendar/blocks.bin", b"", method=8, raw=empty + b"\x03\x00")
        raw.add(f"{BASE}/Photos from 2015/ok.jpg", JPEG)
        self.raw_zip(raw, truncate_directory=True)
        checks = []
        real = self.stop.check
        self.stop.check = lambda: (checks.append(1), real())[1]
        dog = Kicks.Dog()
        self.run_import(watchdog=dog)
        self.assertGreater(len(checks), 40)
        self.assertGreater(dog.kicks, 40)
        self.assertEqual(self.statuses(), {"kept": 1})


class DamagedDeflate(Case):
    """A cut zip with an entry whose deflate data does not inflate (garbage, a hole of zeros): the entry or the scan ends, the run does not."""

    def garbage_zip(self, damage, name):
        raw = craft.RawZip()
        raw.add(f"{BASE}/Photos from 2015/first.jpg", JPEG)
        raw.add(name, b"", method=8, raw=damage)
        raw.add(f"{BASE}/Photos from 2015/after.jpg", JPEG + b"after")
        self.raw_zip(raw, truncate_directory=True)

    def outside(self, damage):
        self.garbage_zip(damage, "Takeout/Drive/doc.pdf")
        self.run_import()
        self.assertEqual(self.statuses(), {"kept": 1})
        self.assertEqual(self.part_status(), ["incomplete"])

    def inside(self, damage):
        self.garbage_zip(damage, f"{BASE}/Photos from 2015/broken.jpg")
        self.run_import()
        self.assertEqual(self.statuses(), {"kept": 1, "refused:crc": 1})
        self.assertEqual(self.part_status(), ["incomplete"])

    def test_garbage_as_deflate_data_outside_the_photos_ends_the_scan_not_the_run(self):
        self.outside(b"\xff" * 200)

    def test_a_hole_of_zeros_as_deflate_data_outside_the_photos_ends_the_scan_not_the_run(self):
        self.outside(bytes(4096))

    def test_garbage_as_deflate_data_inside_the_photos_is_refused_and_the_run_goes_on(self):
        self.inside(b"\xff" * 200)

    def test_a_hole_of_zeros_as_deflate_data_inside_the_photos_is_refused_and_the_run_goes_on(self):
        self.inside(bytes(4096))

    def test_the_parts_after_a_part_that_does_not_inflate_are_still_read(self):
        self.garbage_zip(b"\xff" * 200, "Takeout/Drive/doc.pdf")
        self.zip({f"{BASE}/Photos from 2015/other.jpg": JPEG + b"other"}, number=2)
        self.run_import()
        self.assertEqual(self.part_status(), ["incomplete", "imported"])
        self.assertEqual(self.statuses(), {"kept": 2})


class StoredNames(Case):
    def test_a_cp437_name_is_measured_as_the_zip_stores_it(self):
        # "Caf\x82.jpg" is "Café.jpg" in cp437: 8 bytes stored, 9 as UTF-8; the two entries are back to back
        raw = craft.RawZip()
        raw.add(b"Takeout/Google Photos/Photos from 2015/Caf\x82.jpg", JPEG, flags=0)
        raw.add(b"Takeout/Google Photos/Photos from 2015/b.jpg", JPEG + b"b", flags=0)
        self.raw_zip(raw)
        self.run_import()
        self.assertEqual(self.statuses(), {"kept": 2})

    def test_the_local_headers_extra_field_is_part_of_where_an_entry_starts(self):
        import struct

        # the local header carries 20 bytes of extra that the directory does not: data that starts after it does not overlap
        raw = craft.RawZip().add(f"{BASE}/Photos from 2015/a.jpg", JPEG).add(f"{BASE}/Photos from 2015/b.jpg", JPEG + b"b")
        data = bytearray(raw.build())
        extra = struct.pack("<HH", 0x9999, 16) + bytes(16)
        first = bytes(data[: 30 + len(f"{BASE}/Photos from 2015/a.jpg") + len(JPEG)])
        header = bytearray(first[:30])
        header[28:30] = struct.pack("<H", len(extra))
        name_end = 30 + len(f"{BASE}/Photos from 2015/a.jpg")
        rebuilt = bytes(header) + first[30:name_end] + extra + first[name_end:] + bytes(data[len(first) :])
        shifted = len(extra)
        directory_at = struct.unpack("<I", rebuilt[-6:-2])[0]
        # shift every directory offset by the extra and the end record's directory offset too
        out = bytearray(rebuilt)
        position = directory_at + shifted
        records = []
        while out[position : position + 4] == b"PK\x01\x02":
            records.append(position)
            n, m, k = struct.unpack("<HHH", out[position + 28 : position + 34])
            position += 46 + n + m + k
        for position in records[1:]:
            old = struct.unpack("<I", out[position + 42 : position + 46])[0]
            out[position + 42 : position + 46] = struct.pack("<I", old + shifted)
        out[-6:-2] = struct.pack("<I", directory_at + shifted)
        (self.source / "takeout-20261220T101500Z-001.zip").write_bytes(bytes(out))
        with zipfile.ZipFile(self.source / "takeout-20261220T101500Z-001.zip") as zf:
            self.assertEqual(sorted(zf.namelist()), sorted([f"{BASE}/Photos from 2015/a.jpg", f"{BASE}/Photos from 2015/b.jpg"]))
        self.run_import()
        self.assertEqual(self.statuses(), {"kept": 2})


class Publishing(Case):
    def test_a_marked_name_that_is_already_a_file_is_never_replaced(self):
        import hashlib

        a, b, c = JPEG + b"a", JPEG + b"b", JPEG + b"c"
        mark = hashlib.sha256(c).hexdigest()[:8]
        folder = f"{BASE}/Photos from 2015"
        # B is named like the marked name C would get, then A takes IMG.jpg, then C finds both names taken
        raw = craft.RawZip().add(f"{folder}/IMG~{mark}.jpg", b).add(f"{folder}/IMG.jpg", a).add(f"{folder}/IMG.jpg", c)
        self.raw_zip(raw)
        self.run_import()
        self.assertEqual(self.statuses(), {"kept": 3})
        files = self.rows("SELECT sha256, path FROM file")
        self.assertEqual(len(files), 3)
        self.assertEqual(len({path for _, path in files}), 3)
        for sha, path in files:
            self.assertEqual(hashlib.sha256((self.root / path).read_bytes()).hexdigest(), sha)
        self.assertEqual(self.leftovers(), [])

    def test_a_file_the_index_does_not_know_is_not_replaced_either(self):
        self.archive().close()  # the copy exists and belongs to this import before someone else puts a file in it
        folder = self.root / "Library" / "Photos from 2015"
        folder.mkdir(parents=True)
        (folder / "IMG.jpg").write_bytes(b"someone else's")
        self.zip({f"{BASE}/Photos from 2015/IMG.jpg": JPEG})
        self.run_import()
        self.assertEqual((folder / "IMG.jpg").read_bytes(), b"someone else's")
        self.assertEqual(self.statuses(), {"kept": 1})
        self.assertEqual(len(self.rows("SELECT 1 FROM file")), 1)

    def test_a_file_a_killed_run_left_with_this_very_content_is_reused_not_kept_twice(self):
        self.archive().close()
        folder = self.root / "Library" / "Photos from 2015"
        folder.mkdir(parents=True)
        (folder / "IMG.jpg").write_bytes(JPEG)  # moved before the commit that never came
        self.zip({f"{BASE}/Photos from 2015/IMG.jpg": JPEG})
        self.run_import()
        self.assertEqual(self.statuses(), {"kept": 1})
        self.assertEqual(self.rows("SELECT path FROM file"), [("Library/Photos from 2015/IMG.jpg",)])
        self.assertEqual(sorted(p.name for p in folder.iterdir()), ["IMG.jpg"])
        self.assertEqual(self.leftovers(), [])

    def test_an_empty_placeholder_of_a_killed_run_is_taken_over(self):
        self.archive().close()
        folder = self.root / "Library" / "Photos from 2015"
        folder.mkdir(parents=True)
        (folder / "IMG.jpg").write_bytes(b"")
        self.zip({f"{BASE}/Photos from 2015/IMG.jpg": JPEG})
        self.run_import()
        self.assertEqual((folder / "IMG.jpg").read_bytes(), JPEG)
        self.assertEqual(sorted(p.name for p in folder.iterdir()), ["IMG.jpg"])

    def test_a_file_of_the_same_size_but_other_bytes_is_still_not_replaced(self):
        self.archive().close()
        folder = self.root / "Library" / "Photos from 2015"
        folder.mkdir(parents=True)
        other = bytes(len(JPEG))
        (folder / "IMG.jpg").write_bytes(other)
        self.zip({f"{BASE}/Photos from 2015/IMG.jpg": JPEG})
        self.run_import()
        self.assertEqual((folder / "IMG.jpg").read_bytes(), other)
        self.assertEqual(len(list(folder.iterdir())), 2)


class Space(Case):
    def test_a_full_disk_stops_the_run_with_storage_full_and_keeps_what_was_copied(self):
        files = {f"{BASE}/Photos from 2015/{i}.jpg": JPEG + bytes([i]) * 1000 for i in range(5)}
        self.zip(files)
        free = [10**9, 10**9, 0]

        def statvfs(path):
            value = free.pop(0) if free else 0
            return os.statvfs_result((4096, 4096, 10**9, value // 4096, value // 4096, 0, 0, 0, 0, 255))

        with mock.patch.object(os, "statvfs", statvfs):
            with self.assertRaises(errors.Fail) as raised:
                self.run_import(archive={"reserve": 0})
        self.assertEqual(raised.exception.code, "storage_full")
        self.assertEqual(self.rows("SELECT count(*) FROM file")[0][0], 2)
        self.assertEqual(self.leftovers(), [])

    def test_the_reserve_is_kept_free(self):
        self.zip({f"{BASE}/a.jpg": JPEG})

        def statvfs(path):
            return os.statvfs_result((4096, 4096, 10**6, 100, 100, 0, 0, 0, 0, 255))  # 400 KiB free

        with mock.patch.object(os, "statvfs", statvfs):
            with self.assertRaises(errors.Fail) as raised:
                self.run_import(archive={"reserve": 10**9})
        self.assertEqual(raised.exception.code, "storage_full")

    def test_the_write_failing_with_enospc_is_storage_full(self):
        self.zip({f"{BASE}/a.jpg": JPEG})

        def full(fd, data):
            raise OSError(28, "No space left on device")

        with mock.patch.object(os, "write", full):
            with self.assertRaises(errors.Fail) as raised:
                self.run_import()
        self.assertEqual(raised.exception.code, "storage_full")
        self.assertEqual(self.leftovers(), [])


class Tgz(Case):
    def test_a_tgz_part_is_imported_like_a_zip(self):
        self.tar([(n, d) for n, d in craft.takeout_files().items()])
        self.run_import()
        self.assertEqual(self.part_status(), ["imported"])
        self.assertEqual(self.rows("SELECT count(*) FROM file WHERE kind<>'json'")[0][0], 3)

    def test_a_tgz_folder_name_is_taken_from_a_zip_of_the_export(self):
        self.zip({"Takeout/Google Fotos/Fotos von 2015/a.jpg": JPEG, "Takeout/Google Fotos/Fotos von 2015/a.jpg.json": b"{}"}, number=1)
        self.tar([("Takeout/Google Fotos/Fotos von 2016/b.jpg", JPEG + b"b")], number=2)
        self.run_import()
        self.assertEqual(self.rows("SELECT count(*) FROM file WHERE kind='photo'")[0][0], 2)


class Folder(Case):
    def make(self):
        photos = self.source / "Takeout" / "Google Photos" / "Photos from 2015"
        photos.mkdir(parents=True)
        (photos / "a.jpg").write_bytes(JPEG)
        (photos / "a.jpg.json").write_bytes(b'{"title":"a.jpg"}')
        (self.source / "Takeout" / "Google Calendar").mkdir()
        (self.source / "Takeout" / "Google Calendar" / "x.ics").write_bytes(b"x")
        return photos

    def test_an_unpacked_folder_is_imported_with_its_mtime(self):
        photos = self.make()
        os.utime(photos / "a.jpg", ns=(1_600_000_000 * 10**9, 1_600_000_000 * 10**9))
        self.run_import()
        self.assertEqual(self.part_status(), ["imported"])
        self.assertEqual(self.rows("SELECT count(*) FROM file")[0][0], 2)
        self.assertEqual(self.rows("SELECT mtime_ns FROM occurrence WHERE name='a.jpg'")[0][0], 1_600_000_000 * 10**9)

    def test_a_symbolic_link_in_the_folder_is_refused_and_never_followed(self):
        photos = self.make()
        secret = Path(self.dir.name) / "secret.jpg"
        secret.write_bytes(JPEG + b"secret")
        os.symlink(secret, photos / "link.jpg")
        os.symlink(Path(self.dir.name), photos / "dirlink")
        self.run_import()
        self.assertEqual(self.statuses().get("refused:link"), 2)
        self.assertEqual(self.rows("SELECT count(*) FROM file WHERE size=?", len(JPEG) + 6)[0][0], 0)

    def test_a_folder_that_grows_is_the_same_part_and_adds_the_new_files(self):
        photos = self.make()
        self.run_import()
        (photos / "b.jpg").write_bytes(JPEG + b"b")
        self.conn.execute("UPDATE part SET status='new'")
        self.run_import()
        self.assertEqual(self.rows("SELECT count(*) FROM file WHERE kind='photo'")[0][0], 2)
        self.assertEqual(self.rows("SELECT count(*) FROM part")[0][0], 1)


class Marker(Case):
    def test_the_first_run_makes_the_marker_and_reports_its_id(self):
        copy = self.archive()
        self.assertRegex(copy.id, r"^[0-9a-f]{20}$")
        self.assertIn('"event":"archive"', self.out.getvalue())
        self.assertEqual(__import__("json").loads((self.root / ".neo-takeout").read_text()), {"id": copy.id})
        copy.close()

    def test_the_same_id_is_accepted_and_another_is_refused(self):
        first = self.archive()
        wanted = first.id
        first.close()
        self.archive(archive_id=wanted).close()
        with self.assertRaises(errors.Fail) as raised:
            self.archive(archive_id="f" * 20)
        self.assertEqual(raised.exception.code, "archive_other")
        with self.assertRaises(errors.Fail) as raised:
            self.archive(archive_id=None)
        self.assertEqual(raised.exception.code, "archive_other")

    def test_a_marker_that_is_a_pipe_or_far_too_big_is_another_copy_and_does_not_block(self):
        marker = self.root / ".neo-takeout"
        os.mkfifo(marker)
        with self.assertRaises(errors.Fail) as raised:
            self.archive(archive_id="a" * 20)
        self.assertEqual(raised.exception.code, "archive_other")
        marker.unlink()
        marker.write_bytes(b'{"id": "' + b"a" * 20 + b'", "pad": "' + b"x" * 100_000 + b'"}')
        with self.assertRaises(errors.Fail) as raised:
            self.archive(archive_id="a" * 20)
        self.assertEqual(raised.exception.code, "archive_other")

    def test_a_folder_left_in_the_temporary_folder_is_swept(self):
        copy = self.archive()
        copy.close()
        left = self.root / ".neo" / "tmp" / "left"
        (left / "inner").mkdir(parents=True)
        (left / "inner" / "x").write_bytes(b"x")
        (self.root / ".neo" / "tmp" / "file").write_bytes(b"y")
        self.archive(archive_id=copy.id).close()
        self.assertEqual(self.leftovers(), [])

    def test_a_marker_that_is_gone_is_a_missing_copy(self):
        with self.assertRaises(errors.Fail) as raised:
            self.archive(archive_id="a" * 20)
        self.assertEqual(raised.exception.code, "archive_missing")

    def test_a_folder_with_other_content_is_refused(self):
        (self.root / "holiday.jpg").write_bytes(b"x")
        with self.assertRaises(errors.Fail) as raised:
            self.archive()
        self.assertEqual(raised.exception.code, "archive_not_empty")

    def test_two_runs_never_write_one_copy(self):
        first = self.archive()
        with self.assertRaises(errors.Fail) as raised:
            self.archive(archive_id=first.id)
        self.assertEqual(raised.exception.code, "busy")
        first.close()

    def test_the_folder_is_the_one_that_was_checked(self):
        with self.assertRaises(errors.Fail):
            self.archive(identity=(1, 2))
        info = os.stat(self.root)
        self.archive(identity=(info.st_ino, info.st_dev)).close()

    def test_the_tmp_folder_is_swept_at_the_start(self):
        self.archive().close()
        (self.root / ".neo" / "tmp" / "left").write_bytes(b"x")
        self.archive().close()
        self.assertEqual(list((self.root / ".neo" / "tmp").iterdir()), [])

    def test_a_link_where_a_folder_belongs_is_refused(self):
        outside = Path(self.dir.name) / "outside"
        outside.mkdir()
        os.symlink(outside, self.root / "Library")
        with self.assertRaises(errors.Fail):
            self.archive()


class WatchdogTest(unittest.TestCase):
    def test_a_run_without_progress_is_ended(self):
        tripped = threading.Event()
        dog = unpack.Watchdog(0.2, tripped.set, interval=0.05).start()
        self.assertTrue(tripped.wait(2))
        self.assertTrue(dog.tripped)
        dog.stop()

    def test_progress_keeps_it_quiet(self):
        tripped = threading.Event()
        dog = unpack.Watchdog(0.3, tripped.set, interval=0.05).start()
        for _ in range(8):
            time.sleep(0.08)
            dog.kick()
        self.assertFalse(tripped.is_set())
        dog.stop()


class Kicks(Case):
    class Dog:
        def __init__(self):
            self.kicks = 0

        def kick(self):
            self.kicks += 1

    def test_skipping_tar_members_that_are_not_kept_still_shows_the_watchdog_progress(self):
        self.tar([(f"{BASE}/Photos from 2015/a.jpg", JPEG), ("Takeout/Calendar/big.ics", os.urandom(3 * 2**20))])
        dog = self.Dog()
        self.run_import(watchdog=dog)
        self.assertGreater(dog.kicks, 100)

    def test_skipping_zip_entries_in_a_recovered_part_still_shows_the_watchdog_progress(self):
        data = streamed_zip({f"{BASE}/Photos from 2015/a.jpg": JPEG, "Takeout/Calendar/big.ics": os.urandom(3 * 2**20)})
        (self.source / "takeout-20261220T101500Z-001.zip").write_bytes(data)
        dog = self.Dog()
        self.run_import(watchdog=dog)
        self.assertGreater(dog.kicks, 30)


class Refusals(Case):
    def test_only_the_first_refusals_of_a_reason_are_events(self):
        raw = craft.RawZip()
        for i in range(30):
            raw.add(f"{BASE}/x{i}.jpg", b"", mode=stat.S_IFLNK | 0o777)
        self.raw_zip(raw)
        self.run_import()
        self.assertEqual(self.statuses(), {"refused:link": 30})
        self.assertEqual(self.out.getvalue().count('"event":"refused"'), unpack.REFUSAL_EVENTS)
        # a refusal says why and nothing else
        self.assertNotIn("x1.jpg", self.out.getvalue())


class NoNames(Case):
    def test_no_name_of_the_takeout_is_in_anything_that_was_said(self):
        files = craft.takeout_files()
        self.zip(files)
        self.run_import()
        said = self.out.getvalue()
        for name in ("IMG_0001", "VID_0003", "Trip to Rome", "Photos from 2015"):
            self.assertNotIn(name, said)


if __name__ == "__main__":
    unittest.main()
