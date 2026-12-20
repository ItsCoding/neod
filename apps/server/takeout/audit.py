"""The audit's cross-check of a Takeout with the iCloud archive (spec 8.2): which Google file is which iCloud asset, which iCloud
assets were all imported in one minute, and the counts the report page shows.

Everything is SQL over the index: a pass writes its candidates into `audit_cand`, and the rows that decide are counted there, so
memory is the same for ten files as for a million (`fetchmany`, never `fetchall`, on anything that grows with the library).

Matching, each Google file to at most one iCloud asset, in order (never by date alone):

1. SHA-256 equal (an original, the edit, the second original or the video of an asset: the files of one asset share its stem);
2. normalized name and equal size;
3. videos: normalized name and a duration within one second;
4. photos: normalized name, equal pixel size and an equal embedded date.

Google's companions are left out of rules 2 to 4: an edited copy (`IMG_1-edited.jpg` next to `IMG_1.jpg`, in Google's own and
localized suffixes) and the video of a Live Photo that sits next to its still. They share the name of their original, so they
would make it ambiguous or, when the original matched, be reported as only in Google and offered again. A companion belongs to its
original: of a matched original it is "an edited copy of a match" (its own list), of any other it is counted under it.

A rule that finds more than one candidate for a file, or a candidate that more than one file wants (rules 2 to 4), makes those
files and that asset ambiguous: they match nothing, in this pass or a later one.
"""

import sqlite3

import best
import dupes
import icloud
import index
import names
import pairing
import report
import safe
from errors import Stopped

BATCH = 1000
# iCloud assets without an embedded date whose Apple date falls in one minute: this many or more are an import, not a camera
CLUSTER_MINUTE = 20
# the report counts an iCloud date as different from the best date when they are further apart than this
DIFFERS_SECONDS = 2 * 3600
DURATION_SLACK_MS = 1000
LIVE_MAX_MS = 4000
LIVE_DATE_SECONDS = 10
MEDIA = "('photo','video')"
COMPARABLE = (
    "(v.embedded_date IS NOT NULL AND i.embedded_date IS NOT NULL AND v.embedded_offset IS NOT NULL AND i.embedded_offset IS NOT NULL)"
)
# an asset whose original is read and has no embedded date (an unreadable one is not known to lack one)
NO_DATE = "a.size IS NOT NULL AND m.embedded_date IS NULL AND COALESCE(m.read_status,'none') IN ('ok','none')"


def put(conn, key, value):
    conn.execute("INSERT OR REPLACE INTO audit_meta(key, value) VALUES(?,?)", (key, str(value)))


def one(conn, sql, *args):
    return conn.execute(sql, args).fetchone()[0]


def _stop(stop):
    if stop is not None:
        stop.check()


def build_names(conn, stop=None):
    """`audit_name`: every name a Google file goes by (each place it was in, and the title of its JSON), normalized."""
    conn.execute("BEGIN")
    try:
        cursor = conn.execute(
            "SELECT o.file_sha256, o.name FROM occurrence o JOIN file f ON f.sha256=o.file_sha256 WHERE f.kind IN " + MEDIA + " UNION ALL "
            "SELECT p.file_sha256, s.title FROM pairing p JOIN sidecar s ON s.id=p.sidecar_id JOIN file f ON f.sha256=p.file_sha256"
            " WHERE p.ambiguous=0 AND s.title IS NOT NULL AND f.kind IN " + MEDIA
        )
        while True:
            rows = cursor.fetchmany(BATCH)
            if not rows:
                break
            _stop(stop)
            keyed = []
            for sha, name in rows:
                key, ext = names.key(name)
                if key:
                    keyed.append((sha, key, ext))
            conn.executemany("INSERT OR IGNORE INTO audit_name(file_sha256, name_key, ext) VALUES(?,?,?)", keyed)
    finally:
        index.commit(conn)


