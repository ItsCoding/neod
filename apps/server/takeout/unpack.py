"""Reading the parts into neo's copy (spec 6.1 to 6.3).

Entries are never extracted with `extractall`/`extract`: each one is opened as a stream, the bytes are written by this module to
a temporary file in `.neo/tmp` while SHA-256 and SHA-1 are computed, and the file is renamed to `Library/<safe folder>/<safe name>`
or dropped when that content is already known. An output path is always made of neo's own pieces; nothing from an archive becomes a
path without `safe.safe_name`. Nothing from an archive is executed, imported or passed to a program; this module starts no process.

The caps of spec 6.1 are enforced here, one rule per place, so that `test_unpack.py` can name each of them.
"""

import gzip
import hashlib
import os
import stat
import struct
import tarfile
import time
import zipfile
import zlib

import pairing
from archive import path_key
import parts as parts_module
import report
import safe
import errors
from errors import Fail

CHUNK = 1024 * 1024
COMMIT_ENTRIES = 500
COMMIT_SECONDS = 5
PROGRESS_SECONDS = 1.0
# the first refusals of a reason are events (the page says what kind of thing was refused); the rest are in the counts only
REFUSAL_EVENTS = 20
# a part may expand to this many times its own size, plus a constant (tgz, spec 6.1; the same bound for zips)
PART_RATIO = 20
PART_EXTRA = 2**30
# an entry of unknown size checks the free space again after this many bytes
ROOM_STEP = 64 * 1024 * 1024
MOTION_SKIP = ()


class Refuse(Exception):
    """One entry is not kept; the part goes on."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


class Truncated(Exception):
    """The part ends inside an entry (a download that stopped)."""


class PartRefused(Exception):
    """The whole part is not read (a header over the cap, a stream that is not what it says)."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


class SourceError(Exception):
    """Reading the owner's folder failed (a share that went away)."""


class Watchdog:
    """Ends a run whose source made no progress for `seconds` (a hung share): the next run resumes (spec 6.1, "Time")."""

    def __init__(self, seconds, on_trip, clock=time.monotonic, interval=None):
        import threading

        self.seconds = seconds
        self.on_trip = on_trip
        self.clock = clock
        self.last = clock()
        self.stopped = threading.Event()
        self.tripped = False
        self.interval = interval if interval is not None else max(0.05, min(5.0, seconds / 10))
        self.thread = threading.Thread(target=self._run, daemon=True)

    def start(self):
        self.thread.start()
        return self

    def kick(self):
        self.last = self.clock()

    def _run(self):
        while not self.stopped.wait(self.interval):
            if self.clock() - self.last > self.seconds:
                self.tripped = True
                self.on_trip()
                return

    def stop(self):
        self.stopped.set()


