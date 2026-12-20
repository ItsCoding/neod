"""Immich, for the repair (spec 9.2, 9.3): modes `immich` (after `apply-files`) and `immich-undo`. The archives are mounted read-only; the
only thing written is Immich, through its API, and only what the plan says.

What it asks Immich to do, in this order, and nothing else:
1. a check that changes nothing (ping, the user, the OpenAPI document, the libraries, the asset of every row): any problem ends the run
   before the first change;
2. `POST /assets/jobs` with the refresh-metadata job (its name is read from `/api/spec.json`, never assumed) for the assets whose sidecar
   changed, 200 at a time;
3. favourites (added, never removed; Immich's previous value is in the undo log first), archived visibility for added items, and neo's
   own albums (marked `neo:takeout:<archive>:<digest(title)>` in their description; an album without the marker is never touched);
4. for Google-only items: the library "Google Photos (neo)" over `<copy>/Immich` (made or found; another user's, or two, refused),
   its scan, and a wait for the assets;
5. a read back of every row (`GET /assets/{id}`): applied, or pending when Immich has not read the sidecar yet (the next apply or audit
   asks again).

Immich's answers are untrusted: capped in size, parsed as JSON, every id checked to be a UUID, nothing from them goes into a log or an
event (a count and a code only). The key is in the input, hidden from every line. A failure of Immich or the network ends the run and
records nothing as failed; the rows stay as they were and the next run goes on.
"""

import datetime
import json
import math
import time
from urllib.parse import quote

import requests

import apply as apply_module
import errors
import index
import journal as journal_module
import report
import safe
from errors import Fail

TIMEOUT = (15, 90)
MAX_ANSWER = 64 * 2**20
MAX_SPEC = 32 * 2**20
BATCH = 200
ALBUM_BATCH = 500
PAGE = 500
REFRESH = "refresh-metadata"
GOOGLE_LIBRARY = "Google Photos (neo)"
ICLOUD_PHOTOS = "Photos/"
# how long to wait for Immich to have read the new sidecars and the new library (the rows left are `pending`)
WAIT = (0, 3, 10, 30, 60, 120)
MIN_INTERVAL = 0.02
# fewer pending rows than this are read back one by one, more by paging the library
READ_ONE_BY_ONE = 25
MAX_PAGES = 100_000
RETRY_AFTER_MAX = 60
HEX = frozenset("0123456789abcdef")


def is_uuid(value):
    """`8-4-4-4-12` hexadecimal digits, no regular expression."""
    if not isinstance(value, str) or len(value) != 36:
        return False
    for number, char in enumerate(value):
        if number in (8, 13, 18, 23):
            if char != "-":
                return False
        elif char not in HEX:
            return False
    return True


def _label(path):
    """The route of a request without the ids in it: what an error may say."""
    return "/".join("{id}" if is_uuid(part) else part.split("?")[0][:40] for part in path.split("/"))


def _is_gone(response):
    """Whether a 400 is Immich saying "Not found or no <resource>.read access" (the answer for an id that is not there), and not a
    complaint about the request itself. Only the start of a short body is read."""
    data = bytearray()
    try:
        for block in response.iter_content(1024):
            data.extend(block)
            if len(data) >= 4096:
                break
    except requests.RequestException:
        return False
    try:
        message = json.loads(bytes(data)).get("message")
    except (ValueError, RecursionError, AttributeError):
        return False
    return isinstance(message, str) and message.startswith("Not found or no ")