def companions(conn, stop=None):
    """`companion`: each edited copy and each Live video, with the original it belongs to (same folder, the name without its edited
    suffix; a Live video next to its still). One original per companion; a companion of a companion goes to the first one's
    original."""
    conn.execute("BEGIN")
    try:
        conn.execute("DELETE FROM companion")
        conn.execute(
            "INSERT OR IGNORE INTO companion(file_sha256, primary_sha256, kind)"
            " SELECT e.file_sha256, p.file_sha256, 'edited' FROM occurrence e"
            " JOIN file ef ON ef.sha256=e.file_sha256 AND ef.kind IN " + MEDIA
            # the original is the file of the same folder with the same name without the edited suffix, in any extension (an edited
            # HEIC is a JPEG); the prefix range keeps it an index lookup, and one with the edit's own extension comes first
            + " JOIN occurrence p ON p.folder=e.folder AND p.name>=edited_base(e.name)||'.' AND p.name<edited_base(e.name)||'/'"
            " AND stem_of(p.name)=edited_base(e.name) AND p.file_sha256<>e.file_sha256"
            " JOIN file pf ON pf.sha256=p.file_sha256 AND pf.kind IN " + MEDIA
            + " WHERE edited_base(e.name) IS NOT NULL ORDER BY e.id, (ext_of(p.name)=ext_of(e.name)) DESC, p.id"
        )
        _stop(stop)
        conn.execute(
            "INSERT OR IGNORE INTO companion(file_sha256, primary_sha256, kind)"
            " SELECT l.video_sha256, l.image_sha256,"
            # a clip and a still that both say when they were made, as instants, must say it within a few seconds; where one of them
            # does not (or only as a wall clock) nothing can be checked, and the clip is a companion that the list says is unchecked
            " CASE WHEN " + COMPARABLE + " THEN 'live' ELSE 'live_unverified' END FROM live_pair l"
            # only a short video: Apple's Live Photo clips last about 3 s, and a photo and a video that merely share a stem (two phones,
            # a new phone, the counter rolling over) are two things. M1 pairs by stem alone; a video of unknown length stays a file
            " JOIN file v ON v.sha256=l.video_sha256 AND v.kind='video' AND v.duration_ms IS NOT NULL AND v.duration_ms<=" + str(LIVE_MAX_MS)
            + " JOIN file i ON i.sha256=l.image_sha256 AND i.kind='photo'"
            " WHERE l.video_sha256<>l.image_sha256 AND (NOT " + COMPARABLE
            + " OR max(v.embedded_date-i.embedded_date, i.embedded_date-v.embedded_date)<=" + str(LIVE_DATE_SECONDS) + ")"
            " ORDER BY l.image_sha256, l.video_sha256"
        )
        # a Live video of an edited still belongs to the still's original; anything deeper than that is not a companion
        conn.execute(
            "UPDATE companion SET primary_sha256=(SELECT c2.primary_sha256 FROM companion c2 WHERE c2.file_sha256=companion.primary_sha256)"
            " WHERE primary_sha256 IN (SELECT file_sha256 FROM companion)"
        )
        conn.execute("DELETE FROM companion WHERE primary_sha256 IN (SELECT file_sha256 FROM companion)")
    finally:
        index.commit(conn)


def _mark_matched(conn):
    conn.execute("UPDATE icloud_asset SET matched=1 WHERE matched=0 AND id IN (SELECT asset_id FROM match WHERE asset_id IS NOT NULL)")


def _one_to_one(conn, rule, assets_once):
    """Decides the candidates of `audit_cand`: a file with one candidate matches it (and, unless `assets_once` is off, only when
    nobody else wants that asset); everything else that has a candidate is ambiguous."""
    wanted = " AND (SELECT count(*) FROM audit_cand y WHERE y.asset_id=c.asset_id)=1" if assets_once else ""
    conn.execute(
        "INSERT INTO match(file_sha256, asset_id, rule, ambiguous) SELECT c.file_sha256, c.asset_id, ?, 0 FROM audit_cand c"
        " WHERE (SELECT count(*) FROM audit_cand x WHERE x.file_sha256=c.file_sha256)=1" + wanted,
        (rule,),
    )
    conn.execute(
        "UPDATE icloud_asset SET ambiguous=1 WHERE id IN (SELECT c.asset_id FROM audit_cand c"
        " WHERE NOT EXISTS (SELECT 1 FROM match m WHERE m.file_sha256=c.file_sha256))"
    )
    conn.execute(
        "INSERT OR IGNORE INTO match(file_sha256, asset_id, rule, ambiguous) SELECT DISTINCT c.file_sha256, NULL, ?, 1 FROM audit_cand c"
        " WHERE NOT EXISTS (SELECT 1 FROM match m WHERE m.file_sha256=c.file_sha256)",
        (rule,),
    )
    _mark_matched(conn)


