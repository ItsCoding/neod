"""Dates and places from the files themselves (spec 6.5, D11): never a pixel decoded, every read bounded.

* JPEG/TIFF/RAW/HEIC: `exifread` on a file handle that allows at most 512 KiB of reads (HEIC: 4 MiB; the `meta` box is found by
  seeking). Tags: DateTimeOriginal (+ SubSec, Offset), DateTimeDigitized, GPS, ImageDescription, pixel size.
* MP4/MOV: neo's own box reader: `moov/mvhd` (creation time, duration), Apple's `com.apple.quicktime.creationdate` and
  `...location.ISO6709`, `©xyz`. Depth at most 16, at most 10,000 boxes, at most 4 MiB read; a `moov` at the end is reached by
  seeking over `mdat`, not by reading through it.

A time without an offset is stored as the wall clock read as if it were UTC with `embedded_offset` None; a time with one is the
instant, with the offset in seconds. The best date (M2) reads the host's zone for the first kind.
"""

import calendar
import errno
import io
import signal
import struct
from contextlib import contextmanager

import errors
import files
import report
import safe
from errors import Fail

JPEG_BUDGET = 512 * 1024
HEIC_BUDGET = 4 * 1024 * 1024
BOX_BUDGET = 4 * 1024 * 1024
BOX_DEPTH = 16
BOX_COUNT = 10_000
SMALL_BOX = 256 * 1024
SECONDS_PER_READ = 5
MAC_EPOCH = 2082844800  # seconds from 1904-01-01 to 1970-01-01
EARLIEST_VIDEO = 631152000  # 1990-01-01: an earlier mvhd date is no date
MAX_DURATION_MS = 100 * 365 * 86_400_000  # a video longer than a hundred years is not one
CONTAINERS = frozenset([b"moov", b"udta", b"meta", b"iprp", b"ipco", b"ilst"])


class Refused(Exception):
    """A limit was hit (depth, boxes, read budget): the file is not read further."""


class Slow(Exception):
    """One file took too long."""


class SourceError(Exception):
    """The file system failed while reading the source file itself (I/O error, stale share): the machine's failure, carried
    here so that no parser can mistake it for the file's damage. `os_error` is the original `OSError`."""

    def __init__(self, os_error):
        super().__init__(str(os_error))
        self.os_error = os_error


class Guard:
    """The raw file, as the parsers see it. Only an `OSError` from the descriptor's own read/seek is the machine's (it becomes
    `SourceError`); a negative offset or one the kernel refuses (`EINVAL`, `ERANGE`) is what the file's bytes asked for: damage."""

    def __init__(self, fp):
        self.fp = fp
        self.failed = None  # the first machine failure: a parser that swallows the exception does not hide it

    def _machine(self, error):
        self.failed = self.failed or error
        return SourceError(error)

    def read(self, size=-1):
        try:
            return self.fp.read(size)
        except OSError as error:
            raise self._machine(error) from error

    def seek(self, offset, whence=0):
        if not isinstance(offset, int) or offset < -(2**62) or offset > 2**62:
            raise ValueError("offset out of range")
        try:
            position = self.fp.seek(offset, whence)
        except OSError as error:
            if error.errno in (errno.EINVAL, errno.ERANGE, errno.EOVERFLOW):
                raise ValueError("offset the file cannot have") from error
            raise self._machine(error) from error
        return position

    def tell(self):
        try:
            return self.fp.tell()
        except OSError as error:
            raise self._machine(error) from error


class Budget:
    """A read-only file object that counts what it reads; seeks are free. Reading past the budget raises `Refused`."""

    def __init__(self, fp, limit):
        self.fp = fp
        self.limit = limit
        self.used = 0

    def read(self, size=-1):
        if size is None or size < 0:
            size = self.limit - self.used + 1
        if self.used + size > self.limit:
            # the last bytes up to the budget may be read; anything that asks for more is refused
            raise Refused("read budget")
        data = self.fp.read(size)
        self.used += len(data)
        return data

    def seek(self, offset, whence=0):
        return self.fp.seek(offset, whence)

    def tell(self):
        return self.fp.tell()

    def readable(self):
        return True

    def seekable(self):
        return True


