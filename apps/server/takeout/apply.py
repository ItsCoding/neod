"""Apply and undo of a repair, the file half (spec 9.2, 9.3): modes `apply-files` and `undo-files`.

Only neo's own files are written, never an original: the XMP next to an iCloud original (`<file>.xmp`), `.neo/overrides.json` of the iCloud
archive, and a link or copy of a Google-only file with its XMP in `Immich/<year>/<month>/` of neo's copy. Nothing under `Library/` and no
original is opened for writing; a test hashes every original before and after.

What makes it safe:
- the iCloud archive's marker is `flock`ed (the iCloud worker holds the same lock for its whole run): `icloud_busy` when it is held;
- the rows are the frozen plan's, checked against the digest; each row is checked against the files as they are now (the original is
  still there with its size, the XMP is the bytes the plan saw or already the bytes this apply makes) and a row that is not as planned
  is skipped and counted, never forced;
- the undo log (`journal.py`) of a batch is fsynced before the batch changes anything;
- every write is a temporary file in the archive's `.neo/tmp` and a rename (`fsio.py`), idempotent, so a run that is killed goes on
  at the first row that was not committed;
- a failure of the machine (disk full, share gone, I/O error) ends the run and records nothing for the rows it was on.
"""

import errno
import fcntl
import hashlib
import json
import os
import stat

import archive as archive_module
import errors
import files
import fsio
import index
import journal as journal_module
import overrides as ov
import plan as plan_module
import report
import xmp
from errors import Fail

BATCH = 200
COMMIT_ROWS = 1000
# an overrides file up to this size is written after every batch; a bigger one is rewritten whole each time, so it waits for COMMIT_ROWS
SAVE_EVERY_BATCH_BYTES = 8 * 2**20
FIRST_ROWS = 20
OVERRIDES = "overrides.json"
IMMICH_OPS = ("favorite", "visibility", "album_make", "album_add")
OVERRIDE_FIELDS = ("date", "offset", "lat", "lon", "description")
ICLOUD_FOLDERS = ("Photos", "Hidden", "Shared Albums")
MARKER = ".neo-account"
LINK_FALLBACK = (errno.EXDEV, errno.EPERM, errno.ENOTSUP, errno.EOPNOTSUPP, errno.EMLINK)


def sha_of(data):
    return None if data is None else hashlib.sha256(data).hexdigest()


def machine(error):
    """A failure of the machine, as the run's ending: the disk is full, or the share, the disk or the file system failed."""
    if error.errno in (errno.ENOSPC, errno.EDQUOT):
        return Fail("storage_full", "The disk is full")
    return Fail("storage_unavailable", f"The archive could not be written ({type(error).__name__}: {error.strerror})")


def _icloud_parts(path):
    parts = fsio.parts_of(path)
    if parts[0] not in ICLOUD_FOLDERS or len(parts) < 2:
        raise fsio.Unsafe("not in a folder of the iCloud archive")
    return parts


def _immich_parts(path):
    parts = fsio.parts_of(path)
    if parts[0] != "Immich" or len(parts) < 2:
        raise fsio.Unsafe("not in Immich/")
    return parts


def _library_parts(path):
    parts = fsio.parts_of(path)
    if parts[0] != "Library" or len(parts) < 2:
        raise fsio.Unsafe("not in Library/")
    return parts


# ---- the iCloud archive's lock ----


class Locked:
    """The iCloud archive's marker held with `flock` for the run, its `.neo` and `.neo/tmp` folders opened, its overrides read."""

    def __init__(self, root, digest):
        self.root = root
        self.marker = None
        self.neo = self.tmp = None
        try:
            self.marker = self._open_marker(digest)
            try:
                fcntl.flock(self.marker, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise Fail("icloud_busy", "iCloud is being copied") from error
            try:
                self.neo = fsio.open_dir(root, [".neo"])
                self.tmp = fsio.open_dir(root, [".neo", "tmp"], create=True)
            except (fsio.Unsafe, FileNotFoundError) as error:
                raise Fail("internal", "The iCloud archive has no .neo folder it can use") from error
            except OSError as error:
                raise machine(error) from error
        except BaseException:
            self.close()
            raise

    def _open_marker(self, digest):
        try:
            fd = os.open(os.path.join(self.root, MARKER), os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0))
        except FileNotFoundError as error:
            raise Fail("archive_missing", "The iCloud archive is not there; its disk or share may not be mounted") from error
        except OSError as error:
            raise machine(error) from error
        handle = os.fdopen(fd, "r+b")
        try:
            if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
                raise Fail("internal", "The iCloud archive's marker is not a file")
            try:
                found = json.loads(handle.read(4096))
            except ValueError:
                found = None
            if digest is not None and found != digest:
                raise Fail("internal", "The folder holds the archive of another Apple ID")
        except BaseException:
            handle.close()
            raise
        return handle

    def close(self):
        for fd in (self.neo, self.tmp):
            if fd is not None:
                os.close(fd)
        self.neo = self.tmp = None
        if self.marker is not None:
            self.marker.close()
            self.marker = None