class Immich:
    def __init__(self, url, key, sleep=time.sleep, clock=time.monotonic, interval=MIN_INTERVAL):
        self.url = str(url).rstrip("/")
        self.key = key
        self.sleep = sleep
        self.clock = clock
        self.interval = interval
        self._last = 0.0
        self.calls = 0
        self.album_search = False

    def request(self, method, path, body=None, cap=MAX_ANSWER, root=False, missing_ok=False):
        """The JSON answer of one request (None for no content, and for a 404, or a 400 that says the id is not there, when `missing_ok`). Never follows a redirect; an answer
        over `cap` bytes is refused."""
        for attempt in range(4):
            wait = self.interval - (self.clock() - self._last)
            if wait > 0:
                self.sleep(wait)
            self._last = self.clock()
            self.calls += 1
            try:
                response = requests.request(
                    method,
                    f"{self.url}{'' if root else '/api'}{path}",
                    headers={"x-api-key": self.key},
                    json=body,
                    timeout=TIMEOUT,
                    allow_redirects=False,
                    stream=True,
                )
            except requests.RequestException as error:
                raise Fail("immich_unreachable", f"Immich did not answer ({type(error).__name__})") from error
            try:
                if response.status_code == 429 and attempt < 3:
                    try:
                        delay = float(response.headers.get("retry-after", "2"))
                    except ValueError:
                        delay = 2.0
                    # `nan` and `inf` are numbers to float(), and a sleep of them is an error: only a finite wait is believed
                    if not math.isfinite(delay):
                        delay = 2.0
                    self.sleep(min(max(delay, 0), RETRY_AFTER_MAX))
                    continue
                if response.status_code == 404 and missing_ok:
                    return None
                if response.status_code == 400 and missing_ok and _is_gone(response):
                    # Immich answers 400, not 404, for something that is not there (or that the key may not read): `requireAccess`
                    return None
                if response.status_code in (401, 403):
                    raise Fail("immich_auth", f"Immich refused the API key (HTTP {response.status_code} on {_label(path)})", response.status_code)
                if not 200 <= response.status_code < 300:
                    raise Fail("immich_failed", f"Immich answered HTTP {response.status_code} on {_label(path)}", response.status_code)
                data = bytearray()
                try:
                    for block in response.iter_content(64 * 1024):
                        data.extend(block)
                        if len(data) > cap:
                            raise Fail("immich_failed", "An answer of Immich was too large")
                except requests.RequestException as error:
                    raise Fail("immich_unreachable", f"Immich did not finish an answer ({type(error).__name__})") from error
            finally:
                response.close()
            if not data:
                return None
            try:
                return json.loads(bytes(data))
            except (ValueError, RecursionError) as error:
                raise Fail("immich_failed", "The answer is not Immich's") from error
        raise Fail("immich_failed", f"Immich asked to slow down too often on {_label(path)}")

    # ---- what this Immich can do ----

    def check(self):
        """Changes nothing: the server answers, the key works, and whose key it is."""
        self.request("GET", "/server/ping")
        me = self.request("GET", "/users/me")
        if not isinstance(me, dict) or not is_uuid(me.get("id")):
            raise Fail("immich_failed", "The answer is not Immich's")
        return me["id"]

    def capabilities(self):
        """`{"refresh": job name, "archive": field}` from Immich's own OpenAPI document. `refresh` None: this Immich cannot refresh
        metadata (the run ends before any change); `archive` None: it has no way neo knows to archive an item."""
        spec = self.request("GET", "/spec.json", cap=MAX_SPEC)
        schemas = ((spec or {}).get("components") or {}).get("schemas") if isinstance(spec, dict) else None
        if not isinstance(schemas, dict):
            raise Fail("immich_failed", "Immich's description of itself is not in the expected shape")
        names = (schemas.get("AssetJobName") or {}).get("enum")
        refresh = REFRESH if isinstance(names, list) and REFRESH in names else None
        bulk = (schemas.get("AssetBulkUpdateDto") or {}).get("properties")
        bulk = bulk if isinstance(bulk, dict) else {}
        archive = "visibility" if "visibility" in bulk else "isArchived" if "isArchived" in bulk else None
        search = (schemas.get("MetadataSearchDto") or {}).get("properties")
        # an album's members are paged through the search when this Immich can filter by album (an album of tens of thousands of pictures
        # does not fit one answer); else the album itself is read
        self.album_search = isinstance(search, dict) and "albumIds" in search
        return {
            "refresh": refresh,
            "archive": archive,
            "favorite": "isFavorite" in bulk,
            # what the duplicates need: stacks, and a look-up of files by checksum that changes nothing
            "stacks": "StackCreateDto" in schemas,
            "upload_check": "AssetBulkUploadCheckDto" in schemas,
        }

    # ---- libraries ----

    def libraries_at(self, import_path):
        found = self.request("GET", "/libraries")
        out = []
        for item in found if isinstance(found, list) else []:
            if not isinstance(item, dict) or not is_uuid(item.get("id")):
                continue
            paths = item.get("importPaths")
            if isinstance(paths, list) and import_path in [p.rstrip("/") for p in paths if isinstance(p, str)]:
                out.append(item)
        return out

    def library(self, wanted, import_path, make=None, owner=None):
        """The library over `import_path`: the chosen one, or the one that is there. Made (`make` is its name) only when asked to."""
        if wanted:
            if not is_uuid(wanted):
                raise Fail("immich_path", "The library is not one of Immich's")
            found = self.request("GET", "/libraries/" + quote(wanted, safe=""))
            paths = found.get("importPaths") if isinstance(found, dict) else None
            if not isinstance(paths, list) or import_path not in [p.rstrip("/") for p in paths if isinstance(p, str)]:
                raise Fail("immich_path", "The Immich library does not import the folder")
            return wanted
        matches = self.libraries_at(import_path)
        if len(matches) == 1 and (owner is None or matches[0].get("ownerId") == owner):
            return matches[0]["id"]
        if len(matches) > 1 or (matches and owner is not None):
            raise Fail("immich_path", "More than one Immich library, or another user's, imports the folder")
        if make is None:
            raise Fail("immich_path", "Immich does not import the folder yet")
        made = self.request("POST", "/libraries", {"name": make, "ownerId": owner, "importPaths": [import_path]})
        if not isinstance(made, dict) or not is_uuid(made.get("id")):
            raise Fail("immich_failed", "The answer is not Immich's")
        return made["id"]

    def assets_of(self, library, wanted):
        """`{originalPath: (id, isFavorite, visibility)}` of the wanted paths that the library has (the whole library is paged, nothing
        else is kept)."""
        found = {}
        page = 1
        while len(found) < len(wanted):
            result = self.request("POST", "/search/metadata", {"libraryId": library, "size": PAGE, "page": page})
            block = result.get("assets") if isinstance(result, dict) else None
            items = block.get("items") if isinstance(block, dict) else None
            if not isinstance(items, list):
                raise Fail("immich_failed", "The answer is not Immich's")
            for item in items:
                if not isinstance(item, dict) or not is_uuid(item.get("id")):
                    continue
                path = item.get("originalPath")
                if isinstance(path, str) and path in wanted:
                    found[path] = (item["id"], item.get("isFavorite") is True, item.get("visibility") or ("archive" if item.get("isArchived") else "timeline"))
            if not block.get("nextPage"):
                break
            page += 1
            if page > MAX_PAGES:
                raise Fail("immich_failed", "The library is larger than neo reads")
        return found

    def _paged(self, body):
        """Every asset of a search, a page at a time."""
        page = 1
        while True:
            result = self.request("POST", "/search/metadata", {**body, "size": PAGE, "page": page})
            block = result.get("assets") if isinstance(result, dict) else None
            items = block.get("items") if isinstance(block, dict) else None
            if not isinstance(items, list):
                raise Fail("immich_failed", "The answer is not Immich's")
            for item in items:
                if isinstance(item, dict) and is_uuid(item.get("id")):
                    yield item
            if not block.get("nextPage"):
                return
            page += 1
            if page > MAX_PAGES:
                raise Fail("immich_failed", "The library is larger than neo reads")

    def dates(self, library, wanted):
        """`{id: dateTimeOriginal text or None}` of the wanted ids that the library has: one pass over the library, for when there are
        many to read back (a request each would take hours)."""
        wanted = set(wanted)
        found = {}
        for item in self._paged({"libraryId": library, "withExif": True}):
            if item["id"] in wanted:
                info = item.get("exifInfo")
                found[item["id"]] = info.get("dateTimeOriginal") if isinstance(info, dict) else None
                if len(found) == len(wanted):
                    break
        return found

    # ---- assets ----

    def refresh(self, name, ids):
        for start in range(0, len(ids), BATCH):
            self.request("POST", "/assets/jobs", {"assetIds": ids[start : start + BATCH], "name": name})

    def update(self, ids, **fields):
        for start in range(0, len(ids), BATCH):
            self.request("PUT", "/assets", {"ids": ids[start : start + BATCH], **fields})

    def asset(self, asset_id):
        """The asset, or None when Immich does not have it (the owner deleted it, or emptied the trash)."""
        found = self.request("GET", "/assets/" + quote(asset_id, safe=""), missing_ok=True)
        if found is not None and not isinstance(found, dict):
            raise Fail("immich_failed", "The answer is not Immich's")
        return found

    # ---- albums (only the ones neo made) ----

    def albums(self):
        found = self.request("GET", "/albums")
        return [a for a in (found if isinstance(found, list) else []) if isinstance(a, dict) and is_uuid(a.get("id")) and isinstance(a.get("description"), str)]

    def members(self, album_id):
        if self.album_search:
            return {item["id"] for item in self._paged({"albumIds": [album_id]})}
        found = self.request("GET", "/albums/" + quote(album_id, safe=""), missing_ok=True)
        assets = found.get("assets") if isinstance(found, dict) else None
        return {a["id"] for a in (assets if isinstance(assets, list) else []) if isinstance(a, dict) and is_uuid(a.get("id"))}

    def add_to_album(self, album_id, ids):
        for start in range(0, len(ids), ALBUM_BATCH):
            results = self.request("PUT", "/albums/" + quote(album_id, safe="") + "/assets", {"ids": ids[start : start + ALBUM_BATCH]})
            for result in results if isinstance(results, list) else []:
                if isinstance(result, dict) and result.get("success") is not True and result.get("error") != "duplicate":
                    raise Fail("immich_failed", "Immich refused to add pictures to an album")

    def remove_from_album(self, album_id, ids):
        for start in range(0, len(ids), ALBUM_BATCH):
            self.request("DELETE", "/albums/" + quote(album_id, safe="") + "/assets", {"ids": ids[start : start + ALBUM_BATCH]})


