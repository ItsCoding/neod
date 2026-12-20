"""The iCloud archive, read-only (spec 8.1): `.neo/library.json` and `.neo/files.json` (7.1 limits, 512 MiB, read one member at
a time), the XMP next to each original (at most 256 KiB, defusedxml, no DTD) and what each original says of itself (read once per
SHA-256 and remembered in `icloud_meta`).

The share is written by another job and may hold anything: every open goes through `files.open_regular`, every reader has its
limits, and one damaged asset is counted and left out, never the end of the audit. A failure of the machine (`OSError`: the share
went away) ends the run as `storage_unavailable` and nothing is remembered from it.
"""

import calendar
import datetime
import errno
import os
import xml.etree.ElementTree as ET
from pathlib import PurePosixPath

import defusedxml.ElementTree as safe_xml
from defusedxml import DefusedXmlException

import best
import errors
import files
import index
import jsonstream
import media
import names
import report
import safe
from errors import Fail

MARKER = ".neo-account"
LIBRARY = ".neo/library.json"
MANIFEST = ".neo/files.json"
XMP_BYTES = 256 * 1024
XMP_ELEMENTS = 20_000
BATCH = 1000
PAGE = 200
ASSET_ID_CHARS = 256

STATUSES = ("ok", "absent", "other", "unreadable")


def stem_of(path):
    """The path of an asset's original without its extension and without `-alt` or `-edited`: the key that ties the second
    original, the edited copy and the Live Photo video to their asset. The `.xmp` of a file does not tie (it has its own reader)."""
    head, dot, extension = path.rpartition(".")
    base = head if dot and "/" not in extension else path
    for tail in ("-alt", "-edited"):
        if base.endswith(tail) and len(base) > len(tail):
            return base[: -len(tail)]
    return base


def _machine(error, what):
    return Fail("storage_unavailable", f"The iCloud archive could not be read ({what}: {error.strerror or 'error'})")


def check_marker(root, digest):
    """`"ok"` when the archive belongs to the account the server named, `"other"` for another account, `"absent"` when there is no
    marker, `"unreadable"` for a marker that is not a file or not what neo wrote."""
    try:
        data = files.read_capped(root / MARKER, 4096)
    except FileNotFoundError:
        return "absent"
    except (files.NotRegular, files.TooBig):
        return "unreadable"
    except OSError as error:
        raise _machine(error, "marker") from error
    value = safe.load_json(data, cap=4096)
    if not isinstance(value, str):
        return "unreadable"
    return "ok" if value == digest else "other"


def _open_stream(root, relative):
    try:
        fp = files.open_regular(root / relative, root)
    except FileNotFoundError:
        return None
    except files.NotRegular:
        raise jsonstream.JsonDamaged("The file is not a plain file") from None
    except OSError as error:
        raise _machine(error, "index") from error
    try:
        # the size is on the descriptor: a file over the cap is refused before a byte of it is read
        if os.fstat(fp.fileno()).st_size > jsonstream.FILE_BYTES:
            raise jsonstream.JsonDamaged("The file is larger than neo reads")
    except BaseException:
        fp.close()
        raise
    return fp


def _guard(stop, count):
    if stop is not None and count % 256 == 0:
        stop.check()


def _read_manifest(conn, root, stop):
    """`files.json` into `icloud_file`. Returns `(files, damaged)`; `None` when the file is not there."""
    fp = _open_stream(root, MANIFEST)
    if fp is None:
        return None
    count = damaged = 0
    batch = []
    with fp:
        stream = jsonstream.Stream(fp, stop=stop)
        try:
            for relative in jsonstream.members(stream):
                try:
                    entry = stream.value()
                except jsonstream.ItemDamaged:
                    count += 1
                    damaged += 1
                    continue
                _guard(stop, count)
                count += 1
                path = safe.clean_name(relative)
                sha = entry.get("sha256") if isinstance(entry, dict) else None
                size = entry.get("size") if isinstance(entry, dict) else None
                if (
                    path is None
                    or not isinstance(sha, str)
                    or len(sha) != 64
                    or any(c not in "0123456789abcdef" for c in sha)
                    or isinstance(size, bool)
                    or not isinstance(size, int)
                    or not 0 <= size < 2**50
                ):
                    damaged += 1
                    continue
                batch.append((path, sha, size, stem_of(path)))
                if len(batch) >= BATCH:
                    conn.executemany("INSERT OR REPLACE INTO icloud_file(path, sha256, size, stem) VALUES(?,?,?,?)", batch)
                    batch.clear()
            jsonstream.finish(stream)
        except OSError as error:
            raise _machine(error, "files") from error
    conn.executemany("INSERT OR REPLACE INTO icloud_file(path, sha256, size, stem) VALUES(?,?,?,?)", batch)
    return count - damaged, damaged, stream.uncertain