def load_overrides(locked):
    """`{asset key: entry}` of `.neo/overrides.json`; a file that is not one of ours is read as none (the iCloud worker ignores it too)."""
    try:
        data = fsio.read_file(locked.neo, OVERRIDES, ov.FILE_CAP)
    except fsio.Unsafe as error:
        raise Fail("internal", "The overrides file of the iCloud archive is not a regular file") from error
    except fsio.TooBig as error:
        # a file the iCloud worker ignores: it is not shrunk here, and nothing is added to it
        raise ov.full() from error
    if data is None:
        return {}
    return ov.parse(data)


def save_overrides(locked, overrides):
    data = ov.encode(overrides)
    if len(data) > ov.FILE_CAP or len(overrides) > ov.ENTRIES:
        # the apply checks this before it writes anything (`_precheck_overrides`); this is the last guard
        raise ov.full()
    fsio.write_file(locked.tmp, locked.neo, OVERRIDES, data, mode=0o640, replace=True)


# ---- the plan and the apply record ----


def _meta(conn, key):
    row = conn.execute("SELECT value FROM audit_meta WHERE key=?", (key,)).fetchone()
    return row[0] if row else None


def checked_plan(conn, plan_id, digest):
    """The plan's header, once its digest, its rows and the report it was made from are what the owner confirmed: `plan_stale` when
    anything changed, `report_unusable` when the report cannot be leaned on any more."""
    head = conn.execute("SELECT digest, options, audit_at, zone, rows FROM plan WHERE id=?", (plan_id,)).fetchone()
    if head is None or head[0] != digest:
        raise Fail("plan_stale", "The plan is not the one that was confirmed")
    options = json.loads(head[1])
    if plan_module.digest_of(conn, plan_id, options, head[2], head[3]) != digest:
        raise Fail("plan_stale", "The rows of the plan changed")
    if _meta(conn, "complete") != "1" or str(head[2]) != _meta(conn, "at"):
        raise Fail("plan_stale", "The report was made again since the preview")
    if _meta(conn, "icloud.status") != "ok" or _meta(conn, "copying") == "1":
        raise Fail("report_unusable", "The report cannot be relied on")
    return {"digest": head[0], "options": options, "audit_at": head[2], "zone": head[3], "rows": head[4]}


def start_apply(conn, apply_id, plan_id, now, first20):
    row = conn.execute("SELECT plan_id, undone, first20, state FROM apply WHERE id=?", (apply_id,)).fetchone()
    conn.execute("BEGIN")
    try:
        if row is None:
            conn.execute(
                "INSERT INTO apply(id, plan_id, created, finished, first20, state, undone, counts) VALUES(?,?,?,NULL,?,'running',0,'{}')",
                (apply_id, plan_id, now, 1 if first20 else 0),
            )
        elif row[0] != plan_id or row[1]:
            raise Fail("plan_stale", "This apply belongs to another plan or was undone")
        elif row[3] in ("undoing", "damaged"):
            raise Fail("plan_stale", "This repair is being taken back, or its undo log is damaged: it cannot be gone on with")
        else:
            conn.execute("UPDATE apply SET state='running', finished=NULL WHERE id=?", (apply_id,))
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    index.commit(conn)


def _rows_to_do(conn, plan_id, apply_id, first20, after):
    """The next rows of the plan this apply has not done: not by this apply (a skipped one is final, a failed one is tried again) and
    not by an apply of the same plan that is not undone."""
    limit = f" AND p.seq<{FIRST_ROWS}" if first20 else ""
    return conn.execute(
        "SELECT p.seq, p.kind, p.key, p.path, p.size, p.date, p.date_offset, p.lat, p.lon, p.description, p.xmp_sha, p.target FROM plan_row p"
        " WHERE p.plan_id=? AND p.seq>?" + limit +
        " AND NOT EXISTS (SELECT 1 FROM apply_row r JOIN apply a ON a.id=r.apply_id WHERE a.plan_id=p.plan_id AND r.seq=p.seq"
        " AND ((r.apply_id=? AND r.state IN ('files','applied','pending','skipped'))"
        " OR (r.apply_id<>? AND a.undone=0 AND r.state IN ('files','applied','pending'))))"
        " ORDER BY p.seq LIMIT ?",
        (plan_id, after, apply_id, apply_id, BATCH),
    ).fetchall()


class Row:
    """One row of the plan as the worker works on it."""

    def __init__(self, raw):
        (self.seq, self.kind, self.key, self.path, self.size, self.date, self.offset, self.lat, self.lon, self.description, self.xmp_sha, self.target) = raw

    @property
    def change(self):
        out = {}
        if self.date is not None:
            out.update(date=self.date, offset=self.offset)
        if self.lat is not None and self.lon is not None:
            out.update(lat=self.lat, lon=self.lon)
        if self.description is not None:
            out["description"] = self.description
        return out


