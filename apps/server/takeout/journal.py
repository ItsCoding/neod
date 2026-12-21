"""The undo log of one apply: `/state/undo/<applyId>.jsonl.gz`, written before the change it describes (spec 9.3).

A record says what is about to change and what it was (`prev`) and will be (`new`). The log is appended one gzip member per batch,
fsynced (and the folder once, when the file is made) before the batch's first change. A crash therefore leaves, at worst, records of
changes that were not made: undo finds the file in its previous state and leaves it. A torn last member is read as far as it goes.

Records (`op`):
- `xmp`: `root` (`icloud` or `archive`), `path`, `prev` (base64 of the bytes replaced, or null: neo made the file), `new` (SHA-256 of
  the bytes written), `seq` (the plan row);
- `override`: `key` (the asset), `prev` and `new` (an entry of `.neo/overrides.json`, or null);
- `file`: a link or copy neo made in `Immich/` (`path`, `src` in `Library/`, `sha`, `size`, `seq`);
- `favorite`, `album_make`, `album_add`, `visibility`: what Immich had before (written by `immich.py`);
- `immich_owner`: `id`, the user of the Immich key the repair went on with (an undo with another Immich is refused).
- `overrides_file`: whether `.neo/overrides.json` existed before the repair.
"""

import base64
import errno
import gzip
import json
import os
import struct
import zlib

from errors import Fail

TAIL_MAX = 64 * 2**20
MAX_LINE = 1024 * 1024
HEX = frozenset("0123456789abcdef")
PERMANENT = frozenset({errno.ELOOP, errno.EISDIR, errno.ENOTDIR, errno.ENXIO})
# What the undo log and its folder are made with. A worker that runs as the login user shares neo's state with neo through the group
# `neo-stacks` (`share_state`): then neo, and a later run as neo, can go on with them. Otherwise they are private to the one user.
DIR_MODE = 0o700
FILE_MODE = 0o600


def share_state():
    global DIR_MODE, FILE_MODE
    DIR_MODE = 0o770
    FILE_MODE = 0o660


def path_of(state, apply_id):
    if not isinstance(apply_id, str) or len(apply_id) != 20 or any(c not in HEX for c in apply_id):
        raise ValueError("not an apply id")
    return os.path.join(state, "undo", apply_id + ".jsonl.gz")


def b64(data):
    return None if data is None else base64.b64encode(data).decode("ascii")


def unb64(text):
    if text is None:
        return None
    return base64.b64decode(text.encode("ascii"), validate=True)


def whole_length(fd):
    """How many bytes of the file at `fd` are whole gzip members: what a torn or damaged tail (a write that hit a full disk, a kill in
    the middle of a long write, a flipped bit) is cut back to, so that the members appended after it can be read. Members are
    checked with their CRC, one at a time, in blocks."""
    good = 0
    offset = 0
    unit = zlib.decompressobj(31)
    while True:
        block = os.pread(fd, 1024 * 1024, offset)
        if not block:
            # a member that has not ended is torn: it does not count
            return good
        offset += len(block)
        while block:
            try:
                unit.decompress(block)
            except zlib.error:
                return good
            if not unit.eof:
                break
            block = unit.unused_data
            good = offset - len(block)
            unit = zlib.decompressobj(31)
        else:
            continue


def _read_all(fd, offset, length):
    out = []
    while length > 0:
        block = os.pread(fd, min(length, 1024 * 1024), offset)
        if not block:
            break
        out.append(block)
        offset += len(block)
        length -= len(block)
    return b"".join(out)


def _complete_member(data, start):
    unit = zlib.decompressobj(31)
    try:
        unit.decompress(data[start:])
    except zlib.error:
        return False
    return unit.eof


HEADER = b"\x1f\x8b\x08\x00"  # what `gzip.compress` starts a member with: gzip, deflate, no flags (no extra field, name or comment)
OUT_MAX = 2**30