class Ingestor:
    """Writes entries into the copy and the index. One long transaction, committed every 500 entries or 5 seconds and at the end;
    each entry is a savepoint, so a failure in the middle of one leaves no half entry."""

    def __init__(self, conn, archive, stop, watchdog=None, clock=time.monotonic, total=None, part_count=None, entries_left=None, state_room=None):
        self.conn = conn
        self.state_room = state_room
        self.archive = archive
        self.stop = stop
        self.watchdog = watchdog
        self.clock = clock
        self.total = total
        self.part_count = part_count
        self.part_number = 0
        self.entries_left = safe.ENTRIES_PER_IMPORT if entries_left is None else entries_left
        self.written = 0
        self.processed = 0
        self.refused = 0
        self.refusals = {}
        self.pending = 0
        self.committed_at = clock()
        self.reported_at = float("-inf")
        self.damaged = False
        conn.execute("BEGIN")

    # ---- the transaction ----

    def commit(self):
        self.conn.execute("COMMIT")
        self.conn.execute("BEGIN")
        self.pending = 0
        self.committed_at = self.clock()
        if self.state_room is not None and not self.state_room():
            # what was done is committed; the index has no room to grow (the reserve of neo's own disk)
            raise Fail("storage_full", "There is not enough free space for the index")

    def finish(self):
        self.conn.execute("COMMIT")

    def tick(self, force=False):
        if self.watchdog:
            self.watchdog.kick()
        if self.pending >= COMMIT_ENTRIES or (self.pending and self.clock() - self.committed_at >= COMMIT_SECONDS):
            self.commit()
        self.progress(force)

    def progress(self, force=False):
        now = self.clock()
        if not force and now - self.reported_at < PROGRESS_SECONDS:
            return
        self.reported_at = now
        report.emit(
            "progress",
            done=self.processed,
            total=self.total,
            bytes=self.written,
            part=self.part_number or None,
            parts=self.part_count,
            refused=self.refused,
        )

    # ---- what the index knows ----

    def is_done(self, part_id, ordinal, name, crc, size):
        row = self.conn.execute(
            "SELECT crc32, size FROM entry WHERE part_id=? AND ordinal=? AND name=?", (part_id, ordinal, name)
        ).fetchone()
        return row is not None and row[1] == size and (crc is None or row[0] is None or row[0] == crc)

    def record(self, part_id, ordinal, name, crc, size, status, sha=None):
        self.conn.execute(
            "INSERT OR REPLACE INTO entry(part_id, name, ordinal, crc32, size, status, file_sha256) VALUES(?,?,?,?,?,?,?)",
            (part_id, name, ordinal, crc, size, status, sha),
        )
        self.pending += 1
        self.processed += 1

    def refuse(self, part_id, ordinal, name, crc, size, reason):
        shown = name if safe.clean_name(name) == name else f"#{safe.digest(name)}"
        self.record(part_id, ordinal, shown, crc, size, f"refused:{reason}")
        self.refused += 1
        count = self.refusals[reason] = self.refusals.get(reason, 0) + 1
        if count <= REFUSAL_EVENTS:
            report.refused(reason)
        if reason in ("crc", "bomb"):
            self.damaged = True
        self.tick()

    def part_refused(self, part, reason):
        """A whole part is refused for `reason`: counted live and kept as one row of the index (so the result's counts show it); the
        row goes when the part later imports."""
        self.record(part["id"], -1, "#part", None, 0, f"refused:{reason}")
        self.refused += 1
        self.refusals[reason] = self.refusals.get(reason, 0) + 1
        report.refused(reason)

    def unreadable(self, part, error):
        """A part whose bytes or structure broke the reader in a way nobody foresaw (`errors.is_part_damage`): the part is counted
        as unreadable, what was kept from it stays, the run goes on. Only the type of the exception and its place in neo's own code
        are said: its message can quote a name from the Takeout."""
        self.part_refused(part, "unreadable")
        report.log(f"A part could not be read: {report.where(error)}")

    def entry_allowed(self):
        """False once the import has read as many entries as one import may (spec 6.1: 5,000,000)."""
        if self.entries_left <= 0:
            return False
        self.entries_left -= 1
        return True

    # ---- one entry ----

    def keep(self, part, ordinal, rel, size, opener, crc=None, compress_size=None, mtime_ns=None):
        """Reads one entry of `Takeout/<Google Photos>/…` into the copy. `opener()` gives a context manager with `read(n)`.

        Raises `Fail` for what stops the run (a full disk, a share that went away) and `Truncated` when the part ends inside the
        entry; every other problem refuses the entry and returns."""
        pid = part["id"]
        comps = rel.split("/")
        inner = comps[2:]
        folder = "/".join(inner[:-1])
        name = inner[-1]
        ext = safe.extension_of(name)
        is_json = ext == "json"
        cap = safe.JSON_BYTES if is_json else safe.MEDIA_BYTES
        # `size` is None for an entry whose size is only known when its stream ends (a zip entry with a data descriptor)
        if size is not None:
            if size > cap:
                return self.refuse(pid, ordinal, rel, crc, size, "too_big")
            if compress_size is not None and size > safe.RATIO_FROM_BYTES and (compress_size == 0 or size / compress_size > safe.RATIO):
                return self.refuse(pid, ordinal, rel, crc, size, "bomb")
            budget = part.get("budget")
            if budget is not None:
                if size > budget:
                    return self.refuse(pid, ordinal, rel, crc, size, "bomb")
                part["budget"] = budget - size
        tmp = None
        try:
            try:
                stream_cm = opener()
                stream = stream_cm.__enter__()
            except zipfile.BadZipFile as error:
                # CPython refuses an entry that overlaps another (gh-109858); anything else is a header that does not fit
                return self.refuse(pid, ordinal, rel, crc, size or 0, "bomb" if "overlap" in str(error).lower() else "crc")
            except NotImplementedError:
                return self.refuse(pid, ordinal, rel, crc, size or 0, "compression")
            except UnicodeDecodeError:
                # the name in the local header is not UTF-8 under flag 0x800 (one bit of rot): the entry's header does not fit
                return self.refuse(pid, ordinal, rel, crc, size or 0, "name")
            except OSError as error:
                raise Fail("storage_unavailable", f"The source could not be read ({error.strerror})") from error
            try:
                first = self._read(stream)
                kind, family = self._kind(first, ext, is_json)
                if kind is None:
                    self.record(pid, ordinal, rel, crc, size or 0, "other")
                    self.tick()
                    return None
                if not self.archive.room_for(size or 0):
                    self.commit()
                    raise Fail("storage_full", "There is not enough free space for the next file")
                tmp = self.archive.new_temp()
                unbounded = size is None
                sha256, sha1, count, blob = self._write(
                    tmp, first, stream, size, cap, is_json, part.get("budget") if unbounded else None
                )
                if unbounded and part.get("budget") is not None:
                    part["budget"] = max(0, part["budget"] - count)
            finally:
                stream_cm.__exit__(None, None, None)
        except Refuse as refusal:
            if tmp is not None:
                tmp.unlink(missing_ok=True)
            return self.refuse(pid, ordinal, rel, crc, size or 0, refusal.reason)
        except BaseException:
            if tmp is not None:
                tmp.unlink(missing_ok=True)
            raise
        hexsha, hexsha1 = sha256, sha1
        self.conn.execute("SAVEPOINT entry")
        try:
            known = self.conn.execute("SELECT 1 FROM file WHERE sha256=?", (hexsha,)).fetchone()
            if known:
                tmp.unlink(missing_ok=True)
                status = "dup"
            else:
                path = self.archive.publish(
                    tmp,
                    folder,
                    name,
                    lambda key: self.conn.execute("SELECT 1 FROM file WHERE path_key=?", (key,)).fetchone() is not None,
                    hexsha[:8],
                    hexsha,
                )
                self.conn.execute(
                    "INSERT INTO file(sha256, sha1, size, path, path_key, kind, family) VALUES(?,?,?,?,?,?,?)",
                    (hexsha, hexsha1, count, path, path_key(path), kind, family),
                )
                status = "kept"
            cursor = self.conn.execute(
                "INSERT INTO occurrence(file_sha256, part_id, entry_name, folder, name, mtime_ns) VALUES(?,?,?,?,?,?)",
                (hexsha, pid, rel, folder, name, mtime_ns),
            )
            if is_json:
                self._sidecar(cursor.lastrowid, hexsha, folder, name, blob)
            self.record(pid, ordinal, rel, crc, size if size is not None else count, status, hexsha)
            self.conn.execute("RELEASE entry")
        except BaseException:
            self.conn.execute("ROLLBACK TO entry")
            self.conn.execute("RELEASE entry")
            raise
        self.tick()
        return None

    def _sidecar(self, occurrence_id, sha, folder, name, blob):
        fields = pairing.parse_sidecar(blob, name)
        row = self.conn.execute("SELECT path FROM file WHERE sha256=?", (sha,)).fetchone()
        self.conn.execute(
            "INSERT INTO sidecar(id, path, folder, base, title, taken, created, lat, lon, exif_lat, exif_lon, description,"
            " favorited, archived, trashed, people_count, raw_status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                occurrence_id,
                row[0] if row else "",
                folder,
                name[: -len(".json")] if name.lower().endswith(".json") else name,
                fields["title"],
                fields["taken"],
                fields["created"],
                fields["lat"],
                fields["lon"],
                fields["exif_lat"],
                fields["exif_lon"],
                fields["description"],
                fields["favorited"],
                fields["archived"],
                fields["trashed"],
                fields["people_count"],
                fields["raw_status"],
            ),
        )

    @staticmethod
    def _kind(first, ext, is_json):
        """`(kind, family)` of what an entry holds; kind None: not kept ("other files")."""
        if is_json:
            return "json", None
        sniffed = safe.sniff(first)
        if sniffed:
            return sniffed
        if ext in safe.MEDIA_EXTENSIONS:
            return ("video" if ext in safe.VIDEO_EXTENSIONS else "photo"), None
        return None, None

    def _read(self, stream, size=CHUNK):
        self.stop.check()
        if self.watchdog:
            self.watchdog.kick()
        try:
            return stream.read(size)
        except zipfile.BadZipFile as error:
            # the zip reader checks the CRC at the end of an entry
            raise Refuse("crc") from error
        except (zlib.error, gzip.BadGzipFile) as error:
            # BadGzipFile is an OSError by inheritance, and says the bytes are not gzip: the entry is damaged, the share is fine
            raise Refuse("crc") from error
        except NotImplementedError as error:
            raise Refuse("compression") from error
        except (EOFError, tarfile.ReadError) as error:
            raise Truncated() from error
        except Fail:
            raise
        except OSError as error:
            raise Fail("storage_unavailable", f"The source could not be read ({error.strerror})") from error

    def _write(self, tmp, first, stream, size, cap, keep_bytes, budget=None):
        """Writes an entry. With a known `size` the caps were applied before; with none (a zip entry whose size comes with its data
        descriptor) they are applied here, as the bytes come: the part's budget left, the ratio to the packed bytes read so far
        (a stream that says how many it consumed) and the free space (every `ROOM_STEP` bytes)."""
        sha256, sha1 = hashlib.sha256(), hashlib.sha1()
        count = 0
        checked = 0
        blob = [] if keep_bytes else None
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC, 0o640)
        try:
            chunk = first
            while chunk:
                count += len(chunk)
                if count > (size if size is not None else cap):
                    raise Refuse("size" if size is not None else "too_big")
                if size is None:
                    if budget is not None and count > budget:
                        raise Refuse("bomb")
                    packed = getattr(stream, "consumed", None)
                    if packed is not None and count > safe.RATIO_FROM_BYTES and count / max(packed, 1) > safe.RATIO:
                        raise Refuse("bomb")
                    if count - checked >= ROOM_STEP:
                        checked = count
                        if not self.archive.room_for(ROOM_STEP):
                            raise Fail("storage_full", "There is not enough free space for the next file")
                sha256.update(chunk)
                sha1.update(chunk)
                if blob is not None:
                    blob.append(chunk)
                try:
                    view = memoryview(chunk)
                    while view:
                        view = view[os.write(fd, view) :]
                except OSError as error:
                    if error.errno in (28, 122):  # ENOSPC, EDQUOT
                        raise Fail("storage_full", "There is not enough free space for the next file") from error
                    raise Fail("internal", f"The copy could not be written ({error.strerror})") from error
                self.written += len(chunk)
                chunk = self._read(stream)
            if size is not None and count != size:
                raise Refuse("size")
            try:
                os.fsync(fd)
            except OSError as error:
                raise Fail("internal", f"The copy could not be written ({error.strerror})") from error
        finally:
            os.close(fd)
        return sha256.hexdigest(), sha1.hexdigest(), count, b"".join(blob) if blob is not None else None