NAMED = (
    " FROM file f JOIN audit_name n ON n.file_sha256=f.sha256 JOIN icloud_asset a ON a.name_key=n.name_key AND a.ext=n.ext"
    " LEFT JOIN icloud_meta m ON m.meta_key=a.meta_key"
    " WHERE f.kind IN " + MEDIA + " AND a.size IS NOT NULL AND a.matched=0 AND a.ambiguous=0"
    " AND NOT EXISTS (SELECT 1 FROM match x WHERE x.file_sha256=f.sha256)"
    " AND NOT EXISTS (SELECT 1 FROM companion k WHERE k.file_sha256=f.sha256)"
)
CANDIDATES = {
    2: "SELECT DISTINCT f.sha256, a.id" + NAMED + " AND a.size=f.size",
    3: "SELECT DISTINCT f.sha256, a.id" + NAMED + " AND f.kind='video' AND a.kind='video' AND f.duration_ms IS NOT NULL"
    " AND m.duration_ms IS NOT NULL AND m.duration_ms BETWEEN f.duration_ms-" + str(DURATION_SLACK_MS) + " AND f.duration_ms+" + str(DURATION_SLACK_MS),
    4: "SELECT DISTINCT f.sha256, a.id" + NAMED + " AND f.kind='photo' AND a.kind='photo' AND f.width IS NOT NULL AND f.height IS NOT NULL"
    " AND f.width=m.width AND f.height=m.height AND f.embedded_date IS NOT NULL AND f.embedded_date=m.embedded_date",
}


def match(conn, stop=None):
    """Rules 1 to 4 in order into `match` (a row per decided file; `asset_id` NULL and `ambiguous` 1 when undecided)."""
    conn.execute("BEGIN")
    try:
        conn.execute("DELETE FROM match")
        conn.execute("DELETE FROM audit_cand")
        conn.execute("UPDATE icloud_asset SET matched=0, ambiguous=0")
        conn.execute(
            "INSERT OR IGNORE INTO audit_cand(file_sha256, asset_id) SELECT f.sha256, a.id FROM file f"
            " JOIN icloud_file i ON i.sha256=f.sha256 JOIN icloud_asset a ON a.stem=i.stem"
            " WHERE f.kind IN " + MEDIA + " AND a.size IS NOT NULL"
        )
        _one_to_one(conn, 1, assets_once=False)
        for rule in (2, 3, 4):
            _stop(stop)
            conn.execute("DELETE FROM audit_cand")
            conn.execute("INSERT OR IGNORE INTO audit_cand(file_sha256, asset_id) " + CANDIDATES[rule])
            _one_to_one(conn, rule, assets_once=True)
        conn.execute("DELETE FROM audit_cand")
        # an original that nothing matched by itself follows a companion that did (a Live video with the bytes of iCloud's, an edit
        # with the bytes of iCloud's edit), when its companions all say the same asset
        conn.execute(
            "INSERT INTO match(file_sha256, asset_id, rule, ambiguous)"
            " SELECT c.primary_sha256, min(m.asset_id), 5, 0 FROM companion c JOIN match m ON m.file_sha256=c.file_sha256 AND m.asset_id IS NOT NULL"
            " WHERE NOT EXISTS (SELECT 1 FROM match x WHERE x.file_sha256=c.primary_sha256)"
            " GROUP BY c.primary_sha256 HAVING count(DISTINCT m.asset_id)=1"
        )
        _mark_matched(conn)
    finally:
        index.commit(conn)


