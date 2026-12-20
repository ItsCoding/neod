import errno
import fcntl
import gzip
import hashlib
import json
import os
import random
import stat
import unittest
import zlib
from pathlib import Path
from unittest import mock

import apply
import errors
import fsio
import journal
import overrides as ov
import xmp
from test_icloud_read import DIGEST, XMP
from test_plan import IMPORT_DAY, NOW, TAKEN, ZONE, Case, epoch, tree

FUZZ = int(os.environ.get("TAKEOUT_FUZZ", "400"))
ARCHIVE_ID = "a" * 20


class Crash(BaseException):
    """The process dying: not an `Exception`, so nothing in the code under test may swallow it."""


class StopAfter(errors.StopFlag):
    """A Stop that arrives at the n-th look."""

    def __init__(self, looks):
        super().__init__()
        self.looks = looks

    def check(self):
        self.looks -= 1
        if self.looks < 0:
            self.set = True
        super().check()


class Applying(Case):
    def setUp(self):
        super().setUp()
        self.copy = self.tmp / "copy"
        (self.copy / "Library" / "Photos from 2015").mkdir(parents=True)
        (self.copy / ".neo" / "tmp").mkdir(parents=True)
        (self.copy / ".neo-takeout").write_text(json.dumps({"id": ARCHIVE_ID}))
        self.state = self.tmp / "state"
        self.state.mkdir()
        self.next = 0

    def library(self, name, data=None, **kw):
        """A Google file that is on disk in neo's copy and in the index."""
        data = data if data is not None else b"google bytes " + name.encode() + bytes([self.next])
        self.next += 1
        (self.copy / "Library" / "Photos from 2015" / name).write_bytes(data)
        return self.google(data, name, **kw)

    def planned(self, **options):
        self.audited()
        made = self.make(**options)
        return made

    def cfg(self, made, apply_id=None, **extra):
        return {
            "planId": made["planId"],
            "digest": made["digest"],
            "applyId": apply_id or ("b" * 19 + "1"),
            "first20": False,
            "icloud": {"digest": DIGEST},
            "archive": {"id": ARCHIVE_ID},
            **extra,
        }

    def go(self, made, stop=None, **extra):
        return apply.apply_files(self.conn, self.cfg(made, **extra), str(self.state), str(self.archive.root), str(self.copy), stop or errors.StopFlag(), NOW)

    def undo(self, made, stop=None, apply_id=None, mark=True):
        cfg = {**self.cfg(made, apply_id=apply_id), "markUndone": mark}
        return apply.undo_files(self.conn, cfg, str(self.state), str(self.archive.root), str(self.copy), stop or errors.StopFlag())

    def originals(self):
        """Every original of both archives and of the Takeout's copy: what must never change."""
        out = {}
        for root in (self.archive.root, self.copy):
            for path in sorted(Path(root).rglob("*")):
                rel = path.relative_to(root)
                if path.is_file() and ".neo" not in rel.parts and not path.name.endswith((".xmp", ".json")) and rel.parts[0] != "Immich" and path.name not in (".neo-takeout", ".neo-account"):
                    out[f"{Path(root).name}/{rel.as_posix()}"] = hashlib.sha256(path.read_bytes()).hexdigest()
        return out

    def everything(self):
        return {**tree(self.archive.root), **{f"copy/{k}": v for k, v in tree(self.copy).items()}}

    def xmp_path(self, asset_id):
        return self.archive.root / (self.archive.assets[asset_id]["path"] + ".xmp")

    def rows_state(self, apply_id):
        return dict(self.conn.execute("SELECT seq, state FROM apply_row WHERE apply_id=? ORDER BY seq", (apply_id,)).fetchall())

    def two_assets(self):
        a = self.asset("A1", xmp_bytes=XMP)
        self.google(a, "IMG_0001.JPG", taken=TAKEN)
        b = self.asset("A2", name="IMG_0002.JPG")
        self.google(b, "IMG_0002.JPG", taken=TAKEN + 86400, lat=10.0, lon=20.0, description="Words")