# ---- zip ----


def _overlapping(infos, fp=None):
    """The ordinals of entries whose data runs into the next entry's header (a zip bomb that shares bytes). CPython refuses
    these too (gh-109858); this is the same check, so the answer does not depend on the interpreter.

    The end of an entry is measured the way the zip stores it: the name's bytes (cp437 unless the UTF-8 flag is set) and, from the
    local header itself in `fp`, its own name and extra lengths (they can differ from the central directory's)."""
    spans = sorted(((i.header_offset, n) for n, i in enumerate(infos)), key=lambda s: s[0])
    bad = set()
    for (start, ordinal), (next_start, next_ordinal) in zip(spans, spans[1:]):
        info = infos[ordinal]
        header = None
        if fp is not None:
            fp.seek(start)
            local = fp.read(30)
            if len(local) == 30 and local[:4] == b"PK\x03\x04":
                header = 30 + sum(struct.unpack("<HH", local[26:30]))
        if header is None:
            codec = "utf-8" if info.flag_bits & 0x800 else "cp437"
            header = 30 + len(info.orig_filename.encode(codec, "replace"))
        if start + header + info.compress_size > next_start:
            bad.add(ordinal)
            bad.add(next_ordinal)
    return bad


def _zip_kind(info):
    """The reason an entry is no regular, unencrypted, stored-or-deflated file, or None."""
    if info.flag_bits & 0x1:
        return "encrypted"
    if info.create_system == 3:
        fmt = stat.S_IFMT(info.external_attr >> 16)
        if fmt == stat.S_IFLNK:
            return "link"
        if fmt not in (0, stat.S_IFREG, stat.S_IFDIR):
            return "special"
    if info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
        return "compression"
    return None


