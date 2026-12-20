"""Whole runs, as neo starts them. `events.jsonl` next to this file is what neo's parser is tested against."""

import contextlib
import gzip
import hashlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import craft
import errors
import index
import report
import worker
from test_icloud_read import DIGEST, Archive

FIXTURE = Path(__file__).parent / "events.jsonl"
RESULT_FIXTURE = Path(__file__).parent / "result-import.json"
ORDER = ["stage", "progress", "count", "refused", "warning", "log", "archive", "error", "done"]


class Run(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        root = Path(self.dir.name)
        self.job, self.state, self.source, self.copy = (root / n for n in ("job", "state", "source", "copy"))
        for d in (self.job, self.state, self.source, self.copy):
            d.mkdir()
        self.stop = errors.StopFlag()
        report._secrets.clear()

    def tearDown(self):
        self.dir.cleanup()

    def start(self, mode="import", icloud_dir=None, **over):
        cfg = {"mode": mode, "requireReadOnly": False, "archive": {"id": None, "reserveBytes": 0}}
        cfg.update(over)
        (self.job / "input.json").write_text(json.dumps(cfg))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = worker.main(self.job, self.state, self.source, self.copy, icloud_dir or Path("/nonexistent"), stop=self.stop)
        lines = [json.loads(line) for line in out.getvalue().splitlines() if line.startswith("{")]
        return code, lines

    def events(self, lines, name):
        return [line for line in lines if line["event"] == name]


class Survey(Run):
    def test_a_survey_writes_its_result_and_nothing_else(self):
        craft.zip_part(self.source / "takeout-20261220T101500Z-001.zip", craft.takeout_files())
        code, lines = self.start("survey", now=5)
        self.assertEqual(code, 0)
        self.assertEqual(lines[-1], {"event": "done", "result": "result.json"})
        result = json.loads((self.job / "result.json").read_text())
        self.assertEqual(result["at"], 5)
        self.assertEqual(result["parts"][0]["status"], "new")
        self.assertFalse((self.job / "input.json").exists())
        # nothing in the copy, nothing in the source
        self.assertEqual(list(self.copy.iterdir()), [])
        self.assertEqual([p.name for p in self.source.iterdir()], ["takeout-20261220T101500Z-001.zip"])

    def test_the_names_of_the_owner_are_in_the_result_file_only(self):
        craft.zip_part(self.source / "takeout-20261220T101500Z-001.zip", craft.takeout_files())
        (self.source / "my secret holiday.txt").write_bytes(b"x")
        _code, lines = self.start("survey")
        self.assertNotIn("secret holiday", json.dumps(lines))
        self.assertIn("secret holiday", (self.job / "result.json").read_text())

    def test_a_source_that_is_not_read_only_is_refused(self):
        code, lines = self.start("survey", requireReadOnly=True)
        self.assertEqual(code, 1)
        self.assertEqual(self.events(lines, "error")[0]["code"], "internal")
        self.assertIn("read-only", self.events(lines, "error")[0]["detail"])

    def test_a_folder_that_was_replaced_is_refused(self):
        code, lines = self.start("survey", source={"ino": 1, "dev": 1})
        self.assertEqual(code, 1)
        self.assertEqual(self.events(lines, "error")[0]["code"], "internal")


class StateRoom(Run):
    """neo's own disk keeps its reserve: the index grows with every import (spec 6.1)."""

    def low_state(self, free_after):
        """`os.statvfs` where the state folder has `free_after[i]` bytes free on its i-th call (the last value for the rest)."""
        real = os.statvfs
        calls = []

        def statvfs(path):
            if str(path) != str(self.state):
                return real(path)
            calls.append(path)
            free = free_after[min(len(calls), len(free_after)) - 1]
            return os.statvfs_result((4096, 4096, 10**9, free // 4096, free // 4096, 0, 0, 0, 0, 255))

        return mock.patch.object(os, "statvfs", statvfs)

    def test_a_survey_without_room_for_the_index_is_refused(self):
        craft.zip_part(self.source / "takeout-20261220T101500Z-001.zip", craft.takeout_files())
        with self.low_state([10**6]):
            code, lines = self.start("survey", stateReserveBytes=10**9)
        self.assertEqual(code, 1)
        self.assertEqual(self.events(lines, "error")[0]["code"], "storage_full")

    def test_an_import_without_room_for_the_index_does_not_start(self):
        craft.zip_part(self.source / "takeout-20261220T101500Z-001.zip", craft.takeout_files())
        with self.low_state([10**6]):
            code, lines = self.start("import", stateReserveBytes=10**9)
        self.assertEqual(code, 1)
        self.assertEqual(self.events(lines, "error")[0]["code"], "storage_full")
        self.assertEqual(self.events(lines, "stage"), [])

    def test_an_import_stops_with_what_it_has_when_the_index_runs_out_of_room(self):
        craft.zip_part(self.source / "takeout-20261220T101500Z-001.zip", craft.takeout_files())
        # room at the start, none from the first commit on
        with self.low_state([10**12, 10**6]):
            code, lines = self.start("import", stateReserveBytes=10**9)
        self.assertEqual(code, 1)
        self.assertEqual(self.events(lines, "error")[0]["code"], "storage_full")
        conn = index.open(self.state / "index.sqlite")
        try:
            self.assertGreater(conn.execute("SELECT count(*) FROM file").fetchone()[0], 0)
        finally:
            conn.close()

    def test_a_survey_of_an_index_that_belongs_to_another_copy_is_refused(self):
        conn = index.open(self.state / "index.sqlite")
        index.put(conn, "archive", "a" * 20)
        conn.commit()
        conn.close()
        code, lines = self.start("survey", archiveId="b" * 20)
        self.assertEqual(code, 1)
        self.assertEqual(self.events(lines, "error")[0]["code"], "archive_other")

    def test_a_survey_of_the_copys_own_index_is_fine(self):
        conn = index.open(self.state / "index.sqlite")
        index.put(conn, "archive", "a" * 20)
        conn.commit()
        conn.close()
        code, _lines = self.start("survey", archiveId="a" * 20)
        self.assertEqual(code, 0)


class Import(Run):
    def test_an_import_end_to_end(self):
        craft.zip_part(self.source / "takeout-20261220T101500Z-001.zip", craft.takeout_files())
        code, lines = self.start("import", now=5)
        self.assertEqual(code, 0, lines)
        stages = [e["name"] for e in self.events(lines, "stage")]
        self.assertEqual(stages, ["parts", "unpack", "pairing", "media", "audit", "finish"])
        archive = self.events(lines, "archive")[0]["id"]
        self.assertEqual(json.loads((self.copy / ".neo-takeout").read_text()), {"id": archive})
        result = json.loads((self.job / "result.json").read_text())
        counts = result["counts"]
        self.assertEqual((counts["files"], counts["photos"], counts["videos"]), (3, 2, 1))
        self.assertEqual(counts["occurrences"], 4)
        self.assertEqual((counts["albums"], counts["sidecarMatched"], counts["sidecarUnmatched"]), (1, 4, 0))
        self.assertEqual(counts["otherFiles"], 0)
        self.assertEqual(result["archiveId"], archive)
        self.assertEqual(result["partsRead"], 1)
        self.assertTrue((self.copy / ".neo" / "index.jsonl.gz").exists())
        self.assertEqual(list((self.copy / ".neo" / "tmp").iterdir()), [])
        self.assertFalse((self.job / "input.json").exists())
        # what neo's parser (`results.test.ts`) is tested against; the run's own numbers are fixed
        fixed = dict(result, seconds=0, archiveId="0" * 20)
        text = json.dumps(fixed, indent=1, sort_keys=True) + "\n"
        if os.environ.get("NEO_WRITE_FIXTURES") == "1":
            RESULT_FIXTURE.write_text(text)
        self.assertEqual(RESULT_FIXTURE.read_text(), text)

    def test_a_second_import_adds_nothing_and_a_third_part_adds_only_what_is_new(self):
        craft.zip_part(self.source / "takeout-20261220T101500Z-001.zip", craft.takeout_files())
        _c, lines = self.start("import")
        archive = self.events(lines, "archive")[0]["id"]
        code, lines = self.start("import", archive={"id": archive, "reserveBytes": 0})
        self.assertEqual(code, 0)
        self.assertEqual(self.events(lines, "archive"), [])
        self.assertEqual(json.loads((self.job / "result.json").read_text())["partsRead"], 0)
        craft.zip_part(self.source / "takeout-20261220T101500Z-002.zip", {"Takeout/Google Photos/Photos from 2017/new.jpg": craft.takeout_files()[f"Takeout/Google Photos/Photos from 2015/IMG_0002.jpg"] + b"n"})
        code, lines = self.start("import", archive={"id": archive, "reserveBytes": 0})
        self.assertEqual(code, 0)
        result = json.loads((self.job / "result.json").read_text())
        self.assertEqual((result["partsRead"], result["counts"]["files"]), (1, 4))

    def test_a_stop_ends_with_3_and_what_was_done_stays(self):
        craft.zip_part(self.source / "takeout-20261220T101500Z-001.zip", {f"Takeout/Google Photos/Photos from 2015/{i}.jpg": craft.takeout_files()["Takeout/Google Photos/Photos from 2015/IMG_0002.jpg"] + bytes([i]) for i in range(20)})
        import unpack

        real = unpack.Ingestor._write
        calls = []

        def stopping(self_, *a, **k):
            result = real(self_, *a, **k)
            calls.append(1)
            if len(calls) == 5:
                self.stop.set = True
            return result

        with mock.patch.object(unpack.Ingestor, "_write", stopping):
            code, lines = self.start("import")
        self.assertEqual(code, 3)
        self.assertEqual(self.events(lines, "error")[0]["code"], "stopped")
        conn = index.open(self.state / "index.sqlite")
        self.assertEqual(conn.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        self.assertEqual(conn.execute("SELECT count(*) FROM file").fetchone()[0], 5)
        conn.close()
        self.assertEqual(list((self.copy / ".neo" / "tmp").iterdir()), [])

    def test_a_copy_that_is_another_imports_is_refused_with_its_code(self):
        (self.copy / ".neo-takeout").write_text(json.dumps({"id": "f" * 20}))
        code, lines = self.start("import")
        self.assertEqual(code, 1)
        self.assertEqual(self.events(lines, "error")[0]["code"], "archive_other")

    def test_an_index_of_another_copy_is_not_reused(self):
        craft.zip_part(self.source / "takeout-20261220T101500Z-001.zip", craft.takeout_files())
        self.start("import")
        other = Path(self.dir.name) / "other"
        other.mkdir()
        self.copy = other
        code, lines = self.start("import")
        self.assertEqual((code, self.events(lines, "error")[0]["code"]), (1, "archive_other"))

    def test_a_copy_with_other_content_is_refused(self):
        (self.copy / "holiday.jpg").write_bytes(b"x")
        code, lines = self.start("import")
        self.assertEqual(self.events(lines, "error")[0]["code"], "archive_not_empty")
        self.assertEqual(code, 1)

    def test_a_newer_index_is_refused(self):
        conn = index.open(self.state / "index.sqlite")
        conn.execute(f"PRAGMA user_version={index.SCHEMA_VERSION + 1}")
        conn.close()
        code, lines = self.start("import")
        self.assertEqual(code, 1)
        self.assertEqual(self.events(lines, "error")[0]["code"], "index_newer")

    def test_an_unknown_mode_and_a_crash_are_events_not_tracebacks(self):
        code, lines = self.start("nonsense")
        self.assertEqual((code, self.events(lines, "error")[0]["code"]), (1, "internal"))
        with mock.patch.object(worker.parts, "survey", side_effect=KeyError("boom")):
            code, lines = self.start("survey")
        self.assertEqual((code, self.events(lines, "error")[0]["code"]), (1, "internal"))

    def test_an_error_names_the_reason_not_the_path(self):
        error = OSError(13, "Permission denied", "/source/Takeout/Google Photos/holiday 2019/IMG_1.jpg")
        with mock.patch.object(worker.parts, "survey", side_effect=error):
            code, lines = self.start("survey")
        text = json.dumps(lines)
        self.assertIn("Permission denied", text)
        self.assertNotIn("holiday", text)

    def test_the_message_of_another_failure_is_not_in_the_event(self):
        with mock.patch.object(worker.parts, "survey", side_effect=KeyError("holiday 2019/IMG_1.jpg")):
            code, lines = self.start("survey")
        detail = self.events(lines, "error")[0]["detail"]
        self.assertNotIn("holiday", detail)
        self.assertIn("KeyError", detail)

    def test_a_disk_that_is_full_ends_with_storage_full(self):
        craft.zip_part(self.source / "takeout-20261220T101500Z-001.zip", craft.takeout_files())
        with mock.patch.object(os, "statvfs", lambda p: os.statvfs_result((4096, 4096, 100, 0, 0, 0, 0, 0, 0, 255))):
            code, lines = self.start("import", archive={"id": None, "reserveBytes": 1})
        self.assertEqual(self.events(lines, "error")[0]["code"], "storage_full")
        self.assertEqual(code, 1)

    def test_nothing_the_worker_said_names_a_file(self):
        craft.zip_part(self.source / "takeout-20261220T101500Z-001.zip", craft.takeout_files())
        _code, lines = self.start("import")
        said = json.dumps(lines)
        for name in ("IMG_0001", "VID_0003", "Trip to Rome", "Photos from 2015", "takeout-2026"):
            self.assertNotIn(name, said)

    def test_a_secret_is_hidden_in_every_line(self):
        report.hide("s3cret-key-123")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            report.log("the key is s3cret-key-123 here")
        self.assertNotIn("s3cret", out.getvalue())


JPEG = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00" + b"A" * 400 + b"\xff\xd9"
OTHER_SIZE = len(b"\xff\xd8\xff\xe0\x00\x10JFIF\x00" + b"B" * 300 + b"\xff\xd9")
NOW = 1_800_000_000_000


class AuditBase(Run):
    """A Takeout, an iCloud archive that holds the same photos, and the way to start a mode against both."""

    def setUp(self):
        super().setUp()
        craft.zip_part(self.source / "takeout-20261220T101500Z-001.zip", craft.takeout_files())
        self.archive = Archive(self.dir.name)
        self.archive.original("A1", name="IMG_0001.jpg", data=JPEG, created="2015-01-01T00:00:00+00:00", month="2015/01")
        self.archive.original("A2", name="IMG_0002.JPG", data=b"\xff\xd8" + b"C" * (OTHER_SIZE - 2), created="2015-01-02T00:00:00+00:00", month="2015/01")
        self.archive.original("A3", name="ONLY_ICLOUD.JPG", data=b"\xff\xd8" + b"D" * 50, created="2016-05-05T00:00:00+00:00", month="2016/05")
        self.root = self.archive.save()
        self.spec = {"digest": DIGEST}

    def meta(self):
        conn = index.open(self.state / "index.sqlite")
        try:
            return dict(conn.execute("SELECT key, value FROM audit_meta").fetchall())
        finally:
            conn.close()

    def with_icloud(self, mode, **cfg):
        cfg.setdefault("icloud", self.spec)
        cfg.setdefault("now", NOW)
        return self.start(mode, icloud_dir=self.root, **cfg)

class Audit(AuditBase):
    """The audit as the last steps of an import and as a mode of its own."""

    def test_an_import_ends_with_the_audit(self):
        code, lines = self.with_icloud("import", zone="Europe/Zurich")
        self.assertEqual(code, 0, lines)
        self.assertEqual([e["name"] for e in self.events(lines, "stage")], ["parts", "unpack", "pairing", "media", "icloud", "audit", "finish"])
        result = json.loads((self.job / "result.json").read_text())
        self.assertEqual(result["audit"], {"icloud": "ok", "copying": False, "zoneFallback": False})
        meta = self.meta()
        self.assertEqual(
            {k: meta[k] for k in ("match.both", "match.rule1", "match.rule2", "only.google", "only.icloud", "list.date_differs", "icloud.assets", "complete", "icloud.status", "zone")},
            {"match.both": "2", "match.rule1": "1", "match.rule2": "1", "only.google": "1", "only.icloud": "1", "list.date_differs": "1", "icloud.assets": "3", "complete": "1", "icloud.status": "ok", "zone": "Europe/Zurich"},
        )
        self.assertEqual((meta["takeout.files"], meta["year.2015"], meta["year.2016"]), ("3", "2", "1"))
        self.assertNotIn("IMG_0001", json.dumps(lines))

    def test_the_audit_mode_alone_gives_the_same_report_and_changes_nothing_else(self):
        self.with_icloud("import")
        first = self.meta()
        before = sorted(p.name for p in self.copy.rglob("*"))
        code, lines = self.with_icloud("audit")
        self.assertEqual(code, 0, lines)
        self.assertEqual([e["name"] for e in self.events(lines, "stage")], ["icloud", "audit"])
        self.assertEqual(self.meta(), first)
        self.assertEqual(sorted(p.name for p in self.copy.rglob("*")), before)
        result = json.loads((self.job / "result.json").read_text())
        self.assertEqual(result["audit"]["icloud"], "ok")
        self.assertEqual(result["counts"]["files"], 3)

    def test_without_an_icloud_archive_the_takeout_is_audited_alone(self):
        self.start("import", now=NOW)
        code, lines = self.start("audit", now=NOW)
        self.assertEqual(code, 0, lines)
        self.assertEqual([e["name"] for e in self.events(lines, "stage")], ["audit"])
        meta = self.meta()
        self.assertEqual((meta["icloud.status"], meta["complete"], meta["list.google_no_date"], meta["list.only_google"]), ("none", "1", "3", "0"))
        self.assertNotIn("match.both", meta)

    def test_an_icloud_archive_without_assets_is_said_not_shown_as_zeros(self):
        (Path(self.dir.name) / "e").mkdir()
        empty = Archive(Path(self.dir.name) / "e").save()
        code, lines = self.start("import", icloud_dir=empty, icloud=self.spec, now=NOW)
        self.assertEqual(code, 0, lines)
        self.assertIn({"event": "warning", "code": "icloud_no_assets"}, lines)
        meta = self.meta()
        self.assertEqual((meta["icloud.assets"], meta["icloud.status"]), ("0", "empty"))
        # nothing to compare with: no "only in Google" list that would hold the whole Takeout
        self.assertEqual(meta["list.only_google"], "0")
        self.assertNotIn("match.both", meta)
        self.assertEqual(json.loads((self.job / "result.json").read_text())["audit"]["icloud"], "empty")

    def test_an_archive_with_many_originals_missing_is_incomplete_and_says_how_many(self):
        for n in range(3):
            (self.root / self.archive.assets[f"A{n + 1}"]["path"]).unlink()
        code, lines = self.with_icloud("import")
        self.assertEqual(code, 0, lines)
        meta = self.meta()
        self.assertEqual((meta["icloud.status"], meta["icloud.no_file"], meta["icloud.assets"]), ("incomplete", "3", "3"))
        self.assertNotEqual(meta["list.only_google"], "0")

    def test_the_wrong_account_is_not_read_and_the_audit_still_finishes(self):
        code, lines = self.with_icloud("import", icloud={"digest": "e" * 20})
        self.assertEqual(code, 0, lines)
        self.assertEqual(json.loads((self.job / "result.json").read_text())["audit"]["icloud"], "other")
        self.assertEqual(self.meta()["icloud.status"], "other")

    def test_an_icloud_run_during_the_audit_is_remembered(self):
        self.with_icloud("import", icloudCopying=True)
        self.assertEqual(self.meta()["copying"], "1")

    def test_a_stop_in_the_audit_ends_with_3_and_the_next_run_completes(self):
        self.start("import", now=NOW)
        self.stop.set = True
        code, _lines = self.with_icloud("audit")
        self.assertEqual(code, 3)
        self.assertNotIn("complete", self.meta())
        self.stop.set = False
        code, lines = self.with_icloud("audit")
        self.assertEqual(code, 0, lines)
        self.assertEqual(self.meta()["complete"], "1")

    def test_the_icloud_share_vanishing_fails_the_run_and_is_not_remembered(self):
        self.start("import", now=NOW)
        with mock.patch("media.read", side_effect=OSError(5, "Input/output error")):
            code, lines = self.with_icloud("audit")
        self.assertEqual(code, 1)
        self.assertEqual(self.events(lines, "error")[0]["code"], "storage_unavailable")
        self.assertNotIn("complete", self.meta())

    def test_an_icloud_folder_that_is_replaced_is_refused(self):
        code, lines = self.with_icloud("audit", icloud={"digest": DIGEST, "ino": 1, "dev": 1})
        self.assertEqual(code, 1)
        self.assertEqual(self.events(lines, "error")[0]["code"], "internal")


class Repair(AuditBase):
    """The repair modes as neo starts them: the preview, the files, taking them back; and the result files neo's parsers are tested on."""

    def setUp(self):
        super().setUp()
        _code, lines = self.with_icloud("import", zone="UTC")
        self.archive_id = self.events(lines, "archive")[0]["id"]
        self.options = {"lowConfidence": True}

    def fixture(self, name, result):
        path = Path(__file__).parent / f"result-{name}.json"
        text = json.dumps(dict(result, seconds=0), indent=1, sort_keys=True) + "\n"
        if os.environ.get("NEO_WRITE_FIXTURES") == "1":
            path.write_text(text)
        self.assertEqual(path.read_text(), text)

    def result(self):
        return json.loads((self.job / "result.json").read_text())

    def make_plan(self):
        code, lines = self.with_icloud("plan", archiveId=self.archive_id, zone="UTC", options=self.options)
        self.assertEqual(code, 0, lines)
        return self.result(), lines

    def files(self, mode, plan, apply_id="a" * 20, **over):
        cfg = {
            "archiveId": self.archive_id,
            "planId": plan["planId"],
            "digest": plan["digest"],
            "applyId": apply_id,
            "first20": False,
            "archive": {"id": self.archive_id, "reserveBytes": 0},
            **over,
        }
        return self.with_icloud(mode, **cfg)

    def tree(self, root):
        out = {}
        for path in sorted(Path(root).rglob("*")):
            if path.is_file() and ".neo" not in path.relative_to(root).parts[:1]:
                out[str(path.relative_to(root))] = hashlib.sha256(path.read_bytes()).hexdigest()
        return out

    def test_the_preview_is_frozen_in_the_index_and_says_counts_not_names(self):
        plan, lines = self.make_plan()
        self.assertEqual([e["name"] for e in self.events(lines, "stage")], ["plan"])
        self.assertGreater(plan["rows"], 0)
        self.assertEqual(len(plan["digest"]), 64)
        self.assertNotIn("IMG_000", json.dumps(lines))
        conn = index.open(self.state / "index.sqlite")
        try:
            self.assertEqual(conn.execute("SELECT count(*) FROM plan_row WHERE plan_id=?", (plan["planId"],)).fetchone()[0], plan["rows"])
        finally:
            conn.close()
        self.fixture("plan", dict(plan, planId="0" * 20, digest="0" * 64, auditAt=0))

    def test_a_preview_changes_neither_archive(self):
        icloud, copy = self.tree(self.root), self.tree(self.copy)
        self.make_plan()
        self.assertEqual((self.tree(self.root), self.tree(self.copy)), (icloud, copy))

    def test_the_files_are_written_and_taken_back_to_the_byte(self):
        plan, _ = self.make_plan()
        before = self.tree(self.root)
        code, lines = self.files("apply-files", plan)
        self.assertEqual(code, 0, lines)
        applied = self.result()
        self.assertEqual(applied["applyId"], "a" * 20)
        self.assertGreater(applied["written"], 0)
        self.assertNotIn("IMG_000", json.dumps(lines))
        self.assertTrue((self.root / ".neo" / "overrides.json").exists())
        self.assertNotEqual(self.tree(self.root), before)
        self.assertTrue((self.state / "undo" / ("a" * 20 + ".jsonl.gz")).exists())
        self.assertFalse((self.copy / ".neo" / "tmp").exists() and list((self.copy / ".neo" / "tmp").iterdir()))
        self.fixture("apply-files", dict(applied, applyId="0" * 20))
        code, lines = self.files("undo-files", plan, markUndone=True)
        self.assertEqual(code, 0, lines)
        undone = self.result()
        self.assertEqual(undone["damaged"], 0)
        self.assertFalse(undone["journalDamaged"])
        self.assertEqual(self.tree(self.root), before)
        self.assertFalse((self.root / ".neo" / "overrides.json").exists())
        self.fixture("undo-files", dict(undone, applyId="0" * 20))

    def test_a_damaged_repair_is_closed_by_a_job_that_mounts_no_archive_and_says_so_in_one_result(self):
        plan, _ = self.make_plan()
        code, lines = self.files("apply-files", plan)
        self.assertEqual(code, 0, lines)
        log = self.state / "undo" / ("a" * 20 + ".jsonl.gz")
        # bytes that are no member, with a whole member behind them: damage
        log.write_bytes(log.read_bytes() + b"\x1f\x8b\x08\x00torn" + gzip.compress(b'{"op":"xmp"}' + chr(10).encode()))
        code, lines = self.files("undo-files", plan, markUndone=True)
        self.assertEqual(code, 0, lines)
        self.assertTrue(self.result()["journalDamaged"])
        before = (self.tree(self.root), self.tree(self.copy))
        code, lines = self.start("close", archiveId=self.archive_id, applyId="a" * 20)
        self.assertEqual(code, 0, lines)
        closed = self.result()
        self.assertEqual((closed["applyId"], closed["closed"]), ("a" * 20, True))
        self.assertEqual((self.tree(self.root), self.tree(self.copy)), before)
        self.fixture("close", dict(closed, applyId="0" * 20))

    def test_a_digest_that_is_not_the_preview_changes_nothing(self):
        plan, _ = self.make_plan()
        before = self.tree(self.root)
        code, lines = self.files("apply-files", dict(plan, digest="f" * 64))
        self.assertEqual(code, 1)
        self.assertEqual(self.events(lines, "error")[0]["code"], "plan_stale")
        self.assertEqual(self.tree(self.root), before)
        self.assertFalse((self.root / ".neo" / "overrides.json").exists())

    def test_an_apply_without_the_iCloud_account_digest_is_refused(self):
        plan, _ = self.make_plan()
        code, lines = self.files("apply-files", plan, icloud=None)
        self.assertEqual(code, 1)
        self.assertEqual(self.events(lines, "error")[0]["code"], "internal")

    def test_an_apply_of_the_wrong_copy_is_refused(self):
        plan, _ = self.make_plan()
        code, lines = self.files("apply-files", plan, archiveId="9" * 20)
        self.assertEqual(code, 1)

    def test_the_immich_step_without_a_connection_says_so_and_has_no_archive(self):
        plan, _ = self.make_plan()
        self.files("apply-files", plan)
        code, lines = self.start("immich", archiveId=self.archive_id, planId=plan["planId"], applyId="a" * 20, immich={})
        self.assertEqual(code, 1)
        self.assertEqual(self.events(lines, "error")[0]["code"], "immich_auth")

    def test_the_immich_key_is_in_no_line_it_says(self):
        plan, _ = self.make_plan()
        self.files("apply-files", plan)
        key = "super-secret-immich-key-123"
        code, lines = self.start(
            "immich",
            archiveId=self.archive_id,
            planId=plan["planId"],
            applyId="a" * 20,
            immich={"url": "http://127.0.0.1:1", "key": key, "library": "", "path": "/external/icloud"},
            secrets=[key],
            waits=[0],
        )
        self.assertEqual(code, 1)
        self.assertNotIn(key, json.dumps(lines))
        self.assertIn(self.events(lines, "error")[0]["code"], ("immich_unreachable", "immich_failed", "immich_auth"))

    def test_the_duplicates_step_without_a_connection_says_so_and_has_no_archive(self):
        self.make_plan()
        code, lines = self.start("duplicates", archiveId=self.archive_id, action="check", immich={})
        self.assertEqual(code, 1)
        self.assertEqual(self.events(lines, "error")[0]["code"], "immich_auth")

    def test_the_duplicates_key_is_in_no_line_it_says_and_an_unknown_action_is_refused(self):
        self.make_plan()
        key = "super-secret-immich-key-456"
        immich = {"url": "http://127.0.0.1:1", "key": key, "library": "", "path": "/external/icloud", "googlePath": None}
        code, lines = self.start("duplicates", archiveId=self.archive_id, action="check", immich=immich, secrets=[key])
        self.assertEqual(code, 1)
        self.assertNotIn(key, json.dumps(lines))
        self.assertIn(self.events(lines, "error")[0]["code"], ("immich_unreachable", "immich_failed", "immich_auth"))
        code, lines = self.start("duplicates", archiveId=self.archive_id, action="delete", immich=immich, secrets=[key])
        self.assertEqual(code, 1)
        self.assertEqual(self.events(lines, "error")[0]["code"], "internal")

    def test_closing_needs_a_repair_that_is_there_and_no_archive(self):
        self.make_plan()
        code, lines = self.start("close", archiveId=self.archive_id, applyId="c" * 20)
        self.assertEqual(code, 1)
        self.assertEqual(self.events(lines, "error")[0]["code"], "internal")
        code, lines = self.start("close", archiveId=self.archive_id)
        self.assertEqual(code, 1)

    def test_the_input_file_is_gone_as_soon_as_it_is_read(self):
        self.make_plan()
        self.assertFalse((self.job / "input.json").exists())


class Events(Run):
    def test_every_event_is_one_json_line_under_64_kib(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            report.emit("log", message="x" * 100_000)
        line = out.getvalue()
        self.assertLess(len(line), 65_536)
        self.assertEqual(json.loads(line)["event"], "log")

    def test_the_fixture_has_one_of_each_event_and_neo_parses_it(self):
        craft.zip_part(self.source / "takeout-20261220T101500Z-001.zip", craft.takeout_files(**{"Takeout/Google Photos/x/link.jpg": b""}))
        _code, lines = self.start("import")
        # a refusal, a warning, a log line and an error, as the worker says them
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            report.refused("link")
            report.warning("part_missing", count=1)
            report.log("Something to know")
            report.emit("error", code="storage_full", detail="There is not enough free space for the next file")
        lines += [json.loads(line) for line in out.getvalue().splitlines()]
        picked = {}
        for line in lines:
            picked.setdefault(line["event"], line)
        picked["archive"] = dict(picked["archive"], id="0" * 20)
        text = "".join(json.dumps(picked[name], separators=(",", ":")) + "\n" for name in ORDER if name in picked)
        self.assertEqual(sorted(picked), sorted(ORDER))
        if os.environ.get("NEO_WRITE_FIXTURES") == "1":
            FIXTURE.write_text(text)
        self.assertEqual(FIXTURE.read_text(), text)


if __name__ == "__main__":
    unittest.main()
