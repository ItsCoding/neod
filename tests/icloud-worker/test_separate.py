"""A folder for Drive and a folder for Photos, each with its own `.neo` (the layout of an account that is not legacy)."""

import json
import os
from unittest.mock import patch

import drive
import worker
from archive import Archive, digest
from errors import Fail
from fakes import Case, Download, drive_service, library, node, photo
from immich import Immich
from test_worker import Account, settings


class Separate(Case):
    def setUp(self):
        super().setUp()
        self.drive = self.base / "drive"
        self.photos = self.base / "photos"
        self.drive.mkdir()
        self.photos.mkdir()

    def open(self, part, account="a", **options):
        root = self.drive if part == "drive" else self.photos
        archive = Archive(root, account, part=part, sleep=lambda s: None, **{"reserve": 0, **options})
        self.addCleanup(archive.close)
        return archive

    def sync_drive(self, *nodes, **options):
        archive = self.open("drive", **options)
        drive.export(archive, drive_service(*nodes), [])
        archive.checkpoint()
        archive.close()
        return archive

    def code(self, call):
        with self.assertRaises(Fail) as caught:
            call()
        return caught.exception.code


class Layout(Separate):
    def test_drive_files_lie_directly_in_the_folder_and_the_lists_keep_their_names(self):
        self.sync_drive(node("Docs", "folder", children=[node("a", content=b"one")]))
        self.assertEqual((self.drive / "Docs/a").read_bytes(), b"one")
        self.assertFalse((self.drive / "Drive").exists())
        files = json.loads((self.drive / ".neo/files.json").read_text())
        self.assertEqual(list(files), ["Drive/Docs/a"])

    def test_each_folder_has_its_own_neo_and_marker(self):
        self.open("drive").close()
        self.open("photos").close()
        for root in (self.drive, self.photos):
            self.assertEqual(json.loads((root / ".neo/account").read_text()), digest("a"))
            self.assertTrue((root / ".neo/tmp").is_dir())
            self.assertFalse((root / ".neo-account").exists())

    def test_the_marker_of_the_legacy_folder_is_still_read(self):
        (self.drive / ".neo-account").write_text(json.dumps(digest("a")))
        self.open("drive").close()
        self.assertFalse((self.drive / ".neo/account").exists())
        self.assertEqual(self.code(lambda: self.open("drive", "b")), "archive_account")

    def test_another_account_a_used_folder_and_a_vanished_one_are_refused(self):
        self.open("drive").close()
        self.assertEqual(self.code(lambda: self.open("drive", "b")), "archive_account")
        (self.photos / "mine.txt").write_text("mine")
        self.assertEqual(self.code(lambda: self.open("photos")), "archive_not_empty")
        (self.photos / "mine.txt").unlink()
        (self.photos / "Photos").mkdir()
        # the legacy folder names are not special here: a folder called Photos is the owner's
        self.assertEqual(self.code(lambda: self.open("photos")), "archive_not_empty")
        (self.photos / "Photos").rmdir()
        other = self.base / "gone"
        other.mkdir()
        self.assertEqual(
            self.code(lambda: Archive(other, "a", part="drive", initialised=True)), "archive_missing"
        )

    def test_a_folder_that_holds_only_an_empty_neo_is_empty(self):
        (self.photos / ".neo").mkdir()
        (self.photos / "lost+found").mkdir()
        self.open("photos")

    def test_the_photos_folder_holds_the_years_with_hidden_and_shared_albums_beside_them(self):
        archive = self.open("photos")
        self.assertEqual(archive.directory("Photos", "2026", "03"), self.photos / "2026/03")
        self.assertEqual(archive.directory("Hidden", "2026"), self.photos / "Hidden/2026")
        self.assertEqual(archive.directory("Shared Albums", "Trip"), self.photos / "Shared Albums/Trip")
        self.assertEqual(archive.directory("Photos", "Shared Library", "2026"), self.photos / "Shared Library/2026")
        self.assertEqual(archive.relative(self.photos / "2026/03/x.jpg"), "Photos/2026/03/x.jpg")
        self.assertEqual(archive.relative(self.photos / "Hidden/2026/x.jpg"), "Hidden/2026/x.jpg")
        self.assertEqual(archive.relative(self.photos / "Shared Library/2026/x.jpg"), "Photos/Shared Library/2026/x.jpg")

    def test_an_item_of_drive_never_takes_the_name_of_neods_own_folder(self):
        self.sync_drive(node(".neo", "folder", children=[node("x")]), node(".neo-account"))
        self.assertTrue((self.drive / "_.neo/x").exists())
        self.assertTrue((self.drive / "_.neo-account").exists())
        self.assertEqual(json.loads((self.drive / ".neo/account").read_text()), digest("a"))