class Skip(Exception):
    """A row that is not as planned: the reason is counted, the row is not done."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


class Prepared:
    """What one row will do: the records of the undo log (written before anything is done), the changes, and the descriptors that
    were opened to check it (closed when it is over, done or not)."""

    def __init__(self, row):
        self.row = row
        self.records = []
        # what is done before the files are (the overrides, so that a sidecar is never there without its correction), and the files
        self.early = []
        self.steps = []
        self.fds = []

    def own(self, fd):
        self.fds.append(fd)
        return fd

    def close(self):
        for fd in self.fds:
            try:
                os.close(fd)
            except OSError:
                pass
        self.fds.clear()


class Work:
    """What the run needs of both archives."""

    def __init__(self, cfg, state, locked, overrides, archive, archive_tmp):
        self.cfg = cfg
        self.state = state
        self.locked = locked
        self.overrides = overrides
        self.budget = ov.Budget(overrides)
        self.archive = archive
        self.archive_tmp = archive_tmp
        self.apply_id = cfg["applyId"]
        self.counts = {"unchanged": 0, "written": 0, "links": 0, "copies": 0, "bytes": 0, "skipped": {}}
        self.dirty = False


# ---- one iCloud row ----


def _prepare_icloud(work, row):
    prepared = Prepared(row)
    change = row.change
    if not change:
        return prepared
    try:
        parts = _icloud_parts(row.path)
        folder = prepared.own(fsio.open_dir(work.locked.root, parts[:-1]))
        info = fsio.stat_file(folder, parts[-1])
        name = parts[-1] + ".xmp"
        if info is None or (row.size is not None and info.st_size != row.size):
            raise Skip("original_changed")
        current = fsio.read_file(folder, name, xmp.CAP)
        new = xmp.build(current, change)
    except FileNotFoundError as error:
        prepared.close()
        raise Skip("original_changed") from error
    except fsio.TooBig as error:
        prepared.close()
        raise Skip("xmp_unreadable") from error
    except fsio.Unsafe as error:
        prepared.close()
        raise Skip("unsafe") from error
    except ValueError as error:
        prepared.close()
        raise Skip("xmp_unreadable") from error
    except BaseException:
        prepared.close()
        raise
    # the bytes the plan saw, or already the bytes this apply makes (a run that was killed after the write)
    if sha_of(current) != row.xmp_sha and sha_of(current) != sha_of(new):
        prepared.close()
        raise Skip("xmp_changed")
    if current != new:
        prepared.records.append(
            {"op": "xmp", "root": "icloud", "seq": row.seq, "path": "/".join(parts[:-1] + [name]), "prev": journal_module.b64(current), "new": sha_of(new)}
        )
        prepared.steps.append(lambda: _write_xmp(work, folder, name, new))
    entry = {k: change[k] for k in OVERRIDE_FIELDS if k in change}
    previous = work.overrides.get(row.key)
    merged = {**(previous or {}), **entry, "apply": work.apply_id}
    if previous != merged:
        work.budget.take(row.key, previous, merged)
        prepared.records.append({"op": "override", "key": row.key, "prev": previous, "new": merged})
        prepared.early.append(lambda: _set_override(work, row.key, merged))
    return prepared


def _write_xmp(work, folder, name, data):
    fsio.write_file(work.locked.tmp, folder, name, data, mode=0o640, replace=True)
    work.counts["written"] += 1


def _set_override(work, key, entry):
    work.overrides[key] = entry
    work.dirty = True


# ---- one Google-only row ----


def _same_content(src_info, target_info, target_dir, target_name, sha):
    """Whether the file in `Immich/` is the Google-only file: one inode with it (a hard link), or the same content."""
    if (src_info.st_ino, src_info.st_dev) == (target_info.st_ino, target_info.st_dev):
        return True
    if target_info.st_size != src_info.st_size:
        return False
    fd = os.open(target_name, fsio.FILE, dir_fd=target_dir)
    try:
        h = hashlib.sha256()
        while True:
            block = os.read(fd, 1024 * 1024)
            if not block:
                return h.hexdigest() == sha
            h.update(block)
    finally:
        os.close(fd)


def _prepare_google(work, row):
    archive = work.archive
    if archive is None:
        raise Fail("internal", "The copy is not mounted for writing")
    prepared = Prepared(row)
    try:
        target_parts = _immich_parts(row.target)
        src_parts = _library_parts(row.path)
        if len(target_parts) != 4:
            raise fsio.Unsafe("not Immich/<year>/<month>/<name>")
        src_dir = prepared.own(fsio.open_dir(archive.root, src_parts[:-1]))
        src_fd = prepared.own(os.open(src_parts[-1], fsio.FILE, dir_fd=src_dir))
        src_info = os.fstat(src_fd)
        if not stat.S_ISREG(src_info.st_mode) or (row.size is not None and src_info.st_size != row.size):
            raise Skip("source_changed")
        sidecar = xmp.build(None, row.change)
        sidecar_name = target_parts[-1] + ".xmp"
        target_dir = prepared.own(fsio.open_dir(archive.root, target_parts[:-1], create=True))
        existing = fsio.stat_file(target_dir, target_parts[-1])
        existing_xmp = fsio.read_file(target_dir, sidecar_name, xmp.CAP)
        if existing is not None and not _same_content(src_info, existing, target_dir, target_parts[-1], row.key):
            raise Skip("target_exists")
        if existing_xmp is not None and existing_xmp != sidecar:
            raise Skip("target_exists")
    except FileNotFoundError as error:
        prepared.close()
        raise Skip("source_missing") from error
    except (fsio.Unsafe, fsio.TooBig, ValueError) as error:
        prepared.close()
        raise Skip("unsafe") from error
    except OSError as error:
        prepared.close()
        if error.errno in fsio._NOT_THERE_AS:
            raise Skip("unsafe") from error
        raise
    except BaseException:
        prepared.close()
        raise
    if existing is None:
        prepared.records.append({"op": "file", "seq": row.seq, "path": row.target, "src": row.path, "sha": row.key, "size": src_info.st_size})
        prepared.steps.append(lambda: _place(work, src_dir, src_parts[-1], src_fd, src_info, target_dir, target_parts[-1], row))
    if existing_xmp is None:
        prepared.records.append({"op": "xmp", "root": "archive", "seq": row.seq, "path": row.target + ".xmp", "prev": None, "new": sha_of(sidecar)})
        prepared.steps.append(lambda: fsio.write_file(work.archive_tmp, target_dir, sidecar_name, sidecar, mode=0o640, replace=False))
    return prepared


def _place(work, src_dir, src_name, src_fd, src_info, target_dir, name, row):
    """A hard link in `Immich/` to the file of `Library/` where the file system allows it, else a copy (after the space check)."""
    try:
        os.link(src_name, name, src_dir_fd=src_dir, dst_dir_fd=target_dir, follow_symlinks=False)
        work.counts["links"] += 1
        return
    except FileExistsError:
        return
    except OSError as error:
        if error.errno not in LINK_FALLBACK:
            raise
    if not work.archive.room_for(src_info.st_size):
        raise Fail("storage_full", "There is not enough free space for the next file")
    hasher = hashlib.sha256()
    written = fsio.copy_file(work.archive_tmp, src_fd, target_dir, name, hasher)
    if hasher.hexdigest() != row.key or written != src_info.st_size:
        # the original changed while it was copied: what was made is not the Google file
        fsio.unlink(target_dir, name)
        raise Skip("source_changed")
    work.counts["copies"] += 1
    work.counts["bytes"] += written


# ---- apply ----


def _commit(conn, apply_id, results, counts, locked, overrides, dirty):
    """The overrides, then the rows: a row is done only once what the iCloud worker needs to keep it is on disk."""
    if dirty:
        save_overrides(locked, overrides)
    conn.execute("BEGIN")
    try:
        conn.executemany(
            "INSERT OR REPLACE INTO apply_row(apply_id, seq, state, reason, immich_id) VALUES(?,?,?,?,NULL)",
            [(apply_id, seq, state, reason) for seq, (state, reason) in sorted(results.items())],
        )
        conn.execute("UPDATE apply SET counts=? WHERE id=?", (json.dumps(counts, separators=(",", ":")), apply_id))
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    index.commit(conn)


def _precheck_overrides(conn, plan_id, apply_id, first20, overrides):
    """Everything the apply would add to `overrides.json` fits under the caps the iCloud worker reads with, or `overrides_full` is said
    now, before anything is written (a file the iCloud worker ignores would have every repaired sidecar put back)."""
    budget = ov.Budget(overrides)
    seen = {}
    limit = f" AND seq<{FIRST_ROWS}" if first20 else ""
    after = -1
    while True:
        rows = conn.execute(
            "SELECT seq, kind, key, path, size, date, date_offset, lat, lon, description, xmp_sha, target FROM plan_row"
            " WHERE plan_id=? AND kind='icloud' AND seq>?" + limit + " AND (date IS NOT NULL OR lat IS NOT NULL OR description IS NOT NULL)"
            " ORDER BY seq LIMIT 2000",
            (plan_id, after),
        ).fetchall()
        if not rows:
            return
        for raw in rows:
            row = Row(raw)
            after = row.seq
            entry = {k: row.change[k] for k in OVERRIDE_FIELDS if k in row.change}
            previous = seen.get(row.key, overrides.get(row.key))
            merged = {**(previous or {}), **entry, "apply": apply_id}
            if previous != merged:
                budget.take(row.key, previous, merged)
                seen[row.key] = merged


def apply_files(conn, cfg, state, icloud_root, archive_root, stop, now):
    """Mode `apply-files`. Returns the result of the run (counts only); ends with `Fail`, `Stopped` or an `OSError` mapped to a code."""
    plan_id, apply_id, first20 = cfg["planId"], cfg["applyId"], bool(cfg.get("first20"))
    checked_plan(conn, plan_id, cfg["digest"])
    has_google = conn.execute("SELECT 1 FROM plan_row WHERE plan_id=? AND kind='google' LIMIT 1", (plan_id,)).fetchone() is not None
    digest = (cfg.get("icloud") or {}).get("digest")
    if digest is None:
        raise Fail("internal", "No iCloud archive to write in")
    locked = Locked(icloud_root, digest)
    copy = None
    archive_tmp = None
    journal = None
    try:
        try:
            if has_google:
                wanted = cfg.get("archive") or {}
                copy = archive_module.Archive(
                    archive_root,
                    archive_id=wanted.get("id"),
                    identity=None,
                    require_share=bool(wanted.get("requireShare")),
                    reserve=int(wanted.get("reserveBytes", 256 * 1024 * 1024)),
                )
                archive_tmp = fsio.open_dir(archive_root, [".neo", "tmp"], create=True)
            overrides = load_overrides(locked)
            _precheck_overrides(conn, plan_id, apply_id, first20, overrides)
            start_apply(conn, apply_id, plan_id, now, first20)
            journal = journal_module.Journal(state, apply_id, conn)
            if os.fstat(journal.fd).st_size == 0:
                # whether the iCloud archive had an overrides file before: undo removes the file again when it made it
                try:
                    existed = fsio.stat_file(locked.neo, OVERRIDES) is not None
                except fsio.Unsafe:
                    existed = True
                journal.append([{"op": "overrides_file", "existed": existed}])
            work = Work(cfg, state, locked, overrides, copy, archive_tmp)
            return _run(conn, work, journal, plan_id, apply_id, first20, stop, cfg.get("final") is True, now)
        except OSError as error:
            raise machine(error) from error
    except errors.Stopped:
        _finish(conn, apply_id, "stopped")
        raise
    except BaseException:
        _finish(conn, apply_id, "failed")
        raise
    finally:
        if journal is not None:
            journal.close()
        if archive_tmp is not None:
            os.close(archive_tmp)
        if copy is not None:
            copy.close()
        locked.close()


def _finish(conn, apply_id, state):
    try:
        conn.execute("UPDATE apply SET state=? WHERE id=? AND state='running'", (state, apply_id))
    except Exception:  # noqa: BLE001 - the original failure is what the run reports
        pass


def _run(conn, work, journal, plan_id, apply_id, first20, stop, final, now):
    total = conn.execute("SELECT count(*) FROM plan_row WHERE plan_id=?" + (f" AND seq<{FIRST_ROWS}" if first20 else ""), (plan_id,)).fetchone()[0]
    done = 0
    after = -1
    pending = {}
    since_commit = 0
    since_save = 0
    report.stage("files")
    try:
        while True:
            rows = [Row(r) for r in _rows_to_do(conn, plan_id, apply_id, first20, after)]
            if not rows:
                break
            # a Stop between batches: what was done is committed first
            stop.check()
            prepared = []
            records = []
            try:
                for row in rows:
                    after = row.seq
                    try:
                        item = _prepare_google(work, row) if row.kind == "google" else _prepare_icloud(work, row)
                    except Skip as skip:
                        pending[row.seq] = ("skipped", skip.reason)
                        work.counts["skipped"][skip.reason] = work.counts["skipped"].get(skip.reason, 0) + 1
                        continue
                    prepared.append(item)
                    records.extend(item.records)
                # the undo log first: a crash after this leaves records of changes that were not made, which undo leaves alone
                journal.append(records)
                # the corrections are on disk before the sidecars that need them (a file that is not many: the file is as big as its
                # entries, so a big one is saved every COMMIT_ROWS rows, a small one every batch)
                for item in prepared:
                    for early in item.early:
                        early()
                since_save += len(rows)
                if work.dirty and (work.budget.size <= SAVE_EVERY_BATCH_BYTES or since_save >= COMMIT_ROWS):
                    save_overrides(work.locked, work.overrides)
                    work.dirty = False
                    since_save = 0
                for item in prepared:
                    try:
                        for step in item.steps:
                            step()
                    except Skip as skip:
                        pending[item.row.seq] = ("skipped", skip.reason)
                        work.counts["skipped"][skip.reason] = work.counts["skipped"].get(skip.reason, 0) + 1
                        continue
                    if not item.steps and not item.early:
                        work.counts["unchanged"] += 1
                    pending[item.row.seq] = ("files", None)
            finally:
                for item in prepared:
                    item.close()
            done += len(rows)
            since_commit += len(rows)
            report.emit("progress", done=done, total=total, bytes=0, part=None, parts=None, refused=0)
            if since_commit >= COMMIT_ROWS:
                _commit(conn, apply_id, pending, work.counts, work.locked, work.overrides, work.dirty)
                pending.clear()
                work.dirty = False
                since_commit = 0
    except BaseException:
        # whatever was done and not yet recorded is recorded (a Stop, a full disk): the rows are idempotent, so this is only an economy
        if pending or work.dirty:
            try:
                _commit(conn, apply_id, pending, work.counts, work.locked, work.overrides, work.dirty)
            except Exception:  # noqa: BLE001
                pass
        raise
    _commit(conn, apply_id, pending, work.counts, work.locked, work.overrides, work.dirty)
    if final:
        # nothing follows the files (no Immich is connected): the repair is whole
        conn.execute("UPDATE apply SET state='done', finished=? WHERE id=?", (now, apply_id))
    else:
        conn.execute("UPDATE apply SET state='files' WHERE id=?", (apply_id,))
    for name, value in (("xmp_written", work.counts["written"]), ("links", work.counts["links"]), ("copies", work.counts["copies"])):
        report.emit("count", name=name, value=value)
    return {"applyId": apply_id, "planned": done, "total": total, **work.counts}


# ---- undo ----


def _mark_undone(conn, apply_id, left):
    conn.execute("BEGIN")
    try:
        conn.execute("UPDATE apply SET undone=1, state='undone', finished=coalesce(finished, created) WHERE id=?", (apply_id,))
        conn.execute("UPDATE apply_row SET state='undone' WHERE apply_id=? AND state<>'skipped'", (apply_id,))
        conn.executemany("UPDATE apply_row SET state='left', reason='changed_since' WHERE apply_id=? AND seq=?", [(apply_id, seq) for seq in sorted(left)])
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    index.commit(conn)


def _set_state(conn, apply_id, state):
    conn.execute("BEGIN")
    try:
        conn.execute("UPDATE apply SET state=? WHERE id=? AND undone=0", (state, apply_id))
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    index.commit(conn)


def _set_undoing(conn, apply_id):
    """The files are taken back, Immich still holds what neo set there: the repair stays undoable (state `undoing`)."""
    _set_state(conn, apply_id, "undoing")


def _set_damaged(conn, apply_id):
    """The undo log lost records of what the repair changed: what could be read is taken back, the rest cannot be. The repair is not
    `undoing` any more (that would block every new repair for good): it is `damaged`, which blocks nothing but itself (it cannot be
    gone on with and is not undone). The owner takes it back again or closes it (`close_damaged`)."""
    _set_state(conn, apply_id, "damaged")


def _log_reads(conn, apply_id, state):
    """Whether the undo log of the repair reads whole now, with records that are all neo's (what an undo needs)."""
    reading = journal_module.Reading(journal_module.path_of(state, apply_id), journal_module.committed(conn, apply_id))
    for record in reading:
        op = record.get("op")
        if (op == "xmp" and _parse_xmp(record) is None) or (op == "file" and _parse_file(record) is None):
            return False
    return not reading.damaged


