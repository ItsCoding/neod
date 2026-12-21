"""Moves a folder: copy, check, journal. Used by neod's "Move..." (iCloud, Google Photos, the move tool).

Modes, each in a container of its own that sees only the folders it is given:

* `move`: `/from` (read only) to `/to`. Every file is copied beside its place as `<name>.neo-part`, read back, compared by size and
  SHA-256 with what was read from the source, and only then renamed into place. A journal in `/job` records each file that is done, so a
  move that was stopped goes on where it was. Nothing is ever deleted or overwritten. A link or another odd entry in the source is
  never followed and is not copied: it stops the move before the first file.
* `rename`: `/space` holds both folders on one file system; the source is renamed to the target (one step, no copy).
* `aside`: `/parent` holds the source; it is renamed there (to `_old-<date>-<name>`, or back).

The container is started as the owner of the target (the login user for a folder of theirs), never as root.
"""

import hashlib
import json
import os
import stat
import time
from pathlib import Path

import report
from errors import Fail

CHUNK = 1024 * 1024
PART = ".neo-part"
JOURNAL = "journal.jsonl"
SYSTEM_ENTRIES = frozenset({"lost+found", "#recycle", "@eaDir", ".Trash-1000"})
# Names the move itself uses below the target; never part of the folder's own files.
FIRST_PROGRESS = 0.5


def _safe(rel):
    """A relative path of plain segments (no `..`, no empty segment): what the server sends, checked again here."""
    if rel == "":
        return rel
    if rel.startswith("/") or any(part in ("", ".", "..") for part in rel.split("/")) or "\0" in rel:
        raise Fail("filesystem", "Unsafe path in the move")
    return rel


def _join(base, rel):
    return Path(base) / rel if rel else Path(base)


def _lstat(path):
    try:
        return os.lstat(path)
    except FileNotFoundError:
        return None


class Journal:
    """One JSON line per file that is copied and checked. A line cut by a kill is ignored."""

    def __init__(self, path):
        self.path = Path(path)
        self.done = {}
        self.exists = self.path.exists()
        if self.exists:
            for line in self.path.read_text(encoding="utf-8", errors="replace").splitlines():
                try:
                    item = json.loads(line)
                except ValueError:
                    continue
                if isinstance(item, dict) and isinstance(item.get("p"), str) and "s" in item:
                    self.done[item["p"]] = item
        self._out = open(self.path, "a", encoding="utf-8")

    def add(self, rel, size, sha, mtime):
        item = {"p": rel, "s": size, "h": sha, "m": mtime}
        self._out.write(json.dumps(item) + "\n")
        self._out.flush()
        self.done[rel] = item

    def close(self):
        self._out.close()


def survey(root, pieces):
    """Every file the move will copy: `[(dst_rel, src_path, size, mode, mtime_ns)]` and the folders (`dst_rel`), nothing followed.

    A link, a device, a socket or a pipe stops the move: copying a link would copy where it points, and leaving it out would
    leave the move incomplete. Only counts are said, never names."""
    files, folders, odd = [], set(), 0
    for piece in pieces:
        src, dst = _safe(piece["src"]), _safe(piece["dst"])
        skip = {_safe(x) for x in piece.get("exclude", [])}
        base = _join(root, src)
        info = _lstat(base)
        if info is None:
            if piece.get("optional"):
                continue
            raise Fail("source_missing", "The folder to move is not there")
        if stat.S_ISLNK(info.st_mode):
            raise Fail("source_links", "The folder to move is a link")
        if stat.S_ISREG(info.st_mode):
            files.append((dst, base, info.st_size, info.st_mode, info.st_mtime_ns))
            continue
        if not stat.S_ISDIR(info.st_mode):
            raise Fail("source_links", "The folder to move is not a folder")
        stack = [("", base)]
        folders.add(dst)
        while stack:
            rel, folder = stack.pop()
            with os.scandir(folder) as entries:
                for entry in entries:
                    below = f"{rel}/{entry.name}" if rel else entry.name
                    if below in skip:
                        continue
                    info = entry.stat(follow_symlinks=False)
                    target = f"{dst}/{below}" if dst else below
                    if stat.S_ISDIR(info.st_mode):
                        folders.add(target)
                        stack.append((below, folder / entry.name))
                    elif stat.S_ISREG(info.st_mode):
                        files.append((target, folder / entry.name, info.st_size, info.st_mode, info.st_mtime_ns))
                    else:
                        odd += 1
    if odd:
        raise Fail("source_links", f"{odd} links or other special entries in the folder to move; it is not moved")
    return files, folders