class Changes(Separate):
    def put(self, archive, name, data, version):
        path = archive.directory("Photos", "2026") / name
        return archive.copy(path, [version], len(data), lambda: Download(data))

    def test_a_file_changed_here_and_in_icloud_keeps_the_version_from_here(self):
        archive = self.open("photos")
        self.assertTrue(self.put(archive, "a.jpg", b"from icloud", "v1"))
        archive.checkpoint()
        (self.photos / "2026/a.jpg").write_bytes(b"edited here")
        self.assertTrue(self.put(archive, "a.jpg", b"icloud, later", "v2"))
        self.assertEqual((self.photos / "2026/a.jpg").read_bytes(), b"icloud, later")
        kept = [p.read_bytes() for p in (self.photos / ".neo/versions").rglob("*") if p.is_file()]
        self.assertEqual(kept, [b"edited here"])

    def test_a_file_changed_only_in_icloud_keeps_nothing_where_it_was_not_changed_here(self):
        archive = self.open("photos")
        self.put(archive, "a.jpg", b"from icloud", "v1")
        self.assertTrue(self.put(archive, "a.jpg", b"icloud, later", "v2"))
        # the original was not touched here: the old version is the one iCloud had, and is not kept for a photo
        self.assertFalse(list((self.photos / ".neo/versions").rglob("*.jpg")))

    def edit(self, name, data):
        """An edit made here: the bytes, and a modified time that cannot be mistaken for the one neod left."""
        path = self.photos / "2026" / name
        before = path.stat().st_mtime_ns
        path.write_bytes(data)
        os.utime(path, ns=(before + 5_000_000_000, before + 5_000_000_000))

    def kept(self):
        return sorted(p.read_bytes() for p in (self.photos / ".neo/versions").rglob("*") if p.is_file())

    def test_a_file_changed_only_here_is_replaced_by_icloud_whatever_the_size_and_the_edit_is_kept(self):
        for number, edited in enumerate([b"edited here", b"a shorter edit", b"an edit that is much longer than the original was"]):
            archive = self.open("photos")
            name = f"{number}.jpg"
            self.put(archive, name, b"from icloud", "v1")
            archive.checkpoint()
            self.edit(name, edited)
            # iCloud's version did not change: the same version tag, so only this folder's file differs
            self.assertTrue(self.put(archive, name, b"from icloud", "v1"), edited)
            self.assertEqual((self.photos / "2026" / name).read_bytes(), b"from icloud")
            self.assertIn(edited, self.kept())
            archive.checkpoint()
            archive.close()
            # and once replaced, the next run leaves it alone
            again = self.open("photos")
            self.assertFalse(self.put(again, name, b"from icloud", "v1"))
            again.close()

    def test_a_file_that_was_not_touched_stays_untouched(self):
        archive = self.open("photos")
        self.put(archive, "a.jpg", b"from icloud", "v1")
        self.assertFalse(self.put(archive, "a.jpg", b"from icloud", "v1"))
        self.assertEqual(self.kept(), [])

    def test_the_edits_of_the_owner_are_never_cut_down_but_icloud_s_older_versions_are(self):
        archive = self.open("photos", keep_versions=2)
        path = archive.directory("Photos", "2026") / "a.jpg"

        def put(data, version):
            return archive.copy(path, [version], len(data), lambda: Download(data), versioned=True)

        put(b"from icloud", "v0")
        for number in range(1, 5):
            self.edit("a.jpg", f"my edit {number}".encode())
            # the owner edits, and iCloud has a new version too: the edit is kept, iCloud's version stands
            self.assertTrue(put(f"icloud {number}".encode(), f"v{number}"))
        for number in range(5, 9):
            self.assertTrue(put(f"icloud {number}".encode(), f"v{number}"))
        folder = self.photos / ".neo/versions"
        mine = sorted(p.read_bytes() for p in folder.rglob("*.mine"))
        self.assertEqual(mine, [f"my edit {n}".encode() for n in range(1, 5)])
        # what was iCloud's own is cut down to two (the last two it replaced)
        theirs = sorted(p.read_bytes() for p in folder.rglob("*") if p.is_file() and p.name.isdigit())
        self.assertEqual(theirs, [b"icloud 6", b"icloud 7"])

    def test_a_file_the_owner_put_there_is_never_overwritten_or_removed(self):
        self.sync_drive(node("a", content=b"one"))
        (self.drive / "mine.txt").write_text("mine")
        (self.drive / "b").write_text("the owner's own b")
        archive = self.sync_drive(node("a", content=b"one"), node("b", content=b"icloud's b"), node("c", content=b"c"))
        self.assertEqual((self.drive / "b").read_text(), "the owner's own b")
        self.assertEqual((self.drive / "mine.txt").read_text(), "mine")
        self.assertEqual((self.drive / "c").read_bytes(), b"c")
        self.assertEqual(self.skipped(), {"Drive/b": "user_file"})
        self.assertEqual(archive.totals["downloaded"], 1)
        listed = json.loads((self.drive / ".neo/skipped.json").read_text())
        self.assertEqual([s["path"] for s in listed], ["Drive/b"])
        self.assertFalse(list((self.drive / ".neo/versions").rglob("*")) if (self.drive / ".neo/versions").exists() else [])

    def test_the_same_bytes_already_there_are_taken_into_the_list(self):
        self.open("drive").close()
        (self.drive / "a").write_bytes(b"same")
        self.sync_drive(node("a", content=b"same"))
        self.assertEqual(self.skipped(), {})
        self.assertIn("Drive/a", json.loads((self.drive / ".neo/files.json").read_text()))

    def test_many_files_of_the_owner_are_not_a_sign_that_everything_fails(self):
        self.open("drive").close()
        for number in range(60):
            (self.drive / f"f{number}").write_text("mine")
        self.sync_drive(*[node(f"f{number}", content=b"icloud") for number in range(60)], node("last", content=b"x"))
        self.assertEqual(len(self.skipped()), 60)
        self.assertTrue((self.drive / "last").exists())

    def test_a_sidecar_the_owner_changed_or_wrote_is_left_alone(self):
        archive = self.open("photos")
        path = archive.directory("Photos", "2026") / "a.jpg.xmp"
        archive.put_sidecar(path, b"v1")
        archive.put_sidecar(path, b"v2")
        self.assertEqual(path.read_bytes(), b"v2")
        path.write_bytes(b"the owner's edit")
        archive.put_sidecar(path, b"v3")
        self.assertEqual(path.read_bytes(), b"the owner's edit")
        theirs = archive.directory("Photos", "2026") / "b.jpg.xmp"
        theirs.write_bytes(b"theirs")
        archive.put_sidecar(theirs, b"v1")
        self.assertEqual(theirs.read_bytes(), b"theirs")

    def test_the_legacy_folder_still_overwrites_a_sidecar(self):
        legacy = self.base / "legacy"
        legacy.mkdir()
        archive = Archive(legacy, "a", reserve=0)
        self.addCleanup(archive.close)
        path = archive.directory("Photos", "2026") / "a.jpg.xmp"
        archive.put_sidecar(path, b"v1")
        path.write_bytes(b"edit")
        archive.put_sidecar(path, b"v2")
        self.assertEqual(path.read_bytes(), b"v2")