def _inside(rel, folder):
    comps = rel.split("/")
    return len(comps) >= 3 and comps[0] == "Takeout" and comps[1] == folder


def import_zip(ing, part):
    """Reads a zip part; returns its end status (`imported`, `damaged`, `incomplete`)."""
    try:
        zf = parts_module.zip_open(part["path"])
    except parts_module.PartIncomplete:
        return import_recovered(ing, part)
    except parts_module.PartDamaged as error:
        if error.reason == "unreadable":
            ing.unreadable(part, error)
        else:
            ing.part_refused(part, error.reason)
        return "damaged"
    except OSError as error:
        raise Fail("storage_unavailable", f"The source could not be read ({error.strerror})") from error
    status = "imported"
    with zf:
        infos = zf.infolist()
        folder = part["photos_folder"]
        if folder is None:
            # the survey gave none: it failed for a moment (a share, a bug) or the part has none. Choose from the entries, the way the
            # survey does: a part is never skipped whole because of what an earlier look did not manage.
            folder = part["photos_folder"] = parts_module.photos_folder_of(infos)
            if folder is None and infos:
                report.warning("part_no_photos", part=ing.part_number)
        try:
            with open(part["path"], "rb") as raw:
                overlapped = _overlapping(infos, raw)
        except OSError as error:
            raise Fail("storage_unavailable", f"The source could not be read ({error.strerror})") from error
        for ordinal, info in enumerate(infos):
            ing.stop.check()
            if info.is_dir():
                continue
            rel = safe.clean_name(info.filename)
            if rel is None:
                ing.refuse(part["id"], ordinal, info.filename, info.CRC, info.file_size, "name")
                continue
            if folder is None or not _inside(rel, folder):
                continue  # another product of Google: not read at all
            if not ing.entry_allowed():
                ing.refuse(part["id"], ordinal, rel, info.CRC, info.file_size, "too_many")
                continue
            if ing.is_done(part["id"], ordinal, rel, info.CRC, info.file_size):
                ing.tick()
                continue
            reason = _zip_kind(info)
            if reason is None and ordinal in overlapped:
                reason = "bomb"
            if reason:
                ing.refuse(part["id"], ordinal, rel, info.CRC, info.file_size, reason)
                continue
            try:
                ing.keep(
                    part,
                    ordinal,
                    rel,
                    info.file_size,
                    lambda info=info: zf.open(info),
                    crc=info.CRC,
                    compress_size=info.compress_size,
                )
            except Truncated:
                return "incomplete"
    return "damaged" if ing.damaged else status