def close_damaged(conn, apply_id, state):
    """Mode `close`: the owner gives up on taking a damaged repair back. Nothing is changed in any file or in Immich: what the repair
    changed stays (neo cannot undo it, the log that said what it was is damaged). The repair is closed, which is undone-like: it no
    longer is the newest repair that is not undone, so older repairs can be taken back and a new one can be made. The log is read
    once more first: a repair whose log reads again (the damage was a failure of the disk, or the log was put back) is taken back
    instead, not closed."""
    row = conn.execute("SELECT undone, state FROM apply WHERE id=?", (apply_id,)).fetchone()
    if row is None:
        raise Fail("internal", "There is no such repair")
    if row[0]:
        return {"applyId": apply_id, "closed": False}
    if row[1] != "damaged":
        raise Fail("plan_stale", "Only a repair whose undo log is damaged can be closed")
    if _log_reads(conn, apply_id, state):
        raise Fail("journal_readable", "The undo log reads again")
    conn.execute("BEGIN")
    try:
        # the state is checked again inside the transaction: a close never turns a repair that was taken back into a closed one
        changed = conn.execute(
            "UPDATE apply SET undone=1, state='closed', finished=coalesce(finished, created) WHERE id=? AND undone=0 AND state='damaged'", (apply_id,)
        ).rowcount
        if changed:
            conn.execute("UPDATE apply_row SET state='left', reason='closed' WHERE apply_id=? AND state<>'skipped'", (apply_id,))
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    index.commit(conn)
    return {"applyId": apply_id, "closed": bool(changed)}


