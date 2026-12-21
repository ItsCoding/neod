"""The archive folder: safe names, atomic copies, what was kept, what could not be saved.

Nothing is ever deleted because iCloud no longer has it. Temporary files live in `.neo/tmp` on the same file system, so a
killed run leaves nothing between the owner's files and the next run sweeps them.

Two layouts. An archive made before Drive and Photos had folders of their own is one folder with `Drive/`, `Photos/`, `Hidden/`,
`Shared Albums/` and one `.neo/` (`part` is None, nothing below changes for it). With a folder for each part (`part` is "drive" or
"photos") a folder holds only its part: Drive files lie directly in it, the Photos folder holds what `Photos/` held with `Hidden/`
and `Shared Albums/` beside it, and each has its own `.neo/` (versions, lists, tmp, the account marker). The names the rest of the
worker and the lists use stay the old ones (`Drive/...`, `Photos/...`): `directory()` and `relative()` translate, so a list entry
means the same in both. In that layout a file that is not in the list was put there by the owner and is never overwritten.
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
# The marker of a folder that holds one part, and the names at its top that neod keeps for itself.
PART_MARKER = "account"
OWN_NAMES = (".neo", MARKER)
# Beside the photos, in the Photos folder.
PHOTO_SIDE_FOLDERS = ("Hidden", "Shared Albums")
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


class Run:
    """What the folders of one run share: the counts, what was skipped, where the copy is."""

    def __init__(self):
        self.totals = {"checked": 0, "downloaded": 0, "bytes": 0, "skipped": 0, "items": 0}
        self.total = None
        # what this run saved, by part of the archive (see `summary.py`): `{group: {"items", "files", "bytes"}}`
        self.fresh = {}
        # where the copy is (a Drive folder, the month of the photos); shown beside the counts
        self.where = None
        self.skips = []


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
        part=None,
        run=None,
    ):
        self.root = Path(root)
        self.reserve = reserve
        self.keep_versions = keep_versions
        self.sleep = sleep
        self.part = part
        self.separate = part is not None
        self.run = run or Run()
        # what was skipped in this folder (the list in its own `.neo/skipped.json`)
        self.own_skips = []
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
        # the XMP files made next to the pictures, by what they held when neod wrote them (only where files of the owner may lie beside)
        self.sidecars = self._load(self.child(self.meta, "sidecars.json"), {}) if self.separate else {}
        # corrections of the Google Photos import (`overrides.py`): read once, never a failed run
        self.overrides = overrides.load(str(self.meta), report.log)

    # the run's state, whichever folder asks
    totals = property(lambda self: self.run.totals)
    fresh = property(lambda self: self.run.fresh)
    skips = property(lambda self: self.run.skips)
    total = property(lambda self: self.run.total, lambda self, value: setattr(self.run, "total", value))
    where = property(lambda self: self.run.where, lambda self, value: setattr(self.run, "where", value))

    def _marker(self):
        """The file that says whose archive this is. A folder with its own `.neo` keeps it there; the legacy marker is still read."""
        legacy = self.child(self.root, MARKER)
        if not self.separate:
            return legacy
        meta = self.child(self.root, ".neo")
        if meta.is_dir() and (meta / PART_MARKER).exists() or not legacy.exists():
            meta.mkdir(exist_ok=True)
            return self.child(meta, PART_MARKER)
        return legacy

    def _claim(self, account, initialised):
        marker = self._marker()
        if not marker.exists():
            if initialised:
                # An unmounted disk or share leaves its empty mount point behind: never fill the system disk instead.
                raise Fail("archive_missing", "The archive is not there; its disk or share may not be mounted")
            allowed = (".neo",) if self.separate else (*CONTENT_FOLDERS, ".neo")
            for entry in self.root.iterdir():
                if entry.name in SYSTEM_ENTRIES:
                    continue
                if entry.name in allowed and entry.is_dir() and not any(entry.iterdir()):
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
        # the parts that have a folder of their own do not have the level of their name
        if self.part == "drive" and names[:1] == ("Drive",):
            names = names[1:]
        elif self.part == "photos" and names[:1] == ("Photos",):
            names = names[1:]
        path = self.root
        for name in names:
            path = self.folder(path, name)
        return path

    def top_name(self, name):
        """The name of an item of Drive at the top of its folder: neod's own `.neo` is never taken by one of the owner's."""
        if self.part == "drive" and name.casefold() in OWN_NAMES:
            return "_" + name
        return name

    def relative(self, path):
        """The name of a file in the lists: below the folder of the archive as it was before (`Drive/...`, `Photos/...`)."""
        rel = path.relative_to(self.root).as_posix()
        if rel == ".":
            rel = ""
        if self.part == "drive":
            return f"Drive/{rel}" if rel else "Drive"
        if self.part == "photos" and rel.split("/")[0] not in PHOTO_SIDE_FOLDERS:
            return f"Photos/{rel}" if rel else "Photos"
        return rel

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
        stat = path.stat()
        # the sha of the list is only good for a file that still looks as neod left it (size, and the time where the list has it)
        if (
            entry
            and entry.get("sha256")
            and entry.get("size") == stat.st_size
            and entry.get("mtime") in (None, stat.st_mtime_ns)
        ):
            return entry["sha256"]
        sha = hashlib.sha256()
        with path.open("rb") as old:
            for block in iter(lambda: old.read(CHUNK), b""):
                sha.update(block)
        return sha.hexdigest()

    def _entry(self, path, version, size, sha):
        entry = {"version": version, "size": size, "sha256": sha}
        if self.separate:
            # what the file looked like when neod left it: a file that looks otherwise later was changed here
            entry["mtime"] = path.stat().st_mtime_ns
        return entry

    def _changed_here(self, path, entry):
        """Whether the file differs from what neod last saved (size, or modified time where the list knows it)."""
        stat = path.stat()
        if entry is None or stat.st_size != entry.get("size"):
            return True
        return entry.get("mtime") is not None and stat.st_mtime_ns != entry["mtime"]

    def put_sidecar(self, path, data):
        """The XMP next to a picture. In a folder of its own, where the owner's files may lie beside, one that neod did not write
        or that changed since stays as it is."""
        if not self.separate:
            if not path.exists() or path.read_bytes() != data:
                self.write(path, [data])
            return
        key = self.relative(path)
        wanted = hashlib.sha256(data).hexdigest()
        if path.exists():
            current = hashlib.sha256(path.read_bytes()).hexdigest()
            if current == wanted:
                self.sidecars[key] = current
                return
            if self.sidecars.get(key) != current:
                # not written by neod, or the owner changed it since
                return
        self.write(path, [data])
        self.sidecars[key] = wanted

    def _keep_version(self, path, key, mine=False):
        """Moves the file into `.neo/versions/<file>/`. Only iCloud's own older versions (named by the time, digits only) are cut
        down to `keep_versions`; what the owner changed here is named `<time>.mine` and is never removed by neod."""
        folder = self.directory(".neo", "versions", *key.split("/"))
        stamp = str(time.time_ns())
        path.replace(folder / (stamp + ".mine" if mine else stamp))
        kept = sorted((p for p in folder.iterdir() if p.name.isdigit()), key=lambda p: int(p.name))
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
            # in a folder of its own a file that looks otherwise than neod left it (size, or the time where the list has it) was
            # changed here: it is looked at below, whatever the change, so that the outcome never depends on the size
            and not (self.separate and self._changed_here(path, entry))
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
                self.files[key] = self._entry(path, version, count, sha)
                self.progress()
                return False
            if there and self.separate and entry is None:
                # Not in the list: the owner put it there. It is never removed or overwritten.
                raise Fail("user_file", "A file that is not from iCloud is in the way")
            mine = there and self.separate and self._changed_here(path, entry)
            if there and (versioned or mine):
                # Changed here (and in iCloud, or iCloud's version is back): the version from here is kept under the old versions.
                self._keep_version(path, key, mine=mine)
            self._publish(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)
        self.files[key] = self._entry(path, version, count, sha)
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
        self.own_skips.append(entry)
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
                if code == "user_file":
                    # the owner's file: left as it is, said once, and not a sign that everything is failing
                    self.skip(label, code, f"{type(error).__name__}: {error}")
                    return False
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
        self.save(self.child(self.meta, "skipped.json"), self.own_skips)
        if self.separate:
            self.save(self.child(self.meta, "sidecars.json"), self.sidecars)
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