# ---- a zip without its central directory (a download that stopped): the entries before the cut ----


class _Raw:
    """Reads the compressed data of one local entry: a stored one of known size, or a deflate stream that ends by itself."""

    def __init__(self, fp, method, csize, usize, crc, descriptor, kick=None, stop=None):
        self.fp = fp
        self.kick = kick
        self.stop = stop
        self.method = method
        self.left = csize
        self.expected_crc = crc
        self.crc = 0
        self.descriptor = descriptor
        self.unused = b""
        self.done = False
        self.consumed = 0
        self.produced = 0
        self.decomp = zlib.decompressobj(-15) if method == 8 else None
        self.usize = usize

    def read(self, size):
        if self.kick:
            self.kick()  # skipping a damaged entry reads for a long time without anything being kept
        if self.done:
            return b""
        if self.decomp is None:
            # stored, or a method neo does not read (Deflate64, bzip2, LZMA, ...): its `csize` raw bytes, to find where it ends; the
            # entry itself is refused, and the checksum of the raw bytes does not match what the entry claims
            want = min(size, self.left)
            data = self.fp.read(want)
            if len(data) < want:
                raise EOFError("truncated")
            self.left -= len(data)
            self.consumed += len(data)
            if self.left == 0:
                self.done = True
        else:
            out = b""
            while not out and not self.done:
                # a stream of empty blocks inflates to nothing for a long time: show progress and hear a Stop per block
                if self.kick:
                    self.kick()
                if self.stop is not None:
                    self.stop.check()
                tail = self.decomp.unconsumed_tail
                if tail:
                    out = self.decomp.decompress(tail, size)
                else:
                    block = self.fp.read(64 * 1024)
                    if not block:
                        raise EOFError("truncated")
                    self.consumed += len(block)
                    out = self.decomp.decompress(block, size)
                if self.decomp.eof:
                    self.done = True
                    self.consumed -= len(self.decomp.unused_data)
            data = out
        self.produced += len(data)
        self.crc = zlib.crc32(data, self.crc)
        if self.done and self.expected_crc is not None and self.crc != self.expected_crc:
            raise zipfile.BadZipFile("Bad CRC-32")
        return data

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def _scan_local(path, kick=None, stop=None, part=None):
    """`(ordinal, name, flags, method, crc, csize, usize, entry_stream_factory, finish)` for the local headers of a zip, in order.

    An `OSError` raised in here is a read of the source (what the consumer does with an entry is outside this generator): it is
    `Fail("storage_unavailable")`, never a part that ends early."""
    try:
        size = os.path.getsize(path)
        fp = open(path, "rb")
    except OSError as error:
        raise Fail("storage_unavailable", f"The source could not be read ({error.strerror})") from error
    pos = 0
    ordinal = 0
    try:
        while True:
            fp.seek(pos)
            head = fp.read(30)
            if len(head) < 30 or head[:4] != b"PK\x03\x04":
                return
            _v, flags, method, _t, _d, crc, csize, usize, nlen, elen = struct.unpack("<HHHHHIIIHH", head[4:30])
            name = fp.read(nlen)
            fp.read(elen)
            data_start = fp.tell()
            if len(name) < nlen or data_start > size:
                raise EOFError("truncated")
            descriptor = bool(flags & 8)
            if descriptor and method != 8:
                return  # sizes unknown and no end marker: the rest cannot be told apart
            stream = _Raw(fp, method, csize, usize, None if descriptor else crc, descriptor, kick, stop)
            item = (ordinal, name, flags, method, crc, csize, usize, stream)
            yield item
            # the consumer read it, or did not: find where the data ends
            # What is skipped is inflated to find where the entry ends, so it is held to the part's budget (the ratio is not
            # applied: a real file of the owner's that packs very well in a cut part ends the part `incomplete`, as before) and a
            # Stop is heard.
            skipped = not stream.done
            try:
                while not stream.done:
                    if stop is not None:
                        stop.check()
                    stream.read(CHUNK)
                    if part is not None and part.get("budget") is not None and stream.produced > part["budget"]:
                        raise PartRefused("bomb")
            except zipfile.BadZipFile:
                pass  # the entry was refused (or kept) already; only where it ends matters here
            except zlib.error:
                # a deflate stream that does not inflate (a hole of zeros or garbage where the download stopped or rotted): where
                # the entry ends is not known, so the scan cannot go on; what was read before stays and the part is `incomplete`
                return
            if skipped and part is not None and part.get("budget") is not None:
                # an entry that was refused part-way was not taken off the budget when it was written
                part["budget"] = max(0, part["budget"] - stream.produced)
            pos = data_start + stream.consumed
            if descriptor:
                fp.seek(pos)
                tail = fp.read(24)
                skip = 0
                if tail[:4] == b"PK\x07\x08":
                    skip = 16
                    if len(tail) >= 20 and tail[20:24] in (b"PK\x03\x04", b"PK\x01\x02"):
                        skip = 24
                else:
                    skip = 12
                pos += skip
            ordinal += 1
    except OSError as error:
        raise Fail("storage_unavailable", f"The source could not be read ({error.strerror})") from error
    finally:
        fp.close()


