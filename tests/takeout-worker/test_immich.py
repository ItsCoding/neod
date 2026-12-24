# Without Docker, from the repository's root, in a venv with all of apps/server/takeout/requirements.txt (without exifread many of
# these fail without naming it):
#   PYTHONPATH=apps/server/takeout:tests/takeout-worker PYTHONDONTWRITEBYTECODE=1 python -m unittest tests/takeout-worker/test_immich.py
import gzip
import io
import json
import os
import random
import unittest
from unittest import mock
from contextlib import redirect_stdout
from pathlib import Path

import apply
import errors
import immich
import journal
from fake_immich import KEY, Server, new_id
from test_apply import ARCHIVE_ID, Applying, Crash
from test_icloud_read import XMP
from test_plan import NOW, TAKEN, epoch

FUZZ = int(os.environ.get("TAKEOUT_FUZZ", "400"))
ICLOUD_PATH = "/external/icloud/Photos"
GOOGLE_PATH = "/external/google"
APPLY = "b" * 19 + "1"


class WithImmich(Applying):
    def fixture(self, name, result):
        path = Path(__file__).parent / f"result-{name}.json"
        text = json.dumps(result, indent=1, sort_keys=True) + "\n"
        if os.environ.get("NEO_WRITE_FIXTURES") == "1":
            path.write_text(text)
        self.assertEqual(path.read_text(), text)

    def setUp(self):
        super().setUp()
        self.server_cm = Server()
        self.server = self.server_cm.__enter__()
        self.state_of_immich = self.server.state
        self.addCleanup(self.server_cm.__exit__, None, None, None)
        self.icloud_library = self.state_of_immich.library(ICLOUD_PATH)

    def api(self, **kw):
        return immich.Immich(self.server.url, kw.pop("key", KEY), sleep=lambda s: None, interval=0, **kw)

    def spec(self, **kw):
        return {"url": self.server.url, "key": KEY, "library": "", "path": ICLOUD_PATH, "googlePath": GOOGLE_PATH, **kw}

    def icfg(self, made, apply_id=APPLY, **kw):
        return {**self.cfg(made, apply_id=apply_id), "archiveId": ARCHIVE_ID, "immich": self.spec(**kw)}

    def remote(self, asset_id, **kw):
        """The asset Immich has for an iCloud asset."""
        path = self.archive.assets[asset_id]["path"]
        return self.state_of_immich.asset(self.icloud_library, f"{ICLOUD_PATH}/{path[len('Photos/'):]}", **kw)

    def sync(self, made, apply_id=APPLY, delays=(0,), api=None, stop=None, **kw):
        return immich.run_apply(self.conn, self.icfg(made, apply_id, **kw), str(self.state), stop or errors.StopFlag(), NOW, api=api or self.api(), delays=delays)

    def undo_immich(self, made, apply_id=APPLY, **kw):
        return immich.run_undo(self.conn, self.icfg(made, apply_id, **kw), str(self.state), errors.StopFlag(), NOW, api=self.api(), delays=(0,))

    def states(self, apply_id=APPLY):
        return dict(self.conn.execute("SELECT seq, state FROM apply_row WHERE apply_id=? ORDER BY seq", (apply_id,)).fetchall())

    def reasons(self, apply_id=APPLY):
        return dict(self.conn.execute("SELECT seq, reason FROM apply_row WHERE apply_id=? ORDER BY seq", (apply_id,)).fetchall())

    def two(self, favorited=0, albums=()):
        a = self.asset("A1", xmp_bytes=XMP)
        self.google(a, "IMG_0001.JPG", taken=TAKEN, favorited=favorited, albums=albums)
        b = self.asset("A2", name="IMG_0002.JPG")
        self.google(b, "IMG_0002.JPG", taken=TAKEN + 86400, albums=albums)

    def applied(self, **options):
        made = self.planned(**options)
        self.go(made)
        return made