def _sha(path):
    digest = hashlib.sha256()
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as handle:
        while True:
            block = handle.read(CHUNK)
            if not block:
                return digest.hexdigest()
            digest.update(block)


def _folder(path, mode):
    """Makes a folder (and what is missing above it) below the target; an existing link or file in the way is a refusal."""
    info = _lstat(path)
    if info is None:
        os.makedirs(path, mode=0o750 if mode is None else (mode & 0o777) | 0o700, exist_ok=True)
    elif not stat.S_ISDIR(info.st_mode):
        raise Fail("filesystem", "A file or link is where a folder of the target belongs")


def _copy_file(source, size, mode, mtime_ns, final):
    """Copies one file beside its place, checks it and renames it. Returns the SHA-256 of what was read from the source."""
    part = final.with_name(final.name + PART)
    if _lstat(part) is not None:
        os.unlink(part)
    digest = hashlib.sha256()
    read = 0
    try:
        fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW)
    except PermissionError as error:
        raise Fail("source_unreadable", "A file of the folder to move cannot be read by the owner of the new folder") from error
    except FileNotFoundError as error:
        raise Fail("source_changed", "A file changed while the folder was moved") from error
    with os.fdopen(fd, "rb") as src:
        opened = os.fstat(src.fileno())
        if not stat.S_ISREG(opened.st_mode) or opened.st_size != size or opened.st_mtime_ns != mtime_ns:
            raise Fail("source_changed", "A file changed while the folder was moved")
        out_fd = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(out_fd, "wb") as out:
            while True:
                block = src.read(CHUNK)
                if not block:
                    break
                digest.update(block)
                read += len(block)
                out.write(block)
            out.flush()
            os.fsync(out.fileno())
        after = os.fstat(src.fileno())
        if read != size or after.st_size != size or after.st_mtime_ns != mtime_ns:
            raise Fail("source_changed", "A file changed while the folder was moved")
    sha = digest.hexdigest()
    # read back: what is on the target is what was read from the source
    if os.lstat(part).st_size != size or _sha(part) != sha:
        os.unlink(part)
        raise Fail("verify_failed", "A file was not written as it was read")
    # the permissions of the source stay (never wider than its own, always usable by its owner)
    os.chmod(part, (mode & 0o777) | 0o600)
    os.utime(part, ns=(mtime_ns, mtime_ns))
    os.replace(part, final)
    return sha


