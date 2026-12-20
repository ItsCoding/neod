import hashlib
import json
import tempfile
import time
import unittest
from pathlib import Path

import index
import pairing
import safe


class Lib:
    """A library in the index, made by hand: the pairing only reads names, folders and the parsed sidecars."""

    def __init__(self, conn):
        self.conn = conn
        conn.execute("INSERT INTO part(id, name, size, mtime_ns, head_sha256, type, status) VALUES(1,'p',1,1,'h','zip','imported')")
        self.n = 0

    def _file(self, sha, kind, name):
        self.n += 1
        self.conn.execute(
            "INSERT OR IGNORE INTO file(sha256, sha1, size, path, path_key, kind) VALUES(?,?,?,?,?,?)",
            (sha, sha, 1, f"Library/{self.n}", f"library/{self.n}", kind),
        )

    def media(self, folder, name, kind="photo", content=None):
        sha = hashlib.sha256((content or f"{folder}/{name}").encode()).hexdigest()
        self._file(sha, kind, name)
        return self.conn.execute(
            "INSERT INTO occurrence(file_sha256, part_id, entry_name, folder, name) VALUES(?,1,?,?,?)", (sha, f"{folder}/{name}", folder, name)
        ).lastrowid

    def sidecar(self, folder, name, **fields):
        body = json.dumps(fields).encode()
        sha = hashlib.sha256(f"{folder}/{name}".encode() + body).hexdigest()
        self._file(sha, "json", name)
        oid = self.conn.execute(
            "INSERT INTO occurrence(file_sha256, part_id, entry_name, folder, name) VALUES(?,1,?,?,?)", (sha, f"{folder}/{name}", folder, name)
        ).lastrowid
        parsed = pairing.parse_sidecar(body, name)
        self.conn.execute(
            "INSERT INTO sidecar(id, path, folder, base, title, taken, created, lat, lon, exif_lat, exif_lon, description, favorited,"
            " archived, trashed, people_count, raw_status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (oid, "", folder, name[:-5] if name.lower().endswith(".json") else name, *[parsed[k] for k in (
                "title", "taken", "created", "lat", "lon", "exif_lat", "exif_lon", "description", "favorited", "archived", "trashed", "people_count", "raw_status")]),
        )
        return oid

    def pairs(self):
        return sorted(
            self.conn.execute(
                "SELECT s.base, m.name, m.folder, p.rule, p.ambiguous FROM pairing p JOIN sidecar s ON s.id=p.sidecar_id"
                " JOIN occurrence m ON m.id=p.occurrence_id"
            ).fetchall()
        )

    def only(self):
        rows = self.pairs()
        assert len(rows) == 1, rows
        return rows[0]