@contextmanager
def deadline(seconds=SECONDS_PER_READ):
    """A file that makes the parser loop does not stop the import: `SIGALRM` ends the read of one file."""

    def _trip(signum, frame):
        raise Slow()

    try:
        previous = signal.signal(signal.SIGALRM, _trip)
    except ValueError:  # not the main thread
        yield
        return
    signal.setitimer(signal.ITIMER_REAL, seconds)
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


def empty(status="none"):
    return {
        "date": None,
        "offset": None,
        "source": None,
        "lat": None,
        "lon": None,
        "width": None,
        "height": None,
        "duration_ms": None,
        "description": None,
        "motion": 0,
        "status": status,
    }


# ---- times ----


def _digits(text, start, end):
    chunk = text[start:end]
    return int(chunk) if chunk.isascii() and chunk.isdigit() and len(chunk) == end - start else None


def _wall_clock(year, month, day, hour, minute, second):
    if None in (year, month, day, hour, minute, second):
        return None
    if not (1900 <= year <= 2200 and 1 <= month <= 12 and 1 <= day <= 31 and hour <= 23 and minute <= 59 and second <= 60):
        return None
    try:
        return calendar.timegm((year, month, day, hour, minute, min(second, 59), 0, 0, 0))
    except (ValueError, OverflowError):
        return None


def parse_exif_date(text):
    """Wall clock seconds (as if UTC) of `YYYY:MM:DD HH:MM:SS` (colons or dashes), or None; `0000:00:00 …` is none."""
    if not isinstance(text, str) or len(text) < 19:
        return None
    return _wall_clock(
        _digits(text, 0, 4), _digits(text, 5, 7), _digits(text, 8, 10), _digits(text, 11, 13), _digits(text, 14, 16), _digits(text, 17, 19)
    )


def parse_offset(text):
    """Seconds east of UTC from `+02:00`, `-0530` or `Z`, or None."""
    if not isinstance(text, str):
        return None
    text = text.strip()
    if text == "Z":
        return 0
    if len(text) < 5 or text[0] not in "+-":
        return None
    hours = _digits(text, 1, 3)
    start = 4 if text[3] == ":" else 3
    minutes = _digits(text, start, start + 2)
    if hours is None or minutes is None or hours > 14 or minutes > 59:
        return None
    seconds = hours * 3600 + minutes * 60
    return seconds if text[0] == "+" else -seconds


def parse_iso8601(text):
    """`(wall clock seconds, offset seconds or None)` of `2019-05-10T12:34:56+0200` (Apple's creationdate), or None."""
    if not isinstance(text, str) or len(text) < 19 or text[10] not in "T ":
        return None
    wall = parse_exif_date(text[:10].replace("-", ":") + " " + text[11:19])
    if wall is None:
        return None
    rest = text[19:]
    if rest[:1] == ".":
        end = 1
        while end < len(rest) and rest[end].isdigit():
            end += 1
        rest = rest[end:]
    return wall, parse_offset(rest) if rest else None


def _instant(wall, offset):
    return wall - offset if offset is not None else wall


# ---- places ----


def _ratio(value):
    try:
        return float(value)
    except (TypeError, ValueError, ZeroDivisionError):
        return None


def _degrees(values):
    if not isinstance(values, (list, tuple)) or len(values) != 3:
        return None
    parts = [_ratio(v) for v in values]
    if None in parts:
        return None
    return parts[0] + parts[1] / 60 + parts[2] / 3600


def parse_iso6709(text):
    """`(lat, lon)` of `+37.7749-122.4194+012.3/` (and the degree-minute forms), or None."""
    if not isinstance(text, str) or len(text) < 8 or len(text) > 64:
        return None
    text = text.strip().rstrip("/")
    marks = [i for i, c in enumerate(text) if c in "+-"]
    if len(marks) < 2 or marks[0] != 0:
        return None
    lat_text, lon_text = text[marks[0] : marks[1]], text[marks[1] : marks[2] if len(marks) > 2 else len(text)]

    def one(piece, degree_digits):
        sign = -1 if piece[0] == "-" else 1
        body = piece[1:]
        whole, _dot, fraction = body.partition(".")
        if not whole.isascii() or not whole.isdigit() or (fraction and not fraction.isdigit()):
            return None
        if len(whole) == degree_digits:
            return sign * float(body)
        if len(whole) == degree_digits + 2:
            return sign * (int(whole[:degree_digits]) + float(whole[degree_digits:] + ("." + fraction if fraction else "")) / 60)
        if len(whole) == degree_digits + 4:
            return sign * (
                int(whole[:degree_digits])
                + int(whole[degree_digits : degree_digits + 2]) / 60
                + float(whole[degree_digits + 2 :] + ("." + fraction if fraction else "")) / 3600
            )
        return None

    lat, lon = one(lat_text, 2), one(lon_text, 3)
    return safe.valid_place(lat, lon) if lat is not None and lon is not None else None


