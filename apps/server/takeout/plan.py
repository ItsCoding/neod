"""The repair preview (spec 9.2, 9.3): which iCloud pictures get which corrected date, place, description, favourite and album, and
which Google-only pictures would be added to Immich. Read-only: nothing is written to any archive. The plan is frozen in `plan`,
`plan_row` and `plan_album` with a digest over everything in it; apply works from those rows and from nothing else, so what the
owner confirmed is what is done.

A row of the plan is one iCloud asset (`kind` icloud, `key` its asset key, `path` its original) or one Google file that iCloud does
not have (`kind` google, `key` its SHA-256, `path` its place in neo's copy). A date is planned only for an asset whose original has
no embedded date (when it has one, Apple used it) and only when the best date is not Apple's own and is more than two hours away
from what Immich shows now (the XMP, else the iCloud date).
"""

import datetime
import hashlib
import json
import os
import unicodedata
from pathlib import Path

import audit
import best
import files
import icloud
import index
import overrides
import report
import safe
import xmp
from errors import Fail

PAGE = 500
DIFFERS_SECONDS = audit.DIFFERS_SECONDS
ALBUM_CHARS = 255
RANK = {"high": 0, "medium": 1, "low": 2, None: 3}

# the choices of the Repair tab (D6): dates of high and medium confidence; places, descriptions and favourites where iCloud has
# none; Google albums as Immich albums; low confidence and the Google-only items are listed but not ticked
DEFAULT_OPTIONS = {
    "dates": True,
    "places": True,
    "descriptions": True,
    "favourites": True,
    "albums": True,
    "lowConfidence": False,
    "preferGoogle": False,
    "googleOnly": False,
}


def clean_options(options):
    """The options as booleans, each from the input when it is one, else its default. Anything else in the input is left out."""
    given = options if isinstance(options, dict) else {}
    return {key: (given[key] if isinstance(given.get(key), bool) else default) for key, default in DEFAULT_OPTIONS.items()}


def _offset_in(zone, date):
    try:
        return int(datetime.datetime.fromtimestamp(date, zone).utcoffset().total_seconds())
    except (ValueError, OverflowError, OSError):
        return 0


def _album_title(title):
    text = safe.display(title or "", ALBUM_CHARS)
    return text if text else None


def _sidecar_of(conn, sha):
    """What Google's JSON says of a file: place, description, favourite, archived, trashed (None when it has none)."""
    row = conn.execute(
        "SELECT s.lat, s.lon, s.exif_lat, s.exif_lon, s.description, s.favorited, s.archived, s.trashed FROM pairing p"
        " JOIN sidecar s ON s.id=p.sidecar_id WHERE p.file_sha256=? AND p.ambiguous=0 ORDER BY s.id LIMIT 1",
        (sha,),
    ).fetchone()
    if row is None:
        return {"place": None, "description": None, "favorite": False, "archived": False, "trashed": False}
    lat, lon, exif_lat, exif_lon, description, favorited, archived, trashed = row
    place = safe.valid_place(lat, lon) or safe.valid_place(exif_lat, exif_lon)
    text = xmp.clean_text(description) if isinstance(description, str) else ""
    return {
        "place": place,
        "description": text if text.strip() else None,
        "favorite": favorited == 1,
        "archived": archived == 1,
        "trashed": trashed == 1,
    }


def _albums_of(conn, sha):
    titles = set()
    for (title,) in conn.execute(
        "SELECT al.title FROM album_member am JOIN album al ON al.id=am.album_id WHERE am.file_sha256=? ORDER BY al.id", (sha,)
    ):
        shown = _album_title(title)
        if shown:
            titles.add(shown)
    return sorted(titles)


def _read_xmp(root, path):
    """`(status, bytes)`: `none` when there is no XMP, `unreadable` when it is not one neo patches, else `ok`."""
    try:
        data = files.read_capped(root / (path + ".xmp"), xmp.CAP, root)
    except FileNotFoundError:
        return "none", None
    except (files.NotRegular, files.TooBig):
        return "unreadable", None
    except OSError as error:
        raise Fail("storage_unavailable", f"The iCloud archive could not be read ({type(error).__name__})") from error
    return "ok", data


