"""What the archive holds after a run: counted from the list of copied files and the library index, one pass, small output."""

import json
from unittest.mock import patch

import photos
import summary
from archive import Archive, digest
from fakes import Album, Case, Hidden, drive_service, library, node, photo, resource
from test_worker import Account, Runner

EVERYTHING = {
    "photos": True,
    "sharedLibrary": True,
    "hidden": True,
    "sharedAlbums": True,
    "edited": True,
    "drive": True,
}


def stem(ident):
    return digest(ident)


class Counting(Case):
    """`summary.build` over a list of copied files that is written out by hand."""

    def build(self, files, index=None, content=EVERYTHING, fresh=None):
        return summary.build(files, index or {"assets": {}, "albums": {}}, content, fresh or {})

    def test_photos_are_counted_by_picture_not_by_file(self):
        a, b = stem("a"), stem("b")
        files = {
            f"Photos/2026/03/{a}.HEIC": {"size": 100},
            f"Photos/2026/03/{a}.MOV": {"size": 50},
            f"Photos/2026/03/{a}-edited.JPG": {"size": 30},
            f"Photos/2026/04/{b}.JPG": {"size": 10},
        }
        out = self.build(files, content={"photos": True})
        self.assertEqual(out["photos"], {"items": 2, "fresh": 0, "bytes": 190})
        self.assertNotIn("drive", out)
        self.assertNotIn("hidden", out)

    def test_the_shared_library_hidden_photos_and_shared_albums_are_apart(self):
        files = {
            f"Photos/2026/03/{stem('p')}.JPG": {"size": 1},
            f"Photos/Shared Library/2026/03/{stem('s')}.JPG": {"size": 2},
            f"Photos/Shared Library/2026/04/{stem('t')}.JPG": {"size": 3},
            f"Hidden/2026/03/{stem('h')}.JPG": {"size": 4},
            f"Shared Albums/Party/{stem('x')}.JPG": {"size": 5},
            f"Shared Albums/Party/{stem('y')}.JPG": {"size": 6},
            f"Shared Albums/Trip/{stem('z')}.JPG": {"size": 7},
        }
        out = self.build(files)
        self.assertEqual(out["photos"]["items"], 1)
        self.assertEqual(out["sharedLibrary"], {"items": 2, "fresh": 0, "bytes": 5})
        self.assertEqual(out["hidden"], {"items": 1, "fresh": 0, "bytes": 4})
        self.assertEqual(out["sharedAlbums"], {"albums": 2, "items": 3, "fresh": 0, "bytes": 18})

    def test_a_part_that_was_not_chosen_is_left_out_even_if_the_archive_holds_it(self):
        files = {f"Hidden/2026/03/{stem('h')}.JPG": {"size": 4}, f"Drive/a": {"size": 1}}
        out = self.build(files, content={"photos": True})
        self.assertEqual(sorted(out), ["albums", "favorites", "photos"])

    def test_what_this_run_saved_is_what_the_archive_was_told(self):
        files = {f"Photos/2026/03/{stem('a')}.JPG": {"size": 10}, "Drive/a.txt": {"size": 5}}
        fresh = {"photos": {"items": 1, "files": 1, "bytes": 10}, "drive": {"items": 0, "files": 1, "bytes": 5}}
        out = self.build(files, fresh=fresh)
        self.assertEqual(out["photos"]["fresh"], 1)
        self.assertEqual(out["drive"]["fresh"], 1)

    def test_drive_has_folders_files_size_and_the_biggest_top_folders(self):
        files = {"Drive/top.txt": {"size": 1}}
        for n in range(25):
            files[f"Drive/Folder {n:02}/sub/file.bin"] = {"size": 100 + n}
            files[f"Drive/Folder {n:02}/other.bin"] = {"size": 1}
        out = self.build(files)["drive"]
        self.assertEqual(out["files"], 51)
        self.assertEqual(out["topCount"], 26)
        self.assertEqual(len(out["top"]), 20)
        # biggest first; the folder with the most bytes leads
        self.assertEqual(out["top"][0], {"name": "Folder 24", "files": 2, "bytes": 125})
        self.assertEqual(out["bytes"], 1 + sum(101 + n for n in range(25)))
        # 25 top folders, 25 `sub` folders
        self.assertEqual(out["folders"], 50)

    def test_files_at_the_top_of_drive_have_an_empty_name(self):
        out = self.build({"Drive/a.txt": {"size": 3}, "Drive/b.txt": {"size": 4}})["drive"]
        self.assertEqual(out["top"], [{"name": "", "files": 2, "bytes": 7}])
        self.assertEqual(out["folders"], 0)

    def test_albums_favorites_and_names_that_are_cleaned_and_cut(self):
        index = {
            "assets": {"1": {"favorite": True}, "2": {"favorite": False}, "3": {"favorite": True}, "4": {}},
            "albums": {str(n): {"name": f"Album {n:02}", "members": []} for n in range(30)},
        }
        index["albums"]["x"] = {"name": "Bad\x00\x1b[31m name‮" + "é" * 200, "members": []}
        out = self.build({}, index, content={"photos": True})
        self.assertEqual(out["favorites"], 2)
        self.assertEqual(out["albums"]["count"], 31)
        self.assertEqual(len(out["albums"]["names"]), 20)
        for name in out["albums"]["names"]:
            self.assertLessEqual(len(name), 100)
            self.assertTrue(all(ord(c) >= 32 and c not in "‮" for c in name))
        self.assertEqual(out["albums"]["names"][0], "Album 00")

    def test_an_odd_file_name_does_not_stop_the_count(self):
        files = {"Photos/2026/03/not-a-digest.jpg": {"size": 3}, "Photos": {"size": 1}, "Drive": {"size": 1}}
        out = self.build(files)
        self.assertEqual(out["photos"]["items"], 1)

    def test_it_is_json(self):
        json.dumps(self.build({f"Drive/{n}/a": {"size": n} for n in range(50)}))