class Files(Applying):
    def test_the_xmp_is_corrected_the_override_is_made_and_no_original_changes(self):
        self.two_assets()
        made = self.planned()
        before = self.originals()
        result = self.go(made)
        self.assertEqual((result["planned"], result["written"], result["skipped"]), (2, 2, {}))
        self.assertEqual(dict(xmp.dates(self.xmp_path("A1").read_bytes()))["DateTimeOriginal"], "2015-06-01T14:00:00+02:00")
        created = self.xmp_path("A2").read_bytes()  # there was none
        self.assertEqual(dict(xmp.dates(created))["DateTimeOriginal"], "2015-06-02T14:00:00+02:00")
        overrides = json.loads((self.archive.root / ".neo" / "overrides.json").read_text())["assets"]
        self.assertEqual(set(overrides), {self.archive.assets["A1"]["path"].rpartition("/")[2].rpartition(".")[0], self.archive.assets["A2"]["path"].rpartition("/")[2].rpartition(".")[0]})
        self.assertEqual(self.originals(), before)
        self.assertEqual(self.conn.execute("SELECT state FROM apply").fetchone()[0], "files")
        self.assertEqual(set(self.rows_state("b" * 19 + "1").values()), {"files"})
        # the files are written the way the iCloud worker writes its own: not world-writable, not executable
        mode = stat.S_IMODE(os.stat(self.xmp_path("A2")).st_mode)
        self.assertEqual(mode & 0o133, 0)

    def test_nothing_is_left_in_the_temporary_folder(self):
        self.two_assets()
        self.go(self.planned())
        self.assertEqual(list((self.archive.root / ".neo" / "tmp").iterdir()), [])

    def test_a_second_run_of_the_same_apply_changes_nothing(self):
        self.two_assets()
        made = self.planned()
        self.go(made)
        after = self.everything()
        again = self.go(made)
        self.assertEqual((again["planned"], again["written"]), (0, 0))
        self.assertEqual(self.everything(), after)

    def test_without_immich_the_apply_ends_done_and_with_it_the_files_wait_for_immich(self):
        self.two_assets()
        made = self.planned()
        self.go(made, apply_id="e" * 20)
        self.assertEqual(self.conn.execute("SELECT state FROM apply WHERE id=?", ("e" * 20,)).fetchone()[0], "files")
        self.go(made, apply_id="f" * 20, final=True)
        state, finished = self.conn.execute("SELECT state, finished FROM apply WHERE id=?", ("f" * 20,)).fetchone()
        self.assertEqual((state, finished), ("done", NOW))

    def test_another_apply_of_the_same_plan_skips_the_rows_that_are_done(self):
        self.two_assets()
        made = self.planned()
        self.go(made, apply_id="c" * 20)
        again = self.go(made, apply_id="d" * 20)
        self.assertEqual(again["planned"], 0)

    def test_an_xmp_that_someone_changed_after_the_plan_is_not_written_over(self):
        self.two_assets()
        made = self.planned()
        self.xmp_path("A1").write_bytes(XMP.replace(b"Sunset", b"Edited"))
        result = self.go(made)
        self.assertEqual(result["skipped"], {"xmp_changed": 1})
        self.assertIn(b"Edited", self.xmp_path("A1").read_bytes())
        self.assertEqual(self.rows_state("b" * 19 + "1")[0], "skipped")

    def test_an_original_that_changed_since_the_plan_is_left(self):
        self.two_assets()
        made = self.planned()
        (self.archive.root / self.archive.assets["A2"]["path"]).write_bytes(b"short")
        result = self.go(made)
        self.assertEqual(result["skipped"], {"original_changed": 1})
        self.assertFalse(self.xmp_path("A2").exists())

    def test_a_link_where_the_xmp_belongs_is_never_followed(self):
        self.two_assets()
        made = self.planned()
        secret = self.tmp / "secret.xmp"
        secret.write_bytes(b"secret")
        self.xmp_path("A1").unlink()
        self.xmp_path("A1").symlink_to(secret)
        result = self.go(made)
        self.assertEqual(result["skipped"], {"unsafe": 1})
        self.assertEqual(secret.read_bytes(), b"secret")

    def test_a_link_as_a_folder_of_the_archive_is_never_followed(self):
        self.two_assets()
        made = self.planned()
        folder = self.archive.root / "Photos" / "2020" / "05"
        outside = self.tmp / "outside"
        outside.mkdir()
        for item in list(folder.iterdir()):
            item.rename(outside / item.name)
        folder.rmdir()
        folder.symlink_to(outside)
        before = tree(outside)
        result = self.go(made)
        self.assertEqual(result["skipped"], {"unsafe": 2})
        self.assertEqual(tree(outside), before)

    def test_an_overrides_file_that_is_a_link_ends_the_run_and_writes_nothing(self):
        self.two_assets()
        made = self.planned()
        secret = self.tmp / "secret.json"
        secret.write_text("{}")
        (self.archive.root / ".neo" / "overrides.json").symlink_to(secret)
        with self.assertRaises(errors.Fail):
            self.go(made)
        self.assertEqual(secret.read_text(), "{}")
        self.assertFalse(self.xmp_path("A2").exists())

    def test_the_icloud_worker_holding_the_lock_is_icloud_busy_before_any_change(self):
        self.two_assets()
        made = self.planned()
        before = self.everything()
        with open(self.archive.root / ".neo-account", "r+b") as held:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(errors.Fail) as raised:
                self.go(made)
            self.assertEqual(raised.exception.code, "icloud_busy")
        self.assertEqual(self.everything(), before)

    def test_another_accounts_archive_is_refused(self):
        self.two_assets()
        made = self.planned()
        with self.assertRaises(errors.Fail):
            apply.apply_files(self.conn, {**self.cfg(made), "icloud": {"digest": "e" * 20}}, str(self.state), str(self.archive.root), str(self.copy), errors.StopFlag(), NOW)

    def test_the_first_twenty_rows_only(self):
        for n in range(25):
            data = self.asset(f"A{n}", name=f"IMG_{n:04d}.JPG")
            self.google(data, f"IMG_{n:04d}.JPG", taken=TAKEN + n * 86400)
        made = self.planned()
        result = self.go(made, first20=True)
        self.assertEqual((result["planned"], result["written"]), (20, 20))
        self.assertEqual(self.conn.execute("SELECT first20 FROM apply").fetchone()[0], 1)
        # the rest, as another apply of the same plan: only what is not done
        rest = self.go(made, apply_id="c" * 20)
        self.assertEqual(rest["planned"], 5)

    def test_a_stop_between_batches_commits_and_the_apply_goes_on_where_it_was(self):
        for n in range(7):
            data = self.asset(f"A{n}", name=f"IMG_{n:04d}.JPG")
            self.google(data, f"IMG_{n:04d}.JPG", taken=TAKEN + n * 86400)
        made = self.planned()
        with mock.patch.object(apply, "BATCH", 3), mock.patch.object(apply, "COMMIT_ROWS", 3):
            with self.assertRaises(errors.Stopped):
                self.go(made, stop=StopAfter(1))
            self.assertEqual(self.conn.execute("SELECT state FROM apply").fetchone()[0], "stopped")
            done = len(self.rows_state("b" * 19 + "1"))
            self.assertEqual(done, 3)
            self.go(made)
        self.assertEqual(len(self.rows_state("b" * 19 + "1")), 7)
        self.assertEqual(self.conn.execute("SELECT state FROM apply").fetchone()[0], "files")
        # the same end as an apply that was not stopped
        stopped = {n: self.xmp_path(f"A{n}").read_bytes() for n in range(7)}
        self.undo(made)
        self.go(made, apply_id="c" * 20)
        self.assertEqual({n: self.xmp_path(f"A{n}").read_bytes() for n in range(7)}, stopped)

    def test_a_stale_digest_a_changed_row_a_new_report_and_an_unusable_report_are_refused(self):
        self.two_assets()
        made = self.planned()
        with self.assertRaises(errors.Fail) as raised:
            self.go({**made, "digest": "0" * 64})
        self.assertEqual(raised.exception.code, "plan_stale")
        self.conn.execute("UPDATE plan_row SET date=date+86400 WHERE seq=0")
        with self.assertRaises(errors.Fail) as raised:
            self.go(made)
        self.assertEqual(raised.exception.code, "plan_stale")
        self.conn.execute("UPDATE plan_row SET date=date-86400 WHERE seq=0")
        self.conn.execute("UPDATE audit_meta SET value=value+1 WHERE key='at'")
        with self.assertRaises(errors.Fail) as raised:
            self.go(made)
        self.assertEqual(raised.exception.code, "plan_stale")
        self.conn.execute("UPDATE audit_meta SET value=value-1 WHERE key='at'")
        self.conn.execute("UPDATE audit_meta SET value='incomplete' WHERE key='icloud.status'")
        with self.assertRaises(errors.Fail) as raised:
            self.go(made)
        self.assertEqual(raised.exception.code, "report_unusable")
        self.assertEqual(self.conn.execute("SELECT count(*) FROM apply").fetchone()[0], 0)


