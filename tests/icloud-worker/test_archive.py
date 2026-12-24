import errno
import json
import time
from unittest.mock import patch

import drive
from archive import Archive, safe_name
from errors import Fail
from fakes import Case, Download, drive_service, node


class ArchiveCase(Case):
    def open(self, account="a", **options):
        archive = Archive(self.root, account, sleep=lambda s: None, **{"reserve": 0, **options})
        self.addCleanup(archive.close)
        return archive

    def sync(self, *nodes, selected=(), **options):
        archive = self.open(**options)
        drive.export(archive, drive_service(*nodes), list(selected))
        archive.checkpoint()
        archive.close()
        return archive

    def code(self, call):
        with self.assertRaises(Fail) as caught:
            call()
        return caught.exception.code


class Claim(ArchiveCase):
    def test_another_account_and_a_used_folder_are_refused(self):
        self.open().close()
        self.assertEqual(self.code(lambda: self.open("b")), "archive_account")
        (self.root / ".neo-account").unlink()
        (self.root / "somebody.txt").write_text("mine")
        self.assertEqual(self.code(self.open), "archive_not_empty")

    def test_a_vanished_archive_is_never_started_again(self):
        # The empty mount point of an absent disk must not fill up with a second download.
        self.assertEqual(self.code(lambda: self.open(initialised=True)), "archive_missing")
        self.assertFalse(list(self.root.iterdir()))

    def test_system_entries_and_emptied_folders_do_not_count(self):
        (self.root / "lost+found").mkdir()
        (self.root / "Photos").mkdir()
        self.open()

    def test_two_runs_never_write_one_archive(self):
        self.open()
        self.assertEqual(self.code(self.open), "busy")

    def test_a_swapped_folder_and_an_unmounted_share_are_refused(self):
        self.assertEqual(self.code(lambda: self.open(identity=(1, 2))), "archive_changed")
        mounts = self.base / "mountinfo"
        mounts.write_text(f"1 0 0:1 / {self.root} rw - ext4 /dev/sda rw\n")
        self.assertEqual(self.code(lambda: self.open(require_share=True, mountinfo=mounts)), "storage_unavailable")
        mounts.write_text(f"1 0 0:1 / {self.root} rw - cifs //nas/x rw\n")
        self.open(require_share=True, mountinfo=mounts)

    def test_links_are_refused(self):
        archive = self.open()
        (self.root / "Drive").symlink_to(self.base)
        with self.assertRaises(Fail):
            archive.directory("Drive")


class Names(Case):
    def test_every_name_fits_the_disk_and_a_windows_share(self):
        long = safe_name("ä" * 200 + ".pdf")
        self.assertLessEqual(len(long.encode()), 200)
        self.assertTrue(long.endswith(".pdf"))
        self.assertEqual(safe_name('a:b?c*d"e|f. '), "a_b_c_d_e_f")
        self.assertEqual(safe_name("CON.txt"), "_CON.txt")
        for name in ("..", ".", "", "a/b"):
            self.assertNotIn(safe_name(name), ("..", ".", ""))
            self.assertNotIn("/", safe_name(name))