def clusters(conn):
    """Minutes in which at least `CLUSTER_MINUTE` iCloud assets without an embedded date have their Apple date: one row each in
    `report_row` (`sort` is the minute, `extra` the count), and `in_cluster` set on those assets."""
    conn.execute("BEGIN")
    try:
        conn.execute("UPDATE icloud_asset SET in_cluster=0")
        conn.execute("DELETE FROM report_row WHERE category='icloud_cluster'")
        conn.execute(
            "INSERT INTO report_row(category, sort, name, icloud_date, extra)"
            " SELECT 'icloud_cluster', a.created/60*60, '', a.created/60*60, count(*)"
            " FROM icloud_asset a LEFT JOIN icloud_meta m ON m.meta_key=a.meta_key"
            " WHERE a.created IS NOT NULL AND " + NO_DATE + " GROUP BY a.created/60 HAVING count(*)>=?",
            (CLUSTER_MINUTE,),
        )
        conn.execute(
            "UPDATE icloud_asset SET in_cluster=1 WHERE id IN (SELECT a.id FROM icloud_asset a LEFT JOIN icloud_meta m ON m.meta_key=a.meta_key"
            " WHERE a.created IS NOT NULL AND " + NO_DATE + " AND a.created/60*60 IN (SELECT sort FROM report_row WHERE category='icloud_cluster'))"
        )
    finally:
        index.commit(conn)


# a Google file that no iCloud asset claims and that is not the companion of another file
LONELY = "NOT EXISTS (SELECT 1 FROM match m WHERE m.file_sha256=f.sha256) AND NOT EXISTS (SELECT 1 FROM companion k WHERE k.file_sha256=f.sha256)"
# a companion that has no match of its own while its original has one
OF_A_MATCH = (
    "NOT EXISTS (SELECT 1 FROM match x WHERE x.file_sha256=c.file_sha256)"
    " AND EXISTS (SELECT 1 FROM match y WHERE y.file_sha256=c.primary_sha256 AND y.asset_id IS NOT NULL)"
)


def cross_counts(conn, found=None):
    """The iCloud half of the report's counts, into `audit_meta` (keys `icloud.*`, `match.*`, `only.*`)."""
    conn.execute("BEGIN")
    try:
        put(conn, "icloud.assets", one(conn, "SELECT count(*) FROM icloud_asset"))
        put(conn, "icloud.no_file", one(conn, "SELECT count(*) FROM icloud_asset WHERE size IS NULL"))
        put(
            conn,
            "icloud.no_date",
            one(conn, "SELECT count(*) FROM icloud_asset a LEFT JOIN icloud_meta m ON m.meta_key=a.meta_key WHERE " + NO_DATE),
        )
        put(conn, "icloud.clusters", one(conn, "SELECT count(*) FROM report_row WHERE category='icloud_cluster'"))
        put(conn, "icloud.in_clusters", one(conn, "SELECT count(*) FROM icloud_asset WHERE in_cluster=1"))
        put(conn, "icloud.cluster_threshold", CLUSTER_MINUTE)
        put(conn, "match.both", one(conn, "SELECT count(*) FROM match WHERE asset_id IS NOT NULL"))
        for rule in (1, 2, 3, 4, 5):
            put(conn, f"match.rule{rule}", one(conn, "SELECT count(*) FROM match WHERE asset_id IS NOT NULL AND rule=?", rule))
        put(conn, "match.ambiguous", one(conn, "SELECT count(*) FROM match WHERE ambiguous=1"))
        put(
            conn,
            "only.google",
            one(conn, "SELECT count(*) FROM file f WHERE f.kind IN " + MEDIA + " AND " + LONELY),
        )
        put(conn, "match.variants", one(conn, "SELECT count(*) FROM companion c WHERE " + OF_A_MATCH))
        put(
            conn,
            "only.variants",
            one(
                conn,
                "SELECT count(*) FROM companion c WHERE NOT EXISTS (SELECT 1 FROM match x WHERE x.file_sha256=c.file_sha256)"
                " AND NOT EXISTS (SELECT 1 FROM match y WHERE y.file_sha256=c.primary_sha256 AND y.asset_id IS NOT NULL)",
            ),
        )
        put(conn, "only.icloud", one(conn, "SELECT count(*) FROM icloud_asset WHERE size IS NOT NULL AND matched=0 AND ambiguous=0"))
    finally:
        index.commit(conn)