def _created(text):
    if not isinstance(text, str) or not 10 <= len(text) <= 64:
        return None
    try:
        moment = datetime.datetime.fromisoformat(text)
        if moment.tzinfo is None:
            moment = moment.replace(tzinfo=datetime.timezone.utc)
        return safe.valid_time(moment.timestamp())
    except (ValueError, OverflowError, OSError):
        return None


def _asset(asset_id, entry):
    """The row of one asset of `library.json`, or None when the entry is not one."""
    if not isinstance(asset_id, str) or not 0 < len(asset_id) <= ASSET_ID_CHARS or not isinstance(entry, dict):
        return None
    path = safe.clean_name(entry.get("path")) if isinstance(entry.get("path"), str) else None
    if path is None:
        return None
    name = entry.get("name")
    if not isinstance(name, str) or not name:
        name = PurePosixPath(path).name
    edited = entry.get("edited")
    edited = safe.clean_name(edited) if isinstance(edited, str) else None
    shown = safe.display(name, 200)
    name_key, ext = names.key(name)
    suffix = safe.extension_of(path)
    kind = "photo" if suffix in safe.PHOTO_EXTENSIONS else "video" if suffix in safe.VIDEO_EXTENSIONS else "other"
    return (
        safe.digest(asset_id),
        path,
        stem_of(path),
        shown,
        name_key,
        ext,
        kind,
        _created(entry.get("created")),
        1 if entry.get("favorite") is True else 0,
        edited,
    )


_ASSET_SQL = (
    "INSERT OR IGNORE INTO icloud_asset(asset_key, path, stem, name, name_key, ext, kind, created, favorite, edited_path, xmp_status)"
    " VALUES(?,?,?,?,?,?,?,?,?,?,'pending')"
)


def _read_library(conn, root, stop):
    """The assets of `library.json` into `icloud_asset`. `None` when the file is not there, else `(assets, damaged)`."""
    fp = _open_stream(root, LIBRARY)
    if fp is None:
        return None
    count = damaged = 0
    batch = []
    with fp:
        stream = jsonstream.Stream(fp, stop=stop)
        try:
            for section in jsonstream.members(stream):
                if section != "assets":
                    stream.skip()
                    continue
                for asset_id in jsonstream.members(stream):
                    try:
                        entry = stream.value()
                    except jsonstream.ItemDamaged:
                        # one asset over a limit is that asset's damage: counted, left out, the rest is read
                        count += 1
                        damaged += 1
                        continue
                    _guard(stop, count)
                    count += 1
                    try:
                        row = _asset(asset_id, entry)
                    except Exception as error:  # noqa: BLE001 - one asset that breaks a rule is left out, the audit goes on
                        if not errors.is_part_damage(error):
                            raise
                        row = None
                    if row is None:
                        damaged += 1
                        continue
                    batch.append(row)
                    if len(batch) >= BATCH:
                        conn.executemany(_ASSET_SQL, batch)
                        batch.clear()
            jsonstream.finish(stream)
        except OSError as error:
            raise _machine(error, "library") from error
    conn.executemany(_ASSET_SQL, batch)
    return count - damaged, damaged, stream.skipped, stream.chars, stream.uncertain


# ---- XMP ----

_DATES = ("DateTimeOriginal", "CreateDate", "DateCreated")


def _local(tag):
    return tag.rpartition("}")[2] if isinstance(tag, str) else ""