def _parse_xmp(record):
    """`(where, parts, prev, wanted)` of an `xmp` record, or None when it is not one neo wrote (nothing is touched for it)."""
    where = record.get("root")
    if where not in ("icloud", "archive"):
        return None
    try:
        parts = _icloud_parts(record["path"]) if where == "icloud" else _immich_parts(record["path"])
        if not parts[-1].endswith(".xmp"):
            raise fsio.Unsafe("not a sidecar")
        prev = journal_module.unb64(record.get("prev"))
        wanted = record["new"]
        if not isinstance(wanted, str):
            raise ValueError("no hash")
    except (fsio.Unsafe, ValueError, KeyError, TypeError):
        return None
    return where, parts, prev, wanted


def _parse_file(record):
    """`(parts, src_parts, sha, size)` of a `file` record, or None."""
    try:
        parts = _immich_parts(record["path"])
        src_parts = _library_parts(record["src"])
        sha, size = record["sha"], record["size"]
        if not isinstance(sha, str) or isinstance(size, bool) or not isinstance(size, int):
            raise ValueError("no hash")
    except (fsio.Unsafe, ValueError, KeyError, TypeError):
        return None
    return parts, src_parts, sha, size


def _restore_xmp(work, record, counts, left):
    parsed = _parse_xmp(record)
    if parsed is None:
        counts["damaged"] += 1
        return
    where, parts, prev, wanted = parsed
    root = work.locked.root if where == "icloud" else work.archive.root if work.archive is not None else None
    if root is None:
        raise Fail("internal", "The copy is not mounted for writing")
    try:
        folder = fsio.open_dir(root, parts[:-1])
    except FileNotFoundError:
        counts["already"] += 1
        return
    except fsio.Unsafe:
        counts["left"] += 1
        left.add(record.get("seq"))
        return
    try:
        try:
            current = fsio.read_file(folder, parts[-1], xmp.CAP * 4)
        except (fsio.Unsafe, fsio.TooBig):
            counts["left"] += 1
            left.add(record.get("seq"))
            return
        if sha_of(current) == wanted:
            if prev is None:
                fsio.unlink(folder, parts[-1])
                os.fsync(folder)
            else:
                fsio.write_file(work.locked.tmp, folder, parts[-1], prev, mode=0o640, replace=True)
            counts["restored"] += 1
        elif sha_of(current) == sha_of(prev):
            counts["already"] += 1
        else:
            counts["left"] += 1
            left.add(record.get("seq"))
    finally:
        os.close(folder)
    if prev is None and where == "archive":
        fsio.remove_empty_folders(root, parts[:-1], stop_at=1)


