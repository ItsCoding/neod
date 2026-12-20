"""The best date of each Google photo and video (spec 9.1): the first rule that gives a date wins, with its confidence.

| 1 | embedded `DateTimeOriginal` or QuickTime `creationdate`      | high |
| 2 | Google `photoTakenTime` (medium when it is `creationTime`)   | high |
| 3 | embedded `CreateDate`, `DateTimeDigitized`, `mvhd`           | medium |
| 4 | a date and time in the file name                             | medium |
| 5 | a date in the file name                                      | low |
| 6 | file modification time of an unpacked folder                 | low |
| 7 | the date of the matched iCloud asset                         | low |

A candidate before 1990-01-01, after now, or more than a day after Google's `creationTime` is dropped. Rules 1 and 2 more than
an hour apart are a conflict: rule 1 stays, Google's date is kept beside it. Dates without an offset are in the host zone.

File names are cut at 1,024 bytes and matched with fixed, anchored patterns of bounded counts (spec 7.4): no pattern repeats a
group, none is built from data.
"""

import datetime
import re

import index
import safe

NAME_CAP = safe.NAME_BYTES
PAGE = 500
EARLIEST = 631152000  # 1990-01-01
DAY = 86400
CONFLICT_SECONDS = 3600
UPLOAD_SECONDS = 60
EXPORT_BEFORE = 7 * DAY
EXPORT_AFTER = DAY

D4, D2 = "([0-9]{4})", "([0-9]{2})"
TIME = (
    re.compile(rf"(?i)(?:IMG|VID|MVIMG)_{D4}{D2}{D2}_{D2}{D2}{D2}"),
    re.compile(rf"(?i)Screenshot_{D4}{D2}{D2}-{D2}{D2}{D2}"),
    re.compile(rf"(?i)Screenshot_{D4}-{D2}-{D2}-{D2}-{D2}-{D2}"),
    re.compile(rf"(?i)signal-{D4}-{D2}-{D2}-{D2}{D2}{D2}"),
    re.compile(rf"{D4}{D2}{D2}_{D2}{D2}{D2}"),
    re.compile(rf"(?i)PANO_{D4}{D2}{D2}_{D2}{D2}{D2}"),
)
# Google's Pixel camera writes its names in UTC, whatever the zone of the phone
UTC_TIME = (re.compile(rf"(?i)PXL_{D4}{D2}{D2}_{D2}{D2}{D2}[0-9]{{3}}"),)
DAY_ONLY = (
    re.compile(rf"(?i)(?:IMG|VID)-{D4}{D2}{D2}-WA[0-9]{{4}}"),
    re.compile(rf"(?i)PANO_{D4}{D2}{D2}"),
)


def zone_of(name):
    """`(tzinfo, fallback)`: the host zone by its IANA name; UTC (and `fallback` true) when the image has no data for it."""
    try:
        import zoneinfo

        return zoneinfo.ZoneInfo(str(name)), False
    except Exception:  # noqa: BLE001 - a missing zone database or an unknown name: UTC, said so in the report
        return datetime.timezone.utc, True


_EPOCH = datetime.datetime(1970, 1, 1)


def wall_to_instant(zone, wall):
    """`(instant, offset)` of a wall-clock reading (epoch seconds as if it were UTC) in `zone`; `(None, None)` for what the
    calendar cannot hold."""
    try:
        local = (_EPOCH + datetime.timedelta(seconds=wall)).replace(tzinfo=zone)
        return int(local.timestamp()), int(local.utcoffset().total_seconds())
    except (ValueError, OverflowError, OSError, TypeError):
        return None, None


def year_of(instant, offset, zone):
    try:
        if offset is None:
            return datetime.datetime.fromtimestamp(instant, zone).year
        return (_EPOCH + datetime.timedelta(seconds=instant + offset)).year
    except (ValueError, OverflowError, OSError, TypeError):
        return None