def xmp_time(text, zone=None):
    """Epoch seconds of an XMP date (`2020-05-10T12:34:56+01:00`, `2020:05:10 12:34:56`, a date alone); a value without an offset
    is the wall clock of the host's `zone` (UTC when none is given, spec D5). None when it is not a date."""
    if not isinstance(text, str) or not 8 <= len(text.strip()) <= 40:
        return None
    text = text.strip()
    if len(text) >= 10 and text[4] == ":" and text[7] == ":":
        text = text[:4] + "-" + text[5:7] + "-" + text[8:]
    try:
        moment = datetime.datetime.fromisoformat(text)
        if moment.tzinfo is None:
            if zone is None:
                moment = moment.replace(tzinfo=datetime.timezone.utc)
            else:
                return safe.valid_time(best.wall_to_instant(zone, calendar.timegm(moment.timetuple()))[0])
        return safe.valid_time(moment.timestamp())
    except (ValueError, OverflowError, OSError):
        return None


def _coordinate(text):
    """Decimal degrees of `47.5`, `-47.5` or the XMP form `47,30.5N` (degrees, minutes, hemisphere)."""
    if not isinstance(text, str) or not 0 < len(text.strip()) <= 40:
        return None
    text = text.strip()
    sign = 1
    if text[-1] in "NSEWnsew":
        sign = -1 if text[-1] in "SWsw" else 1
        text = text[:-1]
    try:
        pieces = [float(p) for p in text.split(",")]
    except ValueError:
        return None
    if not 1 <= len(pieces) <= 3:
        return None
    value = abs(pieces[0]) + sum(p / 60 ** (i + 1) for i, p in enumerate(pieces[1:]))
    return sign * (-value if pieces[0] < 0 else value)


def parse_xmp(data, zone=None):
    """`{"date", "lat", "lon", "description"}` of an XMP packet (each None when absent). Raises `ValueError` (also `DefusedXmlException`
    and `ET.ParseError`, which are one) for what is not XML neo reads: a DTD or entity, broken markup, more than 20,000 elements."""
    try:
        root = safe_xml.fromstring(data, forbid_dtd=True)
    except (DefusedXmlException, ET.ParseError, ValueError, RecursionError) as error:
        raise ValueError("not XMP neo reads") from error
    found = {}
    description = None
    for number, element in enumerate(root.iter()):
        if number >= XMP_ELEMENTS:
            raise ValueError("too many elements")
        for holder, value in [(_local(k), v) for k, v in element.attrib.items()] + [(_local(element.tag), element.text)]:
            if value is not None and holder not in found:
                found[holder] = value
        if element.tag == "{http://purl.org/dc/elements/1.1/}description" and description is None:
            for child in element.iter():
                if child.text and child.text.strip():
                    description = child.text.strip()
                    break
    date = next((t for t in (xmp_time(found.get(n), zone) for n in _DATES) if t is not None), None)
    lat, lon = _coordinate(found.get("GPSLatitude")), _coordinate(found.get("GPSLongitude"))
    place = safe.valid_place(lat, lon) if lat is not None and lon is not None else None
    return {
        "date": date,
        "lat": place[0] if place else None,
        "lon": place[1] if place else None,
        "description": safe.display(description, 200) if description else None,
    }


def read_xmp(root, path, zone=None):
    """`(status, parsed)` for the XMP of an original: `none` when there is none, `unreadable` when it is not one, `ok`."""
    try:
        data = files.read_capped(root / (path + ".xmp"), XMP_BYTES, root)
    except FileNotFoundError:
        return "none", None
    except (files.NotRegular, files.TooBig):
        return "unreadable", None
    except OSError as error:
        if error.errno == errno.ENOTDIR:
            return "none", None
        raise _machine(error, "xmp") from error
    try:
        return "ok", parse_xmp(data, zone)
    except Exception as error:  # noqa: BLE001 - what is in the XMP is the file's damage; the machine's failures are OSError
        if not errors.is_part_damage(error):
            raise
        return "unreadable", None


# ---- originals ----


