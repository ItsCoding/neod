"""The survey (spec 5): what the source folder holds, without reading any photo.

Lists the top level (at most 10,000 entries), names the candidate parts, reads the central directory of each zip (never more
than 512 MiB of it, never more than 1,000,000 entries), notes gaps in the numbers of an export and finds an unpacked `Takeout/`
folder. Every name here is a name from the owner's folder: it goes to the result file (the panel), never to the job log.
"""

import hashlib
import os
import re
import stat
import struct
import zipfile

import errors
import report
import safe

# anchored, bounded quantifiers, no nested or overlapping repetition (spec 5, 7.4); the input is capped before it is matched
PART_NAME = re.compile(r"^takeout-(\d{8}T\d{6}Z)(?:-(\d{1,3}))?-(\d{3})\.(zip|tgz|tar\.gz)$")
DOWNLOADING = (".crdownload", ".part", ".download", ".partial")
HEAD_BYTES = 1024 * 1024
LISTED_OTHERS = 200
UNPACKED_DEPTH = 12
UNPACKED_ENTRIES = 5_000_000
EOCD = b"PK\x05\x06"
ZIP64_LOCATOR = b"PK\x06\x07"
ZIP64_EOCD = b"PK\x06\x06"


class PartIncomplete(Exception):
    """The part ends early: its central directory is not there (a download that stopped)."""


class PartDamaged(Exception):
    """The part is not a zip neo reads: a directory or entry count over the caps, or a record that does not add up. `reason` is
    what the import counts it as."""

    def __init__(self, message="", reason="too_many"):
        super().__init__(message)
        self.reason = reason


def parse_part_name(name):
    """`(export id, number, type)` of a Takeout part's name, or None. The export id carries the extra index of newer names."""
    if len(name) > safe.NAME_BYTES:
        return None
    found = PART_NAME.match(name)
    if not found:
        return None
    stamp, extra, number, ext = found.groups()
    return (f"{stamp}-{int(extra)}" if extra else stamp), int(number), "zip" if ext == "zip" else "tgz"


def suffix_type(name):
    """`zip` or `tgz` for any file that ends like an archive, else None (an unnamed export: a part with a warning)."""
    lowered = name.lower()
    if lowered.endswith(".zip"):
        return "zip"
    if lowered.endswith(".tgz") or lowered.endswith(".tar.gz"):
        return "tgz"
    return None


def head_sha256(path):
    """SHA-256 of the first MiB of a part: with its name, size and mtime the part's fingerprint (spec 6.3)."""
    with open(path, "rb") as f:
        return hashlib.sha256(f.read(HEAD_BYTES)).hexdigest()


CENTRAL_RECORD = 46
CENTRAL_SIGNATURE = b"PK\x01\x02"
READ_CHUNK = 1024 * 1024
EOCD_WINDOW = 65535 + 22


def _end_record(fp, size):
    """`(position, entries, directory size, directory offset, zip64)` of the end record the way CPython's `zipfile` finds it (3.13
    `_EndRecData`), so that the caps below apply to the directory `zipfile` is going to read and to no other: a comment-less record
    at the very end, else the last end signature of the last 65,557 bytes whatever its comment says; a zip64 locator right before it
    is always followed, whatever the 32-bit fields say.

    Where the zip64 record lies is not mirrored: the patched `_EndRecData64` (3.13.18, gh-139700) reads it at the locator's own
    offset first, and a part with "extensible data" there can show two different records to two readers. A Takeout has neither that
    nor prepended data, so a locator that does not point at the 56 bytes right before itself makes the part `damaged`, and the one
    place both readers look at is the only one there is."""
    if size < 22:
        raise PartIncomplete("no end of central directory")
    fp.seek(size - 22)
    last = fp.read(22)
    if last[:4] == EOCD and last[-2:] == b"\0\0":
        pos = size - 22
    else:
        window = min(size, EOCD_WINDOW)
        fp.seek(size - window)
        tail = fp.read(window)
        found = tail.rfind(EOCD)
        if found < 0:
            raise PartIncomplete("no end of central directory")
        pos = size - window + found
        if size - pos < 22:
            raise PartIncomplete("end record cut short")
    fp.seek(pos)
    record = fp.read(22)
    _disk, _cd_disk, _on_disk, entries, cd_size, cd_offset = struct.unpack("<HHHHII", record[4:20])
    zip64 = False
    if pos >= 20:
        fp.seek(pos - 20)
        locator = fp.read(20)
        if locator[:4] == ZIP64_LOCATOR:
            disk, record_at, disks = struct.unpack("<IQI", locator[4:20])
            if disk != 0 or disks > 1:
                raise PartDamaged("a zip over several disks")
            if record_at != pos - 76:
                raise PartDamaged("the zip64 end record is not right before its locator")
            if pos >= 76:
                fp.seek(pos - 76)
                body = fp.read(56)
                if len(body) == 56 and body[:4] == ZIP64_EOCD:
                    entries, cd_size, cd_offset = struct.unpack("<QQQ", body[32:56])
                    zip64 = True
    return pos, entries, cd_size, cd_offset, zip64