def import_recovered(ing, part):
    """A zip whose end is missing: every entry that is whole stays; the part is `incomplete` ("download it again")."""
    folder = part["photos_folder"]
    scan = _scan_local(part["path"], ing.watchdog.kick if ing.watchdog else None, ing.stop, part)
    try:
        for ordinal, name_bytes, flags, method, crc, csize, usize, stream in scan:
            ing.stop.check()
            if flags & 0x800:
                name = name_bytes.decode("utf-8", "replace")
            else:
                name = name_bytes.decode("cp437", "replace")
            if name.endswith("/"):
                continue
            rel = safe.clean_name(name)
            if rel is None:
                ing.refuse(part["id"], ordinal, name, crc, usize, "name")
                continue
            if folder is None:
                # without a directory the folder is unknown: the known names, else the first Takeout/<x>/ that has media
                comps = rel.split("/")
                if len(comps) >= 3 and comps[0] == "Takeout" and comps[1] in safe.PHOTOS_FOLDERS:
                    folder = part["photos_folder"] = comps[1]
            if folder is None or not _inside(rel, folder):
                continue
            if flags & 0x1:
                ing.refuse(part["id"], ordinal, rel, crc, usize, "encrypted")
                continue
            if method not in (0, 8):
                ing.refuse(part["id"], ordinal, rel, crc, usize, "compression")
                continue
            descriptor = bool(flags & 8)
            # with a data descriptor the size is only known when the stream ends: the cap is applied while writing
            declared = None if descriptor else usize
            if not ing.entry_allowed():
                ing.refuse(part["id"], ordinal, rel, None if descriptor else crc, declared or 0, "too_many")
                continue
            if declared is not None and ing.is_done(part["id"], ordinal, rel, crc, declared):
                continue
            ing.keep(
                part,
                ordinal,
                rel,
                declared,
                lambda stream=stream: stream,
                crc=None if descriptor else crc,
                compress_size=None if descriptor else csize,
            )
    except (EOFError, zlib.error):
        # the part ends inside an entry, or an entry does not inflate (see the skip loop in `_scan_local`). An OSError is not
        # here: a read of the source is `Fail` (`_scan_local`, `_read`) and one of the destination ends the run, as everywhere
        pass
    except Truncated:
        pass
    except PartRefused as refusal:
        ing.part_refused(part, refusal.reason)
        return "damaged"
    return "incomplete"