class GoogleOnly(Applying):
    def setUp(self):
        super().setUp()
        self.asset("Z", name="UNRELATED.JPG")

    def only(self, name="IMG_9.JPG", **kw):
        self.library(name, taken=epoch(2018, 3, 4, 11), lat=1.5, lon=2.5, description="d", **kw)
        return self.planned(googleOnly=True)

    def target(self, name="IMG_9.JPG"):
        return self.copy / "Immich" / "2018" / "03" / name

    def test_a_google_only_file_is_linked_with_its_xmp_and_the_library_is_untouched(self):
        made = self.only()
        before = self.originals()
        result = self.go(made)
        self.assertEqual((result["links"], result["copies"]), (1, 0))
        source = self.copy / "Library" / "Photos from 2015" / "IMG_9.JPG"
        self.assertEqual(os.stat(self.target()).st_ino, os.stat(source).st_ino)
        sidecar = self.copy / "Immich" / "2018" / "03" / "IMG_9.JPG.xmp"
        self.assertEqual(dict(xmp.dates(sidecar.read_bytes()))["DateTimeOriginal"], "2018-03-04T12:00:00+01:00")
        self.assertEqual(self.originals(), before)

    def test_a_link_that_the_file_system_refuses_becomes_a_copy(self):
        made = self.only()
        real = os.link

        def refuse(*args, **kw):
            raise OSError(errno.EXDEV, "cross-device")

        with mock.patch("os.link", refuse):
            result = self.go(made)
        self.assertEqual((result["links"], result["copies"]), (0, 1))
        source = self.copy / "Library" / "Photos from 2015" / "IMG_9.JPG"
        self.assertEqual(self.target().read_bytes(), source.read_bytes())
        self.assertNotEqual(os.stat(self.target()).st_ino, os.stat(source).st_ino)
        self.assertEqual(real, os.link)

    def test_a_full_disk_on_a_copy_ends_the_run_as_storage_full_and_records_nothing_for_it(self):
        made = self.only()

        def full(*args, **kw):
            raise OSError(errno.ENOSPC, "no space")

        with mock.patch("os.link", side_effect=OSError(errno.EXDEV, "x")), mock.patch.object(fsio, "copy_file", full):
            with self.assertRaises(errors.Fail) as raised:
                self.go(made)
        self.assertEqual(raised.exception.code, "storage_full")
        self.assertEqual(self.conn.execute("SELECT count(*) FROM apply_row").fetchone()[0], 0)
        self.assertEqual(self.conn.execute("SELECT state FROM apply").fetchone()[0], "failed")
        self.assertFalse(self.target().exists())
        # the next run goes on, with room
        self.go(made)
        self.assertTrue(self.target().exists())

    def test_not_enough_room_for_a_copy_is_storage_full_before_anything_is_written(self):
        made = self.only()
        with mock.patch("os.link", side_effect=OSError(errno.EXDEV, "x")), mock.patch("archive.Archive.room_for", return_value=False):
            with self.assertRaises(errors.Fail) as raised:
                self.go(made)
        self.assertEqual(raised.exception.code, "storage_full")
        self.assertFalse(self.target().exists())

    def test_a_file_in_the_way_with_other_bytes_is_not_replaced(self):
        made = self.only()
        self.target().parent.mkdir(parents=True)
        self.target().write_bytes(b"someone else's")
        result = self.go(made)
        self.assertEqual(result["skipped"], {"target_exists": 1})
        self.assertEqual(self.target().read_bytes(), b"someone else's")

    def test_a_library_file_that_changed_is_not_added(self):
        made = self.only()
        (self.copy / "Library" / "Photos from 2015" / "IMG_9.JPG").write_bytes(b"x")
        self.assertEqual(self.go(made)["skipped"], {"source_changed": 1})
        self.assertFalse(self.target().exists())

    def test_a_copy_that_is_not_mounted_for_writing_ends_the_run(self):
        made = self.only()
        with self.assertRaises(errors.Fail):
            apply.apply_files(self.conn, self.cfg(made), str(self.state), str(self.archive.root), str(self.tmp / "nothing"), errors.StopFlag(), NOW)

    def test_undo_removes_the_link_the_xmp_and_the_empty_folders_not_the_library(self):
        made = self.only()
        before = self.everything()
        self.go(made)
        result = self.undo(made)
        self.assertEqual((result["restored"], result["left"]), (2, 0))
        self.assertEqual(self.everything(), before)
        self.assertFalse((self.copy / "Immich" / "2018").exists())

    def test_undo_leaves_a_file_that_is_not_the_one_neo_made(self):
        made = self.only()
        self.go(made)
        self.target().unlink()
        self.target().write_bytes(b"mine now")
        result = self.undo(made)
        self.assertEqual(result["left"], 1)
        self.assertEqual(self.target().read_bytes(), b"mine now")


class Undo(Applying):
    def test_undo_restores_the_exact_previous_state_of_both_archives(self):
        self.two_assets()
        made = self.planned()
        before = self.everything()
        self.go(made)
        self.assertNotEqual(self.everything(), before)
        result = self.undo(made)
        self.assertEqual((result["left"], result["damaged"], result["journalDamaged"]), (0, 0, False))
        self.assertEqual(self.everything(), before)
        self.assertEqual(self.conn.execute("SELECT undone, state FROM apply").fetchone(), (1, "undone"))

    def test_undo_twice_is_the_same_as_once(self):
        self.two_assets()
        made = self.planned()
        before = self.everything()
        self.go(made)
        self.undo(made, mark=False)
        again = self.undo(made, mark=False)
        self.assertEqual((again["restored"], again["left"]), (0, 0))
        self.assertEqual(self.everything(), before)

    def test_an_xmp_changed_since_is_left_and_listed(self):
        self.two_assets()
        made = self.planned()
        self.go(made)
        self.xmp_path("A1").write_bytes(b"<x:xmpmeta xmlns:x='adobe:ns:meta/'/>")
        result = self.undo(made)
        self.assertEqual(result["left"], 1)
        self.assertEqual(self.xmp_path("A1").read_bytes(), b"<x:xmpmeta xmlns:x='adobe:ns:meta/'/>")
        self.assertEqual(self.rows_state("b" * 19 + "1"), {0: "left", 1: "undone"})
        self.assertFalse(self.xmp_path("A2").exists())

    def test_an_override_that_a_later_repair_changed_is_not_taken_back(self):
        self.two_assets()
        made = self.planned()
        self.go(made)
        path = self.archive.root / ".neo" / "overrides.json"
        document = json.loads(path.read_text())
        first = next(iter(document["assets"]))
        document["assets"][first]["date"] = 5
        path.write_text(json.dumps(document))
        result = self.undo(made)
        self.assertGreaterEqual(result["left"], 1)
        self.assertEqual(json.loads(path.read_text())["assets"][first]["date"], 5)

    def test_only_the_newest_apply_can_be_undone(self):
        for n in range(25):
            data = self.asset(f"A{n}", name=f"IMG_{n:04d}.JPG")
            self.google(data, f"IMG_{n:04d}.JPG", taken=TAKEN + n * 86400)
        made = self.planned()
        self.go(made, first20=True)
        self.conn.execute("UPDATE apply SET created=created-10")
        self.go(made, apply_id="c" * 20)
        with self.assertRaises(errors.Fail) as raised:
            self.undo(made)
        self.assertEqual(raised.exception.code, "undo_blocked")
        self.undo(made, apply_id="c" * 20)
        self.undo(made)

    def test_an_apply_row_of_an_undone_apply_is_done_again_by_a_new_one(self):
        self.two_assets()
        made = self.planned()
        self.go(made)
        self.undo(made)
        again = self.go(made, apply_id="c" * 20)
        self.assertEqual(again["planned"], 2)