def _count_records(fp, start, cd_size):
    """The number of central directory records in `cd_size` bytes from `start`, read in chunks and never held whole. Raises
    `PartDamaged` when they do not follow each other exactly or there are more than the cap allows."""
    fp.seek(start)
    unread = cd_size
    buf = b""
    at = 0
    consumed = 0
    records = 0

    def ensure(n):
        nonlocal buf, at, unread
        while len(buf) - at < n and unread > 0:
            more = fp.read(min(READ_CHUNK, unread))
            if not more:
                raise PartIncomplete("directory cut short")
            unread -= len(more)
            buf = buf[at:] + more
            at = 0
        return len(buf) - at >= n

    while consumed < cd_size:
        if not ensure(CENTRAL_RECORD) or buf[at : at + 4] != CENTRAL_SIGNATURE:
            raise PartDamaged("the directory does not add up")
        name, extra, comment = struct.unpack("<HHH", buf[at + 28 : at + 34])
        length = CENTRAL_RECORD + name + extra + comment
        if consumed + length > cd_size or not ensure(length):
            raise PartDamaged("the directory does not add up")
        at += length
        consumed += length
        records += 1
        if records > safe.ENTRIES_PER_PART:
            raise PartDamaged("more entries than the cap")
    return records


def zip_directory(fp, size):
    """`(entries, directory bytes, directory offset)` of the directory `zipfile` will read: its end record is chosen the way
    `zipfile` chooses it, the caps (512 MiB, 1,000,000 entries) are applied to that record and to the records the directory holds
    (the count in the end record is only a claim), and the directory is walked in chunks.

    Raises `PartIncomplete` when there is no such record (a truncated download) and `PartDamaged` when the directory is over a cap
    or does not add up: `zipfile` would read it whole into memory before anybody could say no."""
    pos, entries, cd_size, _cd_offset, zip64 = _end_record(fp, size)
    # `zipfile` takes the directory to end where its end record (or the zip64 one before it) starts, not where the offset says
    if cd_size > safe.CENTRAL_DIRECTORY_BYTES:
        raise PartDamaged("central directory over the cap")
    if entries > safe.ENTRIES_PER_PART:
        raise PartDamaged("more entries than the cap")
    start = pos - (76 if zip64 else 0) - cd_size
    if start < 0:
        raise PartIncomplete("directory beyond the start")
    records = _count_records(fp, start, cd_size)
    return records, cd_size, start


def zip_open(path):
    """An open `ZipFile` whose directory passed `zip_directory`. Raises `PartIncomplete`/`PartDamaged`."""
    size = os.path.getsize(path)
    with open(path, "rb") as fp:
        zip_directory(fp, size)
    try:
        zf = zipfile.ZipFile(path)
    except (zipfile.BadZipFile, UnicodeDecodeError, NotImplementedError, ValueError) as error:
        # zipfile also refuses a name that is not UTF-8 under flag 0x800 and a version above 6.3: one bit of rot. The local headers
        # may still be fine, so the part is read the way a cut one is (`PartIncomplete`), with names decoded leniently.
        raise PartIncomplete(type(error).__name__) from error
    # an entry that starts before the file or past it (a bit of rot in the directory's offset moves them all): a part to leave
    for info in zf.infolist():
        if info.header_offset < 0 or info.header_offset + 30 > size:
            zf.close()
            raise PartDamaged("an entry starts outside the file", "unreadable")
    return zf


