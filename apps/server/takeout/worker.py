"""One run in the container neo starts: reads `/job/input.json`, reports JSON lines on stdout (`report.py`).

Modes: `survey` (look at the source folder, change nothing but the index), `import` (survey, unpack the Google Photos part into
the copy, pair the sidecars, read dates and places, then the audit), `audit` (the report again, from the index and the iCloud
archive), `plan` (the repair preview, read-only), `close` (a damaged repair is closed: the index only), `apply-files` and `undo-files` (the XMP files, the overrides and the links of a
repair: the iCloud archive and the copy are mounted read-write, no network), `immich`, `immich-undo` and `duplicates` (Immich only: the archives are
mounted read-only, the Immich container's network is joined, the key is in the input). Mounts: `/source` (always read-only), `/archive`
(the copy; read-only except for apply and undo), `/state` (the index and the undo logs), `/icloud` (the iCloud archive, read-only
except for apply and undo; only when it is reachable), `/job` (this run's folder). No network and no secret except in the Immich modes.

Exit codes: 0 done, 1 failed, 3 stopped.
"""

import gzip
import json
import logging
import os
import signal
import sys
import time
import traceback
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import apply as apply_module  # noqa: E402
import archive as archive_module  # noqa: E402
import audit  # noqa: E402
import immich as immich_module  # noqa: E402
import index  # noqa: E402
import journal as journal_module  # noqa: E402
import media  # noqa: E402
import pairing  # noqa: E402
import parts  # noqa: E402
import plan as plan_module  # noqa: E402
import report  # noqa: E402
import stacks as stacks_module  # noqa: E402
import safe  # noqa: E402
import unpack  # noqa: E402
from errors import Fail, Stopped, StopFlag  # noqa: E402

RESULT = "result.json"
ST_RDONLY = 1


def _check_identity(path, wanted, what):
    """The folder neo checked before it started the container is the one that is mounted (no swap in between)."""
    if not wanted or wanted.get("ino") is None:
        return
    info = os.stat(path)
    if (info.st_ino, info.st_dev) != (wanted["ino"], wanted["dev"]):
        raise Fail("internal", f"The {what} folder was replaced while the run started")


def _check_read_only(source, enforce=True):
    """The source is mounted read-only whatever the code does (the owner's folder is never changed): refuse a run that was
    started with it writable."""
    if enforce and not os.statvfs(source).f_flag & ST_RDONLY:
        raise Fail("internal", "The Takeout folder is not mounted read-only")


def _result(job, value):
    path = Path(job) / RESULT
    tmp = Path(job) / (RESULT + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=True, separators=(",", ":")))
    os.replace(tmp, path)


def collect_counts(conn):
    """The report's counts of the Takeout alone, from the index (so a resumed import adds up)."""
    one = lambda sql, *args: conn.execute(sql, args).fetchone()[0]  # noqa: E731
    refused = {}
    others = 0
    for status, n in conn.execute("SELECT status, count(*) FROM entry GROUP BY status"):
        if status.startswith("refused:"):
            refused[status.split(":", 1)[1]] = n
        elif status == "other":
            others += n
    files = one("SELECT count(*) FROM file WHERE kind<>'json'")
    with_date = one("SELECT count(*) FROM file WHERE kind<>'json' AND embedded_date IS NOT NULL")
    counts = {
        "files": files,
        "occurrences": one("SELECT count(*) FROM occurrence o JOIN file f ON f.sha256=o.file_sha256 WHERE f.kind<>'json'"),
        "photos": one("SELECT count(*) FROM file WHERE kind='photo'"),
        "videos": one("SELECT count(*) FROM file WHERE kind='video'"),
        "motion": one("SELECT count(*) FROM file WHERE motion=1"),
        "withDate": with_date,
        "withoutDate": files - with_date,
        "refused": refused,
        "otherFiles": others,
        "bytes": one("SELECT coalesce(sum(size), 0) FROM file"),
    }
    counts.update(pairing.counts(conn))
    return counts


STATE_RESERVE = 2**30  # spec 6.1: the index never takes the last gigabyte of neo's own disk


def _state_room(state, cfg):
    """Whether `/state` (neo's own disk) still has the reserve free; the index grows with every import."""
    reserve = int(cfg.get("stateReserveBytes", STATE_RESERVE))
    info = os.statvfs(state)
    return info.f_bavail * info.f_frsize >= reserve