class Crashes(Applying):
    """Killed at every point between the log and the end: the undo log is there before the change, and undo is exact."""

    def test_killed_after_the_log_and_before_the_change_undo_finds_nothing_to_do(self):
        self.two_assets()
        made = self.planned()
        before = self.everything()
        with mock.patch.object(fsio, "write_file", side_effect=Crash()):
            with self.assertRaises(Crash):
                self.go(made)
        self.assertEqual(self.everything(), before)
        records = list(journal.Reading(journal.path_of(str(self.state), "b" * 19 + "1")))
        self.assertTrue([r for r in records if r["op"] == "xmp"])
        result = self.undo(made)
        self.assertEqual((result["restored"], result["left"]), (0, 0))
        self.assertEqual(self.everything(), before)

    def test_killed_after_the_change_and_before_the_commit_undo_restores_and_a_new_run_goes_on(self):
        self.two_assets()
        made = self.planned()
        before = self.everything()
        with mock.patch.object(apply, "_commit", side_effect=Crash()):
            with self.assertRaises(Crash):
                self.go(made)
        self.assertNotEqual(self.everything(), before)
        # the apply goes on: the rows are as they were planned or already as they will be
        resumed = self.go(made)
        self.assertEqual(resumed["skipped"], {})
        self.assertEqual(set(self.rows_state("b" * 19 + "1").values()), {"files"})
        after = self.everything()
        self.undo(made)
        self.assertEqual(self.everything(), before)
        self.assertNotEqual(after, before)

    def test_killed_in_the_middle_of_a_batch_every_state_is_undone_exactly(self):
        # an XMP write that dies on the n-th row, for each n: the rows before are changed, the rest are not
        for crash_at in range(1, 6):
            with self.subTest(crash_at=crash_at):
                self.tearDown()
                self.setUp()
                for n in range(5):
                    data = self.asset(f"A{n}", name=f"IMG_{n:04d}.JPG", xmp_bytes=XMP if n % 2 else None)
                    self.google(data, f"IMG_{n:04d}.JPG", taken=TAKEN + n * 86400)
                made = self.planned()
                before = self.everything()
                real = fsio.write_file
                calls = [0]

                def dying(*args, **kw):
                    calls[0] += 1
                    if calls[0] == crash_at:
                        raise Crash()
                    return real(*args, **kw)

                with mock.patch.object(fsio, "write_file", dying):
                    with self.assertRaises(Crash):
                        self.go(made)
                result = self.undo(made)
                self.assertEqual((result["left"], result["damaged"]), (0, 0))
                self.assertEqual(self.everything(), before)

    def test_a_torn_log_is_read_as_far_as_it_goes(self):
        self.two_assets()
        made = self.planned()
        self.go(made)
        path = Path(journal.path_of(str(self.state), "b" * 19 + "1"))
        data = path.read_bytes()
        path.write_bytes(data + gzip.compress(b'{"op":"xmp"')[:10])
        result = self.undo(made)
        # a torn last member describes changes that were never made: no damage
        self.assertFalse(result["journalDamaged"])
        self.assertEqual(result["restored"] + result["restored_overrides"], 4)
        self.assertEqual(tuple(self.conn.execute("SELECT state, undone FROM apply").fetchone()), ("undone", 1))

    def test_a_torn_tail_is_cut_when_the_log_is_opened_again_at_every_byte(self):
        # review I-2: what is appended behind a torn member is never read again, so the tail must go before the next append
        apply_id = "b" * 19 + "2"
        first = journal.Journal(str(self.state), apply_id)
        first.append([{"op": "xmp", "n": 1}])
        first.append([{"op": "xmp", "n": 2}])
        first.close()
        path = Path(journal.path_of(str(self.state), apply_id))
        whole = path.read_bytes()
        member = gzip.compress(b'{"op":"xmp","n":3}' + chr(10).encode(), 6)
        for cut in range(len(member)):
            with self.subTest(cut=cut):
                path.write_bytes(whole + member[:cut])
                again = journal.Journal(str(self.state), apply_id)
                self.assertEqual(again.repaired, cut)
                again.append([{"op": "xmp", "n": 4}])
                again.close()
                reading = journal.Reading(str(path))
                self.assertEqual([r["n"] for r in reading], [1, 2, 4])
                self.assertFalse(reading.damaged)
        # review m-2: a prefix of the member with zeros after it (data that never reached the disk) is a torn tail wherever the zeros start:
        # in the header, in the stream and over the trailer
        for cut in range(1, len(member)):
            padded = member[:cut] + bytes(len(member) - cut)
            if padded == member:
                continue
            with self.subTest(zeros_from=cut):
                path.write_bytes(whole + padded)
                again = journal.Journal(str(self.state), apply_id)
                self.assertEqual(again.repaired, len(padded))
                again.append([{"op": "xmp", "n": 4}])
                again.close()
                self.assertEqual([r["n"] for r in journal.Reading(str(path))], [1, 2, 4])
        # review m-1 / m-4: a changed bit in the last member is not a torn tail. The log is cut only when the bytes behind the whole
        # members are the start of a member, and otherwise it is refused as it is (never made shorter). Every bit of the member, and what
        # is allowed to happen for it: the bytes zlib does not look at (time, flags of the extra header, OS) leave the member whole; a
        # flip in the last bytes of the deflate stream (the end-of-block code) looks like a stream that is not finished and is the one
        # case that is left as torn (it cannot be told from a cut); anything else is damage and is refused.
        refused = 0
        for place in range(len(member)):
            for bit in range(8):
                with self.subTest(altered=place, bit=bit):
                    altered = bytearray(member)
                    altered[place] ^= 1 << bit
                    path.write_bytes(whole + bytes(altered))
                    before = path.read_bytes()
                    try:
                        again = journal.Journal(str(self.state), apply_id)
                    except errors.Fail as error:
                        self.assertEqual(error.code, "journal_refused")
                        self.assertEqual(path.read_bytes(), before)
                        refused += 1
                        continue
                    again.close()
                    if again.repaired == 0:
                        self.assertEqual([r.get("n") for r in journal.Reading(str(path))][:3], [1, 2, 3])
                    else:
                        # cut as torn: only in the last codes of the deflate stream, just before the 8 bytes of the trailer (how many bytes
                        # that is depends on the content; a log judged against its mark has none: see `Marked`)
                        self.assertIn(place, range(len(member) - 16, len(member) - 8))
        self.assertGreater(refused, 100)

    def test_a_kill_during_an_append_leaves_a_log_that_undo_reads_and_closes_at_every_byte(self):
        # review N-1: a torn LAST member made undo report a damaged record for good (and blocked every older repair)
        real_append = journal.Journal.append
        calls = [0]
        member = []

        def dying_append(self_, records):
            calls[0] += 1
            if calls[0] == 3:
                raw = b"".join(json.dumps(r).encode() + b"\n" for r in records)
                member.append(gzip.compress(raw, 6))
                os.write(self_.fd, member[0][: self.cut])
                raise Crash()
            return real_append(self_, records)

        lengths = []
        for cut in range(0, 120):
            with self.subTest(cut=cut):
                self.tearDown()
                self.setUp()
                self.two_assets()
                made = self.planned()
                before = self.everything()
                calls[0] = 0
                member.clear()
                self.cut = cut
                with mock.patch.object(apply, "BATCH", 1), mock.patch.object(journal.Journal, "append", dying_append):
                    with self.assertRaises(Crash):
                        self.go(made)
                if cut >= len(member[0]):
                    break
                lengths.append(cut)
                result = self.undo(made)
                self.assertFalse(result["journalDamaged"], cut)
                self.assertEqual(self.everything(), before, cut)
                self.assertEqual(tuple(self.conn.execute("SELECT state, undone FROM apply").fetchone()), ("undone", 1), cut)
        self.assertGreater(len(lengths), 20)

    def test_zeros_where_the_last_member_never_reached_the_disk_are_a_torn_tail(self):
        self.two_assets()
        made = self.planned()
        before = self.everything()
        self.go(made)
        path = Path(journal.path_of(str(self.state), "b" * 19 + "1"))
        path.write_bytes(path.read_bytes() + b"\x00" * 300)
        result = self.undo(made)
        self.assertFalse(result["journalDamaged"])
        self.assertEqual(self.everything(), before)

    def test_damage_in_the_middle_is_never_cut_a_resume_refuses_and_undo_says_so(self):
        # review N-2: a resume cut the whole members behind a damaged one, and the next undo read a clean log and marked the repair undone
        for n in range(5):
            data = self.asset(f"A{n}", name=f"IMG_{n:04d}.JPG")
            self.google(data, f"IMG_{n:04d}.JPG", taken=TAKEN + n * 86400)
        made = self.planned()
        before = self.everything()
        with mock.patch.object(apply, "BATCH", 2), mock.patch.object(apply, "_commit", side_effect=Crash()):
            with self.assertRaises(Crash):
                self.go(made)
        path = Path(journal.path_of(str(self.state), "b" * 19 + "1"))
        # three members now: flip a bit in the middle one (more whole members are behind it)
        members = []
        raw = path.read_bytes()
        offset = 0
        while offset < len(raw):
            unit = zlib.decompressobj(31)
            unit.decompress(raw[offset:])
            length = len(raw) - offset - len(unit.unused_data)
            members.append((offset, length))
            offset += length
        self.assertGreaterEqual(len(members), 3)
        at = members[1][0] + members[1][1] // 2
        damaged = bytearray(raw)
        damaged[at] ^= 0x10
        path.write_bytes(bytes(damaged))
        with self.assertRaises(errors.Fail) as raised:
            self.go(made)
        self.assertEqual(raised.exception.code, "journal_refused")
        self.assertEqual(path.read_bytes(), bytes(damaged))
        result = self.undo(made)
        self.assertTrue(result["journalDamaged"])
        self.assertEqual(self.conn.execute("SELECT undone FROM apply").fetchone()[0], 0)

    def test_a_run_that_died_with_a_torn_tail_and_goes_on_is_undone_in_full(self):
        # review I-2: the resumed rows were behind the torn member, undo never saw them and the server showed the repair as undone
        self.two_assets()
        made = self.planned()
        before = self.everything()
        with mock.patch.object(apply, "_commit", side_effect=Crash()):
            with self.assertRaises(Crash):
                self.go(made)
        path = Path(journal.path_of(str(self.state), "b" * 19 + "1"))
        path.write_bytes(path.read_bytes() + gzip.compress(b'{"op":"xmp"')[:10])
        resumed = self.go(made)
        self.assertEqual(resumed["skipped"], {})
        self.assertNotEqual(self.everything(), before)
        result = self.undo(made)
        self.assertFalse(result["journalDamaged"])
        self.assertEqual((result["left"], result["damaged"]), (0, 0))
        self.assertEqual(self.everything(), before)