def _transform(spec, root, to):
    """A file of the target made from a file of the source (the lists of a legacy archive, cut in two). Returns (rel, size)."""
    kind = spec["kind"]
    out_rel = _safe(spec["to"])
    if kind == "marker":
        try:
            data = (_join(root, _safe(spec["from"]))).read_bytes()
        except FileNotFoundError:
            return None
    else:
        source = _join(root, _safe(spec["from"]))
        try:
            value = json.loads(source.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return None
        except ValueError as error:
            raise Fail("filesystem", "A list of the archive cannot be read") from error
        drive = spec["keep"] == "drive"

        def mine(key):
            return key.startswith("Drive/") == drive

        if kind == "split-keys":
            value = {key: item for key, item in value.items() if mine(key)}
        elif kind == "split-paths":
            value = [item for item in value if mine(str(item.get("path", "")) if isinstance(item, dict) else "")]
        else:
            raise Fail("internal", "Unknown transform")
        data = json.dumps(value).encode("utf-8")
    final = _join(to, out_rel)
    _folder(final.parent, None)
    part = final.with_name(final.name + PART)
    if _lstat(part) is not None:
        os.unlink(part)
    fd = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as out:
        out.write(data)
        out.flush()
        os.fsync(out.fileno())
    os.chmod(part, 0o640)
    os.replace(part, final)
    return out_rel, len(data)


def _walk_target(to):
    """What the target holds now: `{rel: size}` for files, nothing followed. Entries of the disk itself are left out."""
    found = {}
    stack = [("", Path(to))]
    while stack:
        rel, folder = stack.pop()
        with os.scandir(folder) as entries:
            for entry in entries:
                if not rel and entry.name in SYSTEM_ENTRIES:
                    continue
                below = f"{rel}/{entry.name}" if rel else entry.name
                info = entry.stat(follow_symlinks=False)
                if stat.S_ISDIR(info.st_mode):
                    stack.append((below, folder / entry.name))
                elif stat.S_ISREG(info.st_mode):
                    found[below] = info.st_size
                else:
                    found[below] = -1
    return found


def _bare(folder):
    """A folder with nothing in it at all (not even an entry of the disk)."""
    with os.scandir(folder) as entries:
        return not any(True for _ in entries)


def _empty(to):
    with os.scandir(to) as entries:
        return not any(entry.name not in SYSTEM_ENTRIES for entry in entries)


def _survey(root, pieces):
    """`survey`, with a folder or file that the owner of the target may not read named as that (never as a failed write)."""
    try:
        return survey(root, pieces)
    except PermissionError as error:
        raise Fail("source_unreadable", "The folder to move cannot be read by the owner of the new folder") from error


def _listing(files, folders):
    """What a survey saw: every file with its size and time, and every folder."""
    return {rel: (size, mtime) for rel, _, size, _, mtime in files}, set(folders)


def _only_grown(before, after):
    """Whether the source now holds everything it held (the same size and time) and perhaps more."""
    old_files, old_folders = before
    new_files, new_folders = after
    return old_folders <= new_folders and all(new_files.get(rel) == item for rel, item in old_files.items())


# The source is looked at again after a pass; what was added meanwhile gets one more pass. A source that still changes after this many
# passes is not moved: it is said so and nothing is switched.
PASSES = 3


def move(cfg, job, root=Path("/from"), to=Path("/to"), clock=time.monotonic):
    pieces = cfg["pieces"]
    transforms = cfg.get("transforms", [])
    report.emit("stage", name="survey")
    files, folders = _survey(root, pieces)
    total, total_bytes = len(files), sum(item[2] for item in files)
    report.emit("survey", files=total, bytes=total_bytes)
    if not to.is_dir() or to.is_symlink():
        raise Fail("storage_unavailable", "The target folder is not there")
    # a refused run leaves no journal: the next run asks the same question again
    if not (job / JOURNAL).exists() and not _empty(to):
        raise Fail("target_not_empty", "The target folder is not empty")
    journal = Journal(job / JOURNAL)
    try:
        report.emit("stage", name="copy")
        done = done_bytes = 0
        last = clock()
        for attempt in range(PASSES):
            for rel in sorted(folders):
                _folder(_join(to, rel), None)
            done = done_bytes = 0
            for rel, source, size, mode, mtime in files:
                final = _join(to, rel)
                _folder(final.parent, None)
                known = journal.done.get(rel)
                info = _lstat(final)
                if (
                    known
                    and info is not None
                    and stat.S_ISREG(info.st_mode)
                    and info.st_size == size
                    and known["s"] == size
                    and known.get("m") == mtime
                ):
                    pass  # done before the stop: checked then
                else:
                    if info is not None and not stat.S_ISREG(info.st_mode):
                        raise Fail("filesystem", "A folder or link is where a file of the target belongs")
                    if info is not None and rel not in journal.done:
                        # a file the journal does not know is not ours to replace: never overwrite
                        raise Fail("target_not_empty", "The target folder holds a file of its own")
                    sha = _copy_file(source, size, mode, mtime, final)
                    journal.add(rel, size, sha, mtime)
                done += 1
                done_bytes += size
                now = clock()
                if now - last >= FIRST_PROGRESS:
                    report.emit("progress", files=done, bytes=done_bytes, total=total, totalBytes=total_bytes)
                    last = now
            made = []
            for spec in transforms:
                item = _transform(spec, root, to)
                if item:
                    made.append(item)
            # the same file system, the same files, the same sizes: counted again from what is on the target
            expected = {rel: size for rel, _, size, _, _ in files}
            expected.update(dict(made))
            found = _walk_target(to)
            missing = [rel for rel in expected if found.get(rel) != expected[rel]]
            extra = [rel for rel in found if rel not in expected and not rel.endswith(PART)]
            if missing or extra:
                raise Fail("verify_failed", f"The target differs from the source: {len(missing)} missing or changed, {len(extra)} extra")
            # the source is surveyed again: what it holds now must be what was copied, or only more of it (copied in one more pass)
            again_files, again_folders = _survey(root, pieces)
            before, after = _listing(files, folders), _listing(again_files, again_folders)
            if before == after:
                report.emit("done", files=done, bytes=done_bytes)
                return
            if not _only_grown(before, after):
                raise Fail("source_changed", "A file changed while the folder was moved")
            files, folders = again_files, again_folders
            total, total_bytes = len(files), sum(item[2] for item in files)
            report.emit("survey", files=total, bytes=total_bytes)
        raise Fail("source_changed", "The folder kept changing while it was moved")
    finally:
        journal.close()


def rename(cfg, space=Path("/space")):
    """One rename on one file system. The target is not there yet, or an empty folder."""
    source, target = _join(space, _safe(cfg["from"])), _join(space, _safe(cfg["to"]))
    info = _lstat(source)
    if info is None or not stat.S_ISDIR(info.st_mode):
        raise Fail("source_missing", "The folder to move is not there")
    other = _lstat(target)
    if other is not None and (not stat.S_ISDIR(other.st_mode) or not _empty(target)):
        raise Fail("target_not_empty", "The target folder is not empty")
    _folder(target.parent, None)
    try:
        os.rename(source, target)
    except OSError as error:
        raise Fail("cross_device" if error.errno == 18 else "filesystem", "The folder could not be renamed") from error
    report.emit("done", files=0, bytes=0)


def aside(cfg, parent=Path("/parent")):
    """Renames a folder inside its parent (the old folder to `_old-...`, or back). Never over something that is there."""
    name, new = cfg["name"], cfg["new"]
    for part in (name, new):
        if part in ("", ".", "..") or "/" in part or "\0" in part:
            raise Fail("filesystem", "Unsafe name")
    info = _lstat(parent / name)
    if info is None or not stat.S_ISDIR(info.st_mode):
        raise Fail("source_missing", "The folder is not there")
    final = new
    if cfg.get("exact"):
        # a name that must be this one (an undo gives the old folder its own name back): never numbered. Only a folder with
        # nothing in it (Docker makes one for a bind that was missing) is taken away; anything else stays and the move stops.
        other = _lstat(parent / new)
        if other is not None:
            if not stat.S_ISDIR(other.st_mode) or not _bare(parent / new):
                raise Fail("name_taken", "The name is taken by something else")
            try:
                os.rmdir(parent / new)
            except OSError as error:
                raise Fail("filesystem", "The empty folder in the way could not be taken away") from error
    else:
        for n in range(2, 100):
            if _lstat(parent / final) is None:
                break
            final = f"{new}-{n}"
        else:
            raise Fail("filesystem", "No free name for the old folder")
    os.rename(parent / name, parent / final)
    report.emit("aside", name=final)
    report.emit("done", files=0, bytes=0)


MODES = ("move", "rename", "aside")


def main(cfg, job):
    if cfg["mode"] == "move":
        move(cfg, job)
    elif cfg["mode"] == "rename":
        rename(cfg)
    else:
        aside(cfg)