# ---- the report: what the page lists and counts ----

OCCURRENCE = "JOIN occurrence o ON o.id=(SELECT min(id) FROM occurrence WHERE file_sha256=f.sha256)"
COLUMNS = "report_row(category, sort, name, folder, icloud_date, best_date, source, confidence, rule, kind, year, extra)"
GOOGLE = "coalesce(b.date,0), display(o.name), display(o.folder)"
BEST = "b.date, b.source, b.confidence"
FROM_FILE = "FROM file f LEFT JOIN best b ON b.file_sha256=f.sha256 " + OCCURRENCE

# per category: an `INSERT ... SELECT`; the first four need the iCloud archive
CROSS = {
    "both": (
        "SELECT 'both', " + GOOGLE + ", a.created, " + BEST + ", m.rule, f.kind, b.year, NULL"
        " FROM match m JOIN file f ON f.sha256=m.file_sha256 JOIN icloud_asset a ON a.id=m.asset_id"
        " LEFT JOIN best b ON b.file_sha256=f.sha256 " + OCCURRENCE + " WHERE m.asset_id IS NOT NULL"
    ),
    "only_google": (
        "SELECT 'only_google', " + GOOGLE + ", NULL, " + BEST + ", NULL, f.kind, b.year,"
        " (SELECT count(*) FROM companion k WHERE k.primary_sha256=f.sha256) " + FROM_FILE +
        " WHERE f.kind IN " + MEDIA + " AND " + LONELY
    ),
    "variant": (
        "SELECT 'variant', " + GOOGLE + ", a.created, " + BEST + ", NULL, f.kind, b.year, CASE c.kind WHEN 'edited' THEN 1 WHEN 'live' THEN 2 ELSE 3 END"
        " FROM companion c JOIN file f ON f.sha256=c.file_sha256 JOIN match m ON m.file_sha256=c.primary_sha256 AND m.asset_id IS NOT NULL"
        " JOIN icloud_asset a ON a.id=m.asset_id LEFT JOIN best b ON b.file_sha256=f.sha256 " + OCCURRENCE + " WHERE " + OF_A_MATCH
    ),
    "ambiguous": (
        "SELECT 'ambiguous', " + GOOGLE + ", NULL, " + BEST + ", m.rule, f.kind, b.year, NULL"
        " FROM match m JOIN file f ON f.sha256=m.file_sha256 LEFT JOIN best b ON b.file_sha256=f.sha256 " + OCCURRENCE + " WHERE m.ambiguous=1"
    ),
    "only_icloud": (
        "SELECT 'only_icloud', coalesce(a.created,0), display(a.name), folder_of(a.path), a.created, NULL, NULL, NULL, NULL, a.kind,"
        " zone_year(a.created), NULL FROM icloud_asset a WHERE a.size IS NOT NULL AND a.matched=0 AND a.ambiguous=0"
    ),
    "date_differs": (
        "SELECT 'date_differs', coalesce(b.date,0), display(o.name), display(o.folder), a.created, " + BEST + ", m.rule, f.kind, b.year,"
        " max(a.created-b.date, b.date-a.created) FROM match m JOIN file f ON f.sha256=m.file_sha256 JOIN icloud_asset a ON a.id=m.asset_id"
        " JOIN best b ON b.file_sha256=f.sha256 " + OCCURRENCE + " WHERE m.asset_id IS NOT NULL AND a.created IS NOT NULL"
        " AND b.date IS NOT NULL AND (a.created-b.date>" + str(DIFFERS_SECONDS) + " OR b.date-a.created>" + str(DIFFERS_SECONDS) + ")"
    ),
}
ALONE = {
    "google_no_date": (
        "SELECT 'google_no_date', " + GOOGLE + ", NULL, " + BEST + ", NULL, f.kind, b.year, NULL " + FROM_FILE +
        " WHERE f.kind IN " + MEDIA + " AND f.embedded_date IS NULL"
    ),
    "conflict": (
        "SELECT 'conflict', " + GOOGLE + ", NULL, " + BEST + ", NULL, f.kind, b.year, max(b.other_date-b.date, b.date-b.other_date) " + FROM_FILE +
        " WHERE b.conflict=1"
    ),
    "json_unmatched": (
        "SELECT 'json_unmatched', 0, display(coalesce(s.title, s.base)), display(s.folder), NULL, NULL, NULL, NULL, NULL, 'json', NULL, NULL"
        " FROM sidecar s WHERE s.raw_status<>'album' AND NOT EXISTS (SELECT 1 FROM pairing p WHERE p.sidecar_id=s.id)"
    ),
}
CATEGORIES = ("both", "only_google", "variant", "only_icloud", "ambiguous", "date_differs", "icloud_cluster", "google_no_date", "conflict", "json_unmatched")