# ---- EXIF (JPEG, TIFF, RAW, HEIC) ----


def _tag(tags, name):
    value = tags.get(name)
    if value is None:
        return None
    return value if isinstance(value, (str, int, float, list, tuple)) else str(value)


def read_exif(fp, limit):
    """What `exifread` finds in a file it may read `limit` bytes of."""
    import exifread

    handle = Budget(fp, limit)
    tags = exifread.process_file(handle, details=False, extract_thumbnail=False, builtin_types=True)
    out = empty()
    original = parse_exif_date(_tag(tags, "EXIF DateTimeOriginal"))
    digitized = parse_exif_date(_tag(tags, "EXIF DateTimeDigitized"))
    offset = parse_offset(_tag(tags, "EXIF OffsetTimeOriginal"))
    if original is not None:
        out["date"], out["offset"], out["source"] = _instant(original, offset), offset, "DateTimeOriginal"
    elif digitized is not None:
        offset = parse_offset(_tag(tags, "EXIF OffsetTimeDigitized"))
        out["date"], out["offset"], out["source"] = _instant(digitized, offset), offset, "CreateDate"
    lat, lon = _degrees(_tag(tags, "GPS GPSLatitude")), _degrees(_tag(tags, "GPS GPSLongitude"))
    if lat is not None and lon is not None:
        if str(_tag(tags, "GPS GPSLatitudeRef") or "N").strip().upper().startswith("S"):
            lat = -lat
        if str(_tag(tags, "GPS GPSLongitudeRef") or "E").strip().upper().startswith("W"):
            lon = -lon
        place = safe.valid_place(lat, lon)
        if place:
            out["lat"], out["lon"] = place
    description = _tag(tags, "Image ImageDescription")
    if isinstance(description, str):
        text = safe.display(description, 2000)
        out["description"] = text or None
    width = _tag(tags, "EXIF ExifImageWidth") or _tag(tags, "Image ImageWidth")
    height = _tag(tags, "EXIF ExifImageLength") or _tag(tags, "Image ImageLength")
    if isinstance(width, int) and isinstance(height, int) and 0 < width < 2**20 and 0 < height < 2**20:
        out["width"], out["height"] = width, height
    return out


def jpeg_size(fp, limit=JPEG_BUDGET):
    """Pixel size from the first start-of-frame marker: the segments are skipped by seeking, no pixel is read."""
    handle = Budget(fp, limit)
    handle.seek(0)
    if handle.read(2) != b"\xff\xd8":
        return None
    for _ in range(2000):
        marker = handle.read(2)
        while len(marker) == 2 and marker[0] != 0xFF:
            marker = marker[1:] + handle.read(1)
        if len(marker) < 2:
            return None
        code = marker[1]
        if code == 0xFF:
            handle.seek(-1, 1)
            continue
        if code in (0xD8, 0x01) or 0xD0 <= code <= 0xD7:
            continue
        if code == 0xD9 or code == 0xDA:
            return None
        length_bytes = handle.read(2)
        if len(length_bytes) < 2:
            return None
        length = struct.unpack(">H", length_bytes)[0]
        if 0xC0 <= code <= 0xCF and code not in (0xC4, 0xC8, 0xCC):
            body = handle.read(5)
            if len(body) < 5:
                return None
            height, width = struct.unpack(">HH", body[1:5])
            return (width, height) if width and height else None
        handle.seek(length - 2, 1)
    return None


def png_size(fp):
    fp.seek(0)
    head = fp.read(24)
    if len(head) == 24 and head[12:16] == b"IHDR":
        width, height = struct.unpack(">II", head[16:24])
        return (width, height) if 0 < width < 2**20 and 0 < height < 2**20 else None
    return None