class Damaged(Applying):
    """Review I-1: a repair whose undo log is really damaged cannot be taken back, and must not block everything for good."""

    OLD = "a" * 19 + "1"
    NEW = "b" * 19 + "1"

    def two_repairs(self):
        self.two_assets()
        made = self.planned()
        self.go(made, apply_id=self.OLD, first20=True)
        self.go(made, apply_id=self.NEW)
        return made

    def damage(self, apply_id):
        path = Path(journal.path_of(str(self.state), apply_id))
        # bytes that are no member, with a whole member behind them: damage
        path.write_bytes(path.read_bytes() + b"\x1f\x8b\x08\x00torn" + gzip.compress(b'{"op":"xmp"}' + chr(10).encode()))

    def row(self, apply_id):
        return tuple(self.conn.execute("SELECT state, undone FROM apply WHERE id=?", (apply_id,)).fetchone())

    def test_an_undo_of_a_damaged_log_ends_damaged_not_undoing_and_can_be_repeated(self):
        made = self.two_repairs()
        self.damage(self.NEW)
        for _ in range(3):
            result = self.undo(made, apply_id=self.NEW)
            self.assertTrue(result["journalDamaged"])
            self.assertEqual(self.row(self.NEW), ("damaged", 0))

    def test_a_damaged_repair_cannot_be_gone_on_with_but_a_new_repair_can_be_started(self):
        made = self.two_repairs()
        self.damage(self.NEW)
        self.undo(made, apply_id=self.NEW)
        with self.assertRaises(errors.Fail) as raised:
            apply.start_apply(self.conn, self.NEW, made["planId"], NOW, False)
        self.assertEqual(raised.exception.code, "plan_stale")
        with self.assertRaises(errors.Fail):
            self.go(made, apply_id=self.NEW)
        self.assertEqual(self.row(self.NEW), ("damaged", 0))
        # nothing of this blocks another repair: the worker starts it
        apply.start_apply(self.conn, "c" * 19 + "1", made["planId"], NOW, False)
        self.assertEqual(self.row("c" * 19 + "1")[1], 0)

    def test_the_owner_closes_a_damaged_repair_and_the_older_one_can_be_taken_back(self):
        made = self.two_repairs()
        self.damage(self.NEW)
        self.undo(made, apply_id=self.NEW)
        # while it is there the older repair waits
        with self.assertRaises(errors.Fail) as raised:
            self.undo(made, apply_id=self.OLD)
        self.assertEqual(raised.exception.code, "undo_blocked")
        before = self.everything()
        closed = apply.close_damaged(self.conn, self.NEW, str(self.state))
        self.assertTrue(closed["closed"])
        self.assertEqual(self.row(self.NEW), ("closed", 1))
        # no file was touched by closing
        self.assertEqual(self.everything(), before)
        result = self.undo(made, apply_id=self.OLD)
        self.assertFalse(result["journalDamaged"])
        self.assertEqual(self.row(self.OLD), ("undone", 1))

    def test_closing_leaves_the_rows_of_the_repair_as_left_so_a_new_preview_offers_them_again(self):
        self.two_assets()
        made = self.planned()
        self.go(made, apply_id=self.OLD)
        self.damage(self.OLD)
        self.undo(made, apply_id=self.OLD)
        apply.close_damaged(self.conn, self.OLD, str(self.state))
        self.assertEqual(set(self.rows_state(self.OLD).values()), {"left"})
        self.assertEqual({r[0] for r in self.conn.execute("SELECT reason FROM apply_row WHERE apply_id=?", (self.OLD,))}, {"closed"})

    def test_a_repair_whose_log_reads_is_taken_back_not_closed(self):
        # review m-C: `damaged` is what the last undo found; a log that reads again must not be given up on
        made = self.two_repairs()
        self.conn.execute("UPDATE apply SET state='damaged' WHERE id=?", (self.NEW,))
        with self.assertRaises(errors.Fail) as raised:
            apply.close_damaged(self.conn, self.NEW, str(self.state))
        self.assertEqual(raised.exception.code, "journal_readable")
        self.assertEqual(self.row(self.NEW), ("damaged", 0))
        # and the undo, which is what the page then offers, takes it back
        result = self.undo(made, apply_id=self.NEW)
        self.assertFalse(result["journalDamaged"])
        self.assertEqual(self.row(self.NEW), ("undone", 1))

    # review I-1 (M4): a log that is gone from the disk while the index has its length lost every record it had
    def test_a_log_that_is_gone_is_damaged_not_empty_and_an_undo_does_not_call_the_repair_undone(self):
        made = self.two_repairs()
        before = self.everything()
        Path(journal.path_of(str(self.state), self.NEW)).unlink()
        result = self.undo(made, apply_id=self.NEW)
        self.assertTrue(result["journalDamaged"])
        self.assertEqual(self.row(self.NEW), ("damaged", 0))
        # nothing could be put back (the old bytes were only in the log) and nothing was changed
        self.assertEqual(self.everything(), before)

    def test_a_damaged_repair_whose_log_is_gone_can_be_closed_and_does_not_read_again(self):
        made = self.two_repairs()
        self.damage(self.NEW)
        self.undo(made, apply_id=self.NEW)
        Path(journal.path_of(str(self.state), self.NEW)).unlink()
        closed = apply.close_damaged(self.conn, self.NEW, str(self.state))
        self.assertTrue(closed["closed"])
        self.assertEqual(self.row(self.NEW), ("closed", 1))

    # M4 review 2, m-B: a folder or a link where the log should be is damage, and the repair can be closed
    def replaced_log(self, how):
        made = self.two_repairs()
        path = Path(journal.path_of(str(self.state), self.NEW))
        whole = path.read_bytes()
        path.unlink()
        if how == "folder":
            path.mkdir()
        else:
            other = path.with_name("elsewhere.jsonl.gz")
            other.write_bytes(whole)
            path.symlink_to(other)
        with self.assertRaises(errors.Fail) as raised:
            journal.Journal(str(self.state), self.NEW, self.conn)
        self.assertEqual(raised.exception.code, "journal_refused")
        result = self.undo(made, apply_id=self.NEW)
        self.assertTrue(result["journalDamaged"])
        self.assertEqual(self.row(self.NEW), ("damaged", 0))
        closed = apply.close_damaged(self.conn, self.NEW, str(self.state))
        self.assertTrue(closed["closed"])
        self.assertEqual(self.row(self.NEW), ("closed", 1))

    def test_a_log_replaced_by_a_folder_is_damaged_and_the_repair_can_be_closed(self):
        self.replaced_log("folder")

    def test_a_log_replaced_by_a_link_is_damaged_and_the_repair_can_be_closed(self):
        self.replaced_log("link")

    def test_a_log_that_was_never_appended_to_and_is_gone_is_just_empty(self):
        self.two_assets()
        made = self.planned()
        # opened and never written to: the mark is 0
        journal.Journal(str(self.state), self.NEW, self.conn).close()
        self.assertEqual(journal.committed(self.conn, self.NEW), 0)
        Path(journal.path_of(str(self.state), self.NEW)).unlink()
        reading = journal.Reading(journal.path_of(str(self.state), self.NEW), 0)
        self.assertEqual(list(reading), [])
        self.assertFalse(reading.damaged)
        self.assertIsNotNone(made)

    def test_only_a_damaged_repair_can_be_closed(self):
        made = self.two_repairs()
        for state in ("done", "files", "undoing"):
            self.conn.execute("UPDATE apply SET state=? WHERE id=?", (state, self.NEW))
            self.conn.commit()
            with self.assertRaises(errors.Fail) as raised:
                apply.close_damaged(self.conn, self.NEW, str(self.state))
            self.assertEqual(raised.exception.code, "plan_stale")
            self.assertEqual(self.row(self.NEW)[1], 0)

    def test_a_record_that_is_not_neos_makes_the_repair_damaged_too(self):
        made = self.two_repairs()
        log = journal.Journal(str(self.state), self.NEW)
        log.append([{"op": "xmp", "root": "nowhere", "path": "x.xmp", "prev": None, "new": "ab" * 32}])
        log.close()
        result = self.undo(made, apply_id=self.NEW)
        self.assertGreater(result["damaged"], 0)
        self.assertEqual(self.row(self.NEW), ("damaged", 0))


