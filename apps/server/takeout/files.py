"""Opening a file of an archive the worker did not make (the owner's Takeout, neo's copy and the iCloud archive on a share that
others may write, anything under `/state`): never through a link, never a pipe or a device, never read past a cap.

`open_regular` is the one way these files are opened. The checks are on the descriptor (`fstat`), not on the path, so nothing can
be swapped between a check and the open.
"""

import errno
import os
import stat


class NotRegular(ValueError):
    """The path is a link, a pipe, a device, a folder: not a file neo reads. A fact about that one file (damage), not the machine's."""


class TooBig(ValueError):
    """The file is larger than the cap that was asked for."""


_NOT_A_FILE = (errno.ELOOP, errno.ENXIO, errno.EISDIR, errno.ENOTDIR, errno.EMLINK)


def open_regular(path, root=None):
    """A binary file object of the regular file at `path`. `NotRegular` for a link, a pipe, a device or a folder. `O_NOFOLLOW`
    only covers the last component of a path, so a caller that does not trust the folders on the way (a share others write to)
    names `root`: every component below `root` is then opened from its parent with `O_NOFOLLOW | O_DIRECTORY`, and a link anywhere
    on the way is `NotRegular`. Every other `OSError` (a missing file, an I/O error, a permission) is the caller's to classify."""
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0)
    try:
        fd = _walk(path, root, flags) if root is not None else os.open(path, flags)
    except OSError as error:
        if error.errno in _NOT_A_FILE:
            raise NotRegular("not a regular file") from error
        raise
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise NotRegular("not a regular file")
        return os.fdopen(fd, "rb")
    except BaseException:
        os.close(fd)
        raise


def _walk(path, root, flags):
    """The descriptor of `path` below `root`, one component at a time, none of them through a link."""
    parts = os.path.relpath(path, root).split(os.sep)
    if not parts or parts[0] == os.pardir or any(p in ("", os.curdir, os.pardir) for p in parts):
        raise NotRegular("not below the folder")
    directory = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0)
    fd = os.open(root, directory)
    try:
        for part in parts[:-1]:
            nxt = os.open(part, directory, dir_fd=fd)
            os.close(fd)
            fd = nxt
        last = os.open(parts[-1], flags, dir_fd=fd)
    finally:
        os.close(fd)
    return last


def read_capped(path, cap, root=None):
    """The bytes of a regular file of at most `cap` bytes. `TooBig` when it is larger (it is not read)."""
    with open_regular(path, root) as fp:
        if os.fstat(fp.fileno()).st_size > cap:
            raise TooBig("over the cap")
        data = fp.read(cap + 1)
    if len(data) > cap:
        raise TooBig("over the cap")
    return data
