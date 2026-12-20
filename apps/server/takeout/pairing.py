"""Pairing the JSON sidecars with the files (spec 6.4), and what follows from the folders: albums, Live pairs, edited copies.

Runs after every part is in (a file and its JSON can be in different parts): linear passes over index rows, per folder, then
across folders. Names are compared as code points and UTF-16 units by fixed rules (prefix, length, suffix); no regular expression
is ever built from a name. A JSON that matches several files, or a file that several JSONs match, is *ambiguous*: it is recorded
(`pairing.ambiguous`) and used for nothing.
"""

import time

import safe

# Google cuts a long name at this many UTF-16 units; the JSON name is cut further
CUT_UNITS = 46
MIN_COMMON_UNITS = 30
SUPPLEMENTAL = "supplemental-metadata"
BATCH = 5000


def _text(value, limit):
    """Text from an untrusted JSON: control and bidi characters removed (names are compared with this too), capped."""
    if not isinstance(value, str):
        return None
    cleaned = "".join(c for c in value if not (ord(c) < 32 or 127 <= ord(c) <= 159) and c not in safe.BIDI)
    return cleaned[:limit]


def _flag(value):
    return 1 if value is True else 0 if value is False else None


def _stamp(block):
    return safe.valid_time(block.get("timestamp")) if isinstance(block, dict) else None


def _geo(block):
    if not isinstance(block, dict):
        return None
    return safe.valid_place(block.get("latitude"), block.get("longitude"))


def parse_sidecar(blob, name=""):
    """The fields of a Google JSON that neo uses, each checked on its own (a bad field is dropped, not the document)."""
    out = {
        "title": None,
        "taken": None,
        "created": None,
        "lat": None,
        "lon": None,
        "exif_lat": None,
        "exif_lon": None,
        "description": None,
        "favorited": None,
        "archived": None,
        "trashed": None,
        "people_count": None,
        "raw_status": "ok",
    }
    data = safe.load_json(blob) if blob is not None else None
    if not isinstance(data, dict):
        out["raw_status"] = "invalid"
        return out
    if name.lower() in safe.METADATA_NAMES:
        out["raw_status"] = "album"
    out["title"] = _text(data.get("title"), 1024)
    out["taken"] = _stamp(data.get("photoTakenTime"))
    out["created"] = _stamp(data.get("creationTime"))
    place = _geo(data.get("geoData"))
    if place:
        out["lat"], out["lon"] = place
    place = _geo(data.get("geoDataExif"))
    if place:
        out["exif_lat"], out["exif_lon"] = place
    description = data.get("description")
    if isinstance(description, str):
        out["description"] = safe.display(description, 2000) or None
    out["favorited"] = _flag(data.get("favorited"))
    out["archived"] = _flag(data.get("archived"))
    out["trashed"] = _flag(data.get("trashed"))
    people = data.get("people")
    out["people_count"] = len(people) if isinstance(people, list) else None
    return out


def _split_number(base):
    """`("IMG.jpg", 1)` for `IMG.jpg(1)`: a duplicate's number at the end of the name, else `(base, None)`."""
    if base.endswith(")"):
        open_at = base.rfind("(")
        inner = base[open_at + 1 : -1]
        if open_at > 0 and inner.isascii() and inner.isdigit() and len(inner) <= 6:
            return base[:open_at], int(inner)
    return base, None


def _supplemental(base):
    """`IMG.jpg` for `IMG.jpg.supplemental-metadata` and every cut of that suffix (`.supp`, `.supplemental-metad`); else the same."""
    dot = base.rfind(".")
    if dot > 0:
        tail = base[dot + 1 :]
        if tail and SUPPLEMENTAL.startswith(tail):
            return base[:dot]
    return base


def _with_number(name, number):
    """`IMG(1).jpg` for `IMG.jpg` and 1."""
    stem, dot, extension = name.rpartition(".")
    if not dot or not stem:
        return f"{name}({number})"
    return f"{stem}({number}).{extension}"


