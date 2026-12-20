"""The archive folder: safe names, atomic copies, what was kept, what could not be saved.

Nothing is ever deleted because iCloud no longer has it. Temporary files live in `.neo/tmp` on the same file system, so a
killed run leaves nothing between the owner's files and the next run sweeps them.
"""

import errno
import fcntl
import hashlib
import json
import os
import time
import uuid
from pathlib import Path

import overrides
import report
from errors import RUN_WIDE, TRANSIENT, Fail, classify
from summary import group_of

MARKER = ".neo-account"
CONTENT_FOLDERS = ("Photos", "Hidden", "Shared Albums", "Drive")
# What a new folder may hold already without being in use: a disk's or a NAS's own entries.
SYSTEM_ENTRIES = frozenset({"lost+found", "#recycle", "@eaDir", ".Trash-1000"})
SHARE_TYPES = frozenset({"nfs", "nfs4", "cifs", "smb3"})
CHUNK = 1024 * 1024
# Characters a CIFS server (and so a Windows file system behind it) refuses.
ILLEGAL = frozenset('<>:"/\\|?*')
RESERVED = frozenset(
    ["CON", "PRN", "AUX", "NUL"]
    + [f"{p}{n}" for p in ("COM", "LPT") for n in range(1, 10)]
)
# Bytes of one file name. File systems stop at 255; room is left for a suffix such as `.xmp`.
NAME_BYTES = 200
ATTEMPTS = 3
# This many network failures in a row mean the network is gone, not that one item is broken.
NETWORK_LIMIT = 5
FAILURE_LIMIT = 50


def digest(value):
    return hashlib.sha256(value.encode("utf-8", "replace")).hexdigest()[:20]


def _cut(text, limit):
    return text.encode("utf-8", "replace")[:limit].decode("utf-8", "ignore")


def safe_name(name, mark=""):
    """A file name every supported file system takes. `mark` sets apart two items whose names would collide."""
    text = str(name).encode("utf-8", "replace").decode("utf-8")
    text = "".join("_" if c in ILLEGAL or ord(c) < 32 or ord(c) == 127 else c for c in text)
    text = text.rstrip(" .") or "_"
    if text.split(".")[0].upper() in RESERVED:
        text = "_" + text
    stem, dot, extension = text.rpartition(".")
    if not dot or not stem or len(extension.encode()) > 20:
        stem, extension = text, ""
    tail = (f"~{mark}" if mark else "") + (f".{extension}" if extension else "")
    return (_cut(stem, NAME_BYTES - len(tail.encode())).rstrip(" .") or "_") + tail


def place(entries):
    """`{id: file name}` for the `(id, name)` pairs of one folder, the same on every run whatever order Apple lists."""
    out, taken = {}, set()
    # A name that needs no change keeps it; among the others the lowest id wins.
    for key, name in sorted(entries, key=lambda e: (safe_name(e[1]) != e[1], str(e[0]))):
        candidate = safe_name(name)
        if candidate.casefold() in taken:
            candidate = safe_name(name, digest(str(key))[:8])
        taken.add(candidate.casefold())
        out[key] = candidate
    return out


def file_system_of(root, mountinfo):
    """The type of the file system mounted at `root`, or None."""
    found = None
    for line in Path(mountinfo).read_text().splitlines():
        left, separator, right = line.partition(" - ")
        fields = left.split()
        if separator and len(fields) > 4 and fields[4].replace("\\040", " ") == str(root):
            found = right.split()[0]
    return found


