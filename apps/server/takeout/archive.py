"""neo's copy of the Google Photos part of a Takeout (spec 4.2): `.neo-takeout` (the marker, held with `flock` for the run),
`.neo/tmp` (partial files, swept at the start), `Library/<folder>/<name>` (one copy of each distinct content).

Nothing from an archive becomes a path except through `safe.safe_name`.
"""

import errno
import fcntl
import hashlib
import json
import os
import secrets
import shutil
import stat
import unicodedata
import uuid
from pathlib import Path

import report
import safe
from errors import Fail

MARKER = ".neo-takeout"
# what a new folder may hold already without being in use: a disk's or a NAS's own entries
SYSTEM_ENTRIES = frozenset({"lost+found", "#recycle", "@eaDir", ".Trash-1000"})
CONTENT_FOLDERS = ("Library", "Immich", ".neo")
SHARE_TYPES = frozenset({"nfs", "nfs4", "cifs", "smb3"})
ID_LENGTH = 20


def file_system_of(root, mountinfo):
    """The type of the file system mounted at `root`, or None."""
    found = None
    for line in Path(mountinfo).read_text().splitlines():
        left, separator, right = line.partition(" - ")
        fields = left.split()
        if separator and len(fields) > 4 and fields[4].replace("\\040", " ") == str(root):
            found = right.split()[0]
    return found


def path_key(rel):
    """Two paths that differ only by case or by Unicode form are one path to a share."""
    return unicodedata.normalize("NFC", rel).casefold()

MARKER_BYTES = 4096


