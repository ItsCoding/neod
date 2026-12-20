import json
from datetime import datetime, timezone

import photos
from archive import Archive
from fakes import Album, Case, Hidden, library, photo, resource

EVERYTHING = {"photos": True, "sharedLibrary": True, "hidden": True, "sharedAlbums": True, "edited": True}


class Photos(Case):
    def run_export(self, service, content=EVERYTHING, zone="Europe/Berlin"):
        archive = Archive(self.root, "a", sleep=lambda s: None, reserve=0)
        try:
            notes = photos.export(archive, service, content, zone)
            archive.checkpoint()
        finally:
            archive.close()
        return notes

    def index(self):
        return json.loads((self.root / ".neo/library.json").read_text())

    def files(self, folder):
        return sorted(p.read_bytes().decode() for p in (self.root / folder).rglob("*") if p.suffix != ".xmp" and p.is_file())

    def test_originals_live_video_raw_and_edited_versions(self):
        item = photo(
            "1",
            live=True,
            fields={
                "isFavorite": 1,
                "resJPEGFullRes": {"downloadURL": "edit", "size": 4},
                "resJPEGFullFileType": "public.jpeg",
            },
            original=resource("orig"),
            original_video=resource("motion", "IMG.MOV"),
            alternative=resource("raw", "IMG.DNG"),
        )
        self.run_export(library([item]))
        self.assertEqual(self.files("Photos"), ["edit", "motion", "orig", "raw"])
        entry = self.index()["assets"]["1"]
        self.assertTrue(entry["favorite"])
        self.assertTrue(entry["edited"].endswith("-edited.JPG"), entry["edited"])
        self.assertTrue(entry["path"].startswith("Photos/2026/03/"))

    def test_edited_versions_are_left_out_when_not_chosen(self):
        item = photo("1", fields={"resJPEGFullRes": {"downloadURL": "edit", "size": 4}})
        self.run_export(library([item]), {"photos": True, "edited": False})
        self.assertEqual(self.files("Photos"), ["orig-1"])

    def test_one_broken_item_is_listed_and_the_others_are_kept(self):
        broken = photo("broken", nothing=resource("x"))
        no_video = photo("still", live=True)
        self.run_export(library([broken, no_video, photo("after")]))
        self.assertEqual(self.files("Photos"), ["orig-after", "orig-still"])
        self.assertEqual(sorted(self.skipped().values()), ["missing_file", "missing_file"])
        self.assertEqual(set(self.index()["assets"]), {"still", "after"})

    def test_the_year_is_the_one_where_the_picture_was_taken(self):
        eve = datetime(2025, 12, 31, 23, 30, tzinfo=timezone.utc)
        self.run_export(library([photo("zone", eve), photo("offset", eve, fields={"timeZoneOffset": -3600})]))
        paths = {k: v["path"] for k, v in self.index()["assets"].items()}
        self.assertTrue(paths["zone"].startswith("Photos/2026/01/"), paths)
        self.assertTrue(paths["offset"].startswith("Photos/2025/12/"), paths)

    def test_shared_library_hidden_and_shared_albums(self):
        service = library(
            [photo("mine")],
            albums=[Hidden([photo("secret")]), Album("al", "Trip", [photo("mine")])],
            shared=[[photo("family")]],
            streams=[Album("s1", "Party: 2026", [photo("party")])],
        )
        self.assertEqual(self.run_export(service), [])
        self.assertEqual(self.files("Photos/Shared Library"), ["orig-family"])
        self.assertEqual(self.files("Hidden"), ["orig-secret"])
        self.assertEqual(self.files("Shared Albums/Party_ 2026"), ["orig-party"])
        self.assertEqual(self.index()["albums"], {"al": {"name": "Trip", "members": ["mine"]}})

    def test_unchosen_parts_are_not_touched(self):
        service = library(
            [photo("mine")], albums=[Hidden([photo("secret")])], shared=[[photo("family")]], streams=[]
        )
        self.run_export(service, {"photos": True})
        self.assertEqual(self.files("Photos"), ["orig-mine"])
        self.assertFalse((self.root / "Hidden").exists())

    def test_parts_the_account_does_not_have_are_noted(self):
        self.assertEqual(self.run_export(library()), ["no_shared_library", "no_hidden_album"])

    def test_nothing_is_deleted_and_a_failed_item_stays_in_the_index(self):
        self.run_export(library([photo("1")]))
        self.run_export(library([photo("1", original=resource("changed"))], fail={"changed": ValueError("x")}))
        self.assertEqual(self.files("Photos"), ["orig-1"])
        self.assertIn("1", self.index()["assets"])
        self.run_export(library())
        self.assertEqual(self.files("Photos"), ["orig-1"])

    def test_no_link_or_url_reaches_the_index_or_the_events(self):
        self.run_export(library([photo("1", original=resource("https://cvws.icloud.example/signed"))]))
        self.assertNotIn("signed", (self.root / ".neo/library.json").read_text())
        self.assertNotIn("signed", self.out.getvalue())

    def test_probe(self):
        found = photos.probe(library(shared=[[]], streams=[Album("s", "A", [])]))
        self.assertEqual(found, {"sharedLibrary": True, "sharedAlbums": 1})