class Archive:
    def __init__(
        self,
        root,
        account,
        initialised=False,
        require_share=False,
        identity=None,
        mountinfo="/proc/self/mountinfo",
        reserve=256 * 1024 * 1024,
        keep_versions=10,
        sleep=time.sleep,
    ):
        self.root = Path(root)
        self.reserve = reserve
        self.keep_versions = keep_versions
        self.sleep = sleep
        self.totals = {"checked": 0, "downloaded": 0, "bytes": 0, "skipped": 0, "items": 0}
        self.total = None
        # what this run saved, by part of the archive (see `summary.py`): `{group: {"items", "files", "bytes"}}`
        self.fresh = {}
        # where the copy is (a Drive folder, the month of the photos); shown beside the counts
        self.where = None
        self.skips = []
        self._last_progress = 0.0
        self._last_checkpoint = time.monotonic()
        self._network_failures = 0
        self._failures = 0
        self._lock = None
        if require_share and file_system_of(self.root, mountinfo) not in SHARE_TYPES:
            raise Fail("storage_unavailable", "The NAS share is not mounted")
        if identity is not None:
            stat = os.stat(self.root)
            if (stat.st_ino, stat.st_dev) != tuple(identity):
                raise Fail("archive_changed", "The archive folder was replaced while the run started")
        self._claim(account, initialised)
        self.meta = self.folder(self.root, ".neo")
        self.tmp = self.folder(self.meta, "tmp")
        for left in self.tmp.iterdir():
            left.unlink(missing_ok=True)
        self.manifest = self.child(self.meta, "files.json")
        self.files = self._load(self.manifest, {})
        # corrections of the Google Photos import (`overrides.py`): read once, never a failed run
        self.overrides = overrides.load(str(self.meta), report.log)

    def _claim(self, account, initialised):
        marker = self.child(self.root, MARKER)
        if not marker.exists():
            if initialised:
                # An unmounted disk or share leaves its empty mount point behind: never fill the system disk instead.
                raise Fail("archive_missing", "The archive is not there; its disk or share may not be mounted")
            for entry in self.root.iterdir():
                if entry.name in SYSTEM_ENTRIES:
                    continue
                if entry.name in (*CONTENT_FOLDERS, ".neo") and entry.is_dir() and not any(entry.iterdir()):
                    continue
                raise Fail("archive_not_empty", "Choose an empty folder for the archive")
            with open(marker, "x", encoding="utf-8") as out:
                json.dump(digest(account), out)
        try:
            owner = json.loads(marker.read_text())
        except ValueError:
            owner = None
        if owner != digest(account):
            raise Fail("archive_account", "The folder holds the archive of another Apple ID")
        # Held for the whole run: two workers never write one archive.
        self._lock = marker.open("r+b")
        try:
            fcntl.flock(self._lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            self.close()
            raise Fail("busy", "Another run is writing this archive") from error

    def close(self):
        if self._lock:
            self._lock.close()
            self._lock = None

    # ---- paths ----

    def child(self, parent, name):
        if not name or name in (".", "..") or "/" in name or "\0" in name:
            raise Fail("filesystem", "Unsafe file name")
        path = parent / name
        if path.is_symlink():
            raise Fail("filesystem", "The archive contains a link where a file or folder belongs")
        return path

    def folder(self, parent, name):
        path = self.child(parent, name)
        path.mkdir(exist_ok=True)
        return path

    def directory(self, *names):
        path = self.root
        for name in names:
            path = self.folder(path, name)
        return path

    def relative(self, path):
        return path.relative_to(self.root).as_posix()

    # ---- writing ----

    def _load(self, path, fallback):
        try:
            return json.loads(path.read_text())
        except (FileNotFoundError, ValueError):
            return fallback

    def _temporary(self):
        return self.tmp / uuid.uuid4().hex

    def _publish(self, tmp, path):
        tmp.replace(path)

    def write(self, path, blocks):
        """Atomically replaces `path` with the bytes of `blocks`; returns their count and SHA-256."""
        tmp = self._temporary()
        try:
            result = self._fill(tmp, blocks)
            self._publish(tmp, path)
            return result
        finally:
            tmp.unlink(missing_ok=True)

    def _fill(self, tmp, blocks):
        sha = hashlib.sha256()
        count = 0
        with open(tmp, "xb") as out:
            for block in blocks:
                out.write(block)
                sha.update(block)
                count += len(block)
            try:
                # A read-only mount of another program can use neo's group; nobody else reads the archive.
                os.fchmod(out.fileno(), 0o640)
            except OSError as error:
                if error.errno not in (errno.EPERM, errno.ENOTSUP):
                    raise
            out.flush()
            os.fsync(out.fileno())
        return count, sha.hexdigest()

    def save(self, path, value):
        self.write(path, [json.dumps(value, ensure_ascii=False).encode("utf-8", "replace")])

    def free_bytes(self):
        stat = os.statvfs(self.root)
        return stat.f_bavail * stat.f_frsize

    def _download(self, tmp, source, size, exact):
        with source() as response:
            response.raise_for_status()
            count, sha = self._fill(tmp, response.iter_content(CHUNK))
            headers = getattr(response, "headers", None) or {}
            length = None if headers.get("Content-Encoding") else headers.get("Content-Length")
        if length is not None and count != int(length):
            raise Fail("incomplete", "The download ended early")
        if size is not None and count != size and (exact or length is None):
            raise Fail("incomplete", "The download has another size than iCloud said")
        return count, sha

    def _hash_of(self, path, entry):
        if entry and entry.get("sha256") and entry.get("size") == path.stat().st_size:
            return entry["sha256"]
        sha = hashlib.sha256()
        with path.open("rb") as old:
            for block in iter(lambda: old.read(CHUNK), b""):
                sha.update(block)
        return sha.hexdigest()

    def _keep_version(self, path, key):
        folder = self.directory(".neo", "versions", *key.split("/"))
        path.replace(folder / str(time.time_ns()))
        kept = sorted(folder.iterdir(), key=lambda p: int(p.name) if p.name.isdigit() else 0)
        for old in kept[: -self.keep_versions]:
            old.unlink()

    def copy(self, path, version, size, source, exact=True, versioned=False):
        """Brings `path` up to date; True when its content changed."""
        key = self.relative(path)
        self.totals["checked"] += 1
        if path.is_symlink():
            raise Fail("filesystem", "The archive contains a link where a file belongs")
        entry = self.files.get(key)
        there = path.is_file()
        if (
            version is not None
            and there
            and entry
            and entry.get("version") == version
            and path.stat().st_size == entry.get("size")
        ):
            self.progress()
            return False
        # A package (Pages, Numbers) has no size in Drive's listing: it still must not start below the reserve.
        if size != 0 and self.free_bytes() < (size or 0) + self.reserve:
            raise Fail("storage_full", "Not enough free space for the next file")
        tmp = self._temporary()
        try:
            if size == 0:
                count, sha = self._fill(tmp, [])
            else:
                count, sha = self._download(tmp, source, size, exact)
            if there and path.stat().st_size == count and self._hash_of(path, entry) == sha:
                # Same bytes (a stale or lost manifest, or an item without a version tag): keep the file.
                self.files[key] = {"version": version, "size": count, "sha256": sha}
                self.progress()
                return False
            if there and versioned:
                self._keep_version(path, key)
            self._publish(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)
        self.files[key] = {"version": version, "size": count, "sha256": sha}
        self.totals["downloaded"] += 1
        self.totals["bytes"] += count
        group = self._fresh(key)
        if group is not None:
            group["files"] += 1
            group["bytes"] += count
        if self.totals["downloaded"] % 100 == 0:
            self.checkpoint()
        self.progress()
        return True

    def _fresh(self, key):
        name = group_of(key)
        if name is None:
            return None
        return self.fresh.setdefault(name, {"items": 0, "files": 0, "bytes": 0})

    def fresh_item(self, path):
        """A picture whose original was saved (or changed) by this run."""
        group = self._fresh(self.relative(path))
        if group is not None:
            group["items"] += 1

    # ---- going on past what does not work ----

    def skip(self, path, reason, detail=""):
        self.totals["skipped"] += 1
        entry = {"path": path, "reason": reason}
        if detail:
            entry["detail"] = report.redact(detail)
        self.skips.append(entry)
        if len(self.skips) <= 500:
            report.emit("skipped", **entry)

    def attempt(self, label, action):
        """Runs `action` for one item. A failure that only concerns the item is recorded and the run goes on."""
        for number in range(1, ATTEMPTS + 1):
            try:
                action()
            except Exception as error:
                code = classify(error)
                if code in RUN_WIDE:
                    raise
                if code in TRANSIENT or code == "incomplete":
                    if number < ATTEMPTS:
                        self.sleep(2 if number == 1 else 10)
                        continue
                    if code in TRANSIENT:
                        self._network_failures += 1
                        if self._network_failures >= NETWORK_LIMIT:
                            raise
                self._failures += 1
                if self._failures >= FAILURE_LIMIT:
                    # Everything failing is not "some items": say why and stop.
                    raise
                self.skip(label, code, f"{type(error).__name__}: {error}")
                return False
            self._network_failures = 0
            self._failures = 0
            return True
        return False

    # ---- state ----

    def progress(self, force=False):
        now = time.monotonic()
        if force or now - self._last_progress > 2:
            where = report.redact(self.where)[:100] if self.where else None
            report.emit("progress", **self.totals, total=self.total, where=where)
            self._last_progress = now
        if now - self._last_checkpoint > 30:
            self.checkpoint()

    def checkpoint(self):
        self.save(self.manifest, self.files)
        self.save(self.child(self.meta, "skipped.json"), self.skips)
        self._last_checkpoint = time.monotonic()

    def index(self):
        return self._load(self.child(self.meta, "library.json"), {"assets": {}, "albums": {}})

    def save_index(self, assets, albums):
        """Writes `.neo/library.json`; what left it or changed is kept in `.neo/history` (the differences only)."""
        previous = self.index()
        delta = {}
        for part, current in (("assets", assets), ("albums", albums)):
            old = {k: v for k, v in previous.get(part, {}).items() if current.get(k) != v}
            if old:
                delta[part] = old
        if delta:
            history = self.folder(self.meta, "history")
            self.save(history / f"{time.time_ns()}.json", delta)
            for stale in sorted(history.iterdir())[:-100]:
                stale.unlink()
        self.save(self.child(self.meta, "library.json"), {"assets": assets, "albums": albums})

    def versions_bytes(self):
        return sum(
            os.path.getsize(os.path.join(folder, name))
            for folder, _, names in os.walk(self.meta / "versions")
            for name in names
        )
