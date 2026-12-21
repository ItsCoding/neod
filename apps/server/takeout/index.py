"""The index: `/state/index.sqlite`, written only by the worker (one writer at a time), read by the server read-only after it
compared `sqlite_master` with `schema.json` (spec 7.6). The worker owns the schema: `meta.schema_version`, forward migrations
at the start of every mode, a newer version than this file knows is refused (`index_newer`).
"""

import json
import os
import sqlite3
from pathlib import Path

SCHEMA_VERSION = 5

# One script per version; a migration only adds. Every join key has an index. `file.path_key` is the case-folded path: a share
# may fold case, so two paths that differ by case are one path to it.
MIGRATIONS = {
    1: """
CREATE TABLE meta(
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE part(
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime_ns INTEGER NOT NULL,
    head_sha256 TEXT NOT NULL,
    type TEXT NOT NULL,
    export_id TEXT,
    number INTEGER,
    status TEXT NOT NULL,
    entries INTEGER,
    photos_entries INTEGER,
    photos_bytes INTEGER,
    photos_folder TEXT,
    UNIQUE(name, size, mtime_ns, head_sha256)
);
CREATE TABLE entry(
    part_id INTEGER NOT NULL REFERENCES part(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    crc32 INTEGER,
    size INTEGER NOT NULL,
    status TEXT NOT NULL,
    file_sha256 TEXT,
    PRIMARY KEY(part_id, ordinal, name)
) WITHOUT ROWID;
CREATE TABLE file(
    sha256 TEXT PRIMARY KEY,
    sha1 TEXT NOT NULL,
    size INTEGER NOT NULL,
    path TEXT NOT NULL,
    path_key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    family TEXT,
    width INTEGER,
    height INTEGER,
    duration_ms INTEGER,
    embedded_date INTEGER,
    embedded_offset INTEGER,
    embedded_source TEXT,
    lat REAL,
    lon REAL,
    description TEXT,
    motion INTEGER,
    read_status TEXT
);
CREATE TABLE album(
    id INTEGER PRIMARY KEY,
    folder TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL
);
CREATE TABLE occurrence(
    id INTEGER PRIMARY KEY,
    file_sha256 TEXT NOT NULL REFERENCES file(sha256),
    part_id INTEGER NOT NULL REFERENCES part(id) ON DELETE CASCADE,
    entry_name TEXT NOT NULL,
    folder TEXT NOT NULL,
    name TEXT NOT NULL,
    album_id INTEGER REFERENCES album(id),
    mtime_ns INTEGER
);
CREATE TABLE sidecar(
    id INTEGER PRIMARY KEY REFERENCES occurrence(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    folder TEXT NOT NULL,
    base TEXT NOT NULL,
    title TEXT,
    taken INTEGER,
    created INTEGER,
    lat REAL,
    lon REAL,
    exif_lat REAL,
    exif_lon REAL,
    description TEXT,
    favorited INTEGER,
    archived INTEGER,
    trashed INTEGER,
    people_count INTEGER,
    raw_status TEXT NOT NULL
);
CREATE TABLE pairing(
    sidecar_id INTEGER NOT NULL REFERENCES sidecar(id) ON DELETE CASCADE,
    occurrence_id INTEGER NOT NULL REFERENCES occurrence(id) ON DELETE CASCADE,
    file_sha256 TEXT NOT NULL,
    rule INTEGER NOT NULL,
    ambiguous INTEGER NOT NULL,
    PRIMARY KEY(sidecar_id, occurrence_id)
) WITHOUT ROWID;
CREATE TABLE album_member(
    album_id INTEGER NOT NULL REFERENCES album(id) ON DELETE CASCADE,
    file_sha256 TEXT NOT NULL,
    PRIMARY KEY(album_id, file_sha256)
) WITHOUT ROWID;
CREATE TABLE live_pair(
    image_sha256 TEXT NOT NULL,
    video_sha256 TEXT NOT NULL,
    PRIMARY KEY(image_sha256, video_sha256)
) WITHOUT ROWID;
CREATE INDEX occurrence_file ON occurrence(file_sha256);
CREATE INDEX occurrence_folder ON occurrence(folder);
CREATE INDEX occurrence_part ON occurrence(part_id);
CREATE INDEX occurrence_album ON occurrence(album_id);
CREATE INDEX sidecar_folder ON sidecar(folder, base);
CREATE INDEX pairing_file ON pairing(file_sha256);
CREATE INDEX pairing_occurrence ON pairing(occurrence_id);
CREATE INDEX album_member_file ON album_member(file_sha256);
CREATE INDEX file_kind ON file(kind);
CREATE INDEX part_status ON part(status);
""",
    # M2: the audit. Everything here is derived: the audit rebuilds `icloud_asset`, `icloud_file`, `audit_name`, `match`, `best`,
    # `report_row` and `audit_meta` from the archives each time; only `icloud_meta` is a cache (an original is read once in its life).
    2: """
CREATE TABLE icloud_meta(
    meta_key TEXT PRIMARY KEY,
    width INTEGER,
    height INTEGER,
    duration_ms INTEGER,
    embedded_date INTEGER,
    embedded_offset INTEGER,
    embedded_source TEXT,
    lat REAL,
    lon REAL,
    description TEXT,
    read_status TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE icloud_file(
    path TEXT PRIMARY KEY,
    sha256 TEXT,
    size INTEGER,
    stem TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE icloud_asset(
    id INTEGER PRIMARY KEY,
    asset_key TEXT NOT NULL UNIQUE,
    path TEXT NOT NULL,
    stem TEXT NOT NULL,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    ext TEXT NOT NULL,
    kind TEXT NOT NULL,
    created INTEGER,
    favorite INTEGER,
    sha256 TEXT,
    size INTEGER,
    meta_key TEXT,
    edited_path TEXT,
    xmp_status TEXT NOT NULL,
    xmp_date INTEGER,
    xmp_lat REAL,
    xmp_lon REAL,
    xmp_description TEXT,
    in_cluster INTEGER NOT NULL DEFAULT 0,
    matched INTEGER NOT NULL DEFAULT 0,
    ambiguous INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE audit_name(
    file_sha256 TEXT NOT NULL,
    name_key TEXT NOT NULL,
    ext TEXT NOT NULL,
    PRIMARY KEY(file_sha256, name_key, ext)
) WITHOUT ROWID;
CREATE TABLE match(
    file_sha256 TEXT PRIMARY KEY,
    asset_id INTEGER REFERENCES icloud_asset(id),
    rule INTEGER NOT NULL,
    ambiguous INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE best(
    file_sha256 TEXT PRIMARY KEY,
    date INTEGER,
    date_offset INTEGER,
    source TEXT,
    confidence TEXT,
    conflict INTEGER NOT NULL,
    other_date INTEGER,
    other_source TEXT,
    year INTEGER
) WITHOUT ROWID;
CREATE TABLE report_row(
    id INTEGER PRIMARY KEY,
    category TEXT NOT NULL,
    sort INTEGER NOT NULL,
    name TEXT NOT NULL,
    folder TEXT,
    icloud_date INTEGER,
    best_date INTEGER,
    source TEXT,
    confidence TEXT,
    rule INTEGER,
    kind TEXT,
    year INTEGER,
    extra INTEGER
);
CREATE TABLE companion(
    file_sha256 TEXT PRIMARY KEY,
    primary_sha256 TEXT NOT NULL,
    kind TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE audit_cand(
    file_sha256 TEXT NOT NULL,
    asset_id INTEGER NOT NULL,
    PRIMARY KEY(file_sha256, asset_id)
) WITHOUT ROWID;
CREATE TABLE audit_meta(
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX icloud_asset_sha ON icloud_asset(sha256);
CREATE INDEX icloud_asset_stem ON icloud_asset(stem);
CREATE INDEX icloud_asset_path ON icloud_asset(path);
CREATE INDEX icloud_file_sha ON icloud_file(sha256);
CREATE INDEX icloud_file_stem ON icloud_file(stem);
CREATE INDEX icloud_asset_name ON icloud_asset(name_key, ext, size);
CREATE INDEX icloud_asset_created ON icloud_asset(created);
CREATE INDEX icloud_asset_meta ON icloud_asset(meta_key);
CREATE INDEX audit_name_key ON audit_name(name_key, ext);
CREATE INDEX match_asset ON match(asset_id);
CREATE INDEX companion_primary ON companion(primary_sha256);
CREATE INDEX occurrence_folder_name ON occurrence(folder, name);
CREATE INDEX audit_cand_asset ON audit_cand(asset_id);
CREATE INDEX best_year ON best(year);
CREATE INDEX report_row_page ON report_row(category, sort, id);
""",
    # M3: the repair. `plan` and `plan_row` are a frozen preview (made by `plan.py`, never changed after); `apply` and `apply_row`
    # say what each apply did (written by `apply.py` and `immich.py`). None of it is rebuilt by an audit.
    3: """
CREATE TABLE plan(
    id TEXT PRIMARY KEY,
    created INTEGER NOT NULL,
    audit_at INTEGER NOT NULL,
    zone TEXT NOT NULL,
    options TEXT NOT NULL,
    digest TEXT NOT NULL,
    rows INTEGER NOT NULL,
    counts TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE plan_row(
    plan_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    path TEXT NOT NULL,
    size INTEGER,
    name TEXT,
    old_date INTEGER,
    date INTEGER,
    date_offset INTEGER,
    confidence TEXT,
    source TEXT,
    lat REAL,
    lon REAL,
    description TEXT,
    favorite INTEGER NOT NULL,
    archived INTEGER NOT NULL,
    xmp_sha TEXT,
    target TEXT,
    PRIMARY KEY(plan_id, seq)
) WITHOUT ROWID;
CREATE TABLE plan_album(
    plan_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    title TEXT NOT NULL,
    PRIMARY KEY(plan_id, seq, title)
) WITHOUT ROWID;
CREATE TABLE apply(
    id TEXT PRIMARY KEY,
    plan_id TEXT NOT NULL,
    created INTEGER NOT NULL,
    finished INTEGER,
    first20 INTEGER NOT NULL,
    state TEXT NOT NULL,
    undone INTEGER NOT NULL DEFAULT 0,
    counts TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE apply_row(
    apply_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    state TEXT NOT NULL,
    reason TEXT,
    immich_id TEXT,
    PRIMARY KEY(apply_id, seq)
) WITHOUT ROWID;
CREATE INDEX plan_row_key ON plan_row(plan_id, kind, key);
CREATE INDEX apply_plan ON apply(plan_id, created);
CREATE INDEX apply_row_state ON apply_row(apply_id, state);
""",
    # M4: what an undo log is known to hold (`journal.py`): the length after its last fsynced append. Bytes behind it can be an
    # unfinished write; bytes before it that do not read are damage.
    4: """
CREATE TABLE log_mark(
    id TEXT PRIMARY KEY,
    length INTEGER NOT NULL
) WITHOUT ROWID;
""",
    # M4: exact duplicates. `dupe_group` and `dupe_member` are derived (rebuilt with every audit, `dupes.py`); `dupe_meta` holds when they
    # were built and what Immich said last (`stacks.py`); `stack_run` is a stacking run (its undo log is a journal like a repair's).
    5: """
CREATE TABLE dupe_group(
    id INTEGER PRIMARY KEY,
    scope TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size INTEGER,
    members INTEGER NOT NULL
);
CREATE TABLE dupe_member(
    group_id INTEGER NOT NULL REFERENCES dupe_group(id) ON DELETE CASCADE,
    ord INTEGER NOT NULL,
    side TEXT NOT NULL,
    name TEXT NOT NULL,
    folder TEXT,
    asset_key TEXT,
    path TEXT,
    rank INTEGER,
    created INTEGER,
    PRIMARY KEY(group_id, ord)
) WITHOUT ROWID;
CREATE TABLE dupe_meta(
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE stack_run(
    id TEXT PRIMARY KEY,
    created INTEGER NOT NULL,
    finished INTEGER,
    state TEXT NOT NULL,
    undone INTEGER NOT NULL DEFAULT 0,
    counts TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX dupe_group_scope ON dupe_group(scope, id);
"""
}