class Whole(Separate):
    def run_worker(self, account, **over):
        job = self.base / "job"
        job.mkdir(exist_ok=True)
        cfg = settings(**over)
        del cfg["archive"]
        cfg["targets"] = {
            "drive": {"initialised": False, "requireShare": False, "ino": None, "dev": None, "reserveBytes": 0},
            "photos": {"initialised": False, "requireShare": False, "ino": None, "dev": None, "reserveBytes": 0},
            **over.get("targets", {}),
        }
        (job / "input.json").write_text(json.dumps(cfg))
        code = worker.main(job, self.base / "unused", lambda *args: account, self.drive, self.photos)
        self.assertFalse((job / "input.json").exists())
        return code

    def account(self):
        return Account(
            drive_service(node("Docs", "folder", children=[node("a")])),
            library([photo("1")]),
        )

    def test_a_run_writes_each_part_into_its_own_folder(self):
        self.assertEqual(self.run_worker(self.account()), 0)
        done = self.events("done")[0]
        self.assertEqual(done["totals"]["downloaded"], 2)
        self.assertEqual(done["totals"]["items"], 1)
        self.assertEqual(
            self.events("archive"),
            [
                {"event": "archive", "initialised": True, "part": "drive"},
                {"event": "archive", "initialised": True, "part": "photos"},
            ],
        )
        self.assertTrue((self.drive / "Docs/a").exists())
        pictures = [p for p in self.photos.rglob("*") if p.is_file() and ".neo" not in p.parts]
        self.assertEqual(len(pictures), 2)
        self.assertTrue(all("2026/03" in p.as_posix() for p in pictures))
        for root in (self.drive, self.photos):
            self.assertTrue((root / ".neo/files.json").exists())
        # the photos' index is in the folder of the photos, and Drive's list names only Drive
        self.assertTrue((self.photos / ".neo/library.json").exists())
        self.assertFalse((self.drive / ".neo/library.json").exists())
        self.assertTrue(all(k.startswith("Drive/") for k in json.loads((self.drive / ".neo/files.json").read_text())))
        self.assertTrue(all(k.startswith("Photos/") for k in json.loads((self.photos / ".neo/files.json").read_text())))
        self.assertEqual(done["summary"]["drive"]["files"], 1)
        self.assertEqual(done["summary"]["photos"]["items"], 1)

    def test_only_the_parts_that_are_chosen_have_a_folder_open(self):
        job = self.base / "job"
        job.mkdir()
        cfg = settings(content={"photos": False, "drive": True, "driveFolders": []})
        del cfg["archive"]
        cfg["targets"] = {"drive": {"initialised": False, "requireShare": False, "ino": None, "dev": None}}
        (job / "input.json").write_text(json.dumps(cfg))
        account = Account(drive_service(node("a")), None)
        self.assertEqual(worker.main(job, self.base / "unused", lambda *args: account, self.drive, self.photos), 0)
        self.assertFalse(list(self.photos.iterdir()))
        self.assertEqual([e["part"] for e in self.events("archive")], ["drive"])

    def test_a_folder_that_is_gone_stops_the_run_and_leaves_the_other_one_alone(self):
        code = self.run_worker(
            self.account(),
            targets={"photos": {"initialised": True, "requireShare": False, "ino": None, "dev": None}},
        )
        self.assertEqual(code, 1)
        self.assertEqual(self.events("error")[0]["code"], "archive_missing")
        self.assertEqual(self.events("stage"), [])
        # the lock of the folder of Drive was let go again
        self.open("drive", "someone@example.com").close()

    def test_the_second_run_does_not_download_again_and_a_file_of_the_owner_beside_stays(self):
        self.assertEqual(self.run_worker(self.account()), 0)
        (self.drive / "Docs/note-of-mine.txt").write_text("mine")
        self.out.truncate(0)
        self.out.seek(0)
        self.assertEqual(self.run_worker(self.account(), targets={
            "drive": {"initialised": True, "requireShare": False, "ino": None, "dev": None},
            "photos": {"initialised": True, "requireShare": False, "ino": None, "dev": None},
        }), 0)
        self.assertEqual(self.events("done")[0]["totals"]["downloaded"], 0)
        self.assertEqual((self.drive / "Docs/note-of-mine.txt").read_text(), "mine")

    def test_immich_leaves_out_what_the_owner_hid_and_what_neod_keeps(self):
        (self.photos / ".neo").mkdir()
        (self.photos / ".neo/library.json").write_text(json.dumps({"assets": {}, "albums": {}}))
        bodies = []

        def api(client, method, path, body=None):
            if path == "/users/me":
                return {"id": "me"}
            if path == "/libraries" and method == "POST":
                bodies.append(body)
                return {"id": "lib"}
            if path == "/libraries":
                return []
            if path == "/search/metadata":
                return {"assets": {"items": []}}
            if path == "/albums":
                return []

        job = self.base / "job"
        job.mkdir()
        exclude = ["**/Hidden/**", "**/Shared Albums/**", "**/.neo/**"]
        cfg = {"mode": "immich", "immich": {"url": "http://i:2283", "key": "k", "library": "", "path": "/p", "exclude": exclude}}
        (job / "input.json").write_text(json.dumps(cfg))
        with patch.object(Immich, "api", api), patch("immich.time.sleep"):
            with patch.object(Immich, "__init__", lambda self, url, key: setattr(self, "sleep", lambda s: None)):
                self.assertEqual(worker.main(job, self.photos, None), 0)
        self.assertEqual(bodies[0]["exclusionPatterns"], exclude)
        self.assertEqual(bodies[0]["importPaths"], ["/p"])
