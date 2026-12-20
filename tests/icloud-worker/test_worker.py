"""Whole runs, as neo starts them. `events.jsonl` next to this file is what neo's parser is tested against."""

import json
import os
import signal
from pathlib import Path
from unittest.mock import patch

from pyicloud import exceptions as pe

import worker
from errors import Stopped
from fakes import Album, Case, drive_service, library, node, photo
from immich import Immich
from signin import sign_in
from test_signin import Api

FIXTURE = Path(__file__).parent / "events.jsonl"


class Account:
    def __init__(self, drive=None, photos=None, drive_error=None):
        self._drive, self.photos, self.drive_error = drive, photos, drive_error

    @property
    def drive(self):
        if self.drive_error:
            raise self.drive_error
        return self._drive


def settings(mode="sync", **over):
    return {
        "mode": mode,
        "email": "someone@example.com",
        "password": "hunter2-secret",
        "interactive": True,
        "content": {"photos": True, "drive": True, "driveFolders": []},
        "archive": {"initialised": False, "requireShare": False, "ino": None, "dev": None},
        "zone": "UTC",
        "immich": {"url": "http://immich:2283", "key": "immich-key", "library": "", "path": "/photos"},
        **over,
    }


class Runner(Case):
    def run_worker(self, account, **over):
        job = self.base / "job"
        job.mkdir(exist_ok=True)
        (job / "input.json").write_text(json.dumps(settings(**over)))

        def login(email, password, session, code_file, interactive, wait):
            if isinstance(account, BaseException):
                raise account
            return account

        code = worker.main(job, self.root, login)
        self.assertFalse((job / "input.json").exists(), "the password stays on disk")
        return code