def marker_of(archive_id, title):
    return f"neo:takeout:{archive_id}:{safe.digest(title)}"


# ---- the rows ----


class Item:
    __slots__ = ("seq", "kind", "key", "path", "target", "date", "favorite", "archived", "state", "id", "favorite_before", "albums", "refresh", "visibility")

    def __init__(self, raw):
        (self.seq, self.kind, self.key, self.path, self.target, self.date, self.favorite, self.archived, self.state, self.refresh) = raw
        self.id = None
        self.favorite_before = None
        self.visibility = None
        self.albums = []


def _items(conn, apply_id, plan_id):
    rows = conn.execute(
        "SELECT p.seq, p.kind, p.key, p.path, p.target, p.date, p.favorite, p.archived, r.state,"
        " (p.date IS NOT NULL OR p.lat IS NOT NULL OR p.description IS NOT NULL) FROM apply_row r JOIN plan_row p ON p.plan_id=? AND p.seq=r.seq"
        " WHERE r.apply_id=? AND r.state IN ('files','pending') ORDER BY p.seq",
        (plan_id, apply_id),
    ).fetchall()
    items = [Item(r) for r in rows]
    by_seq = {i.seq: i for i in items}
    for seq, title in conn.execute("SELECT a.seq, a.title FROM plan_album a JOIN apply_row r ON r.seq=a.seq WHERE a.plan_id=? AND r.apply_id=? AND r.state IN ('files','pending')", (plan_id, apply_id)):
        if seq in by_seq:
            by_seq[seq].albums.append(title)
    return items