def gif_size(fp):
    fp.seek(0)
    head = fp.read(10)
    if len(head) == 10:
        width, height = struct.unpack("<HH", head[6:10])
        return (width, height) if width and height else None
    return None


MOTION_MARKS = (b'MicroVideo="1"', b'MotionPhoto="1"', b"MotionPhoto_Data", b"MicroVideoOffset")


def is_motion_photo(fp):
    """A JPEG with a video inside (Google's motion photos): the XMP of the first 512 KiB says so."""
    fp.seek(0)
    head = fp.read(JPEG_BUDGET)
    return int(any(mark in head for mark in MOTION_MARKS))


# ---- MP4 / MOV ----


class Walker:
    """The boxes of an ISO base media file, read by header and by seeking."""

    def __init__(self, fp, size):
        self.f = Budget(fp, BOX_BUDGET)
        self.size = size
        self.count = 0

    def children(self, start, end, depth):
        if depth > BOX_DEPTH:
            raise Refused("depth")
        pos = start
        while pos + 8 <= end:
            self.count += 1
            if self.count > BOX_COUNT:
                raise Refused("boxes")
            self.f.seek(pos)
            head = self.f.read(8)
            if len(head) < 8:
                return
            length, kind = struct.unpack(">I4s", head)
            header = 8
            if length == 1:
                extended = self.f.read(8)
                if len(extended) < 8:
                    return
                length = struct.unpack(">Q", extended)[0]
                header = 16
            elif length == 0:
                length = end - pos
            if length < header:
                return
            stop = min(pos + length, end)
            yield kind, pos + header, stop
            pos += length

    def read(self, start, stop, limit=SMALL_BOX):
        if stop - start > limit or stop <= start:
            return b""
        self.f.seek(start)
        return self.f.read(stop - start)


def read_mp4(fp, size, name=None):
    out = empty()
    walker = Walker(fp, size)
    found_moov = False
    for kind, start, stop in walker.children(0, size, 0):
        if kind != b"moov":
            continue
        found_moov = True
        _moov(walker, out, start, stop)
    if not found_moov:
        out["status"] = "none"
        return out
    out["status"] = "ok" if out["date"] is not None or out["lat"] is not None or out["duration_ms"] is not None else "none"
    return out


def _moov(walker, out, start, stop):
    creation = None
    for kind, s, e in walker.children(start, stop, 1):
        if kind == b"mvhd":
            body = walker.read(s, e, 128)
            if len(body) >= 20 and body[0] == 0:
                created, _mod, timescale, duration = struct.unpack(">IIII", body[4:20])
            elif len(body) >= 32 and body[0] == 1:
                created, _mod, timescale, duration = struct.unpack(">QQIQ", body[4:32])
            else:
                continue
            unix = created - MAC_EPOCH
            if created and unix >= EARLIEST_VIDEO and safe.valid_time(unix) is not None:
                creation = unix
            if timescale and duration:
                milliseconds = duration * 1000 // timescale
                # a duration that is not a video (a version 1 box holds 64 bits) would not fit the index either
                out["duration_ms"] = int(milliseconds) if milliseconds <= MAX_DURATION_MS else None
        elif kind == b"udta":
            _udta(walker, out, s, e, 2)
        elif kind == b"meta":
            _keys(walker, out, s, e)
    if creation is not None and out["date"] is None:
        out["date"], out["offset"], out["source"] = creation, 0, "mvhd"


def _udta(walker, out, start, stop, depth):
    """The user data box: a place in the `©xyz` atom; a `udta` inside a `udta` is walked too (depth counted, at most 16)."""
    for kind, s, e in walker.children(start, stop, depth):
        if kind == b"\xa9xyz":
            body = walker.read(s, e, 256)
            place = parse_iso6709(body[4:].decode("utf-8", "replace")) if len(body) > 4 else None
            if place and out["lat"] is None:
                out["lat"], out["lon"] = place
        elif kind == b"udta":
            _udta(walker, out, s, e, depth + 1)