class FolderStats:
    """What is below `Takeout/<folder>/`: counts per first-level folder, to find the Google Photos folder and its size."""

    def __init__(self):
        self.folders = {}

    def add(self, rel, size, is_dir=False):
        comps = rel.split("/")
        if len(comps) < 3 or comps[0] != "Takeout" or is_dir:
            return
        name = comps[1]
        entry = self.folders.setdefault(name, [0, 0, False, False])
        entry[0] += 1
        entry[1] += size
        extension = safe.extension_of(comps[-1])
        if extension in safe.MEDIA_EXTENSIONS:
            entry[2] = True
        elif extension == "json":
            entry[3] = True

    def chosen(self, hint=None):
        """The Google Photos folder: a known localized name, else the only folder that holds both media and JSON."""
        for name in safe.PHOTOS_FOLDERS:
            if name in self.folders:
                return name
        if hint and hint in self.folders:
            return hint
        both = [name for name, (_n, _b, media, js) in self.folders.items() if media and js]
        return both[0] if len(both) == 1 else None

    def counts(self, folder):
        entries, size, _m, _j = self.folders.get(folder, [0, 0, False, False])
        return entries, size


def folder_stats_of(infos):
    """`(FolderStats, number of entries)` of the entries of an open zip: what the survey and the import both choose the Google Photos
    folder from."""
    stats = FolderStats()
    total = 0
    for info in infos:
        total += 1
        rel = safe.clean_name(info.filename.rstrip("/")) if info.filename else None
        if rel is not None:
            stats.add(rel, info.file_size, info.is_dir())
    return stats, total


def photos_folder_of(infos):
    """The Google Photos folder of an open zip's entries, or None when the part has none."""
    return folder_stats_of(infos)[0].chosen()


def survey_zip(path):
    """`(entries, photos folder, photos entries, photos bytes)` of a zip part; the exceptions of `zip_open` for a bad one."""
    with zip_open(path) as zf:
        stats, total = folder_stats_of(zf.infolist())
    folder = stats.chosen()
    entries, size = stats.counts(folder) if folder else (0, 0)
    return total, folder, entries, size


def survey_folder(root, report_every=10_000):
    """`(photos folder, photos entries, photos bytes, links skipped, entries seen)` of an unpacked `Takeout/` folder.

    `os.scandir(follow_symlinks=False)`: a symbolic link is skipped and counted, never followed. At most 5,000,000 entries and
    12 levels."""
    stats = FolderStats()
    links = 0
    seen = 0
    stack = [(root, "Takeout", 0)]
    while stack:
        path, rel, depth = stack.pop()
        if depth >= UNPACKED_DEPTH:
            continue
        try:
            with os.scandir(path) as it:
                for entry in it:
                    seen += 1
                    if seen > UNPACKED_ENTRIES:
                        return stats.chosen(), *stats.counts(stats.chosen() or ""), links, seen
                    if entry.is_symlink():
                        links += 1
                        continue
                    name = safe.clean_name(entry.name)
                    if name is None or "/" in name:
                        continue
                    child = f"{rel}/{name}"
                    if entry.is_dir(follow_symlinks=False):
                        stack.append((entry.path, child, depth + 1))
                    elif entry.is_file(follow_symlinks=False):
                        stats.add(child, entry.stat(follow_symlinks=False).st_size)
                    if seen % report_every == 0:
                        report.emit("progress", done=seen, total=None, bytes=0, part=None, parts=None, refused=0)
        except OSError:
            continue
    folder = stats.chosen()
    return folder, *(stats.counts(folder) if folder else (0, 0)), links, seen