class Marked(Applying):
    """Review m-A: a log is judged against the length the index says it had after its last fsynced append, not by the shape of its tail."""

    ID = "d" * 19 + "1"

    def log(self, members=3, size=600):
        rng = random.Random(5)
        log = journal.Journal(str(self.state), self.ID, self.conn)
        for number in range(members):
            blob = bytes(rng.getrandbits(8) for _ in range(size))
            log.append([{"op": "xmp", "n": number, "prev": journal.b64(blob), "new": "ab" * 32}])
        log.close()
        return Path(journal.path_of(str(self.state), self.ID))

    def mark(self):
        return journal.committed(self.conn, self.ID)

    def test_every_append_records_the_length_it_made_the_file(self):
        path = self.log()
        self.assertEqual(self.mark(), path.stat().st_size)
        # opened again: what is whole is the least it has
        journal.Journal(str(self.state), self.ID, self.conn).close()
        self.assertEqual(self.mark(), path.stat().st_size)

    def test_no_bit_of_a_log_that_was_fsynced_is_read_as_an_unfinished_write(self):
        path = self.log()
        whole = path.read_bytes()
        mark = self.mark()
        refused = harmless = 0
        for place in range(len(whole) - 800, len(whole)):
            for bit in range(8):
                altered = bytearray(whole)
                altered[place] ^= 1 << bit
                path.write_bytes(bytes(altered))
                reading = journal.Reading(str(path), mark)
                records = [r.get("n") for r in reading]
                try:
                    journal.Journal(str(self.state), self.ID, self.conn).close()
                except errors.Fail as error:
                    self.assertEqual(error.code, "journal_refused")
                    self.assertEqual(path.read_bytes(), bytes(altered))
                    # the same verdict from the undo's side: records were lost, and it says so
                    self.assertTrue(reading.damaged or records == [0, 1, 2], (place, bit))
                    refused += 1
                    continue
                # opened: nothing was cut, and every record is there
                self.assertEqual(path.read_bytes(), bytes(altered), (place, bit))
                self.assertEqual(records, [0, 1, 2], (place, bit))
                self.assertFalse(reading.damaged)
                harmless += 1
        self.assertGreater(refused, 3000)
        self.assertGreater(harmless, 0)

    def test_a_zeroed_window_in_the_last_member_is_damage_where_the_shape_alone_would_call_it_torn(self):
        path = self.log()
        whole = path.read_bytes()
        mark = self.mark()
        found = 0
        for start in range(len(whole) - 700, len(whole) - 20, 3):
            data = whole[:start] + bytes(32) + whole[start + 32 :]
            path.write_bytes(data)
            fd = os.open(str(path), os.O_RDONLY)
            try:
                without = journal.tail_kind(fd)[0]
                judged = journal.tail_kind(fd, mark)[0]
            finally:
                os.close(fd)
            self.assertIn(judged, ("damaged", "whole"))
            found += without == "torn"
        # the shape alone does call some of them torn (that is what the mark closes)
        self.assertGreater(found, 0)

    def test_a_log_that_lost_whole_members_is_damaged_not_short(self):
        path = self.log()
        whole = path.read_bytes()
        mark = self.mark()
        first = len(gzip.compress(b"x"))
        # cut at a member boundary: every member that is left is whole, and the log is shorter than it was
        members = []
        offset = 0
        while offset < len(whole):
            unit = zlib.decompressobj(31)
            unit.decompress(whole[offset:])
            length = len(whole) - offset - len(unit.unused_data)
            members.append(length)
            offset += length
        path.write_bytes(whole[: len(whole) - members[-1]])
        reading = journal.Reading(str(path), mark)
        self.assertEqual([r["n"] for r in reading], [0, 1])
        self.assertTrue(reading.damaged)
        with self.assertRaises(errors.Fail) as raised:
            journal.Journal(str(self.state), self.ID, self.conn)
        self.assertEqual(raised.exception.code, "journal_refused")
        self.assertGreater(first, 0)

    def test_an_unfinished_write_behind_the_mark_is_still_cut(self):
        path = self.log()
        whole = path.read_bytes()
        member = gzip.compress(b'{"op":"xmp","n":3}' + chr(10).encode(), 6)
        for cut in range(1, len(member)):
            path.write_bytes(whole + member[:cut])
            again = journal.Journal(str(self.state), self.ID, self.conn)
            self.assertEqual(again.repaired, cut)
            again.close()
            self.assertEqual(path.read_bytes(), whole)
            self.assertEqual(self.mark(), len(whole))

    def test_a_failure_of_the_disk_while_reading_the_log_is_not_damage(self):
        path = self.log()
        with mock.patch.object(gzip.GzipFile, "readline", side_effect=OSError(errno.EIO, "Input/output error")):
            reading = journal.Reading(str(path), self.mark())
            with self.assertRaises(OSError):
                list(reading)
        self.assertFalse(reading.damaged)