def _restore_file(work, record, counts, left):
    parsed = _parse_file(record)
    if parsed is None:
        counts["damaged"] += 1
        return
    parts, src_parts, sha, size = parsed
    archive = work.archive
    if archive is None:
        raise Fail("internal", "The copy is not mounted for writing")
    try:
        folder = fsio.open_dir(archive.root, parts[:-1])
    except FileNotFoundError:
        counts["already"] += 1
        return
    except fsio.Unsafe:
        counts["left"] += 1
        left.add(record.get("seq"))
        return
    try:
        try:
            info = fsio.stat_file(folder, parts[-1])
        except fsio.Unsafe:
            counts["left"] += 1
            left.add(record.get("seq"))
            return
        if info is None:
            counts["already"] += 1
            return
        mine = False
        try:
            src_dir = fsio.open_dir(archive.root, src_parts[:-1])
            try:
                src_info = fsio.stat_file(src_dir, src_parts[-1])
            finally:
                os.close(src_dir)
            mine = src_info is not None and (src_info.st_ino, src_info.st_dev) == (info.st_ino, info.st_dev)
        except (fsio.Unsafe, FileNotFoundError):
            src_info = None
        if not mine and info.st_size == size:
            mine = _hash_is(folder, parts[-1], sha)
        if mine:
            fsio.unlink(folder, parts[-1])
            os.fsync(folder)
            counts["restored"] += 1
        else:
            counts["left"] += 1
            left.add(record.get("seq"))
    finally:
        os.close(folder)
    fsio.remove_empty_folders(archive.root, parts[:-1], stop_at=1)