def _wall(year, month, day, hour=0, minute=0, second=0):
    try:
        return int((datetime.datetime(int(year), int(month), int(day), int(hour), int(minute), int(second)) - _EPOCH).total_seconds())
    except (ValueError, OverflowError):
        return None


def filename_date(name):
    """`("time", wall)`, `("utc", wall)` (a Pixel name: the time is UTC) or `("day", wall)` (wall-clock epoch seconds, noon for a day)
    from a file name, else None."""
    if not isinstance(name, str):
        return None
    name = name.encode("utf-8", "replace")[:NAME_CAP].decode("utf-8", "ignore")
    for pattern in TIME:
        found = pattern.match(name)
        if found:
            wall = _wall(*found.groups())
            if wall is not None:
                return "time", wall
    for pattern in UTC_TIME:
        found = pattern.match(name)
        if found:
            wall = _wall(*found.groups())
            if wall is not None:
                return "utc", wall
    for pattern in DAY_ONLY:
        found = pattern.match(name)
        if found:
            wall = _wall(*found.groups(), 12)
            if wall is not None:
                return "day", wall
    return None


def export_window(export_id):
    """`(start, end)` epoch seconds around the export named like `20261220T101500Z`, or None."""
    if not isinstance(export_id, str) or len(export_id) != 16:
        return None
    try:
        moment = datetime.datetime.strptime(export_id, "%Y%m%dT%H%M%SZ").replace(tzinfo=datetime.timezone.utc)
    except ValueError:
        return None
    stamp = int(moment.timestamp())
    return stamp - EXPORT_BEFORE, stamp + EXPORT_AFTER


def choose(row, zone, now):
    """The best date of one file. `row` has `embedded_date`, `embedded_offset`, `embedded_source`, `taken`, `created` (Google's
    `photoTakenTime` and `creationTime`), `names` (the JSON title and the file names), `mtime` (seconds, an unpacked folder only),
    `export_id` and `icloud` (the matched asset's date). Returns a dict: `date`, `offset`, `source`, `confidence`, `conflict`,
    `other_date`, `other_source` (`date` None when nothing is left)."""
    created = row.get("created")
    created = created if isinstance(created, int) else None
    candidates = []

    def add(rank, date, offset, source, confidence):
        if not isinstance(date, int) or isinstance(date, bool) or date < EARLIEST or date > now:
            return
        if created is not None and date > created + DAY:
            return
        candidates.append((rank, date, offset, source, confidence))

    embedded, source = row.get("embedded_date"), row.get("embedded_source")
    if isinstance(embedded, int):
        offset = row.get("embedded_offset")
        if offset is None:
            instant, offset = wall_to_instant(zone, embedded)
        else:
            instant = embedded
        if source in ("DateTimeOriginal", "quicktime.creationdate"):
            add(1, instant, offset, source, "high")
        else:
            add(3, instant, offset, source or "CreateDate", "medium")
    taken = row.get("taken")
    if isinstance(taken, int):
        near = created is not None and abs(taken - created) <= UPLOAD_SECONDS
        add(2, taken, None, "google", "medium" if near else "high")
    for name in row.get("names") or ():
        found = filename_date(name)
        if found:
            kind, wall = found
            instant, offset = (wall, 0) if kind == "utc" else wall_to_instant(zone, wall)
            if kind in ("time", "utc"):
                add(4, instant, offset, "filename", "medium")
            else:
                add(5, instant, offset, "filename-day", "low")
            break
    mtime, window = row.get("mtime"), export_window(row.get("export_id"))
    if isinstance(mtime, int) and created is not None and mtime < created and window is not None and not window[0] <= mtime <= window[1]:
        add(6, mtime, None, "mtime", "low")
    add(7, row.get("icloud"), None, "icloud", "low")

    out = {"date": None, "offset": None, "source": None, "confidence": None, "conflict": 0, "other_date": None, "other_source": None}
    if not candidates:
        return out
    candidates.sort(key=lambda c: c[0])
    best = candidates[0]
    out.update(date=best[1], offset=best[2], source=best[3], confidence=best[4])
    ranks = {c[0]: c for c in candidates}
    if 1 in ranks and 2 in ranks and abs(ranks[1][1] - ranks[2][1]) > CONFLICT_SECONDS:
        out.update(conflict=1, other_date=ranks[2][1], other_source="google")
    return out