def _remember(conn, key, info):
    conn.execute(
        "INSERT OR REPLACE INTO icloud_meta(meta_key, width, height, duration_ms, embedded_date, embedded_offset, embedded_source,"
        " lat, lon, description, read_status) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        (
            key,
            info["width"],
            info["height"],
            info["duration_ms"],
            info["date"],
            info["offset"],
            info["source"],
            info["lat"],
            info["lon"],
            info["description"],
            info["status"],
        ),
    )


def _read_assets(conn, root, stop, tick, zone=None):
    """Every asset's original (once per SHA-256) and XMP. Returns a dict of counts."""
    total = conn.execute("SELECT count(*) FROM icloud_asset WHERE meta_key IS NULL AND size IS NOT NULL").fetchone()[0]
    counts = {"missing": 0, "xmp_ok": 0, "xmp_none": 0, "xmp_unreadable": 0, "read": 0, "cached": 0}
    done = 0
    last = 0
    while True:
        page = conn.execute(
            "SELECT id, asset_key, path, sha256 FROM icloud_asset WHERE id>? AND meta_key IS NULL AND size IS NOT NULL"
            " ORDER BY id LIMIT ?",
            (last, PAGE),
        ).fetchall()
        if not page:
            return counts
        conn.execute("BEGIN")
        try:
            for asset_id, asset_key, path, sha in page:
                if stop is not None:
                    stop.check()
                last = asset_id
                done += 1
                if tick is not None:
                    tick(done, total)
                if conn.execute("SELECT 1 FROM icloud_meta WHERE meta_key=?", (sha,)).fetchone():
                    key = sha
                    counts["cached"] += 1
                else:
                    try:
                        info = media.read(root / path, None, PurePosixPath(path).name, root)
                    except FileNotFoundError:
                        # in `files.json` and not on the share: the asset has no file in this snapshot (rebuilt every audit)
                        conn.execute("UPDATE icloud_asset SET size=NULL, sha256=NULL, xmp_status='none' WHERE id=?", (asset_id,))
                        counts["missing"] += 1
                        continue
                    except OSError as error:
                        raise _machine(error, "original") from error
                    counts["read"] += 1
                    # only what the content says is kept for good; a link, a pipe or a file that would not parse stays with this asset
                    key = sha if info["status"] in ("ok", "none") else "a:" + asset_key
                    _remember(conn, key, info)
                status, parsed = read_xmp(root, path, zone)
                counts["xmp_" + status] += 1
                parsed = parsed or {}
                conn.execute(
                    "UPDATE icloud_asset SET meta_key=?, xmp_status=?, xmp_date=?, xmp_lat=?, xmp_lon=?, xmp_description=? WHERE id=?",
                    (key, status, parsed.get("date"), parsed.get("lat"), parsed.get("lon"), parsed.get("description"), asset_id),
                )
        finally:
            index.commit(conn)


def clear(conn):
    """Everything derived from an earlier audit goes; `icloud_meta` rows of a sha stay (a cache), the per-asset ones go."""
    conn.execute("BEGIN")
    try:
        for table in ("report_row", "audit_meta", "best", "match", "companion", "audit_cand", "audit_name", "icloud_asset", "icloud_file"):
            conn.execute(f"DELETE FROM {table}")
        conn.execute("DELETE FROM icloud_meta WHERE meta_key LIKE 'a:%'")
    finally:
        index.commit(conn)