def _original_path(item, icloud_path, google_path):
    """Where Immich knows the item's file, or None when Immich does not import it (Hidden and shared albums are outside `Photos/`)."""
    if item.kind == "google":
        return f"{google_path.rstrip('/')}/{item.target[len('Immich/'):]}" if google_path and item.target and item.target.startswith("Immich/") else None
    if icloud_path and item.path.startswith(ICLOUD_PHOTOS):
        return f"{icloud_path.rstrip('/')}/{item.path[len(ICLOUD_PHOTOS):]}"
    return None


def _wait(api, stop, delays, found_all):
    for delay in delays:
        stop.check()
        api.sleep(delay)
        if found_all():
            return


def _iso_seconds(text):
    if not isinstance(text, str) or len(text) > 40:
        return None
    try:
        moment = datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=datetime.timezone.utc)
    return int(moment.timestamp())


def _record(conn, apply_id, results):
    conn.execute("BEGIN")
    try:
        conn.executemany(
            "UPDATE apply_row SET state=?, reason=?, immich_id=? WHERE apply_id=? AND seq=?",
            [(state, reason, asset_id, apply_id, seq) for seq, (state, reason, asset_id) in sorted(results.items())],
        )
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    index.commit(conn)


def _journaled(conn, state, apply_id):
    """What this apply's log already says about Immich, so that a run that goes on does not take today's values for the old ones."""
    seen = {"favorite": set(), "visibility": set(), "album_make": set(), "album_add": set(), "owner": set()}
    for record in journal_module.Reading(journal_module.path_of(state, apply_id), journal_module.committed(conn, apply_id)):
        op = record.get("op")
        if op in ("favorite", "visibility") and isinstance(record.get("id"), str):
            seen[op].add(record["id"])
        elif op == "album_make" and isinstance(record.get("marker"), str):
            seen[op].add(record["marker"])
        elif op == "album_add" and isinstance(record.get("marker"), str) and isinstance(record.get("ids"), list):
            seen[op].update((record["marker"], i) for i in record["ids"] if isinstance(i, str))
        elif op == "immich_owner" and is_uuid(record.get("id")):
            seen["owner"].add(record["id"])
    return seen