def _keys(walker, out, start, stop):
    """Apple's `keys`/`ilst` pair: the creation date with its offset, and the location."""
    keys = []
    items = []
    # `meta` is a full box in ISO files and a plain one in QuickTime: skip the version and flags when they are there
    body_start = start + 4 if walker.read(start, start + 4, 4) == b"\x00\x00\x00\x00" else start
    for kind, s, e in walker.children(body_start, stop, 2):
        if kind == b"keys":
            body = walker.read(s, e, SMALL_BOX)
            if len(body) < 8:
                continue
            count = struct.unpack(">I", body[4:8])[0]
            pos = 8
            for _ in range(min(count, 1000)):
                if pos + 8 > len(body):
                    break
                length = struct.unpack(">I", body[pos : pos + 4])[0]
                if length < 8 or pos + length > len(body):
                    break
                keys.append(body[pos + 8 : pos + length].decode("utf-8", "replace"))
                pos += length
        elif kind == b"ilst":
            items.append((s, e))
    for s, e in items:
        for kind, s2, e2 in walker.children(s, e, 3):
            index = struct.unpack(">I", kind)[0]
            if not 1 <= index <= len(keys):
                continue
            key = keys[index - 1]
            if key not in ("com.apple.quicktime.creationdate", "com.apple.quicktime.location.ISO6709"):
                continue
            for k3, s3, e3 in walker.children(s2, e2, 4):
                if k3 != b"data":
                    continue
                body = walker.read(s3, e3, 4096)
                value = body[8:].decode("utf-8", "replace").strip("\x00 ") if len(body) > 8 else ""
                if key.endswith("creationdate"):
                    parsed = parse_iso8601(value)
                    if parsed:
                        wall, offset = parsed
                        out["date"], out["offset"], out["source"] = _instant(wall, offset), offset, "quicktime.creationdate"
                else:
                    place = parse_iso6709(value)
                    if place:
                        out["lat"], out["lon"] = place


def heic_size(fp, size):
    """Pixel size of a HEIC/AVIF from the first `ispe` box (meta > iprp > ipco > ispe), found by seeking."""
    walker = Walker(fp, size)
    for kind, s, e in walker.children(0, size, 0):
        if kind != b"meta":
            continue
        start = s + 4
        for k1, s1, e1 in walker.children(start, e, 1):
            if k1 != b"iprp":
                continue
            for k2, s2, e2 in walker.children(s1, e1, 2):
                if k2 != b"ipco":
                    continue
                for k3, s3, e3 in walker.children(s2, e2, 3):
                    if k3 == b"ispe":
                        body = walker.read(s3, e3, 32)
                        if len(body) >= 12:
                            width, height = struct.unpack(">II", body[4:12])
                            if 0 < width < 2**20 and 0 < height < 2**20:
                                return width, height
                        return None
    return None


# ---- the one entry point ----

FAMILY_BY_EXTENSION = {
    "jpg": "jpeg",
    "jpeg": "jpeg",
    "png": "png",
    "gif": "gif",
    "webp": "webp",
    "heic": "heic",
    "heif": "heic",
    "avif": "heic",
    "tif": "tiff",
    "tiff": "tiff",
    "mp4": "bmff",
    "mov": "bmff",
    "m4v": "bmff",
    "3gp": "bmff",
    "3g2": "bmff",
}
TIFF_BASED = frozenset("cr2 crw nef nrw arw sr2 srf dng orf rw2 raf srw pef raw x3f".split())


def family_of(family, name):
    """The reader to use: the family sniffed from the bytes, else the file name's extension."""
    if family in ("jpeg", "png", "gif", "webp", "heic", "tiff", "bmff"):
        return family
    extension = safe.extension_of(name or "")
    if extension in TIFF_BASED:
        return "tiff"
    return FAMILY_BY_EXTENSION.get(extension)