def _check_index_copy(conn, wanted):
    """The index says what is in one copy: it is never used for another one (neo removes it when the copy changes)."""
    known = index.get(conn, "archive")
    if known and wanted and known != wanted:
        raise Fail("archive_other", "The index belongs to another copy")
    return known


def _audit_stage(cfg, conn, stop, icloud):
    """The audit (spec 8): the iCloud archive when the server gave one, the best dates, the report rows. Returns its summary."""
    spec = cfg.get("icloud")
    root = None
    if spec:
        _check_identity(icloud, spec, "iCloud archive")
        _check_read_only(icloud, cfg.get("requireReadOnly", True))
        root = Path(icloud)
    last = [0.0]

    def tick(done, total):
        stop.check()
        moment = time.monotonic()
        if moment - last[0] >= 1.0:
            last[0] = moment
            report.emit("progress", done=done, total=total, bytes=0, part=None, parts=None, refused=0)

    now = int(cfg.get("now") or time.time() * 1000) // 1000
    return audit.build(
        conn,
        zone=cfg.get("zone") or "UTC",
        now=now,
        icloud_root=root,
        digest=(spec or {}).get("digest"),
        copying=bool(cfg.get("icloudCopying")),
        counts=collect_counts(conn),
        stop=stop,
        tick=tick,
        stage=report.stage,
    )


def _audit(cfg, job, state, archive, icloud, conn, stop):
    started = time.monotonic()
    _check_index_copy(conn, cfg.get("archiveId"))
    if not _state_room(state, cfg):
        raise Fail("storage_full", "There is not enough free space for the index")
    summary = _audit_stage(cfg, conn, stop, icloud)
    _result(job, {"audit": summary, "counts": collect_counts(conn), "seconds": int(time.monotonic() - started)})
    report.emit("done", result=RESULT)


def _now_seconds(cfg):
    return int(cfg.get("now") or time.time() * 1000) // 1000


def _plan(cfg, job, state, icloud, conn, stop):
    """The repair preview (spec 9.3): read-only, frozen into the index with a digest."""
    started = time.monotonic()
    _check_index_copy(conn, cfg.get("archiveId"))
    spec = cfg.get("icloud")
    if not spec:
        raise Fail("report_unusable", "The iCloud archive is not reachable")
    _check_identity(icloud, spec, "iCloud archive")
    _check_read_only(icloud, cfg.get("requireReadOnly", True))
    if not _state_room(state, cfg):
        raise Fail("storage_full", "There is not enough free space for the index")
    report.stage("plan")
    last = [0.0]

    def tick(done, total):
        stop.check()
        moment = time.monotonic()
        if moment - last[0] >= 1.0:
            last[0] = moment
            report.emit("progress", done=done, total=total, bytes=0, part=None, parts=None, refused=0)

    made = plan_module.make(conn, cfg.get("options"), cfg.get("zone") or "UTC", _now_seconds(cfg), Path(icloud), stop, tick)
    _result(job, {**made, "seconds": int(time.monotonic() - started)})
    report.emit("done", result=RESULT)


def _files(cfg, job, state, archive, icloud, conn, stop, undo):
    """`apply-files` and `undo-files`: both archives are written, so both are checked to be the folders neo looked at."""
    spec = cfg.get("icloud")
    if not spec or not spec.get("digest"):
        raise Fail("internal", "The iCloud archive is not reachable")
    _check_identity(icloud, spec, "iCloud archive")
    _check_identity(archive, cfg.get("archive"), "copy")
    _check_index_copy(conn, cfg.get("archiveId"))
    if not _state_room(state, cfg):
        raise Fail("storage_full", "There is not enough free space for the index")
    started = time.monotonic()
    if undo:
        result = apply_module.undo_files(conn, cfg, state, icloud, archive, stop)
    else:
        result = apply_module.apply_files(conn, cfg, state, icloud, archive, stop, _now_seconds(cfg))
    _result(job, {**result, "seconds": int(time.monotonic() - started)})
    report.emit("done", result=RESULT)


def _close(cfg, job, state, conn):
    """`close`: a damaged repair is closed (spec 9.4). Only the index and the undo log are touched: no archive is mounted and no
    network is joined, so it does not wait for a share or for room on the disk."""
    started = time.monotonic()
    apply_id = cfg.get("applyId")
    if not isinstance(apply_id, str):
        raise Fail("internal", "No repair was given")
    result = apply_module.close_damaged(conn, apply_id, state)
    _result(job, {**result, "seconds": int(time.monotonic() - started)})
    report.emit("done", result=RESULT)