def run_apply(conn, cfg, state, stop, now, api=None, delays=WAIT):
    """Mode `immich`. Returns the result (counts only)."""
    spec = cfg.get("immich") or {}
    apply_id, plan_id, archive_id = cfg["applyId"], cfg["planId"], cfg["archiveId"]
    api = api or Immich(spec["url"], spec["key"])
    head = conn.execute("SELECT state, undone FROM apply WHERE id=?", (apply_id,)).fetchone()
    if head is None or head[1]:
        raise Fail("internal", "There is no such repair")
    if head[0] in ("undoing", "damaged"):
        raise Fail("plan_stale", "This repair is being taken back, or its undo log is damaged: it cannot be gone on with")
    items = _items(conn, apply_id, plan_id)
    counts = {"rows": len(items), "refreshed": 0, "favourites": 0, "albumsMade": 0, "albumed": 0, "archived": 0, "applied": 0, "pending": 0, "notImported": 0}
    if not items:
        _done(conn, apply_id, now, counts)
        return counts
    log = journal_module.Journal(state, apply_id, conn)
    try:
        report.stage("immich_check")
        owner = api.check()
        caps = api.capabilities()
        wants_refresh = any(i.refresh for i in items)
        if wants_refresh and caps["refresh"] is None:
            raise Fail("immich_failed", "This Immich version cannot refresh metadata")
        if any(i.favorite for i in items) and not caps["favorite"]:
            raise Fail("immich_failed", "This Immich version cannot set favourites the way neo knows")
        icloud_path, google_path = spec.get("path"), spec.get("googlePath")
        icloud_items = [i for i in items if i.kind == "icloud"]
        google_items = [i for i in items if i.kind == "google"]
        libraries = {}
        library_icloud = api.library(spec.get("library") or "", icloud_path.rstrip("/"), None, None) if icloud_items and icloud_path and any(
            i.path.startswith(ICLOUD_PHOTOS) for i in icloud_items
        ) else None
        libraries["icloud"] = library_icloud
        # the dry run: every asset of the iCloud rows is looked up before anything changes
        stop.check()
        wanted = {}
        preset = {}
        for item in icloud_items:
            path = _original_path(item, icloud_path, google_path)
            if path is None:
                counts["notImported"] += 1
                preset[item.seq] = ("applied", "not_in_library", None)
            else:
                wanted[path] = item
        if wanted and library_icloud is None:
            raise Fail("immich_path", "Immich does not import the iCloud archive")
        found = api.assets_of(library_icloud, wanted) if wanted else {}
        for path, item in wanted.items():
            if path in found:
                item.id, item.favorite_before, item.visibility = found[path]
        report.emit("count", name="icloud_found", value=sum(1 for i in wanted.values() if i.id))
        report.emit("count", name="icloud_missing", value=sum(1 for i in wanted.values() if not i.id))
        report.stage("immich")
        seen = _journaled(conn, state, apply_id)
        # which Immich this is (the user of the key): an undo against another one would find every asset gone and call it undone. A
        # repair that went on in one Immich is not gone on with in another, before anything is changed there.
        if seen["owner"] and owner not in seen["owner"]:
            raise Fail("immich_other", "This is not the Immich the repair was made in")
        if owner not in seen["owner"]:
            log.append([{"op": "immich_owner", "id": owner}])
        # the sidecars changed: Immich reads them again
        refresh_ids = [i.id for i in icloud_items if i.id and i.refresh]
        if refresh_ids:
            api.refresh(caps["refresh"], refresh_ids)
            counts["refreshed"] = len(refresh_ids)
        # favourites: added, never removed
        make_favorite = [i for i in icloud_items if i.id and i.favorite and not i.favorite_before]
        _favourites(api, log, seen, make_favorite)
        counts["favourites"] += len(make_favorite)
        # Google-only items
        if google_items:
            stop.check()
            if not google_path:
                raise Fail("immich_path", "Immich cannot see the folder of the added pictures")
            library_google = api.library("", google_path.rstrip("/") if google_path else "", GOOGLE_LIBRARY, owner)
            libraries["google"] = library_google
            api.request("POST", f"/libraries/{library_google}/scan")
            wanted_google = {_original_path(i, icloud_path, google_path): i for i in google_items}
            got = {}

            def have():
                got.update(api.assets_of(library_google, {p: i for p, i in wanted_google.items() if p not in got}))
                return len(got) == len(wanted_google)

            have()
            if len(got) < len(wanted_google):
                _wait(api, stop, delays, have)
            for path, item in wanted_google.items():
                if path in got:
                    item.id, item.favorite_before, item.visibility = got[path]
            fav = [i for i in google_items if i.id and i.favorite and not i.favorite_before]
            _favourites(api, log, seen, fav)
            counts["favourites"] += len(fav)
            archive = [i for i in google_items if i.id and i.archived and i.visibility != "archive"]
            if archive and caps["archive"] is None:
                raise Fail("immich_failed", "This Immich version cannot archive items the way neo knows")
            fresh = [i for i in archive if i.id not in seen["visibility"]]
            if fresh:
                log.append([{"op": "visibility", "id": i.id, "prev": i.visibility, "field": caps["archive"]} for i in fresh])
            if archive:
                value = {"visibility": "archive"} if caps["archive"] == "visibility" else {"isArchived": True}
                api.update([i.id for i in archive], **value)
                counts["archived"] = len(archive)
        # neo's albums
        _albums(api, log, seen, archive_id, [i for i in items if i.id and i.albums], counts)
        report.stage("check")
        _read_back(conn, api, stop, items, apply_id, counts, delays, bool(refresh_ids or google_items), preset, libraries)
    finally:
        log.close()
    _done(conn, apply_id, now, counts)
    for name in ("applied", "pending", "notImported"):
        report.emit("count", name=name, value=counts[name])
    return counts


