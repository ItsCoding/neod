import json
import os
import unittest
from pathlib import Path
from unittest import mock

import dupes
import errors
import immich
import journal
import stacks
from fake_immich import KEY, Server, new_id
from test_audit import NOW, Case

ICLOUD_PATH = "/external/icloud/Photos"
GOOGLE_PATH = "/external/google"
RUN = "e" * 19 + "1"


def sha1_of(n):
    return f"{n:040x}"


class WithStacks(Case):
    def setUp(self):
        super().setUp()
        self.state = Path(self._tmp.name) / "state"
        self.state.mkdir()
        self.cm = Server()
        self.server = self.cm.__enter__()
        self.addCleanup(self.cm.__exit__, None, None, None)
        self.fake = self.server.state
        self.library = self.fake.library(ICLOUD_PATH)

    def fixture(self, name, result):
        """What the worker wrote is what the server's schema reads (`events.test.ts` reads these files)."""
        path = Path(__file__).parent / f"result-{name}.json"
        text = json.dumps(dict(result, seconds=0), indent=1, sort_keys=True) + "\n"
        if os.environ.get("NEO_WRITE_FIXTURES") == "1":
            path.write_text(text)
        self.assertEqual(path.read_text(), text)

    def api(self):
        return immich.Immich(self.server.url, KEY, sleep=lambda s: None, interval=0)

    def spec(self):
        return {"url": self.server.url, "key": KEY, "library": "", "path": ICLOUD_PATH, "googlePath": GOOGLE_PATH}

    def remote(self, key):
        """The asset Immich has for an iCloud asset of the archive."""
        return self.fake.asset(self.library, f"{ICLOUD_PATH}/{key}.JPG")

    def built(self):
        dupes.build(self.conn, NOW)
        return str(NOW * 1000)

    def cfg(self, action, **extra):
        return {"action": action, "archiveId": "a" * 20, "immich": self.spec(), **extra}

    def run_action(self, action, stop=None, api=None, **extra):
        return stacks.run(self.conn, self.cfg(action, **extra), str(self.state), stop or errors.StopFlag(), NOW, api=api or self.api())

    def run_row(self, run_id=RUN):
        return tuple(self.conn.execute("SELECT state, undone FROM stack_run WHERE id=?", (run_id,)).fetchone())

    def writes(self):
        return [c for c in self.fake.calls if c[0] in ("PUT", "DELETE") or (c[0] == "POST" and c[1] not in ("/api/assets/bulk-upload-check", "/api/search/metadata"))]


class Check(WithStacks):
    def test_it_counts_what_immich_has_already_and_whose_it_is_and_changes_nothing(self):
        self.google("g1", "IMG_1.JPG")
        self.google("g2", "IMG_2.JPG")
        self.google("g3", "IMG_3.JPG")
        for n, sha in enumerate(("g1", "g2", "g3")):
            self.conn.execute("UPDATE file SET sha1=? WHERE sha256=?", (sha1_of(n + 1), sha))
        # g1 is in neo's iCloud library, g2 was uploaded from a phone, g3 is not in Immich
        self.fake.asset(self.library, f"{ICLOUD_PATH}/IMG_1.JPG", checksum=sha1_of(1))
        self.fake.asset(self.fake.library("/external/phone"), "/external/phone/IMG_2.JPG", checksum=sha1_of(2))
        self.fake.duplicates = [{"duplicateId": new_id(), "assets": [{"id": new_id()}, {"id": new_id()}]}]
        result = self.run_action("check")
        self.assertEqual((result["files"], result["have"], result["neo"], result["other"]), (3, 2, 1, 1))
        self.assertEqual((result["duplicateGroups"], result["duplicateAssets"]), (1, 2))
        meta = dict(self.conn.execute("SELECT key, value FROM dupe_meta WHERE key LIKE 'immich.%'"))
        self.assertEqual((meta["immich.have"], meta["immich.other"], meta["immich.checked_at"]), ("2", "1", str(NOW * 1000)))
        self.assertEqual(self.writes(), [])
        self.fixture("duplicates-check", result)

    def test_a_json_is_not_looked_up(self):
        self.lonely("x")
        self.run_action("check")
        asked = [c for c in self.fake.calls if c[1] == "/api/assets/bulk-upload-check"]
        self.assertEqual(asked, [])

    def test_an_immich_that_cannot_look_up_files_is_said_before_anything_is_asked(self):
        self.fake.upload_check = False
        with self.assertRaises(errors.Fail) as raised:
            self.run_action("check")
        self.assertEqual(raised.exception.code, "immich_failed")
        self.assertEqual([c for c in self.fake.calls if c[1] == "/api/assets/bulk-upload-check"], [])

    def test_an_immich_without_a_duplicates_list_leaves_those_counts_empty(self):
        self.google("g1", "IMG_1.JPG")
        self.fake.fail[("GET", "/api/duplicates")] = 404
        result = self.run_action("check")
        self.assertIsNone(result["duplicateGroups"])

    def test_the_files_are_asked_about_a_batch_at_a_time(self):
        for n in range(stacks.CHECK_BATCH + 5):
            self.google(f"{n:064x}", f"IMG_{n}.JPG")
            self.conn.execute("UPDATE file SET sha1=? WHERE sha256=?", (sha1_of(n), f"{n:064x}"))
        self.run_action("check")
        sizes = [len(c[2]["assets"]) for c in self.fake.calls if c[1] == "/api/assets/bulk-upload-check"]
        self.assertEqual(sizes, [stacks.CHECK_BATCH, 5])