def _edited_base(name):
    """`IMG_1` for `IMG_1-edited.jpg` (what Google calls an edit, in its localized suffixes), else None."""
    if not isinstance(name, str):
        return None
    original = pairing.edited_original(name)
    if original is None:
        return None
    return original.rpartition(".")[0] or original


def register(conn, zone):
    """The SQL functions the report rows are built with: what is shown goes through `safe.display` (control and bidi characters
    removed, 200 characters) on its way into `report_row`, so the page never holds a raw name."""
    conn.create_function("edited_base", 1, _edited_base, deterministic=True)
    conn.create_function("stem_of", 1, lambda name: (name.rpartition(".")[0] or name) if isinstance(name, str) else None, deterministic=True)
    conn.create_function("ext_of", 1, lambda name: name.rpartition(".")[2].lower() if isinstance(name, str) and "." in name else "", deterministic=True)
    conn.create_function("display", 1, lambda text: None if text is None else safe.display(text, 200), deterministic=True)
    conn.create_function(
        "folder_of", 1, lambda path: safe.display(path.rpartition("/")[0], 200) if isinstance(path, str) else None, deterministic=True
    )
    conn.create_function("zone_year", 1, lambda at: best.year_of(at, None, zone) if isinstance(at, int) else None, deterministic=True)


def rows(conn, with_icloud, stop=None):
    """`report_row` for every category (`icloud_cluster` was made by `clusters`)."""
    conn.execute("BEGIN")
    try:
        for category in [c for c in CATEGORIES if c != "icloud_cluster"]:
            conn.execute("DELETE FROM report_row WHERE category=?", (category,))
        chosen = {**(CROSS if with_icloud else {}), **ALONE}
        for category, select in chosen.items():
            _stop(stop)
            conn.execute("INSERT INTO " + COLUMNS + " " + select)
    finally:
        index.commit(conn)


def takeout_counts(conn, counts):
    """The Takeout's own counts (`counts` from the worker's `collect_counts`, and what only the audit knows) into `audit_meta`."""
    conn.execute("BEGIN")
    try:
        for key, value in counts.items():
            if isinstance(value, dict):
                for inner, number in value.items():
                    put(conn, f"takeout.{key}.{inner}", number)
            else:
                put(conn, f"takeout.{key}", value)
        paired = "FROM sidecar s JOIN pairing p ON p.sidecar_id=s.id AND p.ambiguous=0 JOIN file f ON f.sha256=p.file_sha256 WHERE f.kind IN " + MEDIA
        for key, test in (
            ("favorited", "s.favorited=1"),
            ("archived", "s.archived=1"),
            ("trashed", "s.trashed=1"),
            ("place", "(s.lat IS NOT NULL OR s.exif_lat IS NOT NULL)"),
            ("description", "(s.description IS NOT NULL AND s.description<>'')"),
        ):
            put(conn, f"takeout.{key}", one(conn, "SELECT count(DISTINCT f.sha256) " + paired + " AND " + test))
        put(
            conn,
            "takeout.noJson",
            one(conn, "SELECT count(*) FROM file f WHERE f.kind IN " + MEDIA + " AND NOT EXISTS (SELECT 1 FROM pairing p WHERE p.file_sha256=f.sha256)"),
        )
        for year, number in conn.execute("SELECT year, count(*) FROM best WHERE year IS NOT NULL GROUP BY year").fetchall():
            put(conn, f"year.{year}", number)
        put(conn, "takeout.undated", one(conn, "SELECT count(*) FROM best WHERE date IS NULL"))
        # files the dates could not be read from because the read was too slow (not remembered: the next run tries again)
        put(conn, "takeout.unread", one(conn, "SELECT count(*) FROM file WHERE read_status IS NULL AND kind<>'json'"))
        put(conn, "takeout.conflicts", one(conn, "SELECT count(*) FROM best WHERE conflict=1"))
    finally:
        index.commit(conn)