class Apply(WithImmich):
    def test_the_sidecars_are_refreshed_with_the_job_name_from_the_spec_and_the_rows_are_read_back(self):
        self.two()
        made = self.applied()
        first, second = self.remote("A1"), self.remote("A2")
        self.state_of_immich.reads = {first: "2015-06-01T12:00:00.000Z", second: "2015-06-02T12:00:00.000Z"}
        counts = self.sync(made)
        self.assertEqual(sorted(self.state_of_immich.refreshed[0]), sorted([first, second]))
        calls = [c for c in self.state_of_immich.calls if c[1] == "/api/assets/jobs"]
        self.assertEqual(calls[0][2]["name"], "refresh-metadata")
        self.assertEqual((counts["applied"], counts["pending"]), (2, 0))
        self.assertEqual(set(self.states().values()), {"applied"})
        self.assertEqual(self.conn.execute("SELECT state FROM apply").fetchone()[0], "done")

    def test_a_dry_run_comes_first_nothing_changes_when_the_check_fails(self):
        self.two()
        made = self.applied()
        # the asset of one row is not in Immich: the run still goes on (pending), but a key that is refused changes nothing
        self.remote("A1")
        with self.assertRaises(errors.Fail) as raised:
            self.sync(made, api=self.api(key="wrong"))
        self.assertEqual(raised.exception.code, "immich_auth")
        self.assertEqual(self.state_of_immich.mutations(), [])
        self.assertEqual(set(self.states().values()), {"files"})

    def test_a_version_that_cannot_refresh_is_said_before_any_change(self):
        self.two()
        made = self.applied()
        self.remote("A1")
        self.state_of_immich.enum = ["regenerate-thumbnail"]
        with self.assertRaises(errors.Fail) as raised:
            self.sync(made)
        self.assertEqual((raised.exception.code, "cannot refresh" in raised.exception.detail), ("immich_failed", True))
        self.assertEqual(self.state_of_immich.mutations(), [])

    def test_a_redirect_is_not_followed(self):
        self.two()
        made = self.applied()
        self.state_of_immich.redirect = ("/api/users/me", "/api/server/ping")
        with self.assertRaises(errors.Fail) as raised:
            self.sync(made)
        self.assertEqual(raised.exception.code, "immich_failed")
        self.assertEqual([c[1] for c in self.state_of_immich.calls].count("/api/server/ping"), 1)

    def test_an_unreachable_immich_ends_the_run_and_records_nothing_as_failed(self):
        self.two()
        made = self.applied()
        api = immich.Immich("http://127.0.0.1:1", KEY, sleep=lambda s: None, interval=0)
        with self.assertRaises(errors.Fail) as raised:
            self.sync(made, api=api)
        self.assertEqual(raised.exception.code, "immich_unreachable")
        self.assertEqual(set(self.states().values()), {"files"})

    def test_rate_limited_requests_wait_and_try_again(self):
        self.two()
        made = self.applied()
        self.state_of_immich.limit[("GET", "/api/server/ping")] = 2
        slept = []
        api = immich.Immich(self.server.url, KEY, sleep=slept.append, interval=0)
        self.remote("A1")
        self.sync(made, api=api)
        self.assertEqual(slept.count(1.0), 2)

    def test_a_retry_after_that_is_not_a_number_is_a_short_wait_not_a_crash(self):
        # review m-4: `float("nan")` passed min/max and `sleep(nan)` raised
        for text in ("nan", "inf", "-5", "x"):
            self.state_of_immich.retry_after = text
            self.state_of_immich.limit[("GET", "/api/server/ping")] = 1
            slept = []
            api = immich.Immich(self.server.url, KEY, sleep=slept.append, interval=0)
            api.check()
            self.assertTrue(slept, text)
            self.assertTrue(all(0 <= s <= immich.RETRY_AFTER_MAX for s in slept), (text, slept))

    def test_many_pending_rows_are_read_back_in_a_pass_over_the_library_not_one_request_each(self):
        # review m-9: one GET per pending row per sweep took hours on a big library
        self.two()
        made = self.applied()
        first, second = self.remote("A1"), self.remote("A2")
        self.state_of_immich.reads = {first: "2015-06-01T12:00:00.000Z", second: "2015-06-02T12:00:00.000Z"}
        self.state_of_immich.lag = 1
        old = immich.READ_ONE_BY_ONE
        immich.READ_ONE_BY_ONE = 1
        self.addCleanup(setattr, immich, "READ_ONE_BY_ONE", old)
        self.state_of_immich.calls.clear()
        self.sync(made)
        again = self.sync(made)
        self.assertEqual(again["pending"], 0)
        singles = [c for c in self.state_of_immich.calls if c[0] == "GET" and c[1].startswith("/api/assets/")]
        self.assertEqual(singles, [])
        passes = [c for c in self.state_of_immich.calls if c[1] == "/api/search/metadata" and isinstance(c[2], dict) and c[2].get("withExif")]
        self.assertTrue(passes)

    def test_a_row_immich_has_not_read_yet_is_pending_and_the_next_run_asks_again(self):
        self.two()
        made = self.applied()
        first, second = self.remote("A1"), self.remote("A2")
        self.state_of_immich.reads = {first: "2015-06-01T12:00:00.000Z", second: "2015-06-02T12:00:00.000Z"}
        self.state_of_immich.lag = 1
        counts = self.sync(made)
        self.assertEqual(counts["pending"], 2 - counts["applied"])
        self.assertIn("pending", set(self.states().values()))
        again = self.sync(made)
        self.assertEqual(again["pending"], 0)
        self.assertEqual(set(self.states().values()), {"applied"})

    def test_an_asset_immich_does_not_have_yet_is_pending_not_failed(self):
        self.two()
        made = self.applied()
        self.remote("A1")
        counts = self.sync(made)
        self.assertEqual(self.reasons()[1], "not_found")
        self.assertEqual(counts["pending"], 2)

    def test_favourites_are_added_and_the_previous_value_is_in_the_log_first(self):
        self.two(favorited=1)
        made = self.applied()
        first = self.remote("A1")
        second = self.remote("A2", favorite=True)
        self.sync(made)
        self.assertTrue(self.state_of_immich.assets[first]["isFavorite"])
        records = [r for r in journal.Reading(journal.path_of(str(self.state), APPLY)) if r["op"] == "favorite"]
        self.assertEqual([(r["id"], r["prev"]) for r in records], [(first, False)])
        self.assertNotIn(second, [r["id"] for r in records])

    def test_a_favourite_neo_did_not_set_is_never_removed(self):
        self.two(favorited=0)
        made = self.applied()
        first = self.remote("A1", favorite=True)
        self.sync(made)
        self.assertTrue(self.state_of_immich.assets[first]["isFavorite"])
        self.assertEqual([c for c in self.state_of_immich.calls if c[1] == "/api/assets" and c[0] == "PUT"], [])

    def test_an_album_without_neos_marker_is_never_touched_and_neos_own_is_made(self):
        self.two(albums=("Holiday",))
        made = self.applied()
        first, second = self.remote("A1"), self.remote("A2")
        theirs = self.state_of_immich.album("Holiday", "my own album", [first])
        self.sync(made)
        self.assertEqual(self.state_of_immich.albums[theirs]["assets"], [first])
        ours = [a for a in self.state_of_immich.albums.values() if a["description"].startswith("neo:takeout:")]
        self.assertEqual(len(ours), 1)
        self.assertEqual(ours[0]["description"], immich.marker_of(ARCHIVE_ID, "Holiday"))
        self.assertEqual(sorted(ours[0]["assets"]), sorted([first, second]))
        self.assertEqual([c for c in self.state_of_immich.calls if c[0] in ("PUT", "DELETE") and theirs in c[1]], [])

    def test_a_second_run_adds_to_the_same_album_and_makes_no_second_one(self):
        self.two(albums=("Holiday",))
        made = self.applied()
        self.remote("A1")
        self.remote("A2")
        self.sync(made)
        count = len(self.state_of_immich.albums)
        self.conn.execute("UPDATE apply_row SET state='pending' WHERE apply_id=?", (APPLY,))
        self.sync(made)
        self.assertEqual(len(self.state_of_immich.albums), count)

    def test_a_file_only_repair_without_immich_assets_still_ends_in_pending(self):
        self.two()
        made = self.applied()
        counts = self.sync(made)
        self.assertEqual(counts["pending"], 2)

    def test_the_key_is_in_no_line_the_worker_says_and_no_name_either(self):
        self.two(albums=("Holiday",))
        made = self.applied()
        self.remote("A1")
        out = io.StringIO()
        with redirect_stdout(out):
            self.sync(made)
            with self.assertRaises(errors.Fail) as raised:
                self.sync(made, api=self.api(key="not-the-key"))
        self.assertNotIn(KEY, out.getvalue())
        self.assertNotIn("Holiday", out.getvalue())
        self.assertNotIn("not-the-key", raised.exception.detail)
        self.assertNotIn(self.server.url, raised.exception.detail)

    def test_an_answer_of_immich_is_untrusted(self):
        self.two()
        made = self.applied()
        self.remote("A1")
        for route, raw in (
            (("GET", "/api/users/me"), b'{"id": "not-a-uuid"}'),
            (("GET", "/api/users/me"), b"not json"),
            (("GET", "/api/users/me"), b"[" * 100_000),
            (("GET", "/api/server/ping"), b"x" * (immich.MAX_ANSWER + 10)),
        ):
            with self.subTest(raw=raw[:12]):
                self.state_of_immich.override = {route: raw}
                with self.assertRaises(errors.Fail) as raised:
                    self.sync(made)
                self.assertEqual(raised.exception.code, "immich_failed")
        self.assertEqual(self.state_of_immich.mutations(), [])

    def test_assets_with_a_bad_id_or_shape_are_skipped(self):
        self.two()
        made = self.applied()
        self.remote("A1")
        body = json.dumps({"assets": {"items": [5, {"id": "x", "originalPath": "p"}, {"id": new_id(), "originalPath": 7}], "nextPage": None}}).encode()
        self.state_of_immich.override = {("POST", "/api/search/metadata"): body}
        counts = self.sync(made)
        self.assertEqual(counts["pending"], 2)