class Stack(WithStacks):
    def two_groups(self):
        a = self.asset("A", "IMG_1.JPG", sha="aa", created=1_500_000_000)
        b = self.asset("B", "IMG_1 2.JPG", sha="aa", created=1_600_000_000)
        self.google("gg", "g.jpg")
        self.conn.execute("INSERT INTO match(file_sha256, asset_id, rule, ambiguous) VALUES('gg',?,1,0)", (b,))
        self.conn.execute("INSERT INTO best(file_sha256, date, source, confidence, conflict) VALUES('gg',1,'google','high',0)")
        return a, b

    def test_the_most_trusted_member_is_the_primary_and_the_stack_is_made_once(self):
        self.two_groups()
        ids = {key: self.remote(key) for key in ("A", "B")}
        built = self.built()
        result = self.run_action("stack", runId=RUN, builtAt=built)
        self.assertEqual((result["groups"], result["stacked"], result["assets"]), (1, 1, 2))
        posts = [c for c in self.fake.calls if c[0] == "POST" and c[1] == "/api/stacks"]
        self.assertEqual(posts[0][2]["assetIds"], [ids["B"], ids["A"]])
        [stack] = self.fake.stacks.values()
        self.assertEqual(stack["primaryAssetId"], ids["B"])
        self.assertEqual(self.run_row(), ("done", 0))
        records = [r["op"] for r in journal.Reading(journal.path_of(str(self.state), RUN))]
        self.assertEqual(records, ["immich_owner", "stack_intent", "stack"])
        # nothing of an asset was changed: only the stack call
        self.assertEqual([c[1] for c in self.writes()], ["/api/stacks"])
        self.fixture("duplicates-stack", result)

    def test_a_run_is_refused_when_the_groups_were_looked_for_again_since_the_page_showed_them(self):
        self.two_groups()
        self.remote("A")
        self.remote("B")
        built = self.built()
        dupes.build(self.conn, NOW + 60)
        with self.assertRaises(errors.Fail) as raised:
            self.run_action("stack", runId=RUN, builtAt=built)
        self.assertEqual(raised.exception.code, "plan_stale")
        self.assertEqual(self.writes(), [])
        self.assertIsNone(self.conn.execute("SELECT 1 FROM stack_run").fetchone())

    def test_a_group_that_immich_holds_one_of_or_has_stacked_already_is_left_alone(self):
        self.asset("A", "a.JPG", sha="aa")
        self.asset("B", "b.JPG", sha="aa")
        self.asset("C", "c.JPG", sha="bb")
        self.asset("D", "d.JPG", sha="bb")
        self.remote("A")
        c = self.remote("C")
        d = self.remote("D")
        # C and D are in a stack someone made
        self.fake.calls.clear()
        stack_id = new_id()
        for i in (c, d):
            self.fake.assets[i]["stack"] = {"id": stack_id, "primaryAssetId": c, "assetCount": 2}
        result = self.run_action("stack", runId=RUN, builtAt=self.built())
        self.assertEqual((result["stacked"], result["notInImmich"], result["alreadyStacked"]), (0, 1, 1))
        self.assertEqual(self.writes(), [])

    def test_a_group_immich_refuses_does_not_end_the_run(self):
        self.asset("A", "a.JPG", sha="aa")
        self.asset("B", "b.JPG", sha="aa")
        self.remote("A")
        self.remote("B")
        self.fake.fail[("POST", "/api/stacks")] = 400
        result = self.run_action("stack", runId=RUN, builtAt=self.built())
        self.assertEqual((result["stacked"], result["refused"]), (0, 1))
        self.assertEqual(self.run_row(), ("done", 0))

    def test_a_refused_key_ends_the_run_as_failed(self):
        self.asset("A", "a.JPG", sha="aa")
        self.asset("B", "b.JPG", sha="aa")
        self.remote("A")
        self.remote("B")
        self.fake.fail[("POST", "/api/stacks")] = 401
        with self.assertRaises(errors.Fail) as raised:
            self.run_action("stack", runId=RUN, builtAt=self.built())
        self.assertEqual(raised.exception.code, "immich_auth")
        self.assertEqual(self.run_row(), ("failed", 0))

    def test_a_stop_ends_the_run_as_stopped_and_it_can_be_taken_back(self):
        for n in range(3):
            self.asset(f"A{n}", f"a{n}.JPG", sha=f"{n:02x}")
            self.asset(f"B{n}", f"b{n}.JPG", sha=f"{n:02x}")
            self.remote(f"A{n}")
            self.remote(f"B{n}")
        built = self.built()
        flag = errors.StopFlag()
        real = immich.Immich.request

        def stopping(self_, method, path, *args, **kw):
            answer = real(self_, method, path, *args, **kw)
            if method == "POST" and path == "/stacks":
                flag.set = True
            return answer

        with mock.patch.object(immich.Immich, "request", stopping):
            with self.assertRaises(errors.Stopped):
                self.run_action("stack", runId=RUN, builtAt=built, stop=flag)
        self.assertEqual(self.run_row(), ("stopped", 0))
        self.assertEqual(len(self.fake.stacks), 1)
        result = self.run_action("unstack", runId=RUN)
        self.assertEqual(result["unstacked"], 1)
        self.assertEqual(self.fake.stacks, {})

    def test_a_run_id_is_used_once(self):
        self.asset("A", "a.JPG", sha="aa")
        self.asset("B", "b.JPG", sha="aa")
        self.remote("A")
        self.remote("B")
        built = self.built()
        self.run_action("stack", runId=RUN, builtAt=built)
        with self.assertRaises(errors.Fail):
            self.run_action("stack", runId=RUN, builtAt=built)

    def test_an_immich_that_cannot_stack_is_said_before_anything_changes(self):
        self.asset("A", "a.JPG", sha="aa")
        self.asset("B", "b.JPG", sha="aa")
        self.fake.stacks_api = False
        with self.assertRaises(errors.Fail) as raised:
            self.run_action("stack", runId=RUN, builtAt=self.built())
        self.assertEqual(raised.exception.code, "immich_failed")
        self.assertEqual(self.writes(), [])