def _hash_is(folder, name, sha):
    fd = os.open(name, fsio.FILE, dir_fd=folder)
    try:
        h = hashlib.sha256()
        while True:
            block = os.read(fd, 1024 * 1024)
            if not block:
                return h.hexdigest() == sha
            h.update(block)
    finally:
        os.close(fd)


def _restore_overrides(work, wanted, counts, left_keys, existed):
    try:
        overrides = load_overrides(work.locked)
    except Fail as error:
        if error.code != "overrides_full":
            raise
        # a file the iCloud worker ignores anyway: it is not rewritten here, and what was not taken out of it is counted as left
        counts["left"] += len(wanted)
        left_keys.update(wanted)
        return
    changed = False
    for key, (prev, new) in wanted.items():
        current = overrides.get(key)
        if current == new:
            if prev is None:
                del overrides[key]
            else:
                overrides[key] = prev
            changed = True
            counts["restored_overrides"] += 1
        elif current == prev:
            counts["already"] += 1
        else:
            counts["left"] += 1
            left_keys.add(key)
    if changed and not overrides and existed is False:
        fsio.unlink(work.locked.neo, OVERRIDES)
        os.fsync(work.locked.neo)
    elif changed:
        save_overrides(work.locked, overrides)


def undo_files(conn, cfg, state, icloud_root, archive_root, stop):
    """Mode `undo-files`: the journal of the apply, record by record. A file is restored only when it still holds the bytes neo wrote;
    one that was changed since is left alone and counted. Idempotent: a run that is killed is run again."""
    apply_id = cfg["applyId"]
    row = conn.execute("SELECT created, undone, plan_id FROM apply WHERE id=?", (apply_id,)).fetchone()
    if row is None:
        raise Fail("internal", "There is no such repair")
    created, undone, plan_id = row
    if undone:
        return {"applyId": apply_id, "restored": 0, "already": 0, "left": 0, "damaged": 0, "journalDamaged": False, "immichPending": False}
    if conn.execute("SELECT 1 FROM apply WHERE undone=0 AND id<>? AND (created>? OR (created=? AND id>?)) LIMIT 1", (apply_id, created, created, apply_id)).fetchone():
        raise Fail("undo_blocked", "A newer repair has to be undone first")
    has_google = conn.execute("SELECT 1 FROM plan_row WHERE plan_id=? AND kind='google' LIMIT 1", (plan_id,)).fetchone() is not None
    digest = (cfg.get("icloud") or {}).get("digest")
    if digest is None:
        raise Fail("internal", "No iCloud archive to undo in")
    locked = Locked(icloud_root, digest)
    copy = None
    try:
        try:
            if has_google:
                wanted = cfg.get("archive") or {}
                copy = archive_module.Archive(
                    archive_root,
                    archive_id=wanted.get("id"),
                    identity=None,
                    require_share=bool(wanted.get("requireShare")),
                    reserve=int(wanted.get("reserveBytes", 256 * 1024 * 1024)),
                )
            work = Work(cfg, state, locked, {}, copy, None)
            counts = {"restored": 0, "already": 0, "left": 0, "damaged": 0, "restored_overrides": 0}
            left = set()
            overrides = {}
            existed = None
            immich_records = False
            # From here the repair is being taken back: it can no longer be gone on with (an apply on top of files that are back would
            # end `done` with nothing repaired). Only the end of the undo makes it undone; a kill or a failed Immich step leaves it so.
            _set_undoing(conn, apply_id)
            reading = journal_module.Reading(journal_module.path_of(state, apply_id), journal_module.committed(conn, apply_id))
            report.stage("undo")
            for number, record in enumerate(reading):
                if number % 200 == 0:
                    stop.check()
                op = record.get("op")
                if op == "xmp":
                    _restore_xmp(work, record, counts, left)
                elif op == "file":
                    _restore_file(work, record, counts, left)
                elif op in IMMICH_OPS:
                    immich_records = True
                elif op == "overrides_file":
                    existed = record.get("existed") if isinstance(record.get("existed"), bool) else None
                elif op == "override":
                    key = record.get("key")
                    if isinstance(key, str):
                        first = overrides.get(key)
                        overrides[key] = (first[0] if first else record.get("prev"), record.get("new"))
            left_keys = set()
            _restore_overrides(work, overrides, counts, left_keys, existed)
            incomplete = reading.damaged or counts["damaged"] > 0
            # The repair is marked undone only when everything the log says was taken back: not with a damaged log (what it lost is
            # still changed), and not while Immich still holds what neo set there (`immichPending`: no Immich is connected now).
            # `ignoreImmich`: the owner finishes without Immich, which keeps what neo set there.
            immich_pending = bool(cfg.get("markUndone")) and immich_records and not incomplete and cfg.get("ignoreImmich") is not True
            if incomplete:
                _set_damaged(conn, apply_id)
            elif cfg.get("markUndone") and not immich_pending:
                _mark_undone(conn, apply_id, {s for s in left if isinstance(s, int)})
            for name, value in (("restored", counts["restored"] + counts["restored_overrides"]), ("left", counts["left"])):
                report.emit("count", name=name, value=value)
            return {"applyId": apply_id, **counts, "journalDamaged": reading.damaged, "immichPending": immich_pending}
        except OSError as error:
            raise machine(error) from error
    finally:
        if copy is not None:
            copy.close()
        locked.close()