class Whole(Case):
    """A run through the library and Drive code: the summary is what the files on disk say."""

    def export(self, service, drive=None, content=EVERYTHING):
        archive = Archive(self.root, "a", sleep=lambda s: None, reserve=0)
        try:
            photos.export(archive, service, content, "UTC")
            if drive is not None:
                import drive as drive_module

                drive_module.export(archive, drive, [])
            archive.checkpoint()
            return summary.build(archive.files, archive.index(), content, archive.fresh)
        finally:
            archive.close()

    def test_a_first_run_counts_everything_as_new_and_a_second_run_nothing(self):
        mine = photo("mine", fields={"isFavorite": 1}, live=True, original=resource("orig-mine"), original_video=resource("m", "IMG.MOV"))
        service = library(
            [mine, photo("two")],
            albums=[Hidden([photo("secret")]), Album("al", "Trip", [mine])],
            shared=[[photo("family")]],
            streams=[Album("s1", "Party", [photo("party")])],
        )
        drive = drive_service(node("Docs", "folder", children=[node("a", content=b"abc"), node("b", content=b"de")]))
        first = self.export(service, drive)
        self.assertEqual(first["photos"]["items"], 2)
        self.assertEqual(first["photos"]["fresh"], 2)
        self.assertEqual(first["hidden"]["items"], 1)
        self.assertEqual(first["sharedLibrary"]["items"], 1)
        self.assertEqual(first["sharedAlbums"]["albums"], 1)
        self.assertEqual(first["sharedAlbums"]["items"], 1)
        self.assertEqual(first["albums"], {"count": 1, "names": ["Trip"]})
        self.assertEqual(first["favorites"], 1)
        self.assertEqual(first["drive"]["files"], 2)
        self.assertEqual(first["drive"]["fresh"], 2)
        self.assertEqual(first["drive"]["bytes"], 5)
        self.assertEqual(first["drive"]["top"], [{"name": "Docs", "files": 2, "bytes": 5}])
        second = self.export(service, drive)
        self.assertEqual(second["photos"], {**first["photos"], "fresh": 0})
        self.assertEqual(second["drive"]["fresh"], 0)
        self.assertEqual(second["drive"]["files"], 2)


class InTheRun(Runner):
    def test_the_done_event_carries_it_and_a_failure_to_make_it_costs_only_the_summary(self):
        account = Account(drive_service(node("Docs", "folder", children=[node("a")])), library([photo("1")]))
        self.assertEqual(self.run_worker(account), 0)
        done = self.events("done")[0]
        self.assertEqual(done["summary"]["photos"]["items"], 1)
        self.assertEqual(done["summary"]["drive"]["files"], 1)

    def test_a_summary_that_cannot_be_made_does_not_fail_the_run(self):
        account = Account(drive_service(node("a")), library([photo("1")]))
        with patch("summary.build", side_effect=RuntimeError("boom at /archive/secret-name")):
            self.assertEqual(self.run_worker(account), 0)
        done = self.events("done")[0]
        self.assertNotIn("summary", done)
        self.assertEqual(done["totals"]["downloaded"], 2)
        message = " ".join(e["message"] for e in self.events("log"))
        self.assertIn("summary of the archive could not be made", message)
        self.assertNotIn("secret-name", message)