def edited_original(name):
    """The name a `-edited` copy is of (`IMG_1-edited.jpg` -> `IMG_1.jpg`), or None."""
    stem, dot, extension = name.rpartition(".")
    if not dot or not stem:
        stem, extension = name, ""
    for suffix in safe.EDITED_SUFFIXES:
        if stem.endswith(suffix) and len(stem) > len(suffix):
            base = stem[: -len(suffix)]
            return f"{base}.{extension}" if extension else base
    return None


class _Folder:
    """The media of one folder, indexed for the rules."""

    def __init__(self, media):
        self.media = media  # list of (occurrence id, name, sha)
        self.by_name = {}
        self.short_of = {}
        self.bucket = {}
        for index, (_oid, name, _sha) in enumerate(media):
            self.by_name.setdefault(name, []).append(index)
            if len(name) > 1:
                self.short_of.setdefault(name[:-1], []).append(index)
            units = safe.utf16_units(name)
            if len(units) >= MIN_COMMON_UNITS * 2:
                self.bucket.setdefault(units[: MIN_COMMON_UNITS * 2], []).append((index, units))

    def exact(self, name):
        return self.by_name.get(name, [])

    def rule_candidates(self, base):
        """`[(rule, indexes)]` for a sidecar's base name, in the order of spec 6.4."""
        stripped, number = _split_number(base)
        plain = _supplemental(stripped)
        if number is not None:
            # a duplicate's JSON (`IMG.jpg(1).json`) belongs to `IMG(1).jpg` and to nothing else
            return [(4, self.exact(_with_number(plain, number)))]
        out = [(1, self.exact(plain))]
        # one unit shorter or longer than the JSON's base
        out.append((2, self.short_of.get(base, []) + (self.exact(base[:-1]) if len(base) > 1 else [])))
        units = safe.utf16_units(plain)
        if MIN_COMMON_UNITS * 2 <= len(units) <= (CUT_UNITS + 1) * 2:
            found = [
                i for i, mu in self.bucket.get(units[: MIN_COMMON_UNITS * 2], []) if mu.startswith(units) and len(mu) > len(units)
            ]
            out.append((3, found))
        # `IMG.jp.json` for `IMG.jpg`
        stem, dot, tail = plain.rpartition(".")
        if dot and stem and tail and len(tail) < 6:
            found = []
            for extension in safe.MEDIA_EXTENSIONS:
                if extension != tail.lower() and extension.startswith(tail.lower()):
                    found.extend(self.exact(f"{stem}.{extension}"))
                    found.extend(self.exact(f"{stem}.{extension.upper()}"))
            out.append((5, found))
        return out


def _year_of(taken):
    return time.gmtime(taken).tm_year if taken is not None else None


def _year_folder_year(name):
    """2015 for `Photos from 2015` (and every language's version of it): two to four words, the last one a year."""
    words = name.split(" ")
    if 2 <= len(words) <= 4 and words[-1].isascii() and words[-1].isdigit() and len(words[-1]) == 4:
        year = int(words[-1])
        if 1900 <= year <= 2100:
            return year
    return None