def _only_a_prefix(tail):
    """True when `tail` (bytes behind the whole members, no whole member inside) can be the start of one member `append` wrote that
    was never finished, with zeros after it where the data never reached the disk. False for anything else: a changed byte makes it
    damage, and so does a header that is not the one `gzip.compress` writes (a flipped flag bit, such as FEXTRA, would otherwise make
    zlib wait for more bytes for ever and look like a torn member).

    The part that is there is checked in the three places a member can end: the header (10 bytes), the deflate stream (a prefix of a
    valid stream decodes without error and without an end) and the trailer (CRC-32 and size: what is there must be the start of
    what the stream's own bytes make it, because the rest was zero). Left as torn: a flipped bit that makes the end of the stream
    unreadable, or that clears the last non-zero byte of the trailer (the member is then a prefix of itself)."""
    core = tail.rstrip(b"\x00")
    if len(core) < 10:
        return HEADER[: len(core)] == core[:4]
    if core[:4] != HEADER:
        return False
    unit = zlib.decompressobj(-15)
    crc = 0
    size = 0
    data = core[10:]
    try:
        while data:
            out = unit.decompress(data, 1024 * 1024)
            crc = zlib.crc32(out, crc)
            size += len(out)
            if size > OUT_MAX:
                return False
            if unit.eof:
                break
            data = unit.unconsumed_tail
    except zlib.error:
        return False
    if not unit.eof:
        return True
    written = unit.unused_data
    return len(written) < 8 and struct.pack("<II", crc, size & 0xFFFFFFFF).startswith(written)


def committed(conn, key):
    """The length the log is known to have had after its last fsynced append (`log_mark`, written by `Journal.append`), or None when
    nothing was recorded (a log made without the index). Only bytes behind it can be an unfinished write."""
    row = conn.execute("SELECT length FROM log_mark WHERE id=?", (key,)).fetchone()
    return row[0] if row else None


def tail_kind(fd, mark=None):
    """`(kind, good)`: `good` is the length of the whole members at the start of the file and `kind` says what is behind them:
    `whole` (nothing), `torn` (the start of a member that was never finished: a kill, a full disk or a power loss in the middle of
    an append, or zeros where the data never reached the disk) or `damaged` (anything else: a changed byte, garbage, or a whole
    member that follows the bad bytes). A torn tail describes changes that were never made (the log is written before them); damage
    in the middle loses records of changes that were.

    `mark`: the length the index says the log had after its last fsynced append. What was fsynced is whole: a log that is shorter
    than that, or whose whole members end before it, lost bytes that were on the disk, whatever the bytes behind look like. Without
    it a corrupted last member can look like an unfinished one (the shape of the bytes cannot tell them apart)."""
    size = os.fstat(fd).st_size
    good = whole_length(fd) if size else 0
    if mark is not None and (size < mark or good < mark):
        return "damaged", good
    if good >= size:
        return "whole", good
    if size - good > TAIL_MAX:
        return "damaged", good
    tail = _read_all(fd, good, size - good)
    at = tail.find(b"\x1f\x8b\x08", 1)
    while at != -1:
        if _complete_member(tail, at):
            return "damaged", good
        at = tail.find(b"\x1f\x8b\x08", at + 1)
    if not tail.strip(b"\x00") or _only_a_prefix(tail):
        return "torn", good
    return "damaged", good


