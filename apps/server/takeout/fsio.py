"""Writing into an archive that is not neo's alone (the iCloud archive, neo's copy on a share): every path is a list of plain
components opened one at a time from its parent with `O_NOFOLLOW`, so a link anywhere on the way is refused, never followed; a file
is written to a temporary name in the archive's own `.neo/tmp` (same file system) and renamed over its place, so that nobody ever reads
half a file. The caller holds the archive's `flock` (nobody else writes meanwhile).
"""

import errno
import os
import stat
import uuid

DIR = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY | getattr(os, "O_CLOEXEC", 0)
FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0)
# what an open reports for a link, a pipe, a device or a folder where a file or folder was expected
_NOT_THERE_AS = (errno.ELOOP, errno.ENXIO, errno.EISDIR, errno.ENOTDIR, errno.EMLINK)


class Unsafe(ValueError):
    """A path or a file that is not what neo writes next to: a link, a pipe, a name with `..`. A fact about that file, not the machine's."""


class TooBig(ValueError):
    pass


def parts_of(relative):
    """The components of a relative POSIX path; `Unsafe` for anything else."""
    if not isinstance(relative, str) or not relative or len(relative) > 4096 or relative.startswith("/") or "\0" in relative:
        raise Unsafe("not a relative path")
    parts = relative.split("/")
    if any(part in ("", ".", "..") for part in parts) or any(len(part.encode("utf-8", "surrogatepass")) > 255 for part in parts):
        raise Unsafe("not a plain path")
    return parts


def open_dir(root, parts, create=False, mode=0o750):
    """The descriptor of `root/parts`, none of it through a link; folders are made one at a time when `create`."""
    fd = os.open(root, DIR)
    try:
        for part in parts:
            try:
                nxt = os.open(part, DIR, dir_fd=fd)
            except FileNotFoundError:
                if not create:
                    raise
                try:
                    os.mkdir(part, mode, dir_fd=fd)
                except FileExistsError:
                    pass
                nxt = os.open(part, DIR, dir_fd=fd)
            os.close(fd)
            fd = nxt
        return fd
    except OSError as error:
        os.close(fd)
        if error.errno in _NOT_THERE_AS:
            raise Unsafe("a link or a file where a folder belongs") from error
        raise
    except BaseException:
        os.close(fd)
        raise


def read_file(dirfd, name, cap):
    """The bytes of a regular file of at most `cap` bytes, `None` when there is none. `Unsafe`: a link, a pipe, a device."""
    try:
        fd = os.open(name, FILE, dir_fd=dirfd)
    except FileNotFoundError:
        return None
    except OSError as error:
        if error.errno in _NOT_THERE_AS:
            raise Unsafe("not a regular file") from error
        raise
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise Unsafe("not a regular file")
        if info.st_size > cap:
            raise TooBig("over the cap")
        chunks = []
        left = cap + 1
        while left > 0:
            block = os.read(fd, min(left, 1024 * 1024))
            if not block:
                break
            chunks.append(block)
            left -= len(block)
        data = b"".join(chunks)
        if len(data) > cap:
            raise TooBig("over the cap")
        return data
    finally:
        os.close(fd)


def stat_file(dirfd, name):
    """`os.stat_result` of a regular file (not through a link), or `None` when there is none. `Unsafe` for any other kind."""
    try:
        info = os.stat(name, dir_fd=dirfd, follow_symlinks=False)
    except FileNotFoundError:
        return None
    except OSError as error:
        if error.errno in _NOT_THERE_AS:
            raise Unsafe("not a regular file") from error
        raise
    if not stat.S_ISREG(info.st_mode):
        raise Unsafe("not a regular file")
    return info


def _temporary(tmp_fd, mode):
    name = uuid.uuid4().hex
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0), mode, dir_fd=tmp_fd)
    return name, fd


def write_file(tmp_fd, dirfd, name, data, mode=0o640, replace=True):
    """`data` as `name` in `dirfd`: a temporary file in `tmp_fd`, fsynced, renamed into place, the folder fsynced. With `replace`
    false an existing name is `FileExistsError` (a link or a pipe in the way is `Unsafe`). The mode of a file that is replaced stays."""
    existing = stat_file(dirfd, name)
    if existing is not None:
        if not replace:
            raise FileExistsError(name)
        mode = stat.S_IMODE(existing.st_mode)
    temp, fd = _temporary(tmp_fd, mode)
    try:
        try:
            view = memoryview(data)
            while view:
                written = os.write(fd, view)
                view = view[written:]
            os.fchmod(fd, mode)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.rename(temp, name, src_dir_fd=tmp_fd, dst_dir_fd=dirfd)
    except BaseException:
        try:
            os.unlink(temp, dir_fd=tmp_fd)
        except OSError:
            pass
        raise
    os.fsync(dirfd)


def copy_file(tmp_fd, source_fd, dirfd, name, hasher=None, mode=0o640):
    """A copy of the open file `source_fd` as a new `name` (never over a file); `hasher.update` sees every block. Returns the size."""
    if stat_file(dirfd, name) is not None:
        raise FileExistsError(name)
    temp, fd = _temporary(tmp_fd, mode)
    total = 0
    try:
        try:
            while True:
                block = os.read(source_fd, 1024 * 1024)
                if not block:
                    break
                if hasher is not None:
                    hasher.update(block)
                view = memoryview(block)
                while view:
                    written = os.write(fd, view)
                    view = view[written:]
                total += len(block)
            os.fchmod(fd, mode)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.rename(temp, name, src_dir_fd=tmp_fd, dst_dir_fd=dirfd)
    except BaseException:
        try:
            os.unlink(temp, dir_fd=tmp_fd)
        except OSError:
            pass
        raise
    os.fsync(dirfd)
    return total


def unlink(dirfd, name):
    try:
        os.unlink(name, dir_fd=dirfd)
        return True
    except FileNotFoundError:
        return False


def remove_empty_folders(root, parts, stop_at=1):
    """Removes `root/parts` and its parents while they are empty, never the first `stop_at` components. Best effort: a folder with
    anything in it stays."""
    for depth in range(len(parts), stop_at, -1):
        try:
            parent = open_dir(root, parts[: depth - 1])
        except (OSError, Unsafe):
            return
        try:
            os.rmdir(parts[depth - 1], dir_fd=parent)
        except OSError:
            return
        finally:
            os.close(parent)