class Unstack(WithStacks):
    def stacked(self):
        self.asset("A", "a.JPG", sha="aa")
        self.asset("B", "b.JPG", sha="aa")
        ids = (self.remote("A"), self.remote("B"))
        self.run_action("stack", runId=RUN, builtAt=self.built())
        self.fake.calls.clear()
        return ids

    def test_only_the_stacks_neo_made_are_taken_apart_and_no_asset_is_touched(self):
        a, b = self.stacked()
        # someone else's stack, with other assets
        x, y = self.fake.asset(self.library, f"{ICLOUD_PATH}/X.JPG"), self.fake.asset(self.library, f"{ICLOUD_PATH}/Y.JPG")
        theirs = new_id()
        self.fake.stacks[theirs] = {"id": theirs, "primaryAssetId": x, "assetIds": [x, y]}
        for i in (x, y):
            self.fake.assets[i]["stack"] = {"id": theirs, "primaryAssetId": x, "assetCount": 2}
        result = self.run_action("unstack", runId=RUN)
        self.assertEqual((result["unstacked"], result["left"]), (1, 0))
        self.fixture("duplicates-unstack", result)
        self.assertEqual(list(self.fake.stacks), [theirs])
        self.assertTrue(all(c[1].startswith("/api/stacks/") for c in self.writes()))
        self.assertIn(a, self.fake.assets)
        self.assertIn(b, self.fake.assets)
        self.assertEqual(self.run_row(), ("undone", 1))
        # again: nothing happens
        self.fake.calls.clear()
        again = self.run_action("unstack", runId=RUN)
        self.assertEqual(again["unstacked"], 0)
        self.assertEqual(self.writes(), [])

    def test_a_stack_someone_added_to_is_left_as_it_is(self):
        a, b = self.stacked()
        extra = self.fake.asset(self.library, f"{ICLOUD_PATH}/Z.JPG")
        [stack_id] = list(self.fake.stacks)
        self.fake.stacks[stack_id]["assetIds"].append(extra)
        result = self.run_action("unstack", runId=RUN)
        self.assertEqual((result["unstacked"], result["left"]), (0, 1))
        self.assertEqual(self.writes(), [])

    def test_a_stack_that_was_taken_apart_by_the_owner_is_counted_not_an_error(self):
        a, b = self.stacked()
        for i in (a, b):
            self.fake.assets[i]["stack"] = None
        self.fake.stacks.clear()
        result = self.run_action("unstack", runId=RUN)
        self.assertEqual((result["already"], result["unstacked"]), (1, 0))
        self.assertEqual(self.run_row(), ("undone", 1))

    def test_an_asset_the_owner_deleted_is_counted(self):
        a, b = self.stacked()
        del self.fake.assets[a]
        result = self.run_action("unstack", runId=RUN)
        self.assertEqual(result["gone"], 1)

    def test_another_immich_is_refused_before_anything_changes(self):
        self.stacked()
        self.fake.owner = new_id()
        with self.assertRaises(errors.Fail) as raised:
            self.run_action("unstack", runId=RUN)
        self.assertEqual(raised.exception.code, "immich_other")
        self.assertEqual(self.writes(), [])
        self.assertEqual(self.run_row(), ("done", 0))

    def test_a_stack_made_with_another_id_than_the_log_says_is_not_neos(self):
        a, b = self.stacked()
        [stack_id] = list(self.fake.stacks)
        # the owner took it apart and stacked the same two again: not the stack neo made
        self.fake.stacks.pop(stack_id)
        again = new_id()
        self.fake.stacks[again] = {"id": again, "primaryAssetId": a, "assetIds": [a, b]}
        for i in (a, b):
            self.fake.assets[i]["stack"] = {"id": again, "primaryAssetId": a, "assetCount": 2}
        result = self.run_action("unstack", runId=RUN)
        # the stack the log names is gone: the one that is there now is the owner's
        self.assertEqual((result["unstacked"], result["already"]), (0, 1))
        self.assertEqual(self.writes(), [])
        self.assertIn(again, self.fake.stacks)

    def test_a_damaged_log_takes_back_what_it_can_and_does_not_mark_the_run_undone(self):
        self.stacked()
        path = Path(journal.path_of(str(self.state), RUN))
        data = bytearray(path.read_bytes())
        data[len(data) // 2] ^= 0x10
        path.write_bytes(bytes(data))
        result = self.run_action("unstack", runId=RUN)
        self.assertTrue(result["journalDamaged"])
        self.assertEqual(self.run_row()[1], 0)

    def test_a_run_that_stopped_before_it_stacked_leaves_nothing_to_take_apart(self):
        self.asset("A", "a.JPG", sha="aa")
        self.asset("B", "b.JPG", sha="aa")
        self.remote("A")
        self.remote("B")
        built = self.built()
        real = immich.Immich.request

        def dying(self_, method, path, *args, **kw):
            if method == "POST" and path == "/stacks":
                raise errors.Fail("immich_unreachable", "x")
            return real(self_, method, path, *args, **kw)

        with mock.patch.object(immich.Immich, "request", dying):
            with self.assertRaises(errors.Fail):
                self.run_action("stack", runId=RUN, builtAt=built)
        self.assertEqual(self.run_row(), ("failed", 0))
        result = self.run_action("unstack", runId=RUN)
        self.assertEqual((result["already"], result["unstacked"]), (1, 0))
        self.assertEqual(self.run_row(), ("undone", 1))


class Review(WithStacks):
    """M4 review round 1."""

    def two(self):
        self.asset("A", "a.JPG", sha="aa")
        self.asset("B", "b.JPG", sha="aa")
        return self.remote("A"), self.remote("B")

    # I-2
    def test_a_stack_the_owner_made_after_immich_refused_neos_is_the_owners(self):
        a, b = self.two()
        self.fake.fail[("POST", "/api/stacks")] = 400
        result = self.run_action("stack", runId=RUN, builtAt=self.built())
        self.assertEqual(result["refused"], 1)
        records = [r["op"] for r in journal.Reading(journal.path_of(str(self.state), RUN))]
        self.assertEqual(records, ["immich_owner", "stack_intent", "stack_refused"])
        del self.fake.fail[("POST", "/api/stacks")]
        theirs = new_id()
        self.fake.stacks[theirs] = {"id": theirs, "primaryAssetId": b, "assetIds": [b, a]}
        for i in (a, b):
            self.fake.assets[i]["stack"] = {"id": theirs, "primaryAssetId": b, "assetCount": 2}
        self.fake.calls.clear()
        result = self.run_action("unstack", runId=RUN)
        self.assertEqual((result["unstacked"], result["already"]), (0, 1))
        self.assertIn(theirs, self.fake.stacks)
        self.assertEqual(self.writes(), [])
        self.assertEqual(self.run_row(), ("undone", 1))

    def failing_after(self, made, status=502):
        """POST /stacks ends in a failure, after Immich made the stack (`made`) or before."""
        real = immich.Immich.request

        def failing(self_, method, path, *args, **kw):
            if method == "POST" and path == "/stacks":
                if made:
                    real(self_, method, path, *args, **kw)
                raise errors.Fail("immich_failed", "Immich answered HTTP %d on /stacks" % status, status)
            return real(self_, method, path, *args, **kw)

        return mock.patch.object(immich.Immich, "request", failing)

    def records(self):
        return [r["op"] for r in journal.Reading(journal.path_of(str(self.state), RUN))]

    # m-I
    def test_a_stack_the_owner_made_after_neos_request_failed_is_the_owners(self):
        a, b = self.two()
        with self.failing_after(False, 500):
            result = self.run_action("stack", runId=RUN, builtAt=self.built())
        self.assertEqual((result["stacked"], result["refused"]), (0, 1))
        self.assertEqual(self.records(), ["immich_owner", "stack_intent", "stack_refused"])
        theirs = new_id()
        self.fake.stacks[theirs] = {"id": theirs, "primaryAssetId": a, "assetIds": [a, b]}
        for i in (a, b):
            self.fake.assets[i]["stack"] = {"id": theirs, "primaryAssetId": a, "assetCount": 2}
        result = self.run_action("unstack", runId=RUN)
        self.assertEqual((result["unstacked"], result["already"]), (0, 1))
        self.assertIn(theirs, self.fake.stacks)

    def test_a_gateway_that_gave_up_says_nothing_about_immich_so_nothing_is_recorded(self):
        for status in (502, 503, 504):
            with self.subTest(status=status):
                self.tearDown()
                self.setUp()
                a, b = self.two()
                with self.failing_after(False, status):
                    result = self.run_action("stack", runId=RUN, builtAt=self.built())
                self.assertEqual((result["stacked"], result["refused"], result["undecided"]), (0, 0, 1))
                self.assertEqual(self.records(), ["immich_owner", "stack_intent"])
                # Immich finishes after the gateway gave up: the take-apart finds the stack by its cover
                late = new_id()
                self.fake.stacks[late] = {"id": late, "primaryAssetId": a, "assetIds": [a, b]}
                for i in (a, b):
                    self.fake.assets[i]["stack"] = {"id": late, "primaryAssetId": a, "assetCount": 2}
                result = self.run_action("unstack", runId=RUN)
                self.assertEqual(result["unstacked"], 1)
                self.assertNotIn(late, self.fake.stacks)

    def test_a_failed_request_that_immich_cannot_be_asked_about_is_left_unrecorded(self):
        self.two()
        self.fake.stacks_search = False
        with self.failing_after(False, 500):
            result = self.run_action("stack", runId=RUN, builtAt=self.built())
        self.assertEqual(result["refused"], 1)
        self.assertEqual(self.records(), ["immich_owner", "stack_intent"])

    # m-1
    def test_a_stack_whose_cover_the_owner_changed_is_the_owners_now(self):
        a, b = self.two()
        self.run_action("stack", runId=RUN, builtAt=self.built())
        [stack_id] = list(self.fake.stacks)
        other = [x for x in (a, b) if x != self.fake.stacks[stack_id]["primaryAssetId"]][0]
        self.fake.stacks[stack_id]["primaryAssetId"] = other
        self.fake.calls.clear()
        result = self.run_action("unstack", runId=RUN)
        self.assertEqual((result["unstacked"], result["left"]), (0, 1))
        self.assertIn(stack_id, self.fake.stacks)
        self.assertEqual(self.writes(), [])

    # m-2
    def test_the_recorded_stack_is_found_by_its_id_whether_or_not_the_asset_says_it_is_stacked(self):
        a, b = self.two()
        self.run_action("stack", runId=RUN, builtAt=self.built())
        for i in (a, b):
            # an Immich that leaves the field out of an asset
            self.fake.assets[i].pop("stack", None)
        result = self.run_action("unstack", runId=RUN)
        self.assertEqual((result["unstacked"], result["already"], result["left"]), (1, 0, 0))
        self.assertEqual(self.fake.stacks, {})

    def test_a_stack_the_asset_does_not_mention_but_whose_cover_is_there_is_not_stacked_over(self):
        a, b = self.two()
        c = self.fake.asset(self.library, f"{ICLOUD_PATH}/c.JPG")
        theirs = new_id()
        # the owner's stack has A as its cover; the asset's own answer leaves the field out
        for i in (a, b, c):
            self.fake.assets[i].pop("stack", None)
        self.fake.stacks[theirs] = {"id": theirs, "primaryAssetId": a, "assetIds": [a, c]}
        self.fake.calls.clear()
        result = self.run_action("stack", runId=RUN, builtAt=self.built())
        self.assertEqual((result["stacked"], result["alreadyStacked"]), (0, 1))
        self.assertEqual(self.writes(), [])

    def test_an_intent_without_a_record_is_found_by_its_cover_and_checked(self):
        a, b = self.two()
        # a kill between the request and its record: the stack is there, the log has the intent only
        self.run_action("stack", runId=RUN, builtAt=self.built())
        path = Path(journal.path_of(str(self.state), RUN))
        path.unlink()
        self.conn.execute("DELETE FROM log_mark WHERE id=?", (RUN,))
        log = journal.Journal(str(self.state), RUN, self.conn)
        log.append([{"op": "immich_owner", "id": self.fake.owner}, {"op": "stack_intent", "primary": a, "assets": [a, b]}])
        log.close()
        [stack_id] = list(self.fake.stacks)
        self.fake.stacks[stack_id]["primaryAssetId"] = a
        result = self.run_action("unstack", runId=RUN)
        self.assertEqual(result["unstacked"], 1)

    def test_an_intent_without_a_record_and_without_an_answer_to_look_by_is_left_not_called_taken_apart(self):
        a, b = self.two()
        self.run_action("stack", runId=RUN, builtAt=self.built())
        self.fake.stacks_search = False
        path = Path(journal.path_of(str(self.state), RUN))
        path.unlink()
        self.conn.execute("DELETE FROM log_mark WHERE id=?", (RUN,))
        log = journal.Journal(str(self.state), RUN, self.conn)
        log.append([{"op": "immich_owner", "id": self.fake.owner}, {"op": "stack_intent", "primary": a, "assets": [a, b]}])
        log.close()
        for i in (a, b):
            self.fake.assets[i].pop("stack", None)
        result = self.run_action("unstack", runId=RUN)
        # neo cannot tell: it says so and the run stays open for another try
        self.assertEqual((result["unknown"], result["left"], result["already"], result["unstacked"]), (1, 0, 0, 0))
        self.assertEqual(self.run_row(), ("done", 0))
        self.assertEqual(len(self.fake.stacks), 1)

    # m-3
    def test_a_list_of_similar_pictures_that_cannot_be_read_leaves_those_counts_empty_not_the_whole_look(self):
        self.google("g1", "IMG_1.JPG")
        self.conn.execute("UPDATE file SET sha1=? WHERE sha256='g1'", (sha1_of(1),))
        self.fake.asset(self.library, f"{ICLOUD_PATH}/IMG_1.JPG", checksum=sha1_of(1))
        real = immich.Immich.request

        def refusing(self_, method, path, *args, **kw):
            if path == "/duplicates":
                raise errors.Fail("immich_failed", "The answer is too large")
            return real(self_, method, path, *args, **kw)

        with mock.patch.object(immich.Immich, "request", refusing):
            result = self.run_action("check")
        self.assertEqual((result["have"], result["duplicateGroups"], result["duplicateAssets"]), (1, None, None))
        self.assertEqual(self.conn.execute("SELECT value FROM dupe_meta WHERE key='immich.duplicateGroups'").fetchone()[0], "")

    # round 2, I-A: Immich answers 400 "Not found or no ... access", not 404, for something that is not there
    def test_a_stack_the_owner_took_apart_by_hand_does_not_end_the_take_apart_of_the_others(self):
        self.asset("A", "a.JPG", sha="aa")
        self.asset("B", "b.JPG", sha="aa")
        self.asset("C", "c.JPG", sha="cc")
        self.asset("D", "d.JPG", sha="cc")
        for key in ("A", "B", "C", "D"):
            self.remote(key)
        self.run_action("stack", runId=RUN, builtAt=self.built())
        first, second = list(self.fake.stacks)
        for asset_id in self.fake.stacks[first]["assetIds"]:
            self.fake.assets[asset_id]["stack"] = None
        del self.fake.stacks[first]
        result = self.run_action("unstack", runId=RUN)
        self.assertEqual((result["unstacked"], result["already"]), (1, 1))
        self.assertEqual(self.fake.stacks, {})
        self.assertEqual(self.run_row(), ("undone", 1))
        self.assertIn(second, [c[1].split("/")[-1] for c in self.fake.calls if c[0] == "DELETE"])

    def test_a_400_that_is_not_about_something_missing_is_still_an_error(self):
        a, b = self.two()
        self.run_action("stack", runId=RUN, builtAt=self.built())
        [stack_id] = list(self.fake.stacks)
        self.fake.fail[("GET", f"/api/stacks/{stack_id}")] = 400
        with self.assertRaises(errors.Fail) as raised:
            self.run_action("unstack", runId=RUN)
        self.assertEqual(raised.exception.code, "immich_failed")
        self.assertEqual(self.run_row(), ("done", 0))

    # m-A
    def test_an_answer_that_may_have_come_after_the_stack_was_made_is_not_a_refusal_and_the_stack_can_be_taken_apart(self):
        a, b = self.two()
        real = immich.Immich.request

        def lost(self_, method, path, *args, **kw):
            answer = real(self_, method, path, *args, **kw)
            if method == "POST" and path == "/stacks":
                raise errors.Fail("immich_failed", "Immich answered HTTP 502", 502)
            return answer

        with mock.patch.object(immich.Immich, "request", lost):
            result = self.run_action("stack", runId=RUN, builtAt=self.built())
        # Immich is asked at once which stack has the cover, and the one that is there is recorded as made
        self.assertEqual((result["stacked"], result["assets"], result["refused"]), (1, 2, 0))
        self.assertEqual(self.records(), ["immich_owner", "stack_intent", "stack"])
        self.assertEqual(len(self.fake.stacks), 1)
        undone = self.run_action("unstack", runId=RUN)
        self.assertEqual(undone["unstacked"], 1)
        self.assertEqual(self.fake.stacks, {})

    # m-C
    def test_an_immich_that_ignores_the_cover_filter_does_not_make_every_group_stacked_already(self):
        a, b = self.two()
        c = self.fake.asset(self.library, f"{ICLOUD_PATH}/c.JPG")
        d = self.fake.asset(self.library, f"{ICLOUD_PATH}/d.JPG")
        theirs = new_id()
        self.fake.stacks[theirs] = {"id": theirs, "primaryAssetId": c, "assetIds": [c, d]}
        self.fake.stacks_filter_ignored = True
        result = self.run_action("stack", runId=RUN, builtAt=self.built())
        self.assertEqual((result["stacked"], result["alreadyStacked"]), (1, 0))
        self.assertIn(theirs, self.fake.stacks)

    # m-D
    def test_with_no_field_and_no_answer_about_covers_nothing_is_stacked_and_the_group_is_counted_undecided(self):
        for i in self.two():
            self.fake.assets[i].pop("stack", None)
        self.fake.stacks_search = False
        self.fake.calls.clear()
        result = self.run_action("stack", runId=RUN, builtAt=self.built())
        self.assertEqual((result["stacked"], result["undecided"]), (0, 1))
        self.assertEqual(self.writes(), [])
        self.assertEqual(self.run_row(), ("done", 0))

    # m-F
    def test_a_list_of_similar_pictures_that_does_not_answer_in_time_leaves_those_counts_empty_too(self):
        self.google("g1", "IMG_1.JPG")
        self.conn.execute("UPDATE file SET sha1=? WHERE sha256='g1'", (sha1_of(1),))
        self.fake.asset(self.library, f"{ICLOUD_PATH}/IMG_1.JPG", checksum=sha1_of(1))
        real = immich.Immich.request

        def slow(self_, method, path, *args, **kw):
            if path == "/duplicates":
                raise errors.Fail("immich_unreachable", "Immich did not answer (ReadTimeout)")
            return real(self_, method, path, *args, **kw)

        with mock.patch.object(immich.Immich, "request", slow):
            result = self.run_action("check")
        self.assertEqual((result["have"], result["duplicateGroups"]), (1, None))

    # I-1
    def test_a_stacking_log_that_is_gone_does_not_mark_the_run_taken_apart(self):
        self.two()
        self.run_action("stack", runId=RUN, builtAt=self.built())
        Path(journal.path_of(str(self.state), RUN)).unlink()
        result = self.run_action("unstack", runId=RUN)
        self.assertTrue(result["journalDamaged"])
        # not taken apart, and not offered again: what neo could find was taken apart, the rest it cannot find
        self.assertEqual(self.run_row(), ("damaged", 0))
        self.assertEqual(len(self.fake.stacks), 1)


class Garbage(WithStacks):
    def test_whatever_immich_says_ends_in_a_value_or_a_refusal(self):
        self.asset("A", "a.JPG", sha="aa")
        self.asset("B", "b.JPG", sha="aa")
        self.remote("A")
        self.remote("B")
        self.google("g1", "IMG_1.JPG")
        self.conn.execute("UPDATE file SET sha1=? WHERE sha256='g1'", (sha1_of(1),))
        built = self.built()
        for route in (("POST", "/api/assets/bulk-upload-check"), ("GET", "/api/duplicates"), ("POST", "/api/stacks")):
            for answer in (b"null", b"[]", b"{}", b'{"results": 5}', b"[1,2]", b'{"id": "x"}', b"not json"):
                self.fake.override[route] = answer
                for action, extra in (("check", {}), ("stack", {"runId": new_id().replace("-", "")[:20], "builtAt": built})):
                    try:
                        self.run_action(action, **extra)
                    except errors.Fail:
                        pass
        self.assertTrue(True)


if __name__ == "__main__":
    unittest.main()