def _existing_overrides(root):
    """What `.neo/overrides.json` of the iCloud archive holds now: the preview counts what it would add to it. `overrides_full` when
    the file is over the caps the iCloud worker reads with."""
    try:
        data = files.read_capped(root / ".neo" / overrides.NAME, overrides.FILE_CAP, root)
    except FileNotFoundError:
        return {}
    except files.TooBig as error:
        raise overrides.full() from error
    except files.NotRegular as error:
        raise Fail("internal", "The overrides file of the iCloud archive is not a regular file") from error
    except OSError as error:
        raise Fail("storage_unavailable", f"The iCloud archive could not be read ({type(error).__name__})") from error
    return overrides.parse(data)


ROW_COLUMNS = (
    "seq, kind, key, path, size, name, old_date, date, date_offset, confidence, source, lat, lon, description, favorite, archived,"
    " xmp_sha, target"
)


def digest_of(conn, plan_id, options, audit_at, zone):
    """The digest of a stored plan: the options, the audit it was made from, the zone, every row and every album membership in order.
    `make` stores it and apply computes it again from the rows it is about to do, so that what was confirmed is what is done."""
    sha = hashlib.sha256()

    def add(value):
        sha.update(json.dumps(value, ensure_ascii=True, separators=(",", ":"), sort_keys=True).encode() + b"\n")

    add({"options": options, "audit": audit_at, "zone": str(zone)})
    albums = {}
    for seq, title in conn.execute("SELECT seq, title FROM plan_album WHERE plan_id=? ORDER BY seq, title", (plan_id,)):
        albums.setdefault(seq, []).append(title)
    cursor = conn.execute(f"SELECT {ROW_COLUMNS} FROM plan_row WHERE plan_id=? ORDER BY seq", (plan_id,))
    while True:
        page = cursor.fetchmany(1000)
        if not page:
            break
        for row in page:
            add([list(row), albums.get(row[0], [])])
    return sha.hexdigest()


def _meta(conn, key, default=None):
    row = conn.execute("SELECT value FROM audit_meta WHERE key=?", (key,)).fetchone()
    return row[0] if row else default


def _check_report(conn):
    """The report the plan is made from must be a whole one over a readable iCloud archive that was not being copied."""
    if _meta(conn, "complete") != "1":
        raise Fail("report_unusable", "There is no finished report")
    if _meta(conn, "icloud.status") != "ok":
        raise Fail("report_unusable", "The iCloud archive was not read completely")
    if _meta(conn, "copying") == "1":
        raise Fail("report_unusable", "The iCloud archive was being copied while the report was made")


def _forget_old(conn):
    """Plans nobody applied are dropped when a new one is made (the owner looks at one preview at a time)."""
    conn.execute("DELETE FROM plan_row WHERE plan_id IN (SELECT id FROM plan WHERE id NOT IN (SELECT plan_id FROM apply))")
    conn.execute("DELETE FROM plan_album WHERE plan_id IN (SELECT id FROM plan WHERE id NOT IN (SELECT plan_id FROM apply))")
    conn.execute("DELETE FROM plan WHERE id NOT IN (SELECT plan_id FROM apply)")
    # what a run that was killed in the middle left: rows whose header was never written
    conn.execute("DELETE FROM plan_row WHERE plan_id NOT IN (SELECT id FROM plan)")
    conn.execute("DELETE FROM plan_album WHERE plan_id NOT IN (SELECT id FROM plan)")


ICLOUD_ROWS = (
    "SELECT a.id, a.asset_key, a.path, a.size, a.name, a.created, a.xmp_status, a.xmp_date, a.xmp_lat, a.xmp_lon, a.xmp_description,"
    " a.favorite, m.embedded_date, m.read_status, m.lat, m.lon, m.description, f.sha256, b.date, b.date_offset, b.source,"
    " b.confidence, b.conflict, b.other_date, mt.rule FROM match mt JOIN file f ON f.sha256=mt.file_sha256"
    " JOIN icloud_asset a ON a.id=mt.asset_id LEFT JOIN icloud_meta m ON m.meta_key=a.meta_key"
    " LEFT JOIN best b ON b.file_sha256=f.sha256"
    " WHERE mt.asset_id IS NOT NULL AND mt.ambiguous=0 AND a.size IS NOT NULL AND f.kind IN " + audit.MEDIA + " AND a.id>?"
    " ORDER BY a.id, f.sha256 LIMIT ?"
)