def _duplicates(cfg, job, state, conn, stop):
    """`duplicates`: what Immich says of the duplicates and the stacks neo makes (`stacks.py`). Like `immich`, no archive is mounted."""
    _check_index_copy(conn, cfg.get("archiveId"))
    spec = cfg.get("immich")
    if not isinstance(spec, dict) or not all(isinstance(spec.get(k), str) and spec[k] for k in ("url", "key")):
        raise Fail("immich_auth", "No Immich connection was given")
    started = time.monotonic()
    result = stacks_module.run(conn, cfg, state, stop, _now_seconds(cfg))
    _result(job, {**result, "seconds": int(time.monotonic() - started)})
    report.emit("done", result=RESULT)


def _immich(cfg, job, state, conn, stop, undo):
    """`immich` and `immich-undo`: Immich only. No archive is mounted; what is to be done is in the index, the key is in the input."""
    _check_index_copy(conn, cfg.get("archiveId"))
    spec = cfg.get("immich")
    if not isinstance(spec, dict) or not all(isinstance(spec.get(k), str) and spec[k] for k in ("url", "key")):
        raise Fail("immich_auth", "No Immich connection was given")
    started = time.monotonic()
    run = immich_module.run_undo if undo else immich_module.run_apply
    result = run(conn, cfg, state, stop, _now_seconds(cfg), delays=tuple(cfg.get("waits") or immich_module.WAIT))
    _result(job, {**result, "seconds": int(time.monotonic() - started)})
    report.emit("done", result=RESULT)


def _survey(cfg, job, state, source, conn):
    report.stage("survey")
    _check_identity(source, cfg.get("source"), "Takeout")
    _check_read_only(source, cfg.get("requireReadOnly", True))
    _check_index_copy(conn, cfg.get("archiveId"))
    if not _state_room(state, cfg):
        raise Fail("storage_full", "There is not enough free space for the index")
    result, _ordered = parts.survey(conn, source, int(cfg.get("now") or time.time() * 1000))
    _result(job, result)
    report.emit("done", result=RESULT)


def _write_portable(conn, root):
    """`.neo/index.jsonl.gz`: what the copy's files, places and sidecars are, so the index can be rebuilt (spec D12)."""
    tmp = Path(root) / ".neo" / "tmp" / "index.jsonl.gz"
    with gzip.open(tmp, "wt", encoding="utf-8") as out:
        for table in ("file", "occurrence", "sidecar", "album", "album_member"):
            columns = [c[1] for c in conn.execute(f"PRAGMA table_info({table})")]
            for row in conn.execute(f"SELECT * FROM {table}"):
                out.write(json.dumps({"t": table, **dict(zip(columns, row))}, ensure_ascii=True, separators=(",", ":")) + "\n")
    os.chmod(tmp, 0o640)
    os.replace(tmp, Path(root) / ".neo" / "index.jsonl.gz")


