"""Copies the data of an app from one place to another (`/from` to `/to`), compares the two, and takes a copy away again.

neod runs this by itself in a container of the worker's image, as root of that container, without a network and with only the rights
a copy needs. The app is stopped meanwhile. An app can write whatever it likes into its data, so nothing in there is trusted:

- no link is followed, a link is copied as the link it is;
- a folder on another file system ends the copy. What is mounted below a folder of the host is not in the container at all (the bind is not
  recursive), so neod itself looks for that before it runs this;
- a device file ends the copy (it is never made on the other side);
- nothing is written but new files inside `/to`, which must be empty;
- no name of a file is ever told: what comes out is counts, sizes and fixed words.

One JSON object per line on the standard output: `progress`, then `done` or `error` with a `code`.
"""

import ctypes
import errno
import json
import os
import resource
import shutil
import stat
import sys
import time

CHUNK = 1024 * 1024
MAX_DEPTH = 400
TELL_SECONDS = 0.5
# what the kernel keeps for itself and gives every new file on its own
OWN_XATTRS = {"security.selinux"}

READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
FOLDER = READ | os.O_DIRECTORY


class Refused(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


class Teller:
    """Says how far it is, a few times a second at most."""

    def __init__(self, out, clock=time.monotonic):
        self.out = out
        self.clock = clock
        self.files = 0
        self.bytes = 0
        self.told = clock()

    def add(self, files=0, size=0):
        self.files += files
        self.bytes += size
        now = self.clock()
        if now - self.told >= TELL_SECONDS:
            self.told = now
            self.out({"event": "progress", "files": self.files, "bytes": self.bytes})


def say(line):
    sys.stdout.write(json.dumps(line) + "\n")
    sys.stdout.flush()


def mounts_below(root, table="/proc/self/mountinfo"):
    """Whether something else is mounted inside `root`."""
    inside = root.rstrip("/") + "/"
    with open(table, encoding="utf-8", errors="surrogateescape") as lines:
        return any(line.split(" ")[4].startswith(inside) for line in lines if line.count(" ") > 5)


def _names(fd):
    return sorted(os.listdir(fd), key=os.fsencode)


def _enter(name, parent, info, dev):
    """A folder of the tree, opened. It is the one that was looked at, on the same file system."""
    if info.st_dev != dev:
        raise Refused("other_mount")
    fd = os.open(name, FOLDER, dir_fd=parent)
    now = os.fstat(fd)
    if (now.st_dev, now.st_ino) != (info.st_dev, info.st_ino):
        os.close(fd)
        raise Refused("changed")
    return fd


def _look(name, parent):
    info = os.lstat(name, dir_fd=parent)
    if stat.S_ISBLK(info.st_mode) or stat.S_ISCHR(info.st_mode):
        raise Refused("device")
    return info


def _deeper(depth):
    if depth >= MAX_DEPTH:
        raise Refused("too_deep")


# ---- how much there is ----


def survey(root, tell):
    """The app may still run: what goes, or is swapped, between two looks is left out. The copy itself is strict."""
    top = os.open(root, FOLDER)
    seen = set()
    taken = 0

    def walk(fd, dev, depth):
        nonlocal taken
        _deeper(depth)
        for name in _names(fd):
            try:
                info = _look(name, fd)
                inner = _enter(name, fd, info, dev) if stat.S_ISDIR(info.st_mode) else None
            except OSError as error:
                if error.errno in (errno.ENOENT, errno.ENOTDIR, errno.ELOOP):
                    continue
                raise
            except Refused as refused:
                if refused.code == "changed":
                    continue
                raise
            if inner is not None:
                try:
                    walk(inner, dev, depth + 1)
                finally:
                    os.close(inner)
            if info.st_nlink > 1 and not stat.S_ISDIR(info.st_mode):
                if info.st_ino in seen:
                    tell.add(files=1)
                    continue
                seen.add(info.st_ino)
            size = info.st_blocks * 512
            taken += size
            tell.add(files=1, size=size)

    try:
        walk(top, os.fstat(top).st_dev, 0)
    finally:
        os.close(top)
    return {"files": tell.files, "bytes": taken}


# ---- the copy ----


def _xattrs(at, **how):
    try:
        names = os.listxattr(at, **how)
    except OSError as error:
        if error.errno in (errno.ENOTSUP, errno.EPERM):
            return {}
        raise
    return {name: os.getxattr(at, name, **how) for name in names if name not in OWN_XATTRS}


def _give_xattrs(at, wanted, **how):
    try:
        for name, value in wanted.items():
            os.setxattr(at, name, value, **how)
    except OSError as error:
        raise Refused("attributes") from error


def _holes(source, size):
    """The parts of a file that hold something: `(start, end)`."""
    at = 0
    while at < size:
        try:
            start = os.lseek(source, at, os.SEEK_DATA)
        except OSError as error:
            if error.errno == errno.ENXIO:
                return  # nothing but a hole up to the end
            raise
        end = min(os.lseek(source, start, os.SEEK_HOLE), size)
        if end <= start:
            return
        yield start, end
        at = end


def _copy_bytes(source, target, size, tell):
    os.ftruncate(target, size)
    for start, end in _holes(source, size):
        at = start
        while at < end:
            data = os.pread(source, min(CHUNK, end - at), at)
            if not data:
                raise Refused("changed")
            done = 0
            while done < len(data):
                done += os.pwrite(target, memoryview(data)[done:], at + done)
            at += len(data)
            tell.add(size=len(data))


def _copy_file(name, source_dir, target_dir, info, tell):
    source = os.open(name, READ, dir_fd=source_dir)
    try:
        opened = os.fstat(source)
        if not stat.S_ISREG(opened.st_mode) or (opened.st_dev, opened.st_ino) != (info.st_dev, info.st_ino):
            raise Refused("changed")
        target = os.open(
            name,
            os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
            0o600,
            dir_fd=target_dir,
        )
        try:
            _copy_bytes(source, target, opened.st_size, tell)
            after = os.fstat(source)
            if (after.st_size, after.st_mtime_ns) != (opened.st_size, opened.st_mtime_ns):
                raise Refused("changed")
            _finish(source, target, opened)
        finally:
            os.close(target)
    finally:
        os.close(source)


def _finish(source, target, info):
    """Owner, rights, attributes and times of an opened file or folder. The owner first: changing it takes rights away."""
    os.fchown(target, info.st_uid, info.st_gid)
    os.fchmod(target, stat.S_IMODE(info.st_mode))
    _give_xattrs(target, _xattrs(source))
    os.utime(target, ns=(info.st_atime_ns, info.st_mtime_ns))


def _copy_special(name, source_dir, target_dir, info):
    mode = info.st_mode
    if stat.S_ISLNK(mode):
        os.symlink(os.readlink(name, dir_fd=source_dir), name, dir_fd=target_dir)
    elif stat.S_ISFIFO(mode):
        os.mkfifo(name, 0o600, dir_fd=target_dir)
    elif stat.S_ISSOCK(mode):
        os.mknod(name, stat.S_IFSOCK | 0o600, dir_fd=target_dir)
    else:
        raise Refused("device")
    os.chown(name, info.st_uid, info.st_gid, dir_fd=target_dir, follow_symlinks=False)
    if not stat.S_ISLNK(mode):
        # made a moment ago by this program, in a folder nobody else can reach: it is no link
        os.chmod(name, stat.S_IMODE(mode), dir_fd=target_dir)
    os.utime(name, ns=(info.st_atime_ns, info.st_mtime_ns), dir_fd=target_dir, follow_symlinks=False)


def copy(root, to, tell):
    source_top = os.open(root, FOLDER)
    target_top = os.open(to, FOLDER)
    links = {}
    if os.listdir(target_top):
        raise Refused("target_not_empty")
    # closed until everything is in it: its own rights come last
    os.fchmod(target_top, 0o700)

    def walk(source, target, dev, path):
        _deeper(len(path))
        for name in _names(source):
            info = _look(name, source)
            if stat.S_ISDIR(info.st_mode):
                inner = _enter(name, source, info, dev)
                try:
                    os.mkdir(name, 0o700, dir_fd=target)
                    made = os.open(name, FOLDER, dir_fd=target)
                    try:
                        walk(inner, made, dev, [*path, name])
                        # last: what is written in a folder changes its times
                        _finish(inner, made, info)
                    finally:
                        os.close(made)
                finally:
                    os.close(inner)
                tell.add(files=1)
                continue
            if info.st_nlink > 1:
                first = links.get(info.st_ino)
                if first is not None:
                    os.link(first, name, src_dir_fd=target_top, dst_dir_fd=target, follow_symlinks=False)
                    tell.add(files=1)
                    continue
                links[info.st_ino] = os.path.join(*path, name)
            if stat.S_ISREG(info.st_mode):
                _copy_file(name, source, target, info, tell)
            else:
                _copy_special(name, source, target, info)
            tell.add(files=1)

    try:
        top = os.fstat(source_top)
        walk(source_top, target_top, top.st_dev, [])
        _finish(source_top, target_top, top)
        _flush(target_top)
    finally:
        os.close(target_top)
        os.close(source_top)
    return {"files": tell.files, "bytes": tell.bytes}


def _flush(fd):
    """The whole copy is on the disk, not only on its way there. An error of a late write is told here."""
    sync = getattr(ctypes.CDLL(None, use_errno=True), "syncfs", None)
    if sync is None:
        os.sync()
    elif sync(fd) != 0:
        raise OSError(ctypes.get_errno(), "syncfs")


# ---- the comparison ----


def _same_bytes(name, a_dir, b_dir, size, tell):
    a = os.open(name, READ, dir_fd=a_dir)
    try:
        b = os.open(name, READ, dir_fd=b_dir)
        try:
            # what is compared comes from the disk, not from what is left of the copy in memory
            os.posix_fadvise(b, 0, 0, os.POSIX_FADV_DONTNEED)
            at = 0
            while at < size:
                one = os.pread(a, CHUNK, at)
                if not one or one != os.pread(b, len(one), at):
                    return False
                at += len(one)
                tell.add(size=len(one))
            return os.fstat(b).st_size == size
        finally:
            os.close(b)
    finally:
        os.close(a)


def compare(root, to, tell):
    a_top = os.open(root, FOLDER)
    b_top = os.open(to, FOLDER)
    pairs = {}

    def same(a, b):
        kind = stat.S_IFMT(a.st_mode)
        if (
            a.st_mode != b.st_mode
            or (a.st_uid, a.st_gid) != (b.st_uid, b.st_gid)
            or a.st_mtime_ns != b.st_mtime_ns
            or (kind == stat.S_IFREG and a.st_size != b.st_size)
        ):
            raise Refused("different")

    def walk(a_dir, b_dir, depth):
        _deeper(depth)
        names = _names(a_dir)
        if names != _names(b_dir):
            raise Refused("different")
        for name in names:
            a = _look(name, a_dir)
            b = _look(name, b_dir)
            same(a, b)
            if stat.S_ISDIR(a.st_mode):
                inner = os.open(name, FOLDER, dir_fd=a_dir)
                try:
                    other = os.open(name, FOLDER, dir_fd=b_dir)
                    try:
                        if _xattrs(inner) != _xattrs(other):
                            raise Refused("different")
                        walk(inner, other, depth + 1)
                    finally:
                        os.close(other)
                finally:
                    os.close(inner)
                tell.add(files=1)
                continue
            if a.st_nlink != b.st_nlink:
                raise Refused("different")
            if a.st_nlink > 1:
                known = pairs.get(a.st_ino)
                if known is not None:
                    if known != b.st_ino:
                        raise Refused("different")
                    tell.add(files=1)
                    continue
                pairs[a.st_ino] = b.st_ino
            if stat.S_ISLNK(a.st_mode):
                if os.readlink(name, dir_fd=a_dir) != os.readlink(name, dir_fd=b_dir):
                    raise Refused("different")
            elif stat.S_ISREG(a.st_mode):
                for_a, for_b = (f"/proc/self/fd/{fd}/{name}" for fd in (a_dir, b_dir))
                if _xattrs(for_a, follow_symlinks=False) != _xattrs(for_b, follow_symlinks=False):
                    raise Refused("different")
                if not _same_bytes(name, a_dir, b_dir, a.st_size, tell):
                    raise Refused("different")
            tell.add(files=1)

    try:
        same(os.fstat(a_top), os.fstat(b_top))
        if _xattrs(a_top) != _xattrs(b_top):
            raise Refused("different")
        walk(a_top, b_top, 0)
    finally:
        os.close(b_top)
        os.close(a_top)
    return {"files": tell.files, "bytes": tell.bytes}


# ---- taking a copy away ----


def remove(parent, name):
    """Deletes the folder `name` of `parent` with all that is in it. One that is not there is gone already."""
    if name in ("", ".", "..") or "/" in name or "\0" in name:
        raise Refused("bad_name")
    fd = os.open(parent, FOLDER)
    try:
        try:
            info = os.lstat(name, dir_fd=fd)
        except FileNotFoundError:
            return {"files": 0, "bytes": 0}
        if not stat.S_ISDIR(info.st_mode):
            raise Refused("not_a_folder")
        if info.st_dev != os.fstat(fd).st_dev:
            raise Refused("other_mount")
        if not shutil.rmtree.avoids_symlink_attacks:
            raise Refused("filesystem")
        shutil.rmtree(name, dir_fd=fd)
        os.fsync(fd)
    finally:
        os.close(fd)
    return {"files": 0, "bytes": 0}


CODES = {
    errno.ENOSPC: "no_space",
    errno.EDQUOT: "no_space",
    errno.EIO: "read_error",
    errno.EROFS: "read_only",
}


def main(argv, out=say, root="/from", to="/to", parent="/parent", table="/proc/self/mountinfo"):
    try:
        soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        want = 4 * MAX_DEPTH if hard == resource.RLIM_INFINITY else min(hard, 4 * MAX_DEPTH)
        if soft != resource.RLIM_INFINITY and soft < want:
            resource.setrlimit(resource.RLIMIT_NOFILE, (want, hard))
        sys.setrecursionlimit(10 * MAX_DEPTH)
        tell = Teller(out)
        mode = argv[0] if argv else ""
        used = {"survey": [root], "copy": [root, to], "compare": [root, to], "remove": [parent]}.get(mode)
        if used is None:
            raise Refused("bad_mode")
        if mode != "remove" and any(mounts_below(at, table) for at in used):
            raise Refused("other_mount")
        if mode == "survey":
            done = survey(root, tell)
        elif mode == "copy":
            done = copy(root, to, tell)
        elif mode == "compare":
            done = compare(root, to, tell)
        else:
            done = remove(parent, argv[1] if len(argv) > 1 else "")
        out({"event": "done", **done})
        return 0
    except Refused as refused:
        out({"event": "error", "code": refused.code})
    except OSError as error:
        # the message of the error would name a file
        out({"event": "error", "code": CODES.get(error.errno, "filesystem")})
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