def _best_of(group):
    """The Google file that speaks for an asset: the surest date first, then the surest match, then the SHA-256."""
    return sorted(group, key=lambda r: (RANK.get(r["confidence"], 3), r["rule"], r["sha"]))[0]


def _icloud_rows(conn, root, options, zone, stop, tick, out):
    allowed = {"high", "medium"} | ({"low"} if options["lowConfidence"] else set())
    after = 0
    seen = 0
    total = conn.execute("SELECT count(DISTINCT asset_id) FROM match WHERE asset_id IS NOT NULL AND ambiguous=0").fetchone()[0]
    while True:
        page = conn.execute(ICLOUD_ROWS, (after, PAGE)).fetchall()
        if not page:
            return
        groups = {}
        for row in page:
            groups.setdefault(row[0], []).append(row)
        # the page ends inside an asset's files: the next page starts after the last asset whole
        last = page[-1][0]
        if len(page) == PAGE and len(groups) > 1:
            groups.pop(last)
            after = max(groups)
        else:
            after = last
        for asset_id, rows in groups.items():
            stop.check()
            seen += 1
            candidates = [
                {
                    "sha": r[17],
                    "date": r[18],
                    "offset": r[19],
                    "source": r[20],
                    "confidence": r[21],
                    "conflict": r[22],
                    "other": r[23],
                    "rule": r[24],
                    "row": r,
                }
                for r in rows
            ]
            chosen = _best_of(candidates)
            _icloud_row(conn, root, options, zone, allowed, chosen, out)
        tick(seen, total)


def _count_override(out, key, change):
    """The entry apply will make for this row goes into the size of the overrides file: a preview that would not fit is refused."""
    entry = {k: change[k] for k in ("date", "offset", "lat", "lon", "description") if k in change}
    previous = out["overrides"].get(key)
    merged = {**(previous or {}), **entry, "apply": "0" * 20}
    if previous != merged:
        out["budget"].take(key, previous, merged)
        out["overrides"][key] = merged


def _icloud_row(conn, root, options, zone, allowed, chosen, out):
    (_id, key, path, size, name, created, xmp_status, xmp_date, xmp_lat, xmp_lon, xmp_description, favorite) = chosen["row"][:12]
    embedded, read_status, m_lat, m_lon, m_description = chosen["row"][12:17]
    counts = out["counts"]
    google = _sidecar_of(conn, chosen["sha"])
    # the XMP can be patched, or made when there is none; one that is not XMP neo reads is left alone
    status, data = _read_xmp(root, path)
    change = {}
    confidence = source = None
    new_date = offset = None
    if options["dates"] and chosen["date"] is not None:
        date, off, source, confidence = chosen["date"], chosen["offset"], chosen["source"], chosen["confidence"]
        # "prefer Google's date for conflicts": where Google's file and Google's own metadata disagree, the owner takes the metadata
        # (it holds the edits made in Google Photos), also over a date the iCloud original has embedded; that is all the option does
        google_wins = options["preferGoogle"] and chosen["conflict"] and chosen["other"] is not None
        if google_wins:
            date, off, source, confidence = chosen["other"], None, "google", "high"
        has_no_date = google_wins or (embedded is None and (read_status or "none") in ("ok", "none"))
        # what Immich shows now: the sidecar, else the date in the file, else the iCloud date
        shown = xmp_date if xmp_date is not None else (embedded if embedded is not None else created)
        if (
            has_no_date
            and source != "icloud"
            and confidence in allowed
            and (shown is None or abs(shown - date) > DIFFERS_SECONDS)
        ):
            new_date, offset = date, (off if isinstance(off, int) else _offset_in(zone, date))
            change.update(date=new_date, offset=offset)
    if options["places"] and google["place"] and m_lat is None and xmp_lat is None:
        change.update(lat=google["place"][0], lon=google["place"][1])
    if options["descriptions"] and google["description"] and m_description is None and xmp_description is None:
        change["description"] = google["description"]
    if change:
        # the very patch that apply will make: a sidecar it would refuse is not planned (nothing of the row, but albums, changes)
        try:
            if status == "unreadable":
                raise ValueError("unreadable")
            xmp.build(data, change)
        except ValueError:
            counts["skipped"]["xmp"] += 1
            change = {}
            new_date = None
    favorite_wanted = options["favourites"] and google["favorite"] and not favorite
    albums = _albums_of(conn, chosen["sha"]) if options["albums"] else []
    if not (change or favorite_wanted or albums):
        return
    if change:
        _count_override(out, key, change)
    row = {
        "kind": "icloud",
        "key": key,
        "path": path,
        "size": size,
        "name": safe.display(name, 200),
        "old_date": xmp_date if xmp_date is not None else created,
        "date": change.get("date"),
        "offset": change.get("offset"),
        "confidence": confidence if new_date is not None else None,
        "source": source if new_date is not None else None,
        "lat": change.get("lat"),
        "lon": change.get("lon"),
        "description": change.get("description"),
        "favorite": 1 if favorite_wanted else 0,
        "archived": 0,
        "xmp_sha": hashlib.sha256(data).hexdigest() if data is not None and change else None,
    }
    if new_date is not None:
        counts["dates"][confidence] += 1
    if "lat" in change:
        counts["places"] += 1
    if "description" in change:
        counts["descriptions"] += 1
    if favorite_wanted:
        counts["favourites"] += 1
    out["add"](row, albums)