def run(conn):
    """Pairs every sidecar, makes the albums, the Live pairs; returns counts. Safe to run again: it starts from nothing."""
    conn.execute("BEGIN")
    try:
        conn.execute("DELETE FROM pairing")
        conn.execute("DELETE FROM album_member")
        conn.execute("DELETE FROM live_pair")
        conn.execute("UPDATE occurrence SET album_id=NULL")
        conn.execute("DELETE FROM album")
        folders = [r[0] for r in conn.execute("SELECT DISTINCT folder FROM occurrence ORDER BY folder")]
        unmatched_sidecars = []
        unmatched_media = {}
        year_folders = {}
        album_folders = set()
        rows = []
        for folder in folders:
            media = []
            sidecars = []
            has_metadata = False
            for oid, name, sha, kind in conn.execute(
                "SELECT o.id, o.name, o.file_sha256, f.kind FROM occurrence o JOIN file f ON f.sha256=o.file_sha256"
                " WHERE o.folder=? ORDER BY o.id",
                (folder,),
            ):
                if kind == "json":
                    if name.lower() in safe.METADATA_NAMES:
                        has_metadata = True
                        continue
                    sidecars.append((oid, name))
                else:
                    media.append((oid, name, sha))
            if has_metadata and folder:
                album_folders.add(folder)
            elif folder and folder.rfind("/") < 0 and _year_folder_year(folder) is not None:
                year_folders[_year_folder_year(folder)] = folder
            index = _Folder(media)
            paired = {}  # media index -> set of sidecar ids
            sidecar_hits = {}
            titles = {
                sid: (title, taken)
                for sid, title, taken in conn.execute(
                    "SELECT id, title, taken FROM sidecar WHERE folder=?", (folder,)
                )
            }
            for sid, name in sidecars:
                base = name[: -len(".json")] if name.lower().endswith(".json") else name
                result = None
                for rule, indexes in index.rule_candidates(base):
                    unique = list(dict.fromkeys(indexes))
                    if unique:
                        result = (rule, unique)
                        break
                if result is None:
                    unmatched_sidecars.append((sid, folder, *titles.get(sid, (None, None))))
                    continue
                rule, indexes = result
                sidecar_hits[sid] = (rule, indexes)
                for i in indexes:
                    paired.setdefault(i, set()).add(sid)
            for sid, (rule, indexes) in sidecar_hits.items():
                for i in indexes:
                    oid, _name, sha = index.media[i]
                    ambiguous = 1 if len(indexes) > 1 or len(paired[i]) > 1 else 0
                    rows.append((sid, oid, sha, rule, ambiguous))
            # edited copies share the JSON of their original (rule 6)
            for i, (oid, name, sha) in enumerate(index.media):
                if i in paired:
                    continue
                original = edited_original(name)
                if original is None:
                    continue
                targets = index.exact(original)
                for t in targets:
                    for sid in paired.get(t, ()):
                        ambiguous = 1 if len(targets) > 1 or len(paired[t]) > 1 else 0
                        rows.append((sid, oid, sha, 6, ambiguous))
                        paired.setdefault(i, set()).add(sid)
            for i, (oid, name, sha) in enumerate(index.media):
                if i not in paired:
                    unmatched_media.setdefault(name, []).append((oid, folder, sha))
            # an album is a folder with a metadata file; its media are its members
            if folder in album_folders:
                _album(conn, folder, index.media)
            _live_pairs(conn, index.media)
            if len(rows) >= BATCH:
                _flush(conn, rows)
        _flush(conn, rows)
        _by_title(conn, unmatched_sidecars, unmatched_media, year_folders, rows)
        _flush(conn, rows)
        _inherit(conn)
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    return counts(conn)


def _flush(conn, rows):
    if rows:
        conn.executemany(
            "INSERT OR IGNORE INTO pairing(sidecar_id, occurrence_id, file_sha256, rule, ambiguous) VALUES(?,?,?,?,?)", rows
        )
        rows.clear()


def _album(conn, folder, media):
    title = conn.execute(
        "SELECT title FROM sidecar WHERE folder=? AND raw_status='album' ORDER BY id LIMIT 1", (folder,)
    ).fetchone()
    shown = safe.display(title[0], 500) if title and title[0] else ""
    shown = shown or safe.display(folder.rsplit("/", 1)[-1], 500)
    album_id = conn.execute("INSERT INTO album(folder, title) VALUES(?, ?)", (folder, shown)).lastrowid
    conn.execute("UPDATE occurrence SET album_id=? WHERE folder=? AND file_sha256 IN (SELECT sha256 FROM file WHERE kind<>'json')", (album_id, folder))
    conn.executemany(
        "INSERT OR IGNORE INTO album_member(album_id, file_sha256) VALUES(?, ?)", [(album_id, sha) for _o, _n, sha in media]
    )