class Drive(ArchiveCase):
    def test_one_item_that_cannot_be_kept_does_not_stop_the_rest(self):
        broken = node("broken")
        broken.open = lambda **k: (_ for _ in ()).throw(ValueError("odd"))
        self.sync(node("new-kind", "hologram"), broken, node("ä" * 200), node("z:last?", content=b"ok"))
        self.assertEqual((self.root / "Drive/z_last_").read_bytes(), b"ok")
        self.assertEqual(self.skipped(), {"Drive/new-kind": "unknown_type", "Drive/broken": "internal"})
        saved = json.loads((self.root / ".neo/skipped.json").read_text())
        self.assertEqual(len(saved), 2)

    def test_two_names_that_fold_to_one_keep_both(self):
        self.sync(node("A?", content=b"1", ident="1"), node("a*", content=b"2", ident="2"))
        self.assertEqual(sorted(p.read_bytes() for p in (self.root / "Drive").iterdir()), [b"1", b"2"])

    def test_a_full_disk_stops_the_run(self):
        item = node("big")
        item.open = lambda **k: (_ for _ in ()).throw(OSError(errno.ENOSPC, "full"))
        with self.assertRaises(OSError):
            self.sync(item, node("after"))
        self.assertFalse((self.root / "Drive/after").exists())

    def test_an_item_of_unknown_size_is_checked_against_the_free_space_too(self):
        # a Pages or Numbers package has no size in Drive's listing
        package = node("Report.pages", content=b"zip")
        package.size = None
        archive = self.open(reserve=2**60)
        with self.assertRaises(Fail) as caught:
            drive.export(archive, drive_service(package), [])
        archive.close()
        self.assertEqual(caught.exception.code, "storage_full")
        self.assertFalse((self.root / "Drive/Report.pages").exists())
        self.sync(package)
        self.assertEqual((self.root / "Drive/Report.pages").read_bytes(), b"zip")

    def test_changed_files_are_versioned_and_only_ten_are_kept(self):
        for number in range(13):
            self.sync(node("file", content=str(number).encode(), etag=str(number)))
        self.assertEqual((self.root / "Drive/file").read_bytes(), b"12")
        kept = sorted((self.root / ".neo/versions/Drive/file").iterdir())
        self.assertEqual([p.read_bytes() for p in kept][0], b"2")
        self.assertEqual(len(kept), 10)

    def test_without_a_version_tag_unchanged_bytes_make_no_version(self):
        for _ in range(3):
            self.sync(node("file", etag=None))
        self.assertFalse((self.root / ".neo/versions").exists())
        self.sync(node("file", etag=None, content=b"y"))
        self.assertEqual(len(list((self.root / ".neo/versions/Drive/file").iterdir())), 1)

    def test_nothing_is_deleted_and_the_choice_of_folders_is_followed(self):
        photos = node("Work", "folder", children=[node("a")])
        self.sync(photos, node("Other", "folder", children=[node("b")]), selected=["Work", "Gone"])
        self.sync()
        self.assertTrue((self.root / "Drive/Work/a").exists())
        self.assertFalse((self.root / "Drive/Other").exists())
        self.assertEqual(self.skipped(), {"Drive/Gone": "missing"})

    def test_a_short_download_keeps_the_old_file(self):
        self.sync(node("file", content=b"old"))
        item = node("file", content=b"new!", etag="2")
        item.open = lambda **k: Download(b"ne", {"Content-Length": "4"})
        self.sync(item)
        self.assertEqual((self.root / "Drive/file").read_bytes(), b"old")
        self.assertEqual(self.skipped(), {"Drive/file": "incomplete"})
        self.assertFalse(list((self.root / ".neo/tmp").iterdir()))

    def test_leftovers_of_a_killed_run_are_swept(self):
        self.sync()
        (self.root / ".neo/tmp/half").write_bytes(b"x" * 10)
        self.open()
        self.assertFalse(list((self.root / ".neo/tmp").iterdir()))

    def test_a_dead_network_stops_the_run_instead_of_skipping_everything(self):
        import requests

        items = [node(f"f{i}") for i in range(20)]
        for item in items:
            item.open = lambda **k: (_ for _ in ()).throw(requests.ConnectionError("reset"))
        with self.assertRaises(requests.ConnectionError):
            self.sync(*items)
        self.assertEqual(len(self.skipped()), 4)

    def test_history_keeps_only_what_changed(self):
        archive = self.open()
        many = {str(i): {"path": str(i)} for i in range(100)}
        archive.save_index(many, {})
        archive.save_index(many, {})
        archive.save_index({**many, "0": {"path": "moved"}}, {})
        history = list((self.root / ".neo/history").iterdir())
        self.assertEqual(len(history), 1)
        self.assertEqual(json.loads(history[0].read_text()), {"assets": {"0": {"path": "0"}}})

    def test_progress_is_checkpointed_by_time_too(self):
        archive = self.open()
        # later than the open by the clock of this machine, however long it has been up
        with patch("archive.time.monotonic", return_value=time.monotonic() + 10_000):
            drive.export(archive, drive_service(node("a")), [])
        self.assertIn("Drive/a", json.loads((self.root / ".neo/files.json").read_text()))