GOOGLE_ROWS = (
    "SELECT f.sha256, f.size, f.kind, f.path, o.name, b.date, b.date_offset, b.confidence, b.source FROM file f"
    " LEFT JOIN best b ON b.file_sha256=f.sha256 " + audit.OCCURRENCE + " WHERE f.kind IN " + audit.MEDIA + " AND " + audit.LONELY +
    " AND f.sha256>? ORDER BY f.sha256 LIMIT ?"
)


def _target(date, offset, name, taken, sha):
    """`Immich/<year>/<month>/<safe name>` (unique in the plan, also on a share that folds case)."""
    wall = datetime.datetime(1970, 1, 1) + datetime.timedelta(seconds=date + offset)
    folder = f"Immich/{wall.year:04d}/{wall.month:02d}"
    for attempt in range(3):
        mark = "" if attempt == 0 else sha[:8] if attempt == 1 else sha[:16]
        rel = f"{folder}/{safe.safe_name(name, mark)}"
        key = unicodedata.normalize("NFC", rel).casefold()
        if key not in taken:
            taken.add(key)
            return rel
    raise ValueError("no free name")


def _google_rows(conn, options, zone, stop, tick, out):
    if not options["googleOnly"]:
        return
    allowed = {"high", "medium"} | ({"low"} if options["lowConfidence"] else set())
    taken = set()
    after = ""
    seen = 0
    total = conn.execute("SELECT count(*) FROM report_row WHERE category='only_google'").fetchone()[0]
    counts = out["counts"]
    while True:
        page = conn.execute(GOOGLE_ROWS, (after, PAGE)).fetchall()
        if not page:
            return
        for sha, size, kind, path, name, date, offset, confidence, source in page:
            stop.check()
            after = sha
            seen += 1
            google = _sidecar_of(conn, sha)
            if google["trashed"]:
                counts["skipped"]["trashed"] += 1
                continue
            if date is None:
                counts["skipped"]["undated"] += 1
                continue
            if confidence not in allowed:
                counts["skipped"]["lowDate"] += 1
                continue
            offset = offset if isinstance(offset, int) else _offset_in(zone, date)
            try:
                target = _target(date, offset, name or "file", taken, sha)
                xmp.make(date, offset, *(google["place"] or (None, None)), google["description"])
            except ValueError:
                counts["skipped"]["xmp"] += 1
                continue
            row = {
                "kind": "google",
                "key": sha,
                "path": path,
                "size": size,
                "name": safe.display(name or "", 200),
                "old_date": None,
                "date": date,
                "offset": offset,
                "confidence": confidence,
                "source": source,
                "lat": google["place"][0] if google["place"] else None,
                "lon": google["place"][1] if google["place"] else None,
                "description": google["description"],
                "favorite": 1 if options["favourites"] and google["favorite"] else 0,
                "archived": 1 if google["archived"] else 0,
                "xmp_sha": None,
                "target": target,
            }
            counts["googleOnly"]["items"] += 1
            counts["googleOnly"]["bytes"] += size or 0
            if row["archived"]:
                counts["googleOnly"]["archived"] += 1
            if row["favorite"]:
                counts["favourites"] += 1
            out["add"](row, _albums_of(conn, sha) if options["albums"] else [])
        tick(seen, total)