class Overrides(Applying):
    """Review I-1: the overrides file never gets bigger than the iCloud worker reads (it ignores a bigger one and puts every repaired
    sidecar back)."""

    def two(self):
        self.two_assets()
        return self.planned()

    def file(self):
        return self.archive.root / ".neo" / "overrides.json"

    def test_the_budget_is_the_size_of_the_file_that_is_written(self):
        rng = random.Random(5)
        for _ in range(60):
            entries = {}
            for n in range(rng.randrange(0, 12)):
                entries[f"{rng.getrandbits(64):016x}" + "é" * rng.randrange(2)] = {
                    "date": rng.randrange(10**9),
                    "offset": 3600,
                    "description": "d" * rng.randrange(40) + "☃",
                    "apply": "0" * 20,
                }
            self.assertEqual(ov.Budget(entries).size, len(ov.encode(entries)))
        budget = ov.Budget({})
        grown = {}
        for n in range(30):
            key = f"{n:064x}"
            previous = grown.get(key)
            merged = {**(previous or {}), "date": n, "offset": 0, "apply": "0" * 20}
            budget.take(key, previous, merged)
            grown[key] = merged
            self.assertEqual(budget.size, len(ov.encode(grown)))
        self.assertEqual(budget.entries, 30)

    def test_a_file_that_fits_to_the_byte_is_written_and_one_byte_less_is_said_before_anything_changes(self):
        made = self.two()
        self.go(made)
        size = self.file().stat().st_size
        self.undo(made)
        self.assertFalse(self.file().exists())
        before = self.everything()
        with mock.patch.object(ov, "FILE_CAP", size - 1):
            with self.assertRaises(errors.Fail) as raised:
                self.go(made, apply_id="b" * 19 + "2")
        self.assertEqual(raised.exception.code, "overrides_full")
        self.assertEqual(self.everything(), before)
        self.assertEqual(self.conn.execute("SELECT count(*) FROM apply_row WHERE apply_id=?", ("b" * 19 + "2",)).fetchone()[0], 0)
        with mock.patch.object(ov, "FILE_CAP", size):
            self.go(made, apply_id="b" * 19 + "2")
        self.assertEqual(self.file().stat().st_size, size)

    def test_the_corrections_are_on_disk_before_the_run_commits_so_a_kill_leaves_no_sidecar_without_one(self):
        # review m-7: they were saved with the commit (every 1000 rows), a kill in between left written sidecars without corrections
        made = self.two()
        with mock.patch.object(apply, "_commit", side_effect=Crash()):
            with self.assertRaises(Crash):
                self.go(made)
        entries = json.loads(self.file().read_text())["assets"]
        self.assertEqual(len(entries), 2)
        self.assertTrue(all(e["apply"] == "b" * 19 + "1" for e in entries.values()))

    def test_the_entry_count_is_capped_too(self):
        made = self.two()
        before = self.everything()
        with mock.patch.object(ov, "ENTRIES", 1):
            with self.assertRaises(errors.Fail) as raised:
                self.go(made)
        self.assertEqual(raised.exception.code, "overrides_full")
        self.assertEqual(self.everything(), before)

    def test_a_file_that_is_over_the_cap_is_not_read_as_none_and_not_written_over(self):
        # review I-1: `load_overrides` returned {} for it, and the next save replaced it with a file of the new entries only
        made = self.two()
        self.file().parent.mkdir(exist_ok=True)
        self.file().write_text(json.dumps({"version": 1, "assets": {"a" * 64: {"date": 1, "offset": 0}}}))
        before = self.everything()
        with mock.patch.object(ov, "FILE_CAP", 20):
            with self.assertRaises(errors.Fail) as raised:
                self.go(made)
        self.assertEqual(raised.exception.code, "overrides_full")
        self.assertEqual(self.everything(), before)

    def test_undo_with_a_file_over_the_cap_leaves_it_alone_and_still_takes_the_sidecars_back(self):
        made = self.two()
        self.go(made)
        written = self.file().read_bytes()
        with mock.patch.object(ov, "FILE_CAP", len(written) - 1):
            result = self.undo(made)
        self.assertEqual(self.file().read_bytes(), written)
        self.assertGreater(result["left"], 0)
        self.assertFalse(result["journalDamaged"])

    def test_the_preview_refuses_what_would_not_fit(self):
        self.two_assets()
        self.audited()
        before = self.conn.execute("SELECT count(*) FROM plan").fetchone()[0]
        with mock.patch.object(ov, "FILE_CAP", ov.EMPTY + 10):
            with self.assertRaises(errors.Fail) as raised:
                self.make()
        self.assertEqual(raised.exception.code, "overrides_full")
        self.assertEqual(self.conn.execute("SELECT count(*) FROM plan").fetchone()[0], before)
        # and the same plan is made when it fits
        self.assertTrue(self.make()["planId"])

    def test_the_preview_counts_what_the_file_holds_already(self):
        self.two_assets()
        self.audited()
        self.file().parent.mkdir(exist_ok=True)
        self.file().write_bytes(ov.encode({"c" * 64: {"date": 1, "offset": 0, "apply": "0" * 20}}))
        with mock.patch.object(ov, "FILE_CAP", len(self.file().read_bytes()) + 30):
            with self.assertRaises(errors.Fail) as raised:
                self.make()
        self.assertEqual(raised.exception.code, "overrides_full")
        with mock.patch.object(ov, "FILE_CAP", len(self.file().read_bytes()) - 1):
            with self.assertRaises(errors.Fail) as raised:
                self.make()
        self.assertEqual(raised.exception.code, "overrides_full")