class GoogleOnlyIn(WithImmich):
    def setUp(self):
        super().setUp()
        self.asset("Z", name="UNRELATED.JPG")

    def only(self, **kw):
        self.icloud_library_file = self.library("IMG_9.JPG", taken=epoch(2018, 3, 4, 11), albums=("Trip",), **kw)
        made = self.planned(googleOnly=True)
        self.go(made)
        return made

    def test_a_library_is_made_scanned_and_the_assets_are_waited_for(self):
        made = self.only(archived=1, favorited=1)
        state = self.state_of_immich
        # the library does not exist yet: it is made, and its scan finds the asset
        state.owner = state.owner
        state_libraries_before = len(state.libraries)
        original_scan = state.to_discover
        state.reads = {}
        # the scan discovers the file when the library is made: register it for any library made over the google path
        real_route = state.route

        def route(h, method, path, body):
            if method == "POST" and path == "/api/libraries":
                answer = real_route(h, method, path, body)
                made_id = list(state.libraries)[-1]
                state.to_discover[made_id] = [f"{GOOGLE_PATH}/2018/03/IMG_9.JPG"]
                return answer
            return real_route(h, method, path, body)

        state.route = route
        counts = self.sync(made)
        self.assertEqual(len(state.libraries), state_libraries_before + 1)
        google = [l for l in state.libraries.values() if l["importPaths"] == [GOOGLE_PATH]]
        self.assertEqual((len(google), google[0]["name"], google[0]["ownerId"]), (1, immich.GOOGLE_LIBRARY, state.owner))
        asset = next(a for a in state.assets.values() if a["originalPath"].endswith("IMG_9.JPG"))
        self.assertEqual((asset["isFavorite"], asset["visibility"]), (True, "archive"))
        self.assertEqual(counts["archived"], 1)
        self.assertTrue([a for a in state.albums.values() if asset["id"] in a["assets"]])

    def test_another_users_library_over_the_folder_is_refused(self):
        made = self.only()
        self.state_of_immich.library(GOOGLE_PATH, owner=new_id())
        with self.assertRaises(errors.Fail) as raised:
            self.sync(made)
        self.assertEqual(raised.exception.code, "immich_path")

    def test_two_libraries_over_the_folder_are_refused(self):
        made = self.only()
        self.state_of_immich.library(GOOGLE_PATH)
        self.state_of_immich.library(GOOGLE_PATH)
        with self.assertRaises(errors.Fail) as raised:
            self.sync(made)
        self.assertEqual(raised.exception.code, "immich_path")

    def test_a_version_without_an_archive_field_is_said(self):
        made = self.only(archived=1)
        self.state_of_immich.bulk = ["ids", "isFavorite"]
        library = self.state_of_immich.library(GOOGLE_PATH)
        self.state_of_immich.asset(library, f"{GOOGLE_PATH}/2018/03/IMG_9.JPG")
        with self.assertRaises(errors.Fail) as raised:
            self.sync(made)
        self.assertEqual(raised.exception.code, "immich_failed")

    def test_assets_that_do_not_appear_in_time_are_pending(self):
        made = self.only()
        self.state_of_immich.library(GOOGLE_PATH)
        counts = self.sync(made)
        self.assertEqual(counts["pending"], 1)