def _import(cfg, job, state, source, root, conn, stop, icloud):
    started = time.monotonic()
    wanted = cfg.get("archive") or {}
    _check_identity(source, cfg.get("source"), "Takeout")
    _check_identity(root, wanted, "copy")
    _check_read_only(source, cfg.get("requireReadOnly", True))
    if not _state_room(state, cfg):
        raise Fail("storage_full", "There is not enough free space for the index")
    report.stage("parts")
    copy = archive_module.Archive(
        root,
        archive_id=wanted.get("id"),
        identity=None,
        require_share=bool(wanted.get("requireShare")),
        reserve=int(wanted.get("reserveBytes", 256 * 1024 * 1024)),
    )
    try:
        # the index says what is in one copy: it is never reused for another folder (neo removes it when the copy changes)
        _check_index_copy(conn, copy.id)
        index.put(conn, "archive", copy.id)
        result, ordered = parts.survey(conn, source, int(cfg.get("now") or time.time() * 1000))
        for gap in result["missing"]:
            report.warning("part_missing", count=len(gap["numbers"]))
        todo = [p for p in ordered if p["status"] != "imported"]
        report.emit("count", name="parts", value=len(ordered))
        report.emit("count", name="new_parts", value=len(todo))
        report.stage("unpack")

        def trip():
            report.emit("error", code="storage_unavailable", detail="The source made no progress for 10 minutes")
            os._exit(1)

        watchdog = unpack.Watchdog(float(cfg.get("watchdogSeconds", safe.WATCHDOG_SECONDS)), trip).start()
        try:
            unpack.import_parts(conn, copy, ordered, stop, watchdog, state_room=lambda: _state_room(state, cfg))
        finally:
            watchdog.stop()
        stop.check()
        report.stage("pairing")
        pairing.run(conn)
        stop.check()
        report.stage("media")

        last = [0.0]

        def tick(done, total):
            stop.check()
            now = time.monotonic()
            if now - last[0] >= 1.0:
                last[0] = now
                report.emit("progress", done=done, total=total, bytes=0, part=None, parts=None, refused=0)

        media.run(conn, root, stop, tick)
        stop.check()
        summary = _audit_stage(cfg, conn, stop, icloud)
        stop.check()
        report.stage("finish")
        counts = collect_counts(conn)
        statuses = dict(conn.execute("SELECT status, count(*) FROM part GROUP BY status"))
        try:
            _write_portable(conn, root)
        except OSError as error:
            report.log(f"The portable copy of the index could not be written (errno {error.errno})")
        value = {
            "survey": result,
            "counts": counts,
            "partsRead": len(todo),
            "damagedParts": statuses.get("damaged", 0),
            "incompleteParts": statuses.get("incomplete", 0),
            "seconds": int(time.monotonic() - started),
            "archiveId": copy.id,
            "audit": summary,
        }
        _result(job, value)
        report.emit("done", result=RESULT)
    finally:
        copy.close()


def _detail(error):
    """What the job log shows of a failure. The log is read by API tokens and the Assistant, so it holds no name of the owner's:
    an OSError says its reason (not the path it failed on), any other failure says where in neo's own code it happened (the
    message of an exception can quote a name from the Takeout)."""
    if isinstance(error, OSError):
        return f"{type(error).__name__}: {error.strerror}"
    return report.where(error)


def main(
    job=Path("/job"),
    state=Path("/state"),
    source=Path("/source"),
    archive=Path("/archive"),
    icloud=Path("/icloud"),
    stop=None,
):
    """Returns the exit code: 0 done, 1 failed, 3 stopped."""
    logging.disable(logging.CRITICAL)
    os.umask(0o027)
    stop = stop or StopFlag()
    conn = None
    try:
        cfg = json.loads((Path(job) / "input.json").read_text())
        # whatever the input held leaves the disk as soon as it is read
        (Path(job) / "input.json").unlink(missing_ok=True)
        report.hide(*[str(v) for v in (cfg.get("secrets") or [])])
        if cfg.get("sharedState"):
            # the login user's worker keeps the index and the undo logs in neo's state: group-writable, so that neo goes on with them
            os.umask(0o007)
            journal_module.share_state()
        mode = cfg["mode"]
        try:
            conn = index.open(Path(state) / "index.sqlite", share=bool(cfg.get("sharedState")))
        except index.IndexNewer as error:
            raise Fail("index_newer", "The index was made by a newer neo") from error
        if mode == "survey":
            _survey(cfg, job, state, source, conn)
        elif mode == "import":
            _import(cfg, job, state, source, archive, conn, stop, icloud)
        elif mode == "audit":
            _audit(cfg, job, state, archive, icloud, conn, stop)
        elif mode == "plan":
            _plan(cfg, job, state, icloud, conn, stop)
        elif mode in ("apply-files", "undo-files"):
            _files(cfg, job, state, archive, icloud, conn, stop, mode == "undo-files")
        elif mode == "duplicates":
            _duplicates(cfg, job, state, conn, stop)
        elif mode == "close":
            _close(cfg, job, state, conn)
        elif mode in ("immich", "immich-undo"):
            _immich(cfg, job, state, conn, stop, mode == "immich-undo")
        else:
            raise Fail("internal", "Unknown mode")
    except Stopped:
        report.emit("error", code="stopped", detail="")
        return 3
    except Fail as error:
        report.emit("error", code=error.code, detail=report.redact(error.detail))
        return 1
    except Exception as error:  # noqa: BLE001 - the one place that turns a failure into an event
        report.emit("error", code="internal", detail=report.redact(_detail(error)))
        return 1
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass
    return 0


if __name__ == "__main__":
    _flag = StopFlag()

    def _stop(number, frame):
        # a second signal must not cut the commit short
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        _flag.set = True

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    sys.exit(main(stop=_flag))