# ---- tar ----


class _Counted:
    """Counts the bytes that come out of the gzip stream and refuses a part that expands far beyond its size."""

    def __init__(self, fp, limit, kick=None):
        self.fp = fp
        self.limit = limit
        self.kick = kick
        self.count = 0

    def read(self, size=-1):
        if self.kick:
            self.kick()  # skipping members that are not kept reads for a long time without a commit
        data = self.fp.read(size)
        self.count += len(data)
        if self.count > self.limit:
            raise PartRefused("bomb")
        return data

    def close(self):
        self.fp.close()


class SafeTarInfo(tarfile.TarInfo):
    """A tar header of a type that carries a name or extended values is read whole into memory by `tarfile`: not past 1 MiB."""

    def _proc_gnulong(self, tarfile_):
        if self.size > safe.HEADER_BYTES:
            raise PartRefused("bomb")
        return super()._proc_gnulong(tarfile_)

    def _proc_pax(self, tarfile_):
        if self.size > safe.HEADER_BYTES:
            raise PartRefused("bomb")
        return super()._proc_pax(tarfile_)


def import_tgz(ing, part):
    """Reads a tgz part as a stream: done members are skipped without being written; members are read in order."""
    path = part["path"]
    try:
        raw = open(path, "rb")
    except OSError as error:
        raise Fail("storage_unavailable", f"The source could not be read ({error.strerror})") from error
    limit = PART_RATIO * os.path.getsize(path) + PART_EXTRA
    counted = _Counted(gzip.GzipFile(fileobj=raw), limit, ing.watchdog.kick if ing.watchdog else None)
    folders = set(safe.PHOTOS_FOLDERS)
    if part.get("photos_folder"):
        folders.add(part["photos_folder"])
    status = "imported"
    ordinal = 0
    try:
        try:
            # opening reads the first block and the first header: a file that is empty or cut at its start fails here
            tf = tarfile.open(fileobj=counted, mode="r|", tarinfo=SafeTarInfo, encoding="utf-8", errors="surrogateescape")
        except (EOFError, gzip.BadGzipFile, zlib.error, tarfile.ReadError) as error:
            if isinstance(error, EOFError):
                return "incomplete"
            return "damaged"  # nothing in it (an empty file), or not gzip or tar
        except OSError as error:
            raise Fail("storage_unavailable", f"The source could not be read ({error.strerror})") from error
        while True:
            ing.stop.check()
            try:
                member = tf.next()
            except (EOFError, gzip.BadGzipFile, zlib.error) as error:
                if isinstance(error, EOFError):
                    return "incomplete"
                return "damaged"
            except tarfile.ReadError as error:
                text = str(error).lower()
                # an empty file is damaged here and at the open; a cut one is to download again
                return "incomplete" if "unexpected end" in text or "truncated" in text else "damaged"
            except OSError as error:  # BadGzipFile was handled above: this is a read of the source
                raise Fail("storage_unavailable", f"The source could not be read ({error.strerror})") from error
            if member is None:
                break
            tf.members.clear()  # a stream reader keeps every header it has seen: not for millions of members
            ordinal += 1
            if ordinal > safe.ENTRIES_PER_PART:
                ing.part_refused(part, "too_many")
                return "damaged"
            if member.isdir():
                continue
            rel = safe.clean_name(member.name)
            if rel is None:
                ing.refuse(part["id"], ordinal, member.name, None, member.size, "name")
                continue
            comps = rel.split("/")
            if len(comps) < 3 or comps[0] != "Takeout" or comps[1] not in folders:
                continue
            if not ing.entry_allowed():
                ing.refuse(part["id"], ordinal, rel, None, member.size, "too_many")
                continue
            if member.type in (tarfile.SYMTYPE, tarfile.LNKTYPE):
                ing.refuse(part["id"], ordinal, rel, None, member.size, "link")
                continue
            if member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE) or member.sparse is not None:
                ing.refuse(part["id"], ordinal, rel, None, member.size, "special")
                continue
            if ing.is_done(part["id"], ordinal, rel, None, member.size):
                ing.tick()
                continue
            part["photos_folder"] = comps[1]
            ing.keep(part, ordinal, rel, member.size, lambda member=member: tf.extractfile(member), crc=None)
    except Truncated:
        return "incomplete"
    except PartRefused as refusal:
        ing.part_refused(part, refusal.reason)
        return "damaged"
    finally:
        raw.close()
    return "damaged" if ing.damaged else status