class Undo(WithImmich):
    def test_undo_takes_back_what_neo_did_and_only_that(self):
        self.two(favorited=1, albums=("Holiday",))
        made = self.applied()
        first = self.remote("A1")
        second = self.remote("A2")
        mine = self.state_of_immich.album("Mine", "", [second])
        self.state_of_immich.reads = {first: "2015-06-01T12:00:00.000Z", second: "2015-06-02T12:00:00.000Z"}
        applied = self.sync(made)
        self.assertTrue(self.state_of_immich.assets[first]["isFavorite"])
        self.state_of_immich.refreshed.clear()
        result = self.undo_immich(made)
        # what neo's parsers (`events.test.ts`) are tested against; the run's own numbers are fixed
        self.fixture("immich", dict(applied, seconds=0))
        self.fixture("immich-undo", dict(result, applyId="0" * 20, seconds=0))
        self.assertFalse(self.state_of_immich.assets[first]["isFavorite"])
        self.assertEqual(result["albumsDeleted"], 1)
        self.assertEqual([a["albumName"] for a in self.state_of_immich.albums.values()], ["Mine"])
        self.assertEqual(self.state_of_immich.albums[mine]["assets"], [second])
        self.assertEqual(sorted(self.state_of_immich.refreshed[0]), sorted([first, second]))
        self.assertEqual(self.conn.execute("SELECT undone FROM apply").fetchone()[0], 1)

    def test_a_favourite_the_owner_took_away_since_is_not_touched_again(self):
        self.two(favorited=1)
        made = self.applied()
        first = self.remote("A1")
        self.sync(made)
        self.state_of_immich.assets[first]["isFavorite"] = False
        self.state_of_immich.calls.clear()
        self.undo_immich(made)
        self.assertEqual([c for c in self.state_of_immich.calls if c[0] == "PUT" and c[1] == "/api/assets"], [])

    def test_an_album_with_other_members_is_kept_and_only_neos_members_leave(self):
        self.two(albums=("Holiday",))
        made = self.applied()
        first, second = self.remote("A1"), self.remote("A2")
        self.sync(made)
        album = next(a for a in self.state_of_immich.albums.values() if a["description"].startswith("neo:takeout:"))
        stranger = self.state_of_immich.asset(self.icloud_library, f"{ICLOUD_PATH}/x/y.jpg")
        album["assets"].append(stranger)
        self.undo_immich(made)
        self.assertEqual(album["assets"], [stranger])
        self.assertIn(album["id"], self.state_of_immich.albums)

    def test_undo_twice_is_the_same_as_once(self):
        self.two(favorited=1, albums=("Holiday",))
        made = self.applied()
        self.remote("A1")
        self.remote("A2")
        self.sync(made)
        self.undo_immich(made)
        again = self.undo_immich(made)
        self.assertEqual((again["unfavourited"], again["removed"], again["albumsDeleted"]), (0, 0, 0))

    def test_an_asset_the_owner_deleted_never_stops_the_undo(self):
        # review I-3: one deleted asset made the undo fail for good, which also blocked every older repair
        self.two()
        made = self.applied()
        first = self.remote("A1")
        gone = new_id()
        log = journal.Journal(str(self.state), APPLY)
        log.append(
            [
                {"op": "favorite", "id": gone, "prev": False},
                {"op": "favorite", "id": first, "prev": False},
                {"op": "visibility", "id": gone, "prev": "timeline", "field": "visibility"},
            ]
        )
        log.close()
        self.state_of_immich.assets[first]["isFavorite"] = True
        result = self.undo_immich(made)
        self.assertEqual(result["gone"], 2)
        self.assertEqual(result["unfavourited"], 1)
        self.assertFalse(self.state_of_immich.assets[first]["isFavorite"])
        self.assertEqual(self.conn.execute("SELECT undone FROM apply").fetchone()[0], 1)
        # and an undo that is run again is as quiet
        self.assertEqual(self.undo_immich(made)["gone"], 2)

    def test_a_visibility_the_owner_changed_since_is_not_overwritten(self):
        # review m-5: favourites were checked, the visibility was put back whatever it was now
        self.two()
        made = self.applied()
        archived = self.remote("A1", visibility="archive")
        moved = self.remote("A2", visibility="timeline")
        log = journal.Journal(str(self.state), APPLY)
        log.append(
            [
                {"op": "visibility", "id": archived, "prev": "timeline", "field": "visibility"},
                {"op": "visibility", "id": moved, "prev": "locked", "field": "visibility"},
            ]
        )
        log.close()
        result = self.undo_immich(made)
        self.assertEqual((result["restored"], result["left"]), (1, 1))
        self.assertEqual(self.state_of_immich.assets[archived]["visibility"], "timeline")
        self.assertEqual(self.state_of_immich.assets[moved]["visibility"], "timeline")

    def test_files_taken_back_without_immich_leave_the_repair_undoing_and_a_later_immich_step_finishes_it(self):
        # review I-5: with Immich not connected the repair was marked undone while albums and favourites stayed in Immich
        self.two(favorited=1)
        made = self.applied()
        first = self.remote("A1")
        self.sync(made)
        self.assertTrue(self.state_of_immich.assets[first]["isFavorite"])
        result = self.undo(made)
        self.assertTrue(result["immichPending"])
        self.assertEqual(tuple(self.conn.execute("SELECT state, undone FROM apply").fetchone()), ("undoing", 0))
        self.assertTrue(self.state_of_immich.assets[first]["isFavorite"])
        # the try can be repeated: the files are as they were, nothing is lost
        again = self.undo(made)
        self.assertTrue(again["immichPending"])
        self.assertEqual(again["left"], 0)
        # Immich is connected again: its step takes its part back and marks the repair undone
        self.undo_immich(made)
        self.assertEqual(tuple(self.conn.execute("SELECT state, undone FROM apply").fetchone()), ("undone", 1))
        self.assertFalse(self.state_of_immich.assets[first]["isFavorite"])

    def test_a_repair_that_never_touched_immich_is_undone_by_the_files_alone(self):
        self.two()
        made = self.applied()
        result = self.undo(made)
        self.assertFalse(result["immichPending"])
        self.assertEqual(tuple(self.conn.execute("SELECT state, undone FROM apply").fetchone()), ("undone", 1))

    def test_a_repair_whose_files_are_taken_back_is_undoing_whatever_follows_and_cannot_be_gone_on_with(self):
        # review N-3: with Immich connected the file step left the state alone; a failed Immich step then let "apply again" end `done`
        # with the files back at before
        self.two(favorited=1)
        made = self.applied()
        self.remote("A1")
        self.sync(made)
        self.undo(made, mark=False)
        self.assertEqual(tuple(self.conn.execute("SELECT state, undone FROM apply").fetchone()), ("undoing", 0))
        with self.assertRaises(errors.Fail) as raised:
            self.go(made, final=True)
        self.assertEqual(raised.exception.code, "plan_stale")
        with self.assertRaises(errors.Fail):
            self.sync(made)
        self.assertEqual(tuple(self.conn.execute("SELECT state, undone FROM apply").fetchone()), ("undoing", 0))
        # the Immich step, when Immich is back, finishes it
        self.undo_immich(made)
        self.assertEqual(tuple(self.conn.execute("SELECT state, undone FROM apply").fetchone()), ("undone", 1))

    def test_a_kill_in_the_middle_of_the_file_step_of_an_undo_leaves_the_repair_undoing(self):
        self.two()
        made = self.applied()
        with mock.patch.object(apply, "_restore_xmp", side_effect=Crash()):
            with self.assertRaises(Crash):
                self.undo(made, mark=False)
        self.assertEqual(self.conn.execute("SELECT state FROM apply").fetchone()[0], "undoing")

    def test_without_immich_the_owner_can_finish_and_what_neo_set_in_immich_stays(self):
        # review m-b: with Immich gone for good a repair that waits for it blocked every new repair
        self.two(favorited=1)
        made = self.applied()
        first = self.remote("A1")
        self.sync(made)
        cfg = {**self.cfg(made), "markUndone": True, "ignoreImmich": True}
        result = apply.undo_files(self.conn, cfg, str(self.state), str(self.archive.root), str(self.copy), errors.StopFlag())
        self.assertFalse(result["immichPending"])
        self.assertEqual(tuple(self.conn.execute("SELECT state, undone FROM apply").fetchone()), ("undone", 1))
        self.assertTrue(self.state_of_immich.assets[first]["isFavorite"])

    def test_an_undo_against_another_immich_changes_nothing_and_does_not_call_the_repair_undone(self):
        # review m-c: every record was "gone" in another Immich and the repair was marked undone while the first kept its changes
        self.two(favorited=1)
        made = self.applied()
        first = self.remote("A1")
        self.sync(made)
        self.state_of_immich.owner = new_id()
        self.state_of_immich.calls.clear()
        with self.assertRaises(errors.Fail) as raised:
            self.undo_immich(made)
        self.assertEqual(raised.exception.code, "immich_other")
        self.assertTrue(self.state_of_immich.assets[first]["isFavorite"])
        self.assertEqual(self.conn.execute("SELECT undone FROM apply").fetchone()[0], 0)
        self.assertEqual([c for c in self.state_of_immich.calls if c[0] in ("PUT", "DELETE")], [])

    def test_a_damaged_log_takes_back_what_it_can_and_does_not_mark_the_repair_undone(self):
        # review I-2: the repair showed as undone although the records it lost were still changed
        self.two(favorited=1)
        made = self.applied()
        first = self.remote("A1")
        self.sync(made)
        path = Path(journal.path_of(str(self.state), APPLY))
        # bytes that are no member, with a whole member behind them: damage (a torn tail is only the start of a member, behind the last)
        path.write_bytes(path.read_bytes() + b"\x1f\x8b\x08\x00torn" + gzip.compress(b'{"op":"xmp"}' + chr(10).encode()))
        result = self.undo_immich(made)
        self.assertTrue(result["journalDamaged"])
        self.assertFalse(self.state_of_immich.assets[first]["isFavorite"])
        self.assertEqual(self.conn.execute("SELECT undone FROM apply").fetchone()[0], 0)

    def test_a_record_that_is_not_neos_leaves_the_repair_damaged_and_the_immich_step_does_not_call_it_undone(self):
        # review I-1: the file step ended with damaged records and the Immich step then marked the repair undone
        self.two(favorited=1)
        made = self.applied()
        self.remote("A1")
        self.sync(made)
        log = journal.Journal(str(self.state), APPLY)
        log.append([{"op": "xmp", "root": "nowhere", "path": "x.xmp", "prev": None, "new": "ab" * 32}])
        log.close()
        result = self.undo(made, mark=False)
        self.assertGreater(result["damaged"], 0)
        self.assertEqual(tuple(self.conn.execute("SELECT state, undone FROM apply").fetchone()), ("damaged", 0))
        self.undo_immich(made)
        self.assertEqual(tuple(self.conn.execute("SELECT state, undone FROM apply").fetchone()), ("damaged", 0))
        # and it is not gone on with
        with self.assertRaises(errors.Fail) as raised:
            self.sync(made)
        self.assertEqual(raised.exception.code, "plan_stale")

    def test_a_resume_against_another_immich_is_refused_before_anything_is_changed(self):
        # review m-3: a run that failed after the owner was written, then went on in another Immich, and the undo agreed with the second
        self.two(favorited=1)
        made = self.applied()
        first = self.remote("A1")
        self.state_of_immich.fail[("PUT", "/api/assets")] = 500
        with self.assertRaises(errors.Fail):
            self.sync(made)
        self.state_of_immich.fail.clear()
        self.state_of_immich.owner = new_id()
        self.state_of_immich.calls.clear()
        with self.assertRaises(errors.Fail) as raised:
            self.sync(made)
        self.assertEqual(raised.exception.code, "immich_other")
        self.assertEqual(self.state_of_immich.mutations(), [])
        self.assertFalse(self.state_of_immich.assets[first]["isFavorite"])
        owners = [r["id"] for r in journal.Reading(journal.path_of(str(self.state), APPLY)) if r["op"] == "immich_owner"]
        self.assertEqual(len(owners), 1)

    def test_an_undo_that_comes_after_a_close_changes_nothing_and_leaves_the_repair_closed(self):
        # review m-E: a late Immich undo turned `closed` into `undone` and took back what the owner had given up on
        self.two(favorited=1)
        made = self.applied()
        first = self.remote("A1")
        self.sync(made)
        path = Path(journal.path_of(str(self.state), APPLY))
        path.write_bytes(path.read_bytes() + b"\x1f\x8b\x08\x00torn" + gzip.compress(b'{"op":"xmp"}' + chr(10).encode()))
        self.undo(made, mark=False)
        apply.close_damaged(self.conn, APPLY, str(self.state))
        self.assertEqual(tuple(self.conn.execute("SELECT state, undone FROM apply").fetchone()), ("closed", 1))
        self.state_of_immich.calls.clear()
        self.undo_immich(made)
        self.assertEqual(self.state_of_immich.calls, [])
        self.assertTrue(self.state_of_immich.assets[first]["isFavorite"])
        self.assertEqual(tuple(self.conn.execute("SELECT state, undone FROM apply").fetchone()), ("closed", 1))
        self.assertEqual({r[0] for r in self.conn.execute("SELECT reason FROM apply_row WHERE apply_id=?", (APPLY,))}, {"closed"})

    def test_an_immich_undo_of_a_log_that_is_gone_says_so_and_does_not_mark_the_repair_undone(self):
        # M4 review I-1: no log is not an empty log when the index has its length
        self.two(favorited=1)
        made = self.applied()
        first = self.remote("A1")
        self.sync(made)
        self.assertTrue(self.state_of_immich.assets[first]["isFavorite"])
        self.undo(made, mark=False)
        Path(journal.path_of(str(self.state), APPLY)).unlink()
        result = self.undo_immich(made)
        self.assertTrue(result["journalDamaged"])
        self.assertNotEqual(tuple(self.conn.execute("SELECT undone FROM apply").fetchone()), (1,))
        # nothing neo set was taken back from a log nobody can read
        self.assertTrue(self.state_of_immich.assets[first]["isFavorite"])

    def test_the_members_of_a_big_album_are_paged_not_read_in_one_answer(self):
        # review m-6: an album of tens of thousands of pictures does not fit one 64 MiB answer
        ids = [self.state_of_immich.asset(self.icloud_library, f"{ICLOUD_PATH}/b{n}.jpg") for n in range(1203)]
        album = self.state_of_immich.album("Big", immich.marker_of(ARCHIVE_ID, "Big"), ids)
        api = self.api()
        api.capabilities()
        self.state_of_immich.calls.clear()
        self.assertEqual(api.members(album), set(ids))
        pages = [c for c in self.state_of_immich.calls if c[1] == "/api/search/metadata"]
        self.assertEqual(len(pages), 3)
        self.assertEqual([c for c in self.state_of_immich.calls if c[1].startswith("/api/albums/")], [])
        # an Immich that cannot search by album is read the old way
        self.state_of_immich.album_search = False
        old = self.api()
        old.capabilities()
        self.assertEqual(old.members(album), set(ids))