class IndexNewer(Exception):
    """The index was made by a newer neo."""


def _version(conn):
    return conn.execute("PRAGMA user_version").fetchone()[0]


def open(path, create=True, share=False):  # noqa: A001 - the module's one entry point
    """The index at `path`, migrated to `SCHEMA_VERSION`. WAL, foreign keys on. Raises `IndexNewer` for a newer index.

    `share`: the worker is the login user and neo (and a later run as neo) must go on with the file, through the group `neo-stacks`: the
    file is made group-writable before SQLite makes it (SQLite gives its `-wal` and `-shm` the mode of the database file, and makes the
    database itself 0644 whatever the umask). A file neo made is not the login user's to change: that is left as it is."""
    path = Path(path)
    if share:
        try:
            fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o660)
            try:
                os.fchmod(fd, 0o660)
            finally:
                os.close(fd)
        except OSError:
            pass
    conn = sqlite3.connect(path, isolation_level=None, timeout=30)
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA foreign_keys=ON")
        # a file made by hand with triggers or views is not run: only the worker's own SQL touches it
        conn.execute("PRAGMA trusted_schema=OFF")
        version = _version(conn)
        if version > SCHEMA_VERSION:
            raise IndexNewer(f"index version {version}")
        for number in range(version + 1, SCHEMA_VERSION + 1):
            conn.execute("BEGIN IMMEDIATE")
            try:
                for statement in _statements(MIGRATIONS[number]):
                    conn.execute(statement)
                conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', ?)", (str(number),))
                conn.execute(f"PRAGMA user_version={number}")
                conn.execute("COMMIT")
            except BaseException:
                conn.execute("ROLLBACK")
                raise
    except BaseException:
        conn.close()
        raise
    return conn