def _favourites(api, log, seen, items):
    if not items:
        return
    fresh = [i for i in items if i.id not in seen["favorite"]]
    if fresh:
        log.append([{"op": "favorite", "id": i.id, "prev": False} for i in fresh])
    api.update([i.id for i in items], isFavorite=True)


def _albums(api, log, seen, archive_id, items, counts):
    if not items:
        return
    titles = {}
    for item in items:
        for title in item.albums:
            titles.setdefault(title, []).append(item.id)
    known = {a["description"]: a for a in api.albums()}
    for title, ids in sorted(titles.items()):
        marker = marker_of(archive_id, title)
        album = known.get(marker)
        if album is None:
            if marker not in seen["album_make"]:
                log.append([{"op": "album_make", "marker": marker}])
            made = api.request("POST", "/albums", {"albumName": title, "description": marker})
            if not isinstance(made, dict) or not is_uuid(made.get("id")):
                raise Fail("immich_failed", "The answer is not Immich's")
            album = {"id": made["id"]}
            counts["albumsMade"] += 1
            current = set()
        else:
            current = api.members(album["id"])
        add = [i for i in dict.fromkeys(ids) if i not in current]
        fresh = [i for i in add if (marker, i) not in seen["album_add"]]
        if fresh:
            log.append([{"op": "album_add", "marker": marker, "ids": fresh}])
        if add:
            api.add_to_album(album["id"], add)
            counts["albumed"] += len(add)