COLUMNS = (
    "plan_id, seq, kind, key, path, size, name, old_date, date, date_offset, confidence, source, lat, lon, description, favorite,"
    " archived, xmp_sha, target"
)


def _root(root):
    if root is None:
        raise Fail("report_unusable", "The iCloud archive is not reachable")
    return Path(root)


def make(conn, options, zone_name, now, icloud_root, stop, tick, plan_id=None):
    """Makes and stores a plan. Returns `{"planId", "digest", "rows", "counts", "auditAt"}`. `Fail("report_unusable")` when the
    report cannot be leaned on (no finished one, an iCloud archive that was not read whole or was being copied)."""
    options = clean_options(options)
    zone, _fallback = best.zone_of(zone_name)
    audit.register(conn, zone)
    _check_report(conn)
    audit_at = int(_meta(conn, "at", "0") or 0)
    plan_id = plan_id or os.urandom(10).hex()
    counts = {
        "dates": {"high": 0, "medium": 0, "low": 0},
        "places": 0,
        "descriptions": 0,
        "favourites": 0,
        "albums": 0,
        "memberships": 0,
        "googleOnly": {"items": 0, "bytes": 0, "archived": 0},
        "skipped": {"xmp": 0, "trashed": 0, "undated": 0, "lowDate": 0},
    }
    titles = set()
    state = {"seq": 0, "rows": [], "albums": []}
    tables = {"rows": f"INSERT INTO plan_row({COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", "albums": "INSERT INTO plan_album(plan_id, seq, title) VALUES(?,?,?)"}

    def flush():
        conn.executemany(tables["rows"], state["rows"])
        conn.executemany(tables["albums"], state["albums"])
        state["rows"].clear()
        state["albums"].clear()

    def add(row, albums):
        seq = state["seq"]
        state["seq"] += 1
        values = (
            plan_id, seq, row["kind"], row["key"], row["path"], row["size"], row["name"], row["old_date"], row["date"], row["offset"],
            row["confidence"], row["source"], row["lat"], row["lon"], row["description"], row["favorite"], row["archived"], row["xmp_sha"],
            row.get("target"),
        )
        state["rows"].append(values)
        for title in albums:
            state["albums"].append((plan_id, seq, title))
            titles.add(title)
            counts["memberships"] += 1
        if len(state["rows"]) >= 1000:
            flush()

    out = {"counts": counts, "add": add}
    conn.execute("BEGIN")
    try:
        _forget_old(conn)
        top = _root(icloud_root)
        out["overrides"] = _existing_overrides(top)
        out["budget"] = overrides.Budget(out["overrides"])
        _icloud_rows(conn, top, options, zone, stop, tick, out)
        _google_rows(conn, options, zone, stop, tick, out)
        flush()
        counts["albums"] = len(titles)
        digest = digest_of(conn, plan_id, options, audit_at, zone_name)
        conn.execute(
            "INSERT INTO plan(id, created, audit_at, zone, options, digest, rows, counts) VALUES(?,?,?,?,?,?,?,?)",
            (plan_id, now, audit_at, str(zone_name), json.dumps(options, sort_keys=True), digest, state["seq"], json.dumps(counts)),
        )
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    index.commit(conn)
    report.emit("count", name="plan_rows", value=state["seq"])
    return {"planId": plan_id, "digest": digest, "rows": state["seq"], "counts": counts, "auditAt": audit_at}
