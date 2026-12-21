"""Moving a folder: copy, check, journal, rename, set aside. Nothing is followed, nothing is overwritten, nothing is deleted."""

import hashlib
import json
import os
from unittest.mock import patch

import move
import worker
from errors import Fail
from fakes import Case
from immich import Immich

WHOLE = [{"src": "", "dst": ""}]


def put(path, data=b"x", mode=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    if mode is not None:
        path.chmod(mode)


class Moving(Case):
    def setUp(self):
        super().setUp()
        self.src = self.base / "from"
        self.dst = self.base / "to"
        self.job = self.base / "job"
        for folder in (self.src, self.dst, self.job):
            folder.mkdir()

    def run_move(self, pieces=WHOLE, **cfg):
        move.move({"mode": "move", "pieces": pieces, **cfg}, self.job, self.src, self.dst, clock=lambda: 0)

    def tree(self, root=None):
        root = root or self.dst
        return {
            p.relative_to(root).as_posix(): p.read_bytes()
            for p in sorted(root.rglob("*"))
            if p.is_file() and not p.name.startswith("journal")
        }

    def fails(self, code, call, *args, **kwargs):
        with self.assertRaises(Fail) as caught:
            call(*args, **kwargs)
        self.assertEqual(caught.exception.code, code)
        return caught.exception


class CopyAndCheck(Moving):
    def test_copies_every_file_and_keeps_the_times_and_permissions(self):
        put(self.src / "a.txt", b"alpha", 0o640)
        put(self.src / "deep/er/b.bin", b"b" * 3_000_000, 0o600)
        (self.src / "empty").mkdir()
        os.utime(self.src / "a.txt", ns=(1_700_000_000_000_000_000,) * 2)
        self.run_move()
        self.assertEqual(self.tree(), {"a.txt": b"alpha", "deep/er/b.bin": b"b" * 3_000_000})
        self.assertTrue((self.dst / "empty").is_dir())
        self.assertEqual((self.dst / "a.txt").stat().st_mtime_ns, 1_700_000_000_000_000_000)
        self.assertEqual((self.dst / "a.txt").stat().st_mode & 0o777, 0o640)
        self.assertEqual((self.dst / "deep/er/b.bin").stat().st_mode & 0o777, 0o600)
        # nothing is deleted: the source is as it was
        self.assertEqual(self.tree(self.src)["a.txt"], b"alpha")
        done = self.events("done")[0]
        self.assertEqual((done["files"], done["bytes"]), (2, 3_000_005))
        self.assertEqual(self.events("survey")[0]["files"], 2)

    def test_the_journal_names_each_file_with_its_checksum(self):
        put(self.src / "a.txt", b"alpha")
        self.run_move()
        lines = [json.loads(line) for line in (self.job / "journal.jsonl").read_text().splitlines()]
        self.assertEqual(lines[0]["p"], "a.txt")
        self.assertEqual(lines[0]["h"], hashlib.sha256(b"alpha").hexdigest())

    def test_a_target_that_is_not_empty_is_refused_before_anything_is_copied(self):
        put(self.src / "a.txt")
        put(self.dst / "mine.txt", b"mine")
        self.fails("target_not_empty", self.run_move)
        self.assertEqual(self.tree(), {"mine.txt": b"mine"})

    def test_entries_of_the_disk_do_not_count_as_content(self):
        put(self.src / "a.txt")
        (self.dst / "lost+found").mkdir()
        self.run_move()
        self.assertEqual(self.tree(), {"a.txt": b"x"})

    def test_a_link_in_the_source_stops_the_move_before_the_first_file(self):
        put(self.src / "a.txt")
        outside = self.base / "secret.txt"
        outside.write_text("secret")
        (self.src / "link").symlink_to(outside)
        error = self.fails("source_links", self.run_move)
        self.assertNotIn("secret", str(error))
        self.assertEqual(self.tree(), {})

    def test_a_link_to_a_folder_is_not_followed_either(self):
        put(self.src / "a.txt")
        (self.src / "folder-link").symlink_to(self.base)
        self.fails("source_links", self.run_move)
        self.assertEqual(self.tree(), {})

    def test_a_file_that_changes_while_it_is_copied_stops_the_move(self):
        put(self.src / "a.txt", b"alpha")
        real = move._copy_file

        def copy(source, size, mode, mtime_ns, final):
            source.write_bytes(b"changed!!")
            return real(source, size, mode, mtime_ns, final)

        with patch.object(move, "_copy_file", copy):
            self.fails("source_changed", self.run_move)

    def test_a_file_that_does_not_read_back_the_same_is_never_put_in_place(self):
        put(self.src / "a.txt", b"alpha")
        with patch.object(move, "_sha", lambda path: "0" * 64):
            self.fails("verify_failed", self.run_move)
        self.assertFalse((self.dst / "a.txt").exists())
        self.assertFalse((self.dst / ("a.txt" + move.PART)).exists())

    def test_a_refused_target_leaves_no_journal_behind(self):
        put(self.src / "a.txt")
        put(self.dst / "mine.txt", b"mine")
        self.fails("target_not_empty", self.run_move)
        self.assertFalse((self.job / "journal.jsonl").exists())
        # so the next run refuses again instead of copying into a folder that holds something
        self.fails("target_not_empty", self.run_move)
        self.assertEqual(self.tree(), {"mine.txt": b"mine"})

    def test_a_source_that_cannot_be_read_by_the_owner_of_the_target_is_named_as_such(self):
        put(self.src / "a.txt")
        with patch.object(move.os, "scandir", side_effect=PermissionError(13, "denied")):
            self.fails("source_unreadable", self.run_move)
        real = os.open

        def deny(path, flags, *args):
            if str(path).startswith(str(self.src)):
                raise PermissionError(13, "denied")
            return real(path, flags, *args)

        with patch.object(move.os, "open", deny):
            self.fails("source_unreadable", self.run_move)
        self.assertEqual(self.tree(), {})

    def test_the_target_must_be_a_folder_that_is_there(self):
        put(self.src / "a.txt")
        self.dst.rmdir()
        self.fails("storage_unavailable", self.run_move)

    def test_a_missing_source_is_refused(self):
        self.src.rmdir()
        self.fails("source_missing", self.run_move)


class SourceChanges(Moving):
    """The source is looked at again after the copy: what is new is copied, anything else that differs stops the move."""

    def during_copy(self, act):
        real = move._copy_file
        calls = []

        def copy(*args):
            calls.append(args[0].name)
            act(len(calls))
            return real(*args)

        return patch.object(move, "_copy_file", copy), calls

    def test_a_file_added_during_the_copy_is_copied_and_checked_too(self):
        put(self.src / "a.txt", b"alpha")
        patcher, calls = self.during_copy(lambda n: put(self.src / "new/late.txt", b"late") if n == 1 else None)
        with patcher:
            self.run_move()
        self.assertEqual(self.tree(), {"a.txt": b"alpha", "new/late.txt": b"late"})
        self.assertIn("late.txt", calls)
        self.assertTrue((self.dst / "new").is_dir())

    def test_a_folder_added_during_the_copy_is_made_in_the_target(self):
        put(self.src / "a.txt", b"alpha")
        patcher, _ = self.during_copy(lambda n: (self.src / "fresh").mkdir() if n == 1 else None)
        with patcher:
            self.run_move()
        self.assertTrue((self.dst / "fresh").is_dir())

    def test_a_source_that_keeps_growing_stops_the_move_without_calling_it_done(self):
        put(self.src / "a.txt", b"alpha")
        patcher, _ = self.during_copy(lambda n: put(self.src / f"more{n}.txt", b"m"))
        with patcher:
            self.fails("source_changed", self.run_move)
        self.assertEqual(self.events("done"), [])

    def test_a_file_that_is_removed_from_the_source_during_the_copy_stops_the_move(self):
        put(self.src / "a.txt", b"alpha")
        put(self.src / "b.txt", b"beta")
        patcher, _ = self.during_copy(lambda n: (self.src / "b.txt").unlink(missing_ok=True) if n == 1 else None)
        with patcher:
            self.fails("source_changed", self.run_move)

    def test_a_file_that_was_copied_and_changes_before_the_end_stops_the_move(self):
        put(self.src / "a.txt", b"alpha")
        real = move._walk_target

        def walk(to):
            found = real(to)
            put(self.src / "a.txt", b"changed after the copy")
            return found

        with patch.object(move, "_walk_target", walk):
            self.fails("source_changed", self.run_move)
        self.assertEqual(self.events("done"), [])


class Resuming(Moving):
    def stop_after(self, count):
        real = move._copy_file
        seen = []

        def copy(*args):
            if len(seen) == count:
                raise KeyboardInterrupt()
            seen.append(args[0])
            return real(*args)

        return patch.object(move, "_copy_file", copy), seen

    def test_a_stopped_move_goes_on_where_it_was_and_copies_no_file_twice(self):
        for n in range(6):
            put(self.src / f"f{n}.txt", f"data {n}".encode())
        patcher, seen = self.stop_after(3)
        with patcher, self.assertRaises(KeyboardInterrupt):
            self.run_move()
        self.assertEqual(len(seen), 3)
        copied = []
        real = move._copy_file

        def count(*args):
            copied.append(args[0].name)
            return real(*args)

        with patch.object(move, "_copy_file", count):
            self.run_move()
        # only what was not done before: three files, none of them one of the first three
        self.assertEqual(len(copied), 3)
        self.assertFalse(set(copied) & {p.name for p in seen})
        self.assertEqual(self.tree(), {f"f{n}.txt": f"data {n}".encode() for n in range(6)})

    def test_a_half_written_part_file_is_replaced_not_trusted(self):
        put(self.src / "a.txt", b"alpha")
        (self.job / "journal.jsonl").write_text("")
        put(self.dst / ("a.txt" + move.PART), b"al")
        self.run_move()
        self.assertEqual(self.tree(), {"a.txt": b"alpha"})

    def test_a_journal_line_cut_by_a_kill_is_ignored(self):
        put(self.src / "a.txt", b"alpha")
        (self.job / "journal.jsonl").write_text('{"p": "a.t')
        self.run_move()
        self.assertEqual(self.tree(), {"a.txt": b"alpha"})

    def test_a_file_that_is_in_the_target_but_not_in_the_journal_is_never_overwritten(self):
        put(self.src / "a.txt", b"alpha")
        (self.job / "journal.jsonl").write_text("")
        put(self.dst / "a.txt", b"somebody else's")
        self.fails("target_not_empty", self.run_move)
        self.assertEqual((self.dst / "a.txt").read_bytes(), b"somebody else's")

    def test_a_done_file_that_is_gone_from_the_target_is_copied_again(self):
        put(self.src / "a.txt", b"alpha")
        self.run_move()
        (self.dst / "a.txt").unlink()
        self.run_move()
        self.assertEqual(self.tree(), {"a.txt": b"alpha"})

    def test_a_file_in_the_target_that_is_not_in_the_source_fails_the_check(self):
        put(self.src / "a.txt", b"alpha")
        self.run_move()
        put(self.dst / "stray.txt", b"stray")
        self.fails("verify_failed", self.run_move)


class Pieces(Moving):
    """A legacy archive is cut in two: Drive's files and Photos', each with the lists and versions that belong to it."""

    def legacy(self):
        put(self.src / ".neo-account", b'"abc"')
        put(self.src / "Drive/Docs/a.txt", b"doc")
        put(self.src / "Photos/2026/p.jpg", b"pic")
        put(self.src / "Hidden/h.jpg", b"hid")
        put(self.src / "Shared Albums/s.jpg", b"shr")
        put(self.src / ".neo/versions/Drive/Docs/a.txt/1", b"old doc")
        put(self.src / ".neo/versions/Photos/2026/p.jpg/1", b"old pic")
        put(self.src / ".neo/tmp/leftover", b"junk")
        put(self.src / ".neo/library.json", b'{"assets": {}, "albums": {}}')
        put(
            self.src / ".neo/files.json",
            json.dumps({"Drive/Docs/a.txt": {"v": 1}, "Photos/2026/p.jpg": {"v": 2}, "Hidden/h.jpg": {"v": 3}}).encode(),
        )
        put(
            self.src / ".neo/skipped.json",
            json.dumps([{"path": "Drive/x", "reason": "r"}, {"path": "Photos/y", "reason": "r"}]).encode(),
        )

    DRIVE = [
        {"src": "Drive", "dst": ""},
        {"src": ".neo/versions/Drive", "dst": ".neo/versions/Drive", "optional": True},
    ]
    PHOTOS = [
        {"src": "Photos", "dst": ""},
        {"src": "Hidden", "dst": "Hidden", "optional": True},
        {"src": "Shared Albums", "dst": "Shared Albums", "optional": True},
        {"src": ".neo/versions", "dst": ".neo/versions", "exclude": ["Drive"], "optional": True},
        {"src": ".neo", "dst": ".neo", "exclude": ["tmp", "versions", "files.json", "skipped.json"]},
    ]

    def transforms(self, keep):
        return [
            {"kind": "marker", "from": ".neo-account", "to": ".neo/account"},
            {"kind": "split-keys", "from": ".neo/files.json", "to": ".neo/files.json", "keep": keep},
            {"kind": "split-paths", "from": ".neo/skipped.json", "to": ".neo/skipped.json", "keep": keep},
        ]

    def test_drive_and_photos_each_get_their_own_files_versions_and_lists(self):
        self.legacy()
        self.run_move(self.DRIVE, transforms=self.transforms("drive"))
        self.assertEqual(
            set(self.tree()),
            {"Docs/a.txt", ".neo/versions/Drive/Docs/a.txt/1", ".neo/account", ".neo/files.json", ".neo/skipped.json"},
        )
        self.assertEqual(json.loads((self.dst / ".neo/files.json").read_text()), {"Drive/Docs/a.txt": {"v": 1}})
        self.assertEqual(json.loads((self.dst / ".neo/skipped.json").read_text()), [{"path": "Drive/x", "reason": "r"}])
        self.assertEqual((self.dst / ".neo/account").read_bytes(), b'"abc"')

    def test_the_photos_folder_holds_what_photos_held_with_hidden_and_shared_albums_beside(self):
        self.legacy()
        photos = self.base / "photos"
        photos.mkdir()
        move.move(
            {"mode": "move", "pieces": self.PHOTOS, "transforms": self.transforms("photos")},
            self.job,
            self.src,
            photos,
            clock=lambda: 0,
        )
        found = {p.relative_to(photos).as_posix() for p in photos.rglob("*") if p.is_file()}
        self.assertEqual(
            found,
            {
                "2026/p.jpg",
                "Hidden/h.jpg",
                "Shared Albums/s.jpg",
                ".neo/versions/Photos/2026/p.jpg/1",
                ".neo/library.json",
                ".neo/account",
                ".neo/files.json",
                ".neo/skipped.json",
            },
        )
        # the lists of the part: Photos and Hidden stay, Drive goes
        self.assertEqual(set(json.loads((photos / ".neo/files.json").read_text())), {"Photos/2026/p.jpg", "Hidden/h.jpg"})
        self.assertEqual(json.loads((photos / ".neo/skipped.json").read_text()), [{"path": "Photos/y", "reason": "r"}])
        # the working folder of a run is not carried over, and the source is whole
        self.assertFalse((photos / ".neo/tmp").exists())
        self.assertTrue((self.src / ".neo/tmp/leftover").exists())

    def test_a_piece_that_is_optional_may_be_missing_one_that_is_not_may_not(self):
        put(self.src / "Drive/a.txt", b"a")
        self.run_move([{"src": "Drive", "dst": ""}, {"src": "Hidden", "dst": "Hidden", "optional": True}])
        self.fails("source_missing", self.run_move, [{"src": "Photos", "dst": ""}])

    def test_unsafe_paths_in_a_piece_are_refused(self):
        put(self.src / "a.txt")
        self.fails("filesystem", self.run_move, [{"src": "../x", "dst": ""}])
        self.fails("filesystem", self.run_move, [{"src": "", "dst": "/abs"}])


class Rename(Moving):
    def test_a_folder_is_renamed_on_one_file_system(self):
        put(self.base / "space/a/b/file.txt", b"data")
        move.rename({"from": "a/b", "to": "c/d"}, self.base / "space")
        self.assertEqual((self.base / "space/c/d/file.txt").read_bytes(), b"data")
        self.assertFalse((self.base / "space/a/b").exists())

    def test_an_empty_folder_as_the_target_is_fine_a_full_one_is_not(self):
        put(self.base / "space/a/file.txt", b"data")
        (self.base / "space/empty").mkdir()
        move.rename({"from": "a", "to": "empty"}, self.base / "space")
        self.assertTrue((self.base / "space/empty/file.txt").exists())
        put(self.base / "space/b/f.txt")
        put(self.base / "space/full/f.txt")
        self.fails("target_not_empty", move.rename, {"from": "b", "to": "full"}, self.base / "space")

    def test_a_missing_source_is_refused(self):
        (self.base / "space").mkdir()
        self.fails("source_missing", move.rename, {"from": "a", "to": "b"}, self.base / "space")

    def test_a_cross_device_rename_is_named_as_such(self):
        put(self.base / "space/a/f.txt")
        error = OSError(18, "cross")
        with patch.object(move.os, "rename", side_effect=error):
            self.fails("cross_device", move.rename, {"from": "a", "to": "b"}, self.base / "space")


class Aside(Moving):
    def test_the_old_folder_is_renamed_beside_itself_and_never_over_another(self):
        put(self.base / "parent/iCloud/f.txt", b"data")
        move.aside({"name": "iCloud", "new": "_old-20261221-iCloud"}, self.base / "parent")
        self.assertTrue((self.base / "parent/_old-20261221-iCloud/f.txt").exists())
        self.assertEqual(self.events("aside")[0]["name"], "_old-20261221-iCloud")
        put(self.base / "parent/iCloud/g.txt", b"again")
        move.aside({"name": "iCloud", "new": "_old-20261221-iCloud"}, self.base / "parent")
        self.assertTrue((self.base / "parent/_old-20261221-iCloud/f.txt").exists())
        self.assertTrue((self.base / "parent/_old-20261221-iCloud-2/g.txt").exists())

    def test_an_exact_name_is_never_numbered(self):
        put(self.base / "parent/_old-20261221-iCloud/f.txt", b"old")
        put(self.base / "parent/iCloud/other.txt", b"other")
        error = self.fails("name_taken", move.aside, {"name": "_old-20261221-iCloud", "new": "iCloud", "exact": True}, self.base / "parent")
        self.assertNotIn("other", str(error))
        # a folder with something in it is not replaced and nothing moves
        self.assertTrue((self.base / "parent/_old-20261221-iCloud/f.txt").exists())
        self.assertTrue((self.base / "parent/iCloud/other.txt").exists())
        self.assertEqual(self.events("aside"), [])
        self.assertFalse((self.base / "parent/iCloud-2").exists())

    def test_an_exact_name_taken_by_an_empty_folder_is_given_back(self):
        put(self.base / "parent/_old-20261221-iCloud/f.txt", b"old")
        (self.base / "parent/iCloud").mkdir()
        move.aside({"name": "_old-20261221-iCloud", "new": "iCloud", "exact": True}, self.base / "parent")
        self.assertEqual((self.base / "parent/iCloud/f.txt").read_bytes(), b"old")
        self.assertEqual(self.events("aside")[0]["name"], "iCloud")

    def test_an_exact_name_taken_by_a_file_or_a_link_is_not_touched(self):
        put(self.base / "parent/_old-x/f.txt")
        put(self.base / "parent/iCloud", b"a file")
        self.fails("name_taken", move.aside, {"name": "_old-x", "new": "iCloud", "exact": True}, self.base / "parent")
        (self.base / "parent/iCloud").unlink()
        (self.base / "parent/iCloud").symlink_to(self.base)
        self.fails("name_taken", move.aside, {"name": "_old-x", "new": "iCloud", "exact": True}, self.base / "parent")
        self.assertTrue((self.base / "parent/iCloud").is_symlink())

    def test_names_with_a_slash_or_dots_are_refused(self):
        (self.base / "parent").mkdir()
        for name, new in (("..", "x"), ("a/b", "x"), ("a", "../x"), ("", "x")):
            self.fails("filesystem", move.aside, {"name": name, "new": new}, self.base / "parent")

    def test_a_link_is_not_renamed(self):
        (self.base / "parent").mkdir()
        (self.base / "parent/l").symlink_to(self.base)
        self.fails("source_missing", move.aside, {"name": "l", "new": "_old-x"}, self.base / "parent")


class Dispatch(Moving):
    def test_the_worker_runs_a_move_from_its_input_file(self):
        put(self.src / "a.txt", b"alpha")
        (self.job / "input.json").write_text(json.dumps({"mode": "move", "pieces": WHOLE}))
        real = move.move
        with patch.object(move, "move", lambda cfg, job: real(cfg, job, self.src, self.dst, clock=lambda: 0)):
            code = worker.main(job=self.job)
        self.assertEqual(code, 0)
        self.assertEqual(self.tree(), {"a.txt": b"alpha"})
        self.assertFalse((self.job / "input.json").exists())

    def test_a_failure_is_one_error_event_with_the_code(self):
        (self.job / "input.json").write_text(json.dumps({"mode": "aside", "name": "..", "new": "x"}))
        self.assertEqual(worker.main(job=self.job), 1)
        self.assertEqual(self.events("error")[0]["code"], "filesystem")


class Retarget(Moving):
    class Client(Immich):
        def __init__(self, libraries):
            super().__init__("http://immich:2283", "key")
            self.libraries, self.calls = libraries, []

        def api(self, method, path, body=None):
            self.calls.append((method, path, body))
            if path == "/users/me":
                return {"id": "me"}
            if method == "GET" and path == "/libraries":
                return self.libraries
            if method == "GET" and path.startswith("/libraries/"):
                return next(item for item in self.libraries if item["id"] == path.rsplit("/", 1)[1])
            return {}

    def library(self, paths, owner="me", id="lib1"):
        return {"id": id, "importPaths": paths, "ownerId": owner}

    def puts(self, client):
        return [call for call in client.calls if call[0] == "PUT"]

    def test_the_library_that_imports_the_old_path_imports_the_new_one(self):
        client = self.Client([self.library(["/external/icloud/Photos"])])
        client.retarget(None, "/external/icloud/Photos", "/external/icloud")
        self.assertEqual(self.puts(client), [("PUT", "/libraries/lib1", {"importPaths": ["/external/icloud"]})])

    def test_a_library_chosen_by_id_is_changed_and_its_other_paths_stay(self):
        client = self.Client([self.library(["/other", "/old/"])])
        client.retarget("lib1", "/old", "/new")
        self.assertEqual(self.puts(client)[0][2], {"importPaths": ["/other", "/new"]})

    def test_a_library_that_already_imports_the_new_path_is_left_alone(self):
        client = self.Client([self.library(["/new"])])
        client.retarget(None, "/old", "/new")
        self.assertEqual(self.puts(client), [])

    def test_two_libraries_or_another_users_are_refused(self):
        for libraries in (
            [self.library(["/old"], id="a"), self.library(["/old"], id="b")],
            [self.library(["/old"], owner="other")],
        ):
            client = self.Client(libraries)
            self.fails("immich_path", client.retarget, None, "/old", "/new")
            self.assertEqual(self.puts(client), [])

    def test_a_library_that_imports_neither_is_refused(self):
        client = self.Client([self.library(["/else"])])
        self.fails("immich_path", client.retarget, "lib1", "/old", "/new")