def find_unpacked(source):
    """Directories that are an unpacked `Takeout/` (at the top, or one level down), as `(display name, path)`; links skipped."""
    found = []
    try:
        with os.scandir(source) as it:
            top = []
            for entry in it:
                if len(top) >= safe.TOP_LEVEL_ENTRIES:
                    break
                if entry.is_dir(follow_symlinks=False):
                    top.append(entry)
    except OSError:
        return found
    for entry in sorted(top, key=lambda e: e.name):
        if entry.name == "Takeout":
            found.append(("Takeout", entry.path))
            continue
        child = os.path.join(entry.path, "Takeout")
        try:
            if stat.S_ISDIR(os.lstat(child).st_mode):
                found.append((f"{entry.name}/Takeout", child))
        except OSError:
            continue
    return found


def _existing(conn, name, size, mtime_ns, head):
    return conn.execute(
        "SELECT id, status FROM part WHERE name=? AND size=? AND mtime_ns=? AND head_sha256=?",
        (name, size, mtime_ns, head),
    ).fetchone()


def _save(conn, row):
    """Writes (or updates) the part's row; a status already known (imported, damaged) stays unless the survey found worse."""
    found = _existing(conn, row["name"], row["size"], row["mtime_ns"], row["head"])
    status = row["status"]
    if found is None:
        cursor = conn.execute(
            "INSERT INTO part(name, size, mtime_ns, head_sha256, type, export_id, number, status, entries,"
            " photos_entries, photos_bytes, photos_folder) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                row["name"],
                row["size"],
                row["mtime_ns"],
                row["head"],
                row["type"],
                row["export_id"],
                row["number"],
                status,
                row["entries"],
                row["photos_entries"],
                row["photos_bytes"],
                row["photos_folder"],
            ),
        )
        return cursor.lastrowid, status
    part_id, known = found
    if status in ("incomplete", "damaged") or known == "new":
        new_status = status
    else:
        new_status = known
    conn.execute(
        "UPDATE part SET type=?, export_id=?, number=?, status=?, entries=?, photos_entries=?, photos_bytes=?,"
        " photos_folder=? WHERE id=?",
        (
            row["type"],
            row["export_id"],
            row["number"],
            new_status,
            row["entries"],
            row["photos_entries"],
            row["photos_bytes"],
            row["photos_folder"],
            part_id,
        ),
    )
    return part_id, new_status