class Case(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.conn = index.open(Path(self.dir.name) / "index.sqlite")
        self.lib = Lib(self.conn)

    def tearDown(self):
        self.conn.close()
        self.dir.cleanup()

    def run_pairing(self):
        return pairing.run(self.conn)


F = "Photos from 2015"


class Rules(Case):
    def test_the_plain_name(self):
        self.lib.media(F, "IMG_1234.JPG")
        self.lib.sidecar(F, "IMG_1234.JPG.json", title="IMG_1234.JPG")
        counts = self.run_pairing()
        self.assertEqual(self.lib.only(), ("IMG_1234.JPG", "IMG_1234.JPG", F, 1, 0))
        self.assertEqual(counts["sidecarMatched"], 1)
        self.assertEqual(counts["sidecarUnmatched"], 0)

    def test_supplemental_metadata_and_every_cut_of_it(self):
        for i, tail in enumerate(["supplemental-metadata", "supplemental-metad", "supp", "s", "supplemental-metadat"]):
            self.lib.media(F, f"IMG_{i}.jpg")
            self.lib.sidecar(F, f"IMG_{i}.jpg.{tail}.json", title=f"IMG_{i}.jpg")
        self.run_pairing()
        pairs = self.lib.pairs()
        self.assertEqual(len(pairs), 5)
        self.assertEqual({r[3] for r in pairs}, {1})
        self.assertEqual({r[4] for r in pairs}, {0})

    def test_a_tail_that_is_not_a_cut_of_the_suffix_is_not_one(self):
        self.lib.media(F, "IMG_1.jpg")
        self.lib.sidecar(F, "IMG_1.jpg.other.json")
        self.run_pairing()
        self.assertEqual(self.lib.pairs(), [])

    def test_numbered_duplicates(self):
        self.lib.media(F, "IMG.jpg")
        self.lib.media(F, "IMG(1).jpg")
        self.lib.sidecar(F, "IMG.jpg.json")
        self.lib.sidecar(F, "IMG.jpg(1).json")
        self.run_pairing()
        self.assertEqual(self.lib.pairs(), [("IMG.jpg", "IMG.jpg", F, 1, 0), ("IMG.jpg(1)", "IMG(1).jpg", F, 4, 0)])

    def test_a_numbered_json_never_pairs_with_the_unnumbered_file(self):
        self.lib.media(F, "IMG.jpg")
        self.lib.sidecar(F, "IMG.jpg(1).json")
        self.run_pairing()
        self.assertEqual(self.lib.pairs(), [])

    def test_a_name_cut_at_46_units_and_a_json_cut_further(self):
        name = "Screenshot_2019-11-11-12-30-48-173_com.google.android.apps.photos.jpg"
        self.assertGreater(len(name), 46)
        self.lib.media(F, name)
        self.lib.sidecar(F, name[:46] + ".json")
        self.run_pairing()
        self.assertEqual(self.lib.only()[1:], (name, F, 3, 0))

    def test_the_cut_json_of_two_files_with_the_same_start_is_ambiguous(self):
        a = "Screenshot_2019-11-11-12-30-48-173_com.google.android.apps.photos.jpg"
        b = "Screenshot_2019-11-11-12-30-48-173_com.google.android.apps.photosX.jpg"
        self.lib.media(F, a)
        self.lib.media(F, b)
        self.lib.sidecar(F, a[:46] + ".json")
        self.run_pairing()
        self.assertEqual({r[4] for r in self.lib.pairs()}, {1})
        self.assertEqual(len(self.lib.pairs()), 2)

    def test_emoji_names_are_cut_in_utf16_units_not_code_points(self):
        name = "\U0001f600" * 30 + ".jpg"  # 60 + 4 units
        self.lib.media(F, name)
        cut = "\U0001f600" * 23  # 46 units
        self.lib.sidecar(F, cut + ".json")
        self.run_pairing()
        self.assertEqual(self.lib.only()[1:], (name, F, 3, 0))

    def test_a_cut_shorter_than_30_units_is_not_enough(self):
        self.lib.media(F, "A" * 40 + ".jpg")
        self.lib.sidecar(F, "A" * 20 + ".json")
        self.run_pairing()
        self.assertEqual(self.lib.pairs(), [])

    def test_the_json_name_one_unit_shorter_than_the_file(self):
        self.lib.media(F, "holiday.jpeg")
        self.lib.sidecar(F, "holiday.jpe.json")
        self.run_pairing()
        row = self.lib.only()
        self.assertEqual((row[1], row[4]), ("holiday.jpeg", 0))
        self.assertIn(row[3], (2, 5))

    def test_a_cut_extension(self):
        self.lib.media(F, "IMG_20190101_123456.jpg")
        self.lib.sidecar(F, "IMG_20190101_123456.jp.json")
        self.run_pairing()
        self.assertEqual(self.lib.only()[1], "IMG_20190101_123456.jpg")

    def test_an_edited_copy_without_a_json_shares_the_json_of_its_original(self):
        self.lib.media(F, "IMG_1.jpg")
        self.lib.media(F, "IMG_1-edited.jpg")
        self.lib.sidecar(F, "IMG_1.jpg.json", title="IMG_1.jpg")
        self.run_pairing()
        self.assertEqual(self.lib.pairs(), [("IMG_1.jpg", "IMG_1-edited.jpg", F, 6, 0), ("IMG_1.jpg", "IMG_1.jpg", F, 1, 0)])

    def test_the_german_edited_suffix(self):
        self.lib.media("Fotos von 2015", "IMG_1.jpg")
        self.lib.media("Fotos von 2015", "IMG_1-bearbeitet.jpg")
        self.lib.sidecar("Fotos von 2015", "IMG_1.jpg.json")
        self.run_pairing()
        self.assertEqual(len(self.lib.pairs()), 2)
        self.assertEqual(self.run_pairing()["edited"], 1)

    def test_an_edited_copy_whose_original_is_missing_has_no_json(self):
        self.lib.media(F, "IMG_1-edited.jpg")
        self.run_pairing()
        self.assertEqual(self.lib.pairs(), [])

    def test_the_json_title_names_the_file_when_the_json_name_does_not(self):
        self.lib.media(F, "IMG_5.jpg")
        self.lib.sidecar(F, "something-else.json", title="IMG_5.jpg")
        self.run_pairing()
        self.assertEqual(self.lib.only()[1:], ("IMG_5.jpg", F, 7, 0))

    def test_the_json_in_the_year_folder_for_a_file_in_an_album(self):
        self.lib.media("Trip", "IMG_9.jpg")
        self.lib.sidecar("Trip", "metadata.json", title="Trip")
        self.lib.sidecar(F, "weird name.json", title="IMG_9.jpg", photoTakenTime={"timestamp": "1420070400"})
        self.run_pairing()
        row = self.lib.only()
        self.assertEqual((row[1], row[2], row[3], row[4]), ("IMG_9.jpg", "Trip", 7, 0))

    def test_the_title_of_two_different_files_is_ambiguous(self):
        self.lib.media("A", "IMG_9.jpg", content="one")
        self.lib.media("B", "IMG_9.jpg", content="two")
        self.lib.sidecar(F, "x.json", title="IMG_9.jpg")
        self.run_pairing()
        self.assertEqual({r[4] for r in self.lib.pairs()}, {1})
        self.assertEqual(self.run_pairing()["ambiguous"], 1)

    def test_a_copy_of_a_file_gets_the_json_of_its_other_copy(self):
        self.lib.media(F, "IMG_1.jpg", content="same")
        self.lib.sidecar(F, "IMG_1.jpg.json", title="IMG_1.jpg")
        self.lib.media("Trip", "IMG_1.jpg", content="same")
        self.lib.media("Trip", "renamed.jpg", content="same")
        self.run_pairing()
        rows = self.lib.pairs()
        self.assertEqual({(r[2], r[3]) for r in rows}, {(F, 1), ("Trip", 7)})
        self.assertEqual(len(rows), 3)

    def test_two_jsons_for_one_file_are_ambiguous_and_used_for_nothing(self):
        self.lib.media(F, "IMG.jpg")
        self.lib.sidecar(F, "IMG.jpg.json")
        self.lib.sidecar(F, "IMG.jpg.supplemental-metadata.json")
        counts = self.run_pairing()
        self.assertEqual({r[4] for r in self.lib.pairs()}, {1})
        self.assertEqual(counts["sidecarMatched"], 0)
        self.assertEqual(counts["ambiguous"], 2)

    def test_a_json_that_matches_nothing_is_unmatched(self):
        self.lib.sidecar(F, "gone.jpg.json")
        counts = self.run_pairing()
        self.assertEqual((counts["sidecarMatched"], counts["sidecarUnmatched"]), (0, 1))

    def test_a_file_without_a_json_is_simply_unpaired(self):
        self.lib.media(F, "IMG.jpg")
        self.assertEqual(self.run_pairing()["sidecarMatched"], 0)

    def test_pairing_never_crosses_folders_for_a_name_match(self):
        self.lib.media("Photos from 2016", "IMG.jpg")
        self.lib.sidecar(F, "IMG.jpg.json")
        self.run_pairing()
        self.assertEqual(self.lib.pairs(), [])

    def test_names_are_never_turned_into_patterns(self):
        for name in ("a(b.jpg", "x[y].jpg", "p+q*.jpg", "^$.jpg", "(.*)+.jpg"):
            self.lib.media(F, name)
            self.lib.sidecar(F, name + ".json")
        self.run_pairing()
        self.assertEqual(len(self.lib.pairs()), 5)

    def test_running_it_again_changes_nothing(self):
        self.lib.media(F, "IMG.jpg")
        self.lib.sidecar(F, "IMG.jpg.json")
        first = self.run_pairing()
        second = self.run_pairing()
        self.assertEqual(first, second)
        self.assertEqual(len(self.lib.pairs()), 1)


class Albums(Case):
    def test_a_folder_with_a_metadata_file_is_an_album_in_any_language(self):
        self.lib.media("Urlaub", "a.jpg")
        self.lib.media("Urlaub", "b.jpg")
        self.lib.sidecar("Urlaub", "Metadaten.json", title="Urlaub 2019")
        self.lib.media("Trip", "c.jpg")
        self.lib.sidecar("Trip", "metadata.json")
        counts = self.run_pairing()
        self.assertEqual(counts["albums"], 2)
        rows = dict(self.conn.execute("SELECT folder, title FROM album").fetchall())
        self.assertEqual(rows, {"Urlaub": "Urlaub 2019", "Trip": "Trip"})
        self.assertEqual(self.conn.execute("SELECT count(*) FROM album_member").fetchone()[0], 3)
        self.assertEqual(self.conn.execute("SELECT count(*) FROM occurrence WHERE album_id IS NOT NULL").fetchone()[0], 3)

    def test_the_metadata_file_is_not_an_unmatched_sidecar(self):
        self.lib.sidecar("Trip", "metadata.json")
        counts = self.run_pairing()
        self.assertEqual(counts["sidecarUnmatched"], 0)

    def test_year_folders_and_the_trash_are_no_albums(self):
        self.lib.media(F, "a.jpg")
        self.lib.media("Trash", "b.jpg")
        self.lib.media("Failed Videos", "c.mp4", kind="video")
        self.assertEqual(self.run_pairing()["albums"], 0)

    def test_an_album_title_is_made_safe_and_capped(self):
        self.lib.media("A", "a.jpg")
        self.lib.sidecar("A", "metadata.json", title="x‮" + "y" * 600)
        self.run_pairing()
        title = self.conn.execute("SELECT title FROM album").fetchone()[0]
        self.assertEqual(len(title), 500)
        self.assertNotIn("‮", title)

    def test_a_file_in_two_albums_is_a_member_of_both(self):
        for album in ("A", "B"):
            self.lib.media(album, "x.jpg", content="same")
            self.lib.sidecar(album, "metadata.json", title=album)
        self.run_pairing()
        self.assertEqual(self.conn.execute("SELECT count(*) FROM album_member").fetchone()[0], 2)
        self.assertEqual(self.conn.execute("SELECT count(DISTINCT file_sha256) FROM album_member").fetchone()[0], 1)


class Shapes(Case):
    def test_an_image_and_a_video_with_one_stem_are_a_live_pair(self):
        self.lib.media(F, "IMG_0001.HEIC")
        self.lib.media(F, "IMG_0001.MOV", kind="video")
        self.lib.media(F, "IMG_0002.HEIC")
        self.lib.media(F, "IMG_0003.MOV", kind="video")
        self.assertEqual(self.run_pairing()["livePairs"], 1)

    def test_edited_copies_are_counted_once_per_content(self):
        self.lib.media(F, "IMG_1-edited.jpg", content="e")
        self.lib.media("Trip", "IMG_1-edited.jpg", content="e")
        self.lib.media(F, "IMG_2-edited.jpg", content="f")
        self.lib.media(F, "IMG_3.jpg")
        self.assertEqual(self.run_pairing()["edited"], 2)


class Sidecar(unittest.TestCase):
    def test_every_field(self):
        blob = json.dumps(
            {
                "title": "IMG‮_1.jpg",
                "description": "A day\nat the lake",
                "photoTakenTime": {"timestamp": "1420070400", "formatted": "x"},
                "creationTime": {"timestamp": 1420074000},
                "geoData": {"latitude": 47.5, "longitude": "8.5", "altitude": 0},
                "geoDataExif": {"latitude": 0.0, "longitude": 0.0},
                "favorited": True,
                "archived": False,
                "trashed": True,
                "people": [{"name": "A"}, {"name": "B"}],
                "url": "https://photos.google.com/x",
            }
        ).encode()
        got = pairing.parse_sidecar(blob, "IMG_1.jpg.json")
        self.assertEqual(got["title"], "IMG_1.jpg")
        self.assertEqual(got["description"], "A day at the lake")
        self.assertEqual((got["taken"], got["created"]), (1420070400, 1420074000))
        self.assertEqual((got["lat"], got["lon"]), (47.5, 8.5))
        self.assertEqual((got["exif_lat"], got["exif_lon"]), (None, None))
        self.assertEqual((got["favorited"], got["archived"], got["trashed"]), (1, 0, 1))
        self.assertEqual(got["people_count"], 2)
        self.assertEqual(got["raw_status"], "ok")

    def test_a_bad_field_is_dropped_not_the_document(self):
        got = pairing.parse_sidecar(json.dumps({"title": 5, "photoTakenTime": {"timestamp": "never"}, "geoData": "x", "favorited": "yes", "description": ["a"]}).encode(), "a.json")
        self.assertEqual(got["raw_status"], "ok")
        self.assertTrue(all(got[k] is None for k in ("title", "taken", "lat", "favorited", "description")))

    def test_times_before_1900_and_in_the_future_are_dropped(self):
        got = pairing.parse_sidecar(json.dumps({"photoTakenTime": {"timestamp": "-9999999999"}, "creationTime": {"timestamp": str(int(time.time()) + 10 * 86400)}}).encode())
        self.assertEqual((got["taken"], got["created"]), (None, None))

    def test_invalid_and_album_files(self):
        self.assertEqual(pairing.parse_sidecar(b"nope", "x.json")["raw_status"], "invalid")
        self.assertEqual(pairing.parse_sidecar(b"[1]", "x.json")["raw_status"], "invalid")
        self.assertEqual(pairing.parse_sidecar(b'{"title":"T"}', "Metadaten.json")["raw_status"], "album")
        self.assertEqual(pairing.parse_sidecar(b'{"title":"T"}', "METADATA.JSON")["raw_status"], "album")

    def test_a_json_nested_too_deep_is_invalid(self):
        self.assertEqual(pairing.parse_sidecar(b"[" * 40 + b"]" * 40, "x.json")["raw_status"], "invalid")


class Speed(Case):
    def test_a_folder_of_20000_files_pairs_fast(self):
        rows = []
        for i in range(20_000):
            name = f"IMG_{i:06d}.jpg"
            sha = hashlib.sha256(name.encode()).hexdigest()
            rows.append((sha, name))
        self.conn.execute("BEGIN")
        for i, (sha, name) in enumerate(rows):
            self.conn.execute("INSERT INTO file(sha256, sha1, size, path, path_key, kind) VALUES(?,?,1,?,?,'photo')", (sha, sha, f"L/{i}", f"l/{i}"))
            self.conn.execute("INSERT INTO occurrence(file_sha256, part_id, entry_name, folder, name) VALUES(?,1,?,?,?)", (sha, name, F, name))
            sj = hashlib.sha256((name + ".json").encode()).hexdigest()
            self.conn.execute("INSERT INTO file(sha256, sha1, size, path, path_key, kind) VALUES(?,?,1,?,?,'json')", (sj, sj, f"J/{i}", f"j/{i}"))
            oid = self.conn.execute("INSERT INTO occurrence(file_sha256, part_id, entry_name, folder, name) VALUES(?,1,?,?,?)", (sj, name + ".json", F, name + ".json")).lastrowid
            self.conn.execute(
                "INSERT INTO sidecar(id, path, folder, base, raw_status) VALUES(?,?,?,?,'ok')", (oid, "", F, name)
            )
        self.conn.execute("COMMIT")
        started = time.perf_counter()
        counts = self.run_pairing()
        self.assertEqual(counts["sidecarMatched"], 20_000)
        self.assertLess(time.perf_counter() - started, 20)


class NoPatterns(unittest.TestCase):
    def test_the_module_builds_no_regular_expression(self):
        source = Path(pairing.__file__).read_text()
        self.assertNotIn("import re", source)
        self.assertNotIn("re.compile", source)
        self.assertIn("CUT_UNITS = 46", source)
        self.assertEqual(safe.utf16_units("\U0001f600"), b"\x3d\xd8\x00\xde")


if __name__ == "__main__":
    unittest.main()