def list_counts(conn):
    """How many rows each list has (and `date_differs` by confidence): what the tiles show."""
    conn.execute("BEGIN")
    try:
        found = dict(conn.execute("SELECT category, count(*) FROM report_row GROUP BY category").fetchall())
        for category in CATEGORIES:
            put(conn, f"list.{category}", found.get(category, 0))
        for year, number in conn.execute("SELECT year, count(*) FROM report_row WHERE category='only_icloud' AND year IS NOT NULL GROUP BY year").fetchall():
            put(conn, f"iyear.{year}", number)
        for confidence, number in conn.execute("SELECT confidence, count(*) FROM report_row WHERE category='date_differs' GROUP BY confidence").fetchall():
            put(conn, f"differs.{confidence}", number)
    finally:
        index.commit(conn)


def build(conn, *, zone, now, icloud_root, digest, copying, counts, stop=None, tick=None, stage=None):
    """The whole audit. `now` is in seconds; `icloud_root` None: no archive was given (the Takeout is audited alone). Returns what
    the page says of it: `{"icloud": status, "copying": bool, "zoneFallback": bool}`. A Stop ends it even inside one long
    statement: SQLite asks the handler every 100,000 steps, and the handler runs Python, where the signal handler can run too."""
    if stop is not None:
        conn.set_progress_handler(lambda: 1 if stop.set else 0, 100_000)
    try:
        return _build(conn, zone, now, icloud_root, digest, copying, counts, stop, tick, stage or (lambda name: None))
    except sqlite3.OperationalError as error:
        if stop is not None and stop.set:
            raise Stopped() from error
        raise
    finally:
        conn.set_progress_handler(None, 0)


def _build(conn, zone, now, icloud_root, digest, copying, counts, stop, tick, stage):
    # the server learns that the old report is going before it goes (a run that ends without a new one then says so)
    stage("icloud" if icloud_root is not None else "audit")
    icloud.clear(conn)
    zone_info, fallback = best.zone_of(zone)
    register(conn, zone_info)
    status = "none"
    read = {}
    if icloud_root is not None:
        read = icloud.read_archive(conn, icloud_root, digest, stop, tick, zone_info)
        status = read["status"]
        if status == "empty":
            report.warning("icloud_no_assets")
    if icloud_root is not None:
        stage("audit")
    # an archive that could not be read, or holds nothing, gives no cross lists: "only in Google" would be everything
    with_icloud = status in ("ok", "incomplete")
    if with_icloud:
        build_names(conn, stop)
        companions(conn, stop)
        match(conn, stop)
        clusters(conn)
    best.run(conn, zone, now, stop)
    rows(conn, with_icloud, stop)
    # part of the audit (a set of statements over the index): no stage of its own
    dupes.build(conn, now)
    conn.execute("BEGIN")
    put(conn, "icloud.status", status)
    for key in ("assets", "files", "assets_damaged", "files_damaged", "no_file", "xmp_unreadable", "skipped_chars", "library_chars", "uncertain", "orphans"):
        if key in read:
            put(conn, "icloud." + key, read[key])
    if "reasons" in read:
        put(conn, "icloud.reasons", ",".join(read["reasons"]))
    index.commit(conn)
    if with_icloud:
        cross_counts(conn)
    takeout_counts(conn, counts)
    list_counts(conn)
    conn.execute("BEGIN")
    for key, value in (("at", now * 1000), ("zone", zone), ("zone_fallback", int(fallback)), ("copying", int(bool(copying))), ("complete", 1)):
        put(conn, key, value)
    index.commit(conn)
    return {"icloud": status, "copying": bool(copying), "zoneFallback": fallback}