class Archive:
    def __init__(
        self,
        root,
        archive_id=None,
        identity=None,
        require_share=False,
        reserve=256 * 1024 * 1024,
        mountinfo="/proc/self/mountinfo",
    ):
        self.root = Path(root)
        self.reserve = reserve
        self._lock = None
        if require_share and file_system_of(self.root, mountinfo) not in SHARE_TYPES:
            raise Fail("storage_unavailable", "The NAS share is not mounted")
        if identity is not None:
            info = os.stat(self.root)
            if (info.st_ino, info.st_dev) != tuple(identity):
                raise Fail("internal", "The copy's folder was replaced while the run started")
        self.id = self._claim(archive_id)
        self.meta = self.folder(self.root, ".neo")
        self.tmp = self.folder(self.meta, "tmp")
        for left in self.tmp.iterdir():
            if left.is_dir() and not left.is_symlink():
                shutil.rmtree(left, ignore_errors=True)  # something else left a folder there: a file's unlink would raise
            else:
                left.unlink(missing_ok=True)
        self.library = self.folder(self.root, "Library")

    # ---- the marker ----

    def _claim(self, wanted):
        marker = self.child(self.root, MARKER)
        made = None
        if not marker.exists():
            if wanted is not None:
                # an unmounted disk or share leaves its empty mount point behind: never fill the system disk instead
                raise Fail("archive_missing", "The copy is not there; its disk or share may not be mounted")
            for entry in self.root.iterdir():
                if entry.name in SYSTEM_ENTRIES:
                    continue
                if entry.name in CONTENT_FOLDERS and entry.is_dir() and not entry.is_symlink() and not any(entry.iterdir()):
                    continue
                raise Fail("archive_not_empty", "Choose an empty folder for the copy")
            made = secrets.token_hex(ID_LENGTH // 2)
            with open(marker, "x", encoding="utf-8") as out:
                json.dump({"id": made}, out)
            report.emit("archive", id=made)
        try:
            owner = json.loads(self._read_marker(marker))
        except ValueError:
            owner = None
        found = owner.get("id") if isinstance(owner, dict) else None
        # a marker the settings do not know (they remember no id) is another copy's, unless this run just made it
        if not isinstance(found, str) or (made is None and found != wanted):
            raise Fail("archive_other", "The folder holds another import's copy")
        # held for the whole run: two workers never write one copy
        self._lock = marker.open("r+b")
        try:
            fcntl.flock(self._lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            self.close()
            raise Fail("busy", "Another run is writing this copy") from error
        return found

    @staticmethod
    def _read_marker(marker):
        """The marker's first `MARKER_BYTES`: it is a few bytes, so a longer file is not read whole, and a pipe or a link in its
        place is not opened (a pipe would block)."""
        try:
            fd = os.open(marker, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError:
            return b""
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                return b""
            return os.read(fd, MARKER_BYTES)
        finally:
            os.close(fd)

    def close(self):
        if self._lock:
            self._lock.close()
            self._lock = None

    # ---- paths ----

    def child(self, parent, name):
        if not name or name in (".", "..") or "/" in name or "\0" in name:
            raise Fail("internal", "Unsafe file name")
        path = parent / name
        if path.is_symlink():
            raise Fail("internal", "The copy contains a link where a file or folder belongs")
        return path

    def folder(self, parent, name):
        path = self.child(parent, name)
        try:
            path.mkdir(exist_ok=True, mode=0o750)
        except OSError as error:
            if error.errno != errno.EEXIST:
                raise
        if not path.is_dir():
            raise Fail("internal", "A file is where a folder belongs")
        return path

    def directory(self, relative):
        """`Library/<relative>` made one safe folder at a time; `relative` is already `safe.safe_folder`."""
        path = self.library
        for name in [p for p in relative.split("/") if p]:
            path = self.folder(path, name)
        return path

    def relative(self, path):
        return path.relative_to(self.root).as_posix()

    # ---- writing ----

    def new_temp(self):
        return self.tmp / uuid.uuid4().hex

    def free_bytes(self):
        info = os.statvfs(self.root)
        return info.f_bavail * info.f_frsize

    def room_for(self, size):
        return self.free_bytes() >= size + self.reserve

    def _same_file(self, path, tmp, digest):
        """Whether `path` is a regular file with the content of `tmp` (whose SHA-256 is `digest`). Not through a link, not a pipe."""
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError:
            return False
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_size != os.stat(tmp).st_size:
                return False
            sha = hashlib.sha256()
            while True:
                block = os.read(fd, 1024 * 1024)
                if not block:
                    return sha.hexdigest() == digest
                sha.update(block)
        finally:
            os.close(fd)

    @staticmethod
    def _is_empty(path):
        try:
            info = os.lstat(path)
        except OSError:
            return False
        return stat.S_ISREG(info.st_mode) and info.st_size == 0

    def publish(self, tmp, folder, name, taken, mark, digest=None):
        """Moves a finished temporary file to `Library/<folder>/<name>` and returns that path (relative to the copy).

        `taken(path_key)` tells whether another content has that path in the index; then the name carries `mark` (a piece of the
        content's digest), so two contents never share a path, also on a share that folds case. A name that is already a file in
        the folder is never replaced: the name is claimed first with an exclusive create, and when it is there (a marked name of
        another content, a file the index does not know), the next mark is tried.

        A file that is there and that the index does not know, with the very content being published, is what a run that was
        killed between the move and its commit left (or an empty file it made to claim the name): `digest` (the content's SHA-256)
        lets it be reused instead of kept twice, and an empty one in the way of other content is taken over."""
        directory = self.directory(safe.safe_folder(folder))
        rel_dir = self.relative(directory)
        attempt = 0
        while True:
            if attempt == 0:
                candidate = safe.safe_name(name)
            elif attempt == 1:
                candidate = safe.safe_name(name, mark)
            else:
                candidate = safe.safe_name(name, f"{mark}-{attempt}")
            attempt += 1
            rel = f"{rel_dir}/{candidate}"
            if taken(path_key(rel)):
                continue
            final = directory / candidate
            try:
                os.close(os.open(final, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o640))
            except FileExistsError:
                if digest and self._same_file(final, tmp, digest):
                    os.unlink(tmp)
                    return rel
                if self._is_empty(final):
                    os.replace(tmp, final)  # the placeholder of a run that was killed before it moved its file: nothing is lost
                    return rel
                continue
            os.replace(tmp, final)  # only over the empty file just made here
            return rel