def _read_back(conn, api, stop, items, apply_id, counts, delays, wait, preset, libraries):
    """Marks each row: applied (Immich has the corrected date, or there was no date to read back), pending (not yet) or, for what Immich
    does not import, applied with a reason. `preset` holds the rows already decided. A few rows are read one by one; many are read in a
    pass over their library (`libraries`: `icloud`, `google`), so that the cost does not grow with the sweeps."""
    results = dict(preset)

    def read(todo):
        """`{seq: dateTimeOriginal text, or None when Immich does not show one, or False when it does not have the asset}`."""
        got = {}
        by_library = {}
        for item in todo:
            by_library.setdefault(libraries.get(item.kind), []).append(item)
        for library, group in by_library.items():
            if library is not None and len(group) > READ_ONE_BY_ONE:
                dates = api.dates(library, [i.id for i in group])
                for item in group:
                    got[item.seq] = dates.get(item.id, False)
                continue
            for number, item in enumerate(group):
                if number % 200 == 0:
                    stop.check()
                found = api.asset(item.id)
                info = found.get("exifInfo") if found is not None else None
                got[item.seq] = False if found is None else (info.get("dateTimeOriginal") if isinstance(info, dict) else None)
        return got

    def sweep():
        todo = []
        for item in items:
            if results.get(item.seq, ("pending",))[0] != "pending":
                continue
            if item.id is None:
                results[item.seq] = ("pending", "not_found", None)
            elif item.date is None:
                results[item.seq] = ("applied", None, item.id)
            else:
                todo.append(item)
        stop.check()
        got = read(todo)
        for item in todo:
            text = got.get(item.seq, False)
            if text is False:
                results[item.seq] = ("pending", "not_found", item.id)
                continue
            taken = _iso_seconds(text)
            if taken is not None and abs(taken - item.date) <= 2:
                results[item.seq] = ("applied", None, item.id)
            else:
                results[item.seq] = ("pending", "not_read_yet", item.id)
        return all(r[0] != "pending" for r in results.values())

    if not sweep() and wait:
        _wait(api, stop, delays, sweep)
    for state, _reason, _id in results.values():
        counts["applied" if state == "applied" else "pending"] += 1
    _record(conn, apply_id, results)


def _done(conn, apply_id, now, counts):
    conn.execute("BEGIN")
    try:
        row = conn.execute("SELECT counts FROM apply WHERE id=?", (apply_id,)).fetchone()
        try:
            merged = {**json.loads(row[0] if row else "{}"), "immich": counts}
        except ValueError:
            merged = {"immich": counts}
        conn.execute("UPDATE apply SET state='done', finished=?, counts=? WHERE id=?", (now, json.dumps(merged, separators=(",", ":")), apply_id))
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    index.commit(conn)


# ---- undo ----