def read(path, family=None, name=None, root=None):
    """Everything the file says of itself, bounded. A failure of the file is a `status` ("unreadable", "refused"); a failure
    of the machine (an `OSError`: the share, the disk) is raised, so that it never becomes what is remembered of the file."""
    kind = family_of(family, name)
    out = empty()
    lowered = (name or "").lower()
    opening = True
    parsed = False
    guard = None
    try:
        with files.open_regular(path, root) as raw:
            opening = False
            fp = guard = Guard(raw)
            size = fp.seek(0, io.SEEK_END)
            fp.seek(0)
            with deadline():
                if kind in ("jpeg", "tiff"):
                    out = read_exif(fp, JPEG_BUDGET)
                    if kind == "jpeg":
                        if out["width"] is None:
                            dims = jpeg_size(fp)
                            if dims:
                                out["width"], out["height"] = dims
                        out["motion"] = is_motion_photo(fp)
                elif kind == "heic":
                    out = read_exif(fp, HEIC_BUDGET)
                    if out["width"] is None:
                        dims = heic_size(fp, size)
                        if dims:
                            out["width"], out["height"] = dims
                elif kind == "png":
                    dims = png_size(fp)
                    if dims:
                        out["width"], out["height"] = dims
                elif kind == "gif":
                    dims = gif_size(fp)
                    if dims:
                        out["width"], out["height"] = dims
                elif kind == "bmff":
                    out = read_mp4(fp, size, name)
            parsed = True
        if lowered.startswith("mvimg_") or lowered.endswith(".mp.jpg") or lowered.endswith(".mp"):
            out["motion"] = 1
        if out["status"] == "none" and any(out[k] is not None for k in ("date", "lat", "width", "duration_ms", "description")):
            out["status"] = "ok"
    except Refused:
        out = empty("refused")
    except Slow:
        # too slow for the five seconds it got: a fact about the machine (a slow share) as much as about the file, so it is not
        # remembered for good (`run` leaves the file unread; the next run tries again)
        out = empty("slow")
    except SourceError as error:
        raise error.os_error from None
    except OSError as error:
        # raised by `open_regular` (a missing file, a share that is gone) it is the machine's; raised inside a parser on the
        # file's own bytes (exifread seeking to a negative offset) it is that file's damage. The parsers only see `Guard`, so
        # what reaches here from them is the second kind, and the first kind is told by where it was raised.
        if opening or parsed:
            # failing to open, or to close the file after the parse was done (a share whose daemon is gone), is the machine's
            raise
        out = empty("unreadable")
    except Exception as error:  # noqa: BLE001 - a file that breaks a parser is unreadable, never a failed import
        if not errors.is_part_damage(error):
            raise
        out = empty("unreadable")
    if guard is not None and guard.failed is not None:
        raise guard.failed  # the file system failed under a parser that kept going: the machine's failure, whatever it made of it
    return out




PAGE = 500


def run(conn, archive_root, stop=None, tick=None):
    """Reads the files that were not read yet (`read_status` NULL), once per content (spec 6.5), 500 at a time, in the order of
    their digest (a keyset, so the pages never hold the whole list). Returns how many it read."""
    total = conn.execute("SELECT count(*) FROM file WHERE read_status IS NULL AND kind<>'json'").fetchone()[0]
    done = slow = 0
    last = ""
    while True:
        page = conn.execute(
            "SELECT f.sha256, f.path, f.family, (SELECT o.name FROM occurrence o WHERE o.file_sha256=f.sha256 LIMIT 1)"
            " FROM file f WHERE f.read_status IS NULL AND f.kind<>'json' AND f.sha256>? ORDER BY f.sha256 LIMIT ?",
            (last, PAGE),
        ).fetchall()
        if not page:
            break
        conn.execute("BEGIN")
        try:
            for sha, path, family, name in page:
                if stop is not None:
                    stop.check()
                try:
                    info = read(f"{archive_root}/{path}", family, name, archive_root)
                except OSError as error:
                    raise Fail("storage_unavailable", f"The copy could not be read ({error.strerror})") from error
                last = sha
                done += 1
                if info["status"] == "slow":
                    slow += 1
                    continue
                if tick is not None:
                    tick(done, total)
                conn.execute(
                    "UPDATE file SET family=COALESCE(family, ?), width=?, height=?, duration_ms=?, embedded_date=?,"
                    " embedded_offset=?, embedded_source=?, lat=?, lon=?, description=?, motion=?, read_status=? WHERE sha256=?",
                    (
                        family_of(family, name),
                        info["width"],
                        info["height"],
                        info["duration_ms"],
                        info["date"],
                        info["offset"],
                        info["source"],
                        info["lat"],
                        info["lon"],
                        info["description"],
                        info["motion"],
                        info["status"],
                        sha,
                    ),
                )
        finally:
            # what was read stays, also after a Stop: the rest is read the next time
            conn.execute("COMMIT")
    if slow:
        report.warning("media_slow", count=slow)
    return done