SELECT = (
    "SELECT f.sha256, f.embedded_date, f.embedded_offset, f.embedded_source,"
    " (SELECT s.taken FROM pairing p JOIN sidecar s ON s.id=p.sidecar_id WHERE p.file_sha256=f.sha256 AND p.ambiguous=0 ORDER BY s.id LIMIT 1),"
    " (SELECT s.created FROM pairing p JOIN sidecar s ON s.id=p.sidecar_id WHERE p.file_sha256=f.sha256 AND p.ambiguous=0 ORDER BY s.id LIMIT 1),"
    " (SELECT s.title FROM pairing p JOIN sidecar s ON s.id=p.sidecar_id WHERE p.file_sha256=f.sha256 AND p.ambiguous=0 ORDER BY s.id LIMIT 1),"
    " (SELECT o.name FROM occurrence o WHERE o.file_sha256=f.sha256 ORDER BY o.id LIMIT 1),"
    " (SELECT o.mtime_ns FROM occurrence o WHERE o.file_sha256=f.sha256 AND o.mtime_ns IS NOT NULL ORDER BY o.id LIMIT 1),"
    " (SELECT p.export_id FROM occurrence o JOIN part p ON p.id=o.part_id WHERE o.file_sha256=f.sha256 AND o.mtime_ns IS NOT NULL ORDER BY o.id LIMIT 1),"
    " a.created"
    " FROM file f LEFT JOIN match m ON m.file_sha256=f.sha256 AND m.asset_id IS NOT NULL LEFT JOIN icloud_asset a ON a.id=m.asset_id"
    " WHERE f.kind IN ('photo','video') AND f.sha256>? ORDER BY f.sha256 LIMIT ?"
)


def run(conn, zone_name, now, stop=None, tick=None):
    """`best` for every photo and video of the index. Returns whether the host zone fell back to UTC."""
    zone, fallback = zone_of(zone_name)
    total = conn.execute("SELECT count(*) FROM file WHERE kind IN ('photo','video')").fetchone()[0]
    conn.execute("BEGIN")
    try:
        conn.execute("DELETE FROM best")
        done = 0
        last = ""
        while True:
            page = conn.execute(SELECT, (last, PAGE)).fetchmany(PAGE)
            if not page:
                break
            out = []
            for sha, emb, off, src, taken, created, title, name, mtime_ns, export_id, icloud in page:
                if stop is not None:
                    stop.check()
                row = {
                    "embedded_date": emb,
                    "embedded_offset": off,
                    "embedded_source": src,
                    "taken": taken,
                    "created": created,
                    "names": [title, name],
                    "mtime": mtime_ns // 1_000_000_000 if isinstance(mtime_ns, int) else None,
                    "export_id": export_id,
                    "icloud": icloud,
                }
                got = choose(row, zone, now)
                year = year_of(got["date"], got["offset"], zone) if got["date"] is not None else None
                out.append(
                    (sha, got["date"], got["offset"], got["source"], got["confidence"], got["conflict"], got["other_date"], got["other_source"], year)
                )
                last = sha
            conn.executemany(
                "INSERT INTO best(file_sha256, date, date_offset, source, confidence, conflict, other_date, other_source, year) VALUES(?,?,?,?,?,?,?,?,?)",
                out,
            )
            done += len(page)
            if tick is not None:
                tick(done, total)
    finally:
        index.commit(conn)
    return fallback