# ---- an unpacked folder ----


def import_folder(ing, part):
    """Reads an unpacked `Takeout/` folder: `os.scandir(follow_symlinks=False)`, files opened with `O_NOFOLLOW`."""
    root = part["path"]
    folder = part["photos_folder"]
    if folder is None:
        return "imported"
    stack = [(root, "Takeout", 0)]
    while stack:
        path, rel, depth = stack.pop()
        if depth >= parts_module.UNPACKED_DEPTH:
            continue
        try:
            with os.scandir(path) as it:
                entries = sorted(it, key=lambda e: e.name)
        except OSError as error:
            raise Fail("storage_unavailable", f"The source could not be read ({error.strerror})") from error
        subdirs = []
        for entry in entries:
            ing.stop.check()
            clean = safe.clean_name(entry.name)
            child = f"{rel}/{clean}" if clean else None
            if entry.is_symlink():
                if child is not None and _inside(child, folder) and len(child.split("/")) >= 3:
                    ing.refuse(part["id"], 0, child, None, 0, "link")
                continue
            if entry.is_dir(follow_symlinks=False):
                if clean is not None:
                    subdirs.append((entry.path, child, depth + 1))
                continue
            if not entry.is_file(follow_symlinks=False):
                continue
            if clean is None or "/" in clean:
                ing.refuse(part["id"], 0, entry.name, None, 0, "name")
                continue
            if not _inside(child, folder):
                continue
            try:
                fd = os.open(entry.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
            except OSError as error:
                if error.errno == 40:  # ELOOP: swapped for a link meanwhile
                    ing.refuse(part["id"], 0, child, None, 0, "link")
                    continue
                raise Fail("storage_unavailable", f"The source could not be read ({error.strerror})") from error
            try:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode):
                    ing.refuse(part["id"], 0, child, None, 0, "special")
                    continue
                if not ing.entry_allowed():
                    ing.refuse(part["id"], 0, child, None, info.st_size, "too_many")
                    continue
                if ing.is_done(part["id"], 0, child, None, info.st_size):
                    ing.tick()
                    continue
                handle = os.fdopen(fd, "rb", closefd=False)
                try:
                    ing.keep(part, 0, child, info.st_size, lambda handle=handle: handle, mtime_ns=info.st_mtime_ns)
                except Truncated:
                    ing.refuse(part["id"], 0, child, None, info.st_size, "size")
                finally:
                    handle.close()
            finally:
                os.close(fd)
        # directories after the files of this one, in name order
        stack.extend(reversed(subdirs))
    return "damaged" if ing.damaged else "imported"


# ---- all parts ----


def import_parts(conn, archive, ordered, stop, watchdog=None, clock=time.monotonic, state_room=None):
    """Reads each part of `ordered` (the survey's rows). Returns the `Ingestor` (counts of this run)."""
    totals = [p["photos_entries"] for p in ordered if p["status"] != "imported"]
    total = None if any(t is None for t in totals) else sum(totals)
    todo = [p for p in ordered if p["status"] != "imported"]
    ing = Ingestor(conn, archive, stop, watchdog, clock, total=total, part_count=len(todo), state_room=state_room)
    try:
        for number, part in enumerate(todo, start=1):
            ing.part_number = number
            ing.damaged = False
            size = part.get("size") or 0
            part["budget"] = None if part["type"] == "folder" else PART_RATIO * size + PART_EXTRA
            ing.progress(True)
            try:
                if part["type"] == "zip":
                    status = import_zip(ing, part)
                elif part["type"] == "tgz":
                    status = import_tgz(ing, part)
                else:
                    status = import_folder(ing, part)
            except Exception as error:  # noqa: BLE001 - the one boundary around a part (the rule: `errors.is_part_damage`)
                if not errors.is_part_damage(error):
                    raise
                ing.unreadable(part, error)
                status = "damaged"
            if status == "imported":
                # a refusal of the whole part from an earlier run does not stay in the counts once the part reads fine
                conn.execute("DELETE FROM entry WHERE part_id=? AND ordinal=-1 AND name='#part'", (part["id"],))
            conn.execute("UPDATE part SET status=?, photos_folder=COALESCE(?, photos_folder) WHERE id=?", (status, part.get("photos_folder"), part["id"]))
            part["status"] = status
            if status in ("incomplete", "damaged"):
                report.warning("part_" + status, part=number)
            ing.commit()
    except BaseException:
        # a Stop, a full disk or a failure: what was done stays (each entry is whole or not there at all)
        ing.finish()
        raise
    ing.finish()
    ing.progress(True)
    return ing