class Run(Runner):
    def test_sync_then_the_archive_is_required(self):
        account = Account(drive_service(node("Docs", "folder", children=[node("a")])), library([photo("1")]))
        self.assertEqual(self.run_worker(account), 0)
        done = self.events("done")[0]
        self.assertEqual(done["totals"]["downloaded"], 2)
        self.assertEqual(done["totals"]["items"], 1)
        self.assertEqual(self.events("archive"), [{"event": "archive", "initialised": True}])
        self.assertTrue((self.root / "Drive/Docs/a").exists())
        self.assertNotIn("hunter2", self.out.getvalue())
        self.assertNotIn("someone@example.com", self.out.getvalue())

    def test_the_stages_come_in_order_and_the_photos_are_counted_first(self):
        account = Account(drive_service(node("Docs", "folder", children=[node("a")])), library([photo("1")]))
        self.assertEqual(self.run_worker(account), 0)
        stages = [e["name"] for e in self.events("stage")]
        self.assertEqual(stages, ["signin", "drive", "counting", "library", "albums", "finish"])

    def test_progress_says_where_the_copy_is(self):
        account = Account(
            drive_service(
                node("Docs", "folder", children=[node("deep", "folder", children=[node("a")])]),
                node("Music", "folder", children=[node("b")]),
            ),
            library([photo("1")]),
        )
        self.assertEqual(self.run_worker(account), 0)
        # the last progress line is forced at the end of the copy: the photos' month
        self.assertEqual(self.events("progress")[-1]["where"], "2026-03")
        self.assertEqual(self.events("progress")[-1]["total"], 1)

    def test_a_drive_file_is_named_by_its_top_level_folder(self):
        seen = []
        account = Account(
            drive_service(node("Docs", "folder", children=[node("deep", "folder", children=[node("a")])])),
            library(),
        )
        with patch("archive.Archive.progress", lambda self, force=False: seen.append(self.where)):
            self.run_worker(account)
        self.assertIn("Docs", seen)
        self.assertNotIn("deep", seen)

    def test_test_mode_signs_in_as_a_stage_of_its_own(self):
        account = Account(drive_service(node("Docs", "folder")), library())
        self.assertEqual(self.run_worker(account, mode="test"), 0)
        self.assertEqual([e["name"] for e in self.events("stage")], ["signin", "drive", "library"])

    def test_a_refused_drive_does_not_leave_the_photos_behind(self):
        refused = pe.PyiCloudServiceNotActivatedException("Drive not activated")
        account = Account(photos=library([photo("1")]), drive_error=refused)
        self.assertEqual(self.run_worker(account), 1)
        self.assertEqual(self.events("error")[0]["code"], "web_access_disabled")
        self.assertEqual(len(list((self.root / "Photos").rglob("*.HEIC"))), 1)

    def test_the_free_space_it_is_told_to_keep_stops_the_copy(self):
        account = Account(drive_service(node("a")), library([photo("1")]))
        wanted = {**settings()["archive"], "reserveBytes": 2**60}
        self.assertEqual(self.run_worker(account, archive=wanted), 1)
        self.assertEqual(self.events("error")[0]["code"], "storage_full")
        self.assertFalse((self.root / "Drive/a").exists())

    def test_errors_are_codes_without_secrets_or_urls(self):
        failure = RuntimeError("hunter2-secret at https://apple.example/x?token=abc for someone@example.com")
        self.assertEqual(self.run_worker(Account(drive_service(), library()), content={"photos": True}), 0)
        self.assertEqual(self.run_worker(failure), 1)
        error = self.events("error")[0]
        self.assertEqual(error["code"], "internal")
        for secret in ("hunter2", "apple.example", "someone@"):
            self.assertNotIn(secret, error["detail"])

    def test_a_file_error_of_the_run_names_no_file(self):
        # the job log shows the detail, and a file name there is the owner's (a photo's, a Drive document's)
        failure = PermissionError(13, "Permission denied", "/archive/Drive/Tax/2024-secret-return.pdf")
        self.assertEqual(self.run_worker(failure), 1)
        detail = self.events("error")[0]["detail"]
        self.assertNotIn("secret-return", detail)
        self.assertNotIn("/archive", detail)
        self.assertIn("Permission denied", detail)
        moved = OSError(18, "Invalid cross-device link", "/archive/a.heic", None, "/archive/.neo/tmp/b")
        self.assertEqual(self.run_worker(moved), 1)
        self.assertNotIn("/archive", self.events("error")[-1]["detail"])

    def test_stop_saves_what_was_copied_and_says_so(self):
        first = node("a")
        second = node("b")

        def stop(**kwargs):
            os.kill(os.getpid(), signal.SIGTERM)

        second.open = stop
        before = signal.signal(signal.SIGTERM, worker._stop)
        self.addCleanup(signal.signal, signal.SIGTERM, before)
        self.addCleanup(signal.signal, signal.SIGINT, signal.getsignal(signal.SIGINT))
        self.assertEqual(self.run_worker(Account(drive_service(first, second), library())), 3)
        self.assertEqual(self.events("error")[0]["code"], "stopped")
        self.assertIn("Drive/a", json.loads((self.root / ".neo/files.json").read_text()))
        self.assertFalse(list((self.root / ".neo/tmp").iterdir()))
        self.assertTrue(issubclass(Stopped, BaseException) and not issubclass(Stopped, Exception))

    def test_test_mode_looks_and_writes_nothing(self):
        account = Account(drive_service(node("Docs", "folder"), node("file")), library(streams=[Album("s", "A", [])]))
        self.assertEqual(self.run_worker(account, mode="test"), 0)
        self.assertEqual(self.events("drive-folders")[0]["names"], ["Docs"])
        self.assertEqual(self.events("probe")[0]["sharedAlbums"], 1)
        self.assertFalse(list(self.root.iterdir()))

    def test_immich_maps_only_the_photos_folder_and_needs_no_apple_account(self):
        (self.root / ".neo").mkdir()
        assets = {
            "x": {"path": "Photos/2026/01/x.jpg", "favorite": True},
            "y": {"path": "Photos/2026/01/y.jpg", "favorite": False},
            "h": {"path": "Hidden/2026/01/h.jpg", "favorite": False},
        }
        albums = {"al": {"name": "Trip", "members": ["x", "y", "h"]}}
        (self.root / ".neo/library.json").write_text(json.dumps({"assets": assets, "albums": albums}))
        calls, made = [], []

        def api(client, method, path, body=None):
            calls.append((method, path, body))
            if path == "/users/me":
                return {"id": "me"}
            if path == "/libraries":
                return {"id": "lib"} if method == "POST" else []
            if path == "/search/metadata":
                found = [
                    {"id": "X", "originalPath": "/photos/2026/01/x.jpg"},
                    {"id": "other", "originalPath": "/elsewhere/y.jpg"},
                ]
                return {"assets": {"items": found}}
            if path == "/albums":
                if method == "POST":
                    made.append(dict(id="new", **body))
                    return made[0]
                return made
            if path == "/albums/new/assets":
                return [{"success": False, "error": "duplicate"}]

        with patch.object(Immich, "api", api), patch("immich.time.sleep"):
            with patch.object(Immich, "__init__", lambda self, url, key: setattr(self, "sleep", lambda s: None)):
                self.assertEqual(self.run_worker(None, mode="immich", password=None, email=None), 0)
                self.assertEqual(self.run_worker(None, mode="immich", password=None, email=None), 0)
        self.assertEqual(self.events("immich-done")[0]["pending"], 1)
        self.assertEqual(len(made), 1)
        self.assertIn(("PUT", "/assets/X", {"isFavorite": True}), calls)
        self.assertIn(("PUT", "/albums/new/assets", {"ids": ["X"]}), calls)
        self.assertNotIn("DELETE", [method for method, _, _ in calls])

    def test_immich_errors_have_their_own_codes(self):
        import requests

        answers = [requests.ConnectionError("no"), type("R", (), {"status_code": 401})()]
        with patch("immich.requests.request", side_effect=answers):
            for expected in ("immich_unreachable", "immich_auth"):
                self.run_worker(None, mode="immich-test")
                self.assertEqual(self.events("error")[-1]["code"], expected)


class Protocol(Runner):
    """The events neo parses. Regenerate with `UPDATE_EVENTS=1` after a deliberate change."""

    def sign_in_with_a_typo(self):
        typed = ["000000", "123456"]
        sign_in("a@b.c", "pw", self.base, self.base / "typed", True, 5, service=Api(mfa=True),
                sleep=lambda s: (self.base / "typed").write_text(typed.pop(0)))

    def test_the_fixture_has_the_shape_of_what_the_worker_says(self):
        account = Account(drive_service(node("new", "hologram")), library([photo("1")]))
        self.run_worker(account, content={"photos": True, "drive": True, "driveFolders": []})
        self.run_worker(account, mode="test")
        self.run_worker(RuntimeError("x"))
        self.sign_in_with_a_typo()
        with patch.object(Immich, "sync", return_value=0):
            self.run_worker(account, mode="immich")
        seen = {}
        for event in self.events():
            seen.setdefault(event["event"], event)
        if os.environ.get("UPDATE_EVENTS"):
            FIXTURE.write_text("".join(json.dumps(e) + "\n" for e in seen.values()))
        kept = {e["event"]: e for e in map(json.loads, FIXTURE.read_text().splitlines())}
        for name, event in seen.items():
            self.assertEqual(sorted(kept[name]), sorted(event), name)


del Run.test_sync_then_the_archive_is_required  # inherited twice otherwise