def _statements(script):
    # the migrations are the worker's own text: split at the end of a statement
    return [s.strip() for s in script.split(";\n") if s.strip()]


def objects(conn):
    """`[[type, name], ...]` of every table and index of the database, sorted: what the server compares with."""
    rows = conn.execute("SELECT type, name FROM sqlite_master ORDER BY type, name").fetchall()
    return [[t, n] for t, n in rows]


def expected_objects(version=None):
    """The exact tables and indexes `version` (default `SCHEMA_VERSION`) has (a fresh database in memory)."""
    conn = sqlite3.connect(":memory:", isolation_level=None)
    try:
        for number in range(1, (version or SCHEMA_VERSION) + 1):
            for statement in _statements(MIGRATIONS[number]):
                conn.execute(statement)
        return objects(conn)
    finally:
        conn.close()


EXPECTED_OBJECTS = expected_objects()


def schema_json():
    """The text of `schema.json`, which the server reads."""
    # `older`: what each earlier version holds, so that the server can read what an index of the release before has (its parts)
    # until the next run of the worker migrates it
    older = {str(v): expected_objects(v) for v in range(1, SCHEMA_VERSION)}
    return json.dumps({"version": SCHEMA_VERSION, "objects": EXPECTED_OBJECTS, "older": older}, indent=1) + "\n"


def commit(conn):
    """Ends the transaction a step began. A statement that was interrupted (a Stop) has rolled it back already: nothing to end."""
    if conn.in_transaction:
        conn.execute("COMMIT")


def get(conn, key, default=None):
    row = conn.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    return row[0] if row else default


def put(conn, key, value):
    conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)", (key, str(value)))