def read_archive(conn, root, digest, stop=None, tick=None, zone=None):
    """Reads the archive at `root` into the index. Returns `{"status": ..., counts}`; a status other than `ok` leaves the audit
    to run without iCloud. `Fail("storage_unavailable")` when the machine fails, `Stopped` on a Stop."""
    status = check_marker(root, digest)
    out = {"status": status}
    if status != "ok":
        return out
    conn.execute("BEGIN")
    try:
        manifest = _read_manifest(conn, root, stop)
    except (jsonstream.JsonDamaged, RecursionError) as error:
        conn.execute("ROLLBACK")
        report.warning("icloud_files_unreadable")
        return {"status": "unreadable", "reason": str(error)}
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    index.commit(conn)
    conn.execute("BEGIN")
    try:
        library = _read_library(conn, root, stop)
    except (jsonstream.JsonDamaged, RecursionError) as error:
        conn.execute("ROLLBACK")
        report.warning("icloud_library_unreadable")
        return {"status": "unreadable", "reason": str(error)}
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    index.commit(conn)
    if manifest is None or library is None:
        # iCloud's first run has not finished: its index files are not there yet (not damage)
        return {"status": "no_index", "reason": "The archive has no index yet"}
    conn.execute("BEGIN")
    conn.execute(
        "UPDATE icloud_asset SET sha256=(SELECT f.sha256 FROM icloud_file f WHERE f.path=icloud_asset.path),"
        " size=(SELECT f.size FROM icloud_file f WHERE f.path=icloud_asset.path)"
    )
    index.commit(conn)
    out.update(
        {
            "files": manifest[0],
            "files_damaged": manifest[1],
            "assets": library[0],
            "assets_damaged": library[1],
            # what the damage walked past in library.json, and how many walks could have swallowed more than the broken entry
            "skipped_chars": library[2],
            "library_chars": library[3],
            "uncertain": library[4] + manifest[2],
        }
    )
    out.update(_read_assets(conn, root, stop, tick, zone))
    out["no_file"] = conn.execute("SELECT count(*) FROM icloud_asset WHERE size IS NULL").fetchone()[0]
    # originals of the file list that no asset of the library points at, in the folders the library describes (never Drive: its files
    # are not assets). An archive also keeps what iCloud has deleted or moved since, so some are normal: they only count when the
    # library itself showed damage (see `completeness`)
    conn.create_function("is_media", 1, _is_media, deterministic=True)
    out["orphans"] = conn.execute(
        "SELECT count(DISTINCT stem) FROM icloud_file WHERE is_media(path) AND stem NOT IN (SELECT stem FROM icloud_asset)"
        " AND (path LIKE 'Photos/%' OR path LIKE 'Hidden/%' OR path LIKE 'Shared Albums/%')"
    ).fetchone()[0]
    out["status"], out["reasons"] = completeness(out)
    return out


def _is_media(path):
    return isinstance(path, str) and safe.extension_of(path) in safe.PHOTO_EXTENSIONS | safe.VIDEO_EXTENSIONS


# an archive with more than one in twenty entries that are damaged or have no original is not one a report can lean on
INCOMPLETE_ONE_IN = 20


def completeness(read):
    """`(status, reasons)`. The status is `ok`, or why a read archive cannot be taken at its word: `empty` (no asset at all: iCloud's
    first run has not saved anything yet; if every entry was damaged it is `unreadable`) or `incomplete`, so that "only in Google"
    would list photos that are in iCloud. `reasons` (what the report says, so that nothing else recomputes it) are `damaged` (a part
    of the entries is damaged or its original is not on the share), `skipped` (a damaged library walked past a part of itself),
    `uncertain` (a damaged entry may have swallowed others) and `orphans` (files that no entry points at, with a damaged library)."""
    if read["assets"] == 0:
        # entries that all failed are a damaged index; no entry at all is an archive nothing was saved to yet
        return ("unreadable" if read["assets_damaged"] or read["files_damaged"] else "empty"), []
    reasons = []
    bad = read["assets_damaged"] + read["files_damaged"] + read["no_file"]
    if bad * INCOMPLETE_ONE_IN > read["assets"] + read["assets_damaged"]:
        reasons.append("damaged")
    # a damaged library.json can swallow many entries while one is counted: by the part of the file that was walked past, by a walk
    # that was longer than a few entries, and (only when the library showed damage: deleted and moved photos are orphans too) by
    # the files of the manifest that no entry points at
    skipped = read["skipped_chars"] * INCOMPLETE_ONE_IN > read["library_chars"]
    if skipped:
        reasons.append("skipped")
    if read["uncertain"] > 0:
        reasons.append("uncertain")
    damaged_library = read["assets_damaged"] > 0 or read["skipped_chars"] > 0 or read["uncertain"] > 0
    if damaged_library and read["orphans"] * INCOMPLETE_ONE_IN > read["assets"] + read["assets_damaged"]:
        reasons.append("orphans")
    return ("incomplete" if reasons else "ok"), reasons