class Journal:
    """Append only. One writer (the run holds the archive's lock). A log that already exists is read through first: a torn tail (the
    start of a member that was never finished) is cut off (`repaired` says how many bytes), because everything appended behind it would
    never be read again. Damage anywhere else is never cut: the records after it are still there for undo, so the log is refused
    (`journal_refused`) and stays as it is.

    With `conn` (the index) the length after every fsynced append is recorded (`log_mark`), and a log is judged against it."""

    def __init__(self, state, apply_id, conn=None):
        self.path = path_of(state, apply_id)
        self.conn = conn
        self.key = apply_id
        folder = os.path.dirname(self.path)
        os.makedirs(folder, mode=DIR_MODE, exist_ok=True)
        try:
            self.fd = os.open(self.path, os.O_RDWR | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0), FILE_MODE)
        except OSError as error:
            if error.errno not in PERMANENT:
                raise
            raise Fail("journal_refused", "The undo log of this repair is not a log") from error
        self.repaired = 0
        try:
            size = os.fstat(self.fd).st_size
            kind, keep = tail_kind(self.fd, committed(conn, apply_id) if conn is not None else None)
            if kind == "damaged":
                raise Fail("journal_refused", "The undo log of this repair is damaged")
            if keep < size:
                os.ftruncate(self.fd, keep)
                os.fsync(self.fd)
                self.repaired = size - keep
            if conn is not None:
                # what is whole now was read from the disk: it is the least the log has from here on
                self._mark(keep)
        except BaseException:
            os.close(self.fd)
            self.fd = None
            raise
        # the name itself must survive a crash too
        dirfd = os.open(folder, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(dirfd)
        finally:
            os.close(dirfd)

    def _mark(self, length):
        self.conn.execute("INSERT OR REPLACE INTO log_mark(id, length) VALUES(?,?)", (self.key, length))

    def append(self, records):
        """One gzip member of `records`, fsynced before this returns."""
        if not records:
            return
        raw = b"".join(json.dumps(r, ensure_ascii=True, separators=(",", ":")).encode("ascii") + b"\n" for r in records)
        view = memoryview(gzip.compress(raw, 6))
        while view:
            written = os.write(self.fd, view)
            view = view[written:]
        os.fsync(self.fd)
        if self.conn is not None:
            self._mark(os.fstat(self.fd).st_size)

    def close(self):
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None


class Reading:
    """The records of a log, in order. `damaged` is true when records were lost: bytes that are not a member, or a member that does not
    read, with more behind them, or in the middle. `torn` is true when the log ends in the start of a member that was never finished
    (a kill during an append): its records describe changes that were never made, so it is read as far as it goes and is no damage.
    `mark` as in `tail_kind`. A failure of the disk (EIO, EMFILE...) is not damage of the log: it ends the run and the next one reads again."""

    def __init__(self, path, mark=None):
        self.path = path
        self.mark = mark
        self.damaged = False
        self.torn = False

    def _classify(self):
        try:
            fd = os.open(self.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0))
            try:
                kind, _ = tail_kind(fd, self.mark)
            finally:
                os.close(fd)
        except OSError as error:
            # a path that is no log (a link, a folder) is damage; a failure of the disk is the machine's and is not read as damage
            if error.errno not in PERMANENT:
                raise
            kind = "damaged"
        if kind == "torn":
            self.torn = True
        else:
            self.damaged = True

    def __iter__(self):
        try:
            fd = os.open(self.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0))
        except FileNotFoundError:
            # a log that was appended to and is gone lost every record it had: that is damage, not an empty log (a mark of 0 is a
            # log that was opened and never appended to)
            if self.mark:
                self.damaged = True
            return
        except OSError as error:
            # a link or a folder where the log should be is no log: damage (a failure of the disk is the machine's)
            if error.errno not in PERMANENT:
                raise
            self.damaged = True
            return
        try:
            raw = os.fdopen(fd, "rb")
        except OSError as error:
            # a folder opens read-only but is not a file to read
            os.close(fd)
            if error.errno not in PERMANENT:
                raise
            self.damaged = True
            return
        with raw:
            if self.mark is not None and os.fstat(raw.fileno()).st_size < self.mark:
                # bytes that were on the disk are gone: what is left is read, and the log says it is not whole
                self.damaged = True
            stream = gzip.GzipFile(fileobj=raw)
            try:
                while True:
                    line = stream.readline(MAX_LINE + 1)
                    if not line:
                        return
                    if len(line) > MAX_LINE or not line.endswith(b"\n"):
                        self.damaged = True
                        return
                    try:
                        record = json.loads(line)
                    except (ValueError, RecursionError):
                        self.damaged = True
                        return
                    if isinstance(record, dict):
                        yield record
            except (EOFError, gzip.BadGzipFile, zlib.error, RecursionError):
                self._classify()
            except OSError as error:
                if error.errno not in PERMANENT:
                    raise
                self.damaged = True