class Resume(WithImmich):
    def test_a_run_that_failed_in_the_middle_goes_on_without_taking_todays_value_for_the_old_one(self):
        self.two(favorited=1)
        made = self.applied()
        first = self.remote("A1")
        self.state_of_immich.fail[("PUT", "/api/assets")] = 500
        with self.assertRaises(errors.Fail):
            self.sync(made)
        self.assertEqual(set(self.states().values()), {"files"})
        self.state_of_immich.fail.clear()
        # as if the first call had got through before the failure
        self.state_of_immich.assets[first]["isFavorite"] = True
        self.sync(made)
        records = [r for r in journal.Reading(journal.path_of(str(self.state), APPLY)) if r["op"] == "favorite"]
        self.assertEqual([(r["id"], r["prev"]) for r in records], [(first, False)])


class Garbage(WithImmich):
    def test_whatever_immich_says_ends_in_a_value_or_a_refusal(self):
        self.two()
        made = self.applied()
        self.remote("A1")
        rng = random.Random(20261231)
        routes = [("GET", "/api/users/me"), ("GET", "/api/spec.json"), ("GET", "/api/libraries"), ("POST", "/api/search/metadata"), ("GET", "/api/albums")]
        for _ in range(max(FUZZ // 10, 30)):
            route = rng.choice(routes)
            text = rng.choice([b"null", b"[]", b"{}", b'{"assets": 5}', b'[{"id": 1}]', b'{"components": []}', b"\xff\xfe", b'{"a":' * 50, b'"' * 10])
            self.state_of_immich.override = {route: text}
            try:
                self.sync(made)
            except errors.Fail:
                pass
            self.conn.execute("UPDATE apply_row SET state='files', reason=NULL WHERE apply_id=?", (APPLY,))
        self.state_of_immich.override = {}


if __name__ == "__main__":
    unittest.main()