def run_undo(conn, cfg, state, stop, now, api=None, delays=WAIT):
    """Mode `immich-undo`: takes back what the apply did in Immich (favourites neo set, memberships neo added, albums neo made that are
    empty now, visibility), then asks Immich to read the restored sidecars. The apply is marked undone at the end."""
    spec = cfg.get("immich") or {}
    apply_id, plan_id, archive_id = cfg["applyId"], cfg["planId"], cfg["archiveId"]
    api = api or Immich(spec["url"], spec["key"])
    head = conn.execute("SELECT undone, state FROM apply WHERE id=?", (apply_id,)).fetchone()
    if head is None:
        raise Fail("internal", "There is no such repair")
    counts = {"unfavourited": 0, "removed": 0, "albumsDeleted": 0, "restored": 0, "refreshed": 0, "left": 0, "gone": 0}
    if head[1] == "closed":
        # closed (an undo that was asked for before the close ran): nothing is taken back in Immich, and a closed repair stays closed
        return {"applyId": apply_id, **counts, "journalDamaged": False}
    report.stage("immich_check")
    owner = api.check()
    caps = api.capabilities()
    report.stage("immich")
    favorites, visibility, makes, adds = [], [], [], {}
    owners = set()
    reading = journal_module.Reading(journal_module.path_of(state, apply_id), journal_module.committed(conn, apply_id))
    for record in reading:
        op = record.get("op")
        if op == "immich_owner" and is_uuid(record.get("id")):
            owners.add(record["id"])
        elif op == "favorite" and is_uuid(record.get("id")) and record.get("prev") is False:
            favorites.append(record["id"])
        elif op == "visibility" and is_uuid(record.get("id")) and isinstance(record.get("prev"), str):
            visibility.append((record["id"], record["prev"], record.get("field")))
        elif op == "album_make" and isinstance(record.get("marker"), str):
            makes.append(record["marker"])
        elif op == "album_add" and isinstance(record.get("marker"), str) and isinstance(record.get("ids"), list):
            adds.setdefault(record["marker"], []).extend(i for i in record["ids"] if is_uuid(i))
    if owners and owner not in owners:
        # nothing is changed in Immich: the owner connects the first Immich again, or finishes without Immich
        raise Fail("immich_other", "This is not the Immich the repair was made in")
    stop.check()
    # an asset the owner deleted since (or emptied from the trash) is gone: counted, and the undo goes on (it must never end here, or
    # every older repair stays blocked)
    still = []
    for asset_id in dict.fromkeys(favorites):
        found = api.asset(asset_id)
        if found is None:
            counts["gone"] += 1
        elif found.get("isFavorite") is True:
            # a favourite goes only when it is still one (the owner may have changed it since)
            still.append(asset_id)
    if still:
        api.update(still, isFavorite=False)
        counts["unfavourited"] = len(still)
    for asset_id, prev, field in dict.fromkeys(visibility):
        found = api.asset(asset_id)
        if found is None:
            counts["gone"] += 1
            continue
        archived = found.get("visibility") == "archive" if field == "visibility" else found.get("isArchived") is True
        if not archived:
            # the owner moved it since: what neo set is not there any more, so there is nothing of neo's to take back
            counts["left"] += 1
            continue
        value = {"visibility": prev} if field == "visibility" else {"isArchived": prev == "archive"}
        api.update([asset_id], **value)
        counts["restored"] += 1
    known = {a["description"]: a for a in api.albums()}
    for marker, ids in adds.items():
        album = known.get(marker)
        if album is None:
            continue
        current = api.members(album["id"])
        mine = [i for i in dict.fromkeys(ids) if i in current]
        if mine:
            api.remove_from_album(album["id"], mine)
            counts["removed"] += len(mine)
    for marker in dict.fromkeys(makes):
        album = known.get(marker)
        if album is not None and not api.members(album["id"]):
            api.request("DELETE", "/albums/" + quote(album["id"], safe=""))
            counts["albumsDeleted"] += 1
    # the restored sidecars: Immich reads them again
    items = [
        Item((seq, kind, key, path, target, date, 0, 0, "files", 1))
        for seq, kind, key, path, target, date in conn.execute(
            "SELECT p.seq, p.kind, p.key, p.path, p.target, p.date FROM apply_row r JOIN plan_row p ON p.plan_id=? AND p.seq=r.seq"
            " WHERE r.apply_id=? AND p.kind='icloud' AND (p.date IS NOT NULL OR p.lat IS NOT NULL OR p.description IS NOT NULL)",
            (plan_id, apply_id),
        )
    ]
    icloud_path = spec.get("path")
    wanted = {}
    for item in items:
        path = _original_path(item, icloud_path, None)
        if path is not None:
            wanted[path] = item
    if wanted and caps["refresh"] is not None:
        library = api.library(spec.get("library") or "", icloud_path.rstrip("/"), None, None)
        found = api.assets_of(library, wanted)
        ids = [found[p][0] for p in wanted if p in found]
        if ids:
            api.refresh(caps["refresh"], ids)
            counts["refreshed"] = len(ids)
    google_path = spec.get("googlePath")
    if google_path:
        try:
            library = api.library("", google_path.rstrip("/"), None, owner)
            api.request("POST", f"/libraries/{library}/scan")
        except Fail as error:
            # no library over the folder: nothing was added to look at again
            if error.code != "immich_path":
                raise
    for name, value in (("unfavourited", counts["unfavourited"]), ("removed", counts["removed"])):
        report.emit("count", name=name, value=value)
    # a damaged log lost records of what neo changed: the repair is not marked undone (what was readable was taken back)
    # (the file step before it says so too, with the state `damaged`: records it could not read are not taken back either)
    if not reading.damaged and head[1] != "damaged":
        apply_module._mark_undone(conn, apply_id, set())
    return {"applyId": apply_id, **counts, "journalDamaged": reading.damaged}
