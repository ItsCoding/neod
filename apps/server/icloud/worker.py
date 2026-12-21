"""One run in the container neo starts: reads `/job/input.json`, reports JSON lines on stdout.

Modes: `sync` (copy iCloud into the archive), `test` (sign in and look around, changes nothing), `immich` (hand the
archive to Immich), `immich-test` and `immich-path` (an Immich library imports a moved folder). Only the first two get Apple
credentials; only `immich*` reach Immich. `move`, `rename` and `aside` (`move.py`) move a folder on this host: no credentials, no
network.
"""

import json
import logging
import os
import signal
import sys
from pathlib import Path

import drive
import move
import photos
import report
import summary
from archive import Archive, Run
from errors import RUN_WIDE, TRANSIENT, Fail, Stopped, classify
from immich import Immich
from signin import sign_in


def _stop(number, frame):
    # A second signal must not cut the checkpoint short.
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    raise Stopped()


def _open(api, name):
    """A service of the account. Refusals that only mean something at sign-in are read as such here."""
    try:
        return getattr(api, name)
    except Exception as error:
        raise Fail(classify(error, signing_in=True), f"{type(error).__name__}: {error}") from error


def _sign_in(cfg, job, login):
    session = job / "session"
    session.mkdir(mode=0o700, exist_ok=True)
    return login(
        cfg["email"],
        cfg["password"],
        session,
        job / "code",
        cfg["interactive"],
        cfg.get("codeWaitSeconds", 300),
    )


def _test(cfg, job, login):
    report.emit("stage", name="signin")
    api = _sign_in(cfg, job, login)
    content = cfg["content"]
    if content.get("drive"):
        report.emit("stage", name="drive")
        report.emit("drive-folders", names=drive.top_folders(_open(api, "drive")))
    if content.get("photos"):
        report.emit("stage", name="library")
        report.emit("probe", **photos.probe(_open(api, "photos")))
    report.emit("done")


def _summary(archives, content):
    """What the archive holds, for the page. A failure here costs the summary, never the run."""
    try:
        first = archives[0]
        # the lists of the folders name different files (`Drive/...`, `Photos/...`), so they add up
        files = {key: entry for archive in archives for key, entry in archive.files.items()}
        index = next((a for a in archives if a.part in (None, "photos")), first).index()
        return {"summary": summary.build(files, index, content, first.fresh)}
    except Exception as error:
        report.log(f"The summary of the archive could not be made ({type(error).__name__})")
        return {}


def _open_archives(cfg, root, drive_root, photos_root):
    """The folders of the run: the one legacy folder (`archive`), or the folder of each part that is chosen (`targets`)."""
    account = cfg["email"].strip().lower()
    opened = []

    def make(path, wanted, part=None, run=None):
        identity = (wanted["ino"], wanted["dev"]) if wanted.get("ino") is not None else None
        opened.append(
            Archive(
                path,
                account,
                initialised=wanted["initialised"],
                require_share=wanted["requireShare"],
                identity=identity,
                # what neo says to keep free: much where the archive shares the disk with neo itself
                reserve=wanted.get("reserveBytes", 256 * 1024 * 1024),
                part=part,
                run=run,
            )
        )
        return opened[-1]

    try:
        if "targets" not in cfg:
            make(root, cfg["archive"])
        else:
            run = Run()
            for part, path in (("drive", drive_root), ("photos", photos_root)):
                if part in cfg["targets"]:
                    make(path, cfg["targets"][part], part, run)
    except BaseException:
        for archive in opened:
            archive.close()
        raise
    return opened