class Hostile(Applying):
    """A journal that is damaged or made up never lets undo write outside what neo wrote."""

    def run_with(self, records):
        self.two_assets()
        made = self.planned()
        path = Path(journal.path_of(str(self.state), "b" * 19 + "1"))
        path.parent.mkdir(exist_ok=True)
        j = journal.Journal(str(self.state), "b" * 19 + "1")
        j.append(records)
        j.close()
        self.conn.execute(
            "INSERT INTO apply(id, plan_id, created, first20, state, undone, counts) VALUES(?,?,?,0,'files',0,'{}')", ("b" * 19 + "1", made["planId"], 1)
        )
        return made

    def test_paths_that_go_outside_or_into_the_library_are_refused(self):
        secret = self.tmp / "secret.xmp"
        secret.write_bytes(b"secret")
        sha = hashlib.sha256(b"secret").hexdigest()
        records = [
            {"op": "xmp", "root": "icloud", "path": "../secret.xmp", "prev": None, "new": sha},
            {"op": "xmp", "root": "icloud", "path": "/etc/passwd.xmp", "prev": None, "new": sha},
            {"op": "xmp", "root": "icloud", "path": "Library/x.xmp", "prev": None, "new": sha},
            {"op": "xmp", "root": "archive", "path": "Library/Photos from 2015/x.xmp", "prev": None, "new": sha},
            {"op": "xmp", "root": "archive", "path": "Immich/../Library/x.xmp", "prev": None, "new": sha},
            {"op": "xmp", "root": "icloud", "path": "Photos/2020/05/a.JPG", "prev": None, "new": sha},
            {"op": "file", "path": "Library/Photos from 2015/IMG.jpg", "src": "Library/x", "sha": sha, "size": 1},
            {"op": "file", "path": "Immich/a/b/c", "src": "../x", "sha": sha, "size": 1},
            {"op": "xmp", "root": "nowhere", "path": "Photos/a.xmp", "prev": None, "new": sha},
            {"op": "xmp", "root": "icloud", "path": "Photos/a.xmp", "prev": "!!!not base64", "new": sha},
            {"op": "xmp", "root": "icloud", "path": 5, "prev": None, "new": sha},
            {"op": "bogus"},
        ]
        made = self.run_with(records)
        before = self.everything()
        result = self.undo(made)
        self.assertEqual(result["restored"], 0)
        self.assertGreaterEqual(result["damaged"], 8)
        self.assertEqual(secret.read_bytes(), b"secret")
        self.assertEqual(self.everything(), before)

    def test_a_link_in_the_way_of_a_restore_is_not_followed(self):
        self.two_assets()
        made = self.planned()
        self.go(made)
        secret = self.tmp / "secret.xmp"
        secret.write_bytes(b"secret")
        self.xmp_path("A1").unlink()
        self.xmp_path("A1").symlink_to(secret)
        result = self.undo(made)
        self.assertEqual(result["left"], 1)
        self.assertEqual(secret.read_bytes(), b"secret")

    def test_a_single_byte_change_in_the_journal_never_escapes_and_never_touches_an_original(self):
        rng = random.Random(20261230)
        for number in range(max(FUZZ // 4, 100)):
            self.tearDown()
            self.setUp()
            self.two_assets()
            made = self.planned()
            self.go(made)
            path = Path(journal.path_of(str(self.state), "b" * 19 + "1"))
            data = bytearray(path.read_bytes())
            originals = self.originals()
            for _ in range(rng.choice((1, 1, 2))):
                data[rng.randrange(len(data))] = rng.randrange(256)
            path.write_bytes(bytes(data[: rng.randrange(len(data) // 2, len(data))]) if rng.random() < 0.3 else bytes(data))
            try:
                self.undo(made, mark=False)
            except errors.Fail:
                pass
            self.assertEqual(self.originals(), originals)


if __name__ == "__main__":
    unittest.main()