def _live_pairs(conn, media):
    """An image and a video with the same stem in one folder (an iPhone's Live Photo as Google keeps it)."""
    kinds = {}
    for _oid, name, sha in media:
        stem, dot, extension = name.rpartition(".")
        if not dot or not stem:
            continue
        extension = extension.lower()
        if extension in safe.VIDEO_EXTENSIONS:
            kinds.setdefault(stem, {}).setdefault("video", sha)
        elif extension in safe.PHOTO_EXTENSIONS:
            kinds.setdefault(stem, {}).setdefault("image", sha)
    pairs = [(k["image"], k["video"]) for k in kinds.values() if "image" in k and "video" in k]
    if pairs:
        conn.executemany("INSERT OR IGNORE INTO live_pair(image_sha256, video_sha256) VALUES(?, ?)", pairs)


def _by_title(conn, sidecars, media_by_name, year_folders, rows):
    """Rule 7: a sidecar nobody matched by name whose `title` is the name of a file in its folder, its year's folder, or (when
    only one file has that name) anywhere."""
    for sid, folder, title, taken in sidecars:
        if not title:
            continue
        candidates = media_by_name.get(title, [])
        if not candidates:
            continue
        chosen = [c for c in candidates if c[1] == folder]
        if not chosen:
            year = year_folders.get(_year_of(taken))
            chosen = [c for c in candidates if year is not None and c[1] == year]
        if not chosen:
            chosen = candidates
        # copies of one content are no doubt; two contents of that name are
        ambiguous = 1 if len({c[2] for c in chosen}) > 1 else 0
        for oid, _folder, sha in chosen:
            rows.append((sid, oid, sha, 7, ambiguous))


def _inherit(conn):
    """A copy of a file whose bytes are paired elsewhere has that JSON too: the same bytes, the same metadata. Only for copies
    that have none; when the sidecars of the other copies disagree, the copy gets all of them as ambiguous."""
    rows = []
    cursor = conn.execute(
        "SELECT o.id, o.file_sha256 FROM occurrence o JOIN file f ON f.sha256=o.file_sha256"
        " WHERE f.kind<>'json' AND NOT EXISTS (SELECT 1 FROM pairing p WHERE p.occurrence_id=o.id)"
        " AND EXISTS (SELECT 1 FROM pairing q WHERE q.file_sha256=o.file_sha256)"
    ).fetchall()
    for oid, sha in cursor:
        sids = [r[0] for r in conn.execute("SELECT DISTINCT sidecar_id FROM pairing WHERE file_sha256=? ORDER BY sidecar_id", (sha,))]
        distinct = {
            tuple(r)
            for r in conn.execute(
                "SELECT taken, lat, lon FROM sidecar WHERE id IN (%s)" % ",".join("?" * len(sids)), sids
            )
        }
        ambiguous = 1 if len(distinct) > 1 else 0
        for sid in sids:
            rows.append((sid, oid, sha, 7, ambiguous))
        if len(rows) >= BATCH:
            _flush(conn, rows)
    _flush(conn, rows)


def counts(conn):
    """What the report says of the pairing."""
    one = lambda sql: conn.execute(sql).fetchone()[0]  # noqa: E731
    return {
        "sidecarMatched": one("SELECT count(DISTINCT sidecar_id) FROM pairing WHERE ambiguous=0"),
        "sidecarUnmatched": one(
            "SELECT count(*) FROM sidecar s WHERE s.raw_status<>'album' AND NOT EXISTS (SELECT 1 FROM pairing p WHERE p.sidecar_id=s.id)"
        ),
        "ambiguous": one("SELECT count(DISTINCT sidecar_id) FROM pairing WHERE ambiguous=1"),
        "albums": one("SELECT count(*) FROM album"),
        "livePairs": one("SELECT count(*) FROM live_pair"),
        "edited": edited_count(conn),
    }


def edited_count(conn):
    """Distinct files that have an edited name in some folder."""
    seen = set()
    for sha, name in conn.execute(
        "SELECT o.file_sha256, o.name FROM occurrence o JOIN file f ON f.sha256=o.file_sha256 WHERE f.kind<>'json'"
    ):
        if sha not in seen and edited_original(name) is not None:
            seen.add(sha)
    return len(seen)