def _sync(cfg, job, root, login, drive_root=Path("/drive"), photos_root=Path("/photos")):
    content = cfg["content"]
    archives = _open_archives(cfg, root, drive_root, photos_root)
    by_part = {a.part: a for a in archives}
    # one folder holds both in the legacy layout
    drive_archive = by_part.get("drive") or by_part.get(None)
    photos_archive = by_part.get("photos") or by_part.get(None)
    archive = archives[0]
    try:
        for opened in archives:
            if opened.part is None:
                report.emit("archive", initialised=True)
            else:
                report.emit("archive", initialised=True, part=opened.part)
        report.emit("stage", name="signin")
        api = _sign_in(cfg, job, login)
        parts, failure, notes = [], None, []
        if content.get("drive"):
            parts.append(
                ("drive", lambda: drive.export(drive_archive, _open(api, "drive"), content.get("driveFolders", [])))
            )
        if content.get("photos"):
            parts.append((None, lambda: photos.export(photos_archive, _open(api, "photos"), content, cfg["zone"])))
        for stage, part in parts:
            # the photos name their own stages (counting, library, shared library, ...)
            if stage:
                report.emit("stage", name=stage)
            try:
                notes.extend(part() or [])
            except Exception as error:
                code = classify(error)
                if code in RUN_WIDE or code in TRANSIENT:
                    raise
                # Drive being refused is no reason to leave the photos behind, and the other way round.
                failure = failure or error
        archive.progress(force=True)
        if failure:
            raise failure
        report.emit("stage", name="finish")
        report.emit(
            "done",
            totals=archive.totals,
            versionsBytes=sum(a.versions_bytes() for a in archives),
            notes=notes,
            **_summary(archives, content),
        )
    finally:
        for opened in archives:
            try:
                opened.checkpoint()
            except OSError as error:
                report.log(f"The list of copied files could not be saved (errno {error.errno})")
            opened.close()


def _immich(cfg, root, check):
    immich = cfg["immich"]
    client = Immich(immich["url"], immich["key"])
    report.emit("stage", name="immich")
    if check:
        client.test(immich["library"], immich["path"].rstrip("/"))
        report.emit("done")
        return
    try:
        index = json.loads((root / ".neo" / "library.json").read_text())
    except FileNotFoundError:
        index = {"assets": {}, "albums": {}}
    pending = client.sync(
        index["assets"], index["albums"], immich["library"], immich["path"], immich.get("exclude") or ()
    )
    report.emit("immich-done", pending=pending)
    report.emit("done")


def _immich_path(cfg):
    """The Immich library that imported the old path imports the new one (the folder moved; Immich's volume changed)."""
    immich = cfg["immich"]
    client = Immich(immich["url"], immich["key"])
    report.emit("stage", name="immich")
    client.retarget(immich["library"], cfg["from"], cfg["to"])
    report.emit("done")


def _detail(error):
    """What the job log shows of a failure. An OSError carries the path it failed on (a photo's or a document's name, the
    owner's): the reason stays, the path does not."""
    if isinstance(error, OSError) and (error.filename or error.filename2):
        return f"{type(error).__name__}: {error.strerror}"
    return f"{type(error).__name__}: {error}"


def main(job=Path("/job"), root=Path("/archive"), login=sign_in, drive_root=Path("/drive"), photos_root=Path("/photos")):
    """Returns the exit code: 0 done, 1 failed, 3 stopped."""
    logging.disable(logging.CRITICAL)
    os.umask(0o027)
    try:
        cfg = json.loads((job / "input.json").read_text())
        # The password leaves the disk as soon as it is read.
        (job / "input.json").unlink(missing_ok=True)
        report.hide(cfg.get("email"), cfg.get("password"), (cfg.get("immich") or {}).get("key"))
        mode = cfg["mode"]
        if mode == "sync":
            _sync(cfg, job, root, login, drive_root, photos_root)
        elif mode == "test":
            _test(cfg, job, login)
        elif mode in ("immich", "immich-test"):
            _immich(cfg, root, check=mode == "immich-test")
        elif mode == "immich-path":
            _immich_path(cfg)
        elif mode in move.MODES:
            move.main(cfg, job)
        else:
            raise Fail("internal", "Unknown mode")
    except Stopped:
        report.emit("error", code="stopped", detail="")
        return 3
    except Exception as error:
        report.emit("error", code=classify(error), detail=report.redact(_detail(error)))
        return 1
    return 0


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    sys.exit(main())