def survey(conn, source, now_ms):
    """Looks at `source` (a `Path`), records the parts in the index and returns `(result, parts)`: `result` has the shape of
    `TakeoutSurvey` (names included: the panel's), `parts` the rows an import reads, in the order it reads them."""
    source = os.fspath(source)
    candidates = []
    skipped_links = 0
    capped = False
    with os.scandir(source) as it:
        for entry in it:
            if len(candidates) >= safe.TOP_LEVEL_ENTRIES:
                capped = True
                break
            if entry.is_symlink():
                skipped_links += 1
                continue
            if entry.is_file(follow_symlinks=False):
                candidates.append(entry)
    rows = []
    others = 0
    for entry in sorted(candidates, key=lambda e: e.name):
        name = entry.name
        shown = safe.display(name, 300)
        lowered = name.lower()
        if any(lowered.endswith(s) for s in DOWNLOADING):
            base = lowered.rsplit(".", 1)[0]
            rows.append(
                {
                    "name": shown,
                    "size": entry.stat(follow_symlinks=False).st_size,
                    "type": suffix_type(base) or "zip",
                    "status": "downloading",
                    "export_id": None,
                    "number": None,
                    "photos_entries": None,
                    "photos_bytes": None,
                }
            )
            continue
        kind = suffix_type(name)
        if kind is None:
            others += 1
            if sum(1 for r in rows if r["status"] == "not-a-part") < LISTED_OTHERS:
                rows.append(
                    {
                        "name": shown,
                        "size": entry.stat(follow_symlinks=False).st_size,
                        "type": "other",
                        "status": "not-a-part",
                        "export_id": None,
                        "number": None,
                        "photos_entries": None,
                        "photos_bytes": None,
                    }
                )
            continue
        info = entry.stat(follow_symlinks=False)
        named = parse_part_name(name)
        row = {
            "name": shown,
            "raw_name": name,
            "path": entry.path,
            "size": info.st_size,
            "mtime_ns": info.st_mtime_ns,
            "type": kind,
            "export_id": named[0] if named else None,
            "number": named[1] if named else None,
            "status": "new",
            "entries": None,
            "photos_entries": None,
            "photos_bytes": None,
            "photos_folder": None,
        }
        if named is None:
            report.warning("unnamed_part")
        try:
            row["head"] = head_sha256(entry.path)
        except OSError:
            row["status"] = "damaged"
            row["head"] = ""
            rows.append(row)
            continue
        if kind == "zip":
            try:
                total, folder, entries, size = survey_zip(entry.path)
                row.update(entries=total, photos_folder=folder, photos_entries=entries, photos_bytes=size)
            except PartIncomplete:
                row["status"] = "incomplete"
            except (PartDamaged, zipfile.BadZipFile, OSError):
                row["status"] = "damaged"
            except Exception as error:  # noqa: BLE001 - one part's bytes never end the survey (the rule: `errors.is_part_damage`)
                if not errors.is_part_damage(error):
                    raise
                row["status"] = "damaged"
                report.log(f"A part could not be read: {report.where(error)}")
        rows.append(row)

    unpacked = False
    for display_name, path in find_unpacked(source):
        unpacked = True
        try:
            folder, entries, size, links, _seen = survey_folder(path)
        except OSError:
            continue
        except Exception as error:  # noqa: BLE001 - the same rule as for a zip (`errors.is_part_damage`)
            if not errors.is_part_damage(error):
                raise
            report.log(f"A part could not be read: {report.where(error)}")
            continue
        skipped_links += links
        rows.append(
            {
                "name": safe.display(display_name, 300),
                "raw_name": display_name,
                "path": path,
                "size": 0,
                "mtime_ns": 0,
                "type": "folder",
                "export_id": None,
                "number": None,
                "status": "new",
                "entries": entries,
                "photos_entries": entries,
                "photos_bytes": size,
                "photos_folder": folder,
                # the folder's own fingerprint is its name: a folder that grows is the same part, the entries say what is done
                "head": hashlib.sha256(display_name.encode("utf-8", "replace")).hexdigest(),
            }
        )

    # the zips tell the folder's localized name to a tgz of the same export
    hint = next((r["photos_folder"] for r in rows if r.get("photos_folder")), None)
    parts = []
    with_ids = []
    for row in rows:
        if "head" in row and row["status"] in ("new", "incomplete", "damaged"):
            part_id, status = _save(conn, row)
            row["status"] = status
            row["id"] = part_id
            with_ids.append(row)
            if row["type"] == "tgz" and not row["photos_folder"]:
                row["photos_folder"] = hint
        parts.append(row)

    # gaps in the numbers of an export
    numbers = {}
    for row in parts:
        if row["export_id"] and row["number"] is not None and row["status"] != "downloading":
            numbers.setdefault(row["export_id"], set()).add(row["number"])
    missing = []
    for export_id, present in sorted(numbers.items()):
        gaps = [n for n in range(1, max(present) + 1) if n not in present]
        if gaps:
            missing.append({"exportId": export_id, "numbers": gaps[:1000]})

    estimate = 0
    for row in parts:
        if row["status"] != "new":
            continue
        if row["type"] in ("zip", "folder") and row.get("photos_bytes") is not None:
            estimate += row["photos_bytes"]
        elif row["type"] == "tgz":
            estimate += int(row["size"] * 1.05)
    result = {
        "at": now_ms,
        "parts": [
            {
                "name": r["name"],
                "size": r["size"],
                "exportId": r["export_id"],
                "number": r["number"],
                "type": r["type"],
                "status": r["status"],
                "photosEntries": r["photos_entries"],
                "photosBytes": r["photos_bytes"],
            }
            for r in parts
        ],
        "missing": missing,
        "unpacked": unpacked,
        "estimateBytes": estimate,
        "skippedLinks": skipped_links,
        "capped": capped,
        "otherFiles": others,
    }
    if capped:
        report.warning("source_capped", limit=safe.TOP_LEVEL_ENTRIES)
    if skipped_links:
        report.warning("links_skipped", count=skipped_links)
    for gap in missing:
        report.warning("part_missing", count=len(gap["numbers"]))
    order = sorted(with_ids, key=lambda r: (r["export_id"] or "", r["number"] or 0, r["raw_name"]))
    return result, order
