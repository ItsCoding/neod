"""Exact duplicates in Immich (spec 10), mode `duplicates`. It never deletes an asset and never changes a file: the archives are not
mounted at all, only the index and the undo logs, the key and Immich's network.

Three actions (the key is in the input, hidden from every line; Immich's answers are untrusted, as in `immich.py`):
- `check`: reads. For every Takeout file, whether Immich holds those bytes already (`POST /assets/bulk-upload-check` by SHA-1, which
  only asks), and how many of those assets neo's own libraries hold and how many came from somewhere else (a phone upload); and what
  Immich itself calls duplicates (`GET /duplicates`). The answers are counts, kept in `dupe_meta`.
- `stack`: for every iCloud group of `dupe_group` (the same rows the page listed: the run refuses when the audit was made again since),
  the group's assets that Immich has are put in a stack, the first member (the most trusted date) the primary (`POST /stacks`). A group
  with an asset in a stack already is left alone, and so is one that Immich holds fewer than two of. What neo meant to do is in the
  undo log before it is done (`stack_intent`), and what Immich answered after (`stack`).
- `unstack`: a stack run is taken back by deleting the stacks neo made, and only those: a stack is deleted when it is the stack of
  exactly the assets of an intent (and has the id Immich answered, when that was recorded). A stack someone changed is left as it is
  and counted. An asset is never touched.
"""

import json

import index
import journal as journal_module
import report
from errors import Fail, Stopped
from immich import ICLOUD_PHOTOS, Immich, is_uuid

CHECK_BATCH = 500
# how many of the assets Immich says it has are looked at one by one to say whose they are; the rest are counted as not looked at
LOOKUPS = 20_000
MAX_ASSETS = 500_000
HEX = frozenset("0123456789abcdef")


def run(conn, cfg, state, stop, now, api=None):
    """Mode `duplicates`. Returns the result (counts only)."""
    spec = cfg.get("immich") or {}
    action = cfg.get("action")
    if action not in ACTIONS:
        raise Fail("internal", "Unknown action")
    api = api or Immich(spec["url"], spec["key"])
    return ACTIONS[action](conn, cfg, spec, state, stop, now, api)


def _is_sha1(text):
    return isinstance(text, str) and len(text) == 40 and all(c in HEX for c in text)


def _path_of(member_path, icloud_path):
    """Where Immich knows an iCloud original, or None when it is not under `Photos/` (Hidden and shared albums are not imported)."""
    if isinstance(member_path, str) and member_path.startswith(ICLOUD_PHOTOS):
        return f"{icloud_path.rstrip('/')}/{member_path[len(ICLOUD_PHOTOS):]}"
    return None


def _meta(conn, values):
    conn.execute("BEGIN")
    try:
        conn.executemany("INSERT OR REPLACE INTO dupe_meta(key, value) VALUES(?,?)", [(k, str(v)) for k, v in values.items()])
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    index.commit(conn)


# ---- check ----


def check(conn, cfg, spec, state, stop, now, api):
    report.stage("immich_check")
    api.check()
    caps = api.capabilities()
    if not caps["upload_check"]:
        raise Fail("immich_failed", "This Immich version cannot look up files by their checksum")
    report.stage("immich")
    icloud_path = (spec.get("path") or "").rstrip("/")
    google_path = (spec.get("googlePath") or "").rstrip("/")
    hits = {}
    files = 0
    after = ""
    while True:
        stop.check()
        rows = conn.execute("SELECT sha256, sha1 FROM file WHERE kind<>'json' AND sha256>? ORDER BY sha256 LIMIT ?", (after, CHECK_BATCH)).fetchall()
        if not rows:
            break
        after = rows[-1][0]
        batch = [{"id": sha, "checksum": sha1} for sha, sha1 in rows if _is_sha1(sha1)]
        if not batch:
            continue
        files += len(batch)
        answer = api.request("POST", "/assets/bulk-upload-check", {"assets": batch})
        results = answer.get("results") if isinstance(answer, dict) else None
        if not isinstance(results, list):
            raise Fail("immich_failed", "The answer is not Immich's")
        for item in results:
            if isinstance(item, dict) and item.get("action") == "reject" and item.get("reason") == "duplicate" and is_uuid(item.get("assetId")):
                hits[item["assetId"]] = True
                if len(hits) > MAX_ASSETS:
                    raise Fail("immich_failed", "Immich holds more of these files than neo reads")
    neo = other = unclassified = 0
    for number, asset_id in enumerate(hits):
        if number >= LOOKUPS:
            unclassified = len(hits) - number
            break
        if number % 100 == 0:
            stop.check()
        found = api.asset(asset_id)
        if found is None:
            continue
        path = found.get("originalPath")
        mine = isinstance(path, str) and any(root and path.startswith(root + "/") for root in (icloud_path, google_path))
        if mine:
            neo += 1
        else:
            other += 1
    groups = assets = None
    try:
        listed = api.request("GET", "/duplicates", missing_ok=True)
    except Fail as error:
        # Immich's own list of similar pictures is an extra: an answer too large, a refusal of it or no answer in time leaves those two
        # counts empty and does not throw away what was asked about the files
        if error.code not in ("immich_failed", "immich_unreachable"):
            raise
        listed = None
    if isinstance(listed, list):
        groups = len(listed)
        assets = sum(len(g.get("assets") or []) for g in listed if isinstance(g, dict) and isinstance(g.get("assets"), list))
    counts = {
        "files": files,
        "have": len(hits),
        "neo": neo,
        "other": other,
        "unclassified": unclassified,
        "duplicateGroups": groups,
        "duplicateAssets": assets,
    }
    values = {"immich.checked_at": int(now) * 1000}
    for key, value in counts.items():
        values["immich." + key] = "" if value is None else value
    _meta(conn, values)
    for name in ("have", "other"):
        report.emit("count", name=name, value=counts[name])
    return counts


# ---- stack ----


def _run_row(conn, run_id, state, now, counts=None, finished=False):
    conn.execute("BEGIN")
    try:
        row = conn.execute("SELECT 1 FROM stack_run WHERE id=?", (run_id,)).fetchone()
        text = json.dumps(counts or {}, separators=(",", ":"))
        if row is None:
            conn.execute("INSERT INTO stack_run(id, created, finished, state, undone, counts) VALUES(?,?,NULL,?,0,?)", (run_id, int(now) * 1000, state, text))
        else:
            conn.execute(
                "UPDATE stack_run SET state=?, counts=?, finished=CASE WHEN ? THEN ? ELSE finished END WHERE id=? AND undone=0",
                (state, text, 1 if finished else 0, int(now) * 1000, run_id),
            )
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    index.commit(conn)


def _run_id(cfg):
    run_id = cfg.get("runId")
    if not isinstance(run_id, str) or len(run_id) != 20 or any(c not in HEX for c in run_id):
        raise Fail("internal", "No run id was given")
    return run_id


def stack(conn, cfg, spec, state, stop, now, api):
    run_id = _run_id(cfg)
    built = conn.execute("SELECT value FROM dupe_meta WHERE key='built_at'").fetchone()
    if built is None or str(cfg.get("builtAt")) != built[0]:
        raise Fail("plan_stale", "The duplicates were looked for again since the page showed them")
    existing = conn.execute("SELECT state, undone FROM stack_run WHERE id=?", (run_id,)).fetchone()
    if existing is not None:
        raise Fail("plan_stale", "This stacking run was made already")
    icloud_path = (spec.get("path") or "").rstrip("/")
    counts = {"groups": 0, "stacked": 0, "assets": 0, "alreadyStacked": 0, "notInImmich": 0, "tooMany": 0, "refused": 0, "undecided": 0}
    groups = conn.execute("SELECT id, members FROM dupe_group WHERE scope='icloud' ORDER BY id").fetchall()
    counts["groups"] = len(groups)
    report.stage("immich_check")
    owner = api.check()
    caps = api.capabilities()
    if not caps["stacks"]:
        raise Fail("immich_failed", "This Immich version cannot make stacks the way neo knows")
    wanted = {}
    members_of = {}
    for group_id, count in groups:
        rows = conn.execute("SELECT path FROM dupe_member WHERE group_id=? ORDER BY ord", (group_id,)).fetchall()
        paths = [_path_of(r[0], icloud_path) for r in rows]
        members_of[group_id] = paths
        for path in paths:
            if path is not None:
                wanted[path] = True
    library = api.library(spec.get("library") or "", icloud_path, None, None) if wanted else None
    stop.check()
    found = api.assets_of(library, wanted) if wanted else {}
    log = journal_module.Journal(state, run_id, conn)
    try:
        _run_row(conn, run_id, "running", now, counts)
        log.append([{"op": "immich_owner", "id": owner}])
        report.stage("immich")
        for number, (group_id, count) in enumerate(groups):
            # a stack is a request to Immich: a Stop is heard before each one
            stop.check()
            if count > len(members_of[group_id]):
                # the group has more members than neo keeps: it cannot say what the whole group is
                counts["tooMany"] += 1
                continue
            ids = [found[p][0] for p in members_of[group_id] if p is not None and p in found]
            if len(ids) < 2:
                counts["notInImmich"] += 1
                continue
            infos = [api.asset(i) for i in ids]
            if any(info is None for info in infos):
                counts["notInImmich"] += 1
                continue
            if any(isinstance(info.get("stack"), dict) for info in infos):
                counts["alreadyStacked"] += 1
                continue
            covered = _has_stack(api, ids)
            if covered:
                counts["alreadyStacked"] += 1
                continue
            if covered is None and not any("stack" in info for info in infos):
                # nothing says whether these photos are in a stack (no field, and Immich did not answer the question about covers):
                # a request could merge the owner's stacks, so none is made; the next run asks again
                counts["undecided"] += 1
                continue
            log.append([{"op": "stack_intent", "primary": ids[0], "assets": ids}])
            try:
                made = api.request("POST", "/stacks", {"assetIds": ids})
            except Fail as error:
                if error.code != "immich_failed":
                    raise
                # Immich refused this one (an asset in a stack it did not say, a type it does not stack): the others go on. A definite
                # refusal (a 4xx) is recorded: a stack the owner makes of these photos afterwards is the owner's, and a take-apart
                # leaves it alone. A failure that may have come after Immich made the stack (a 5xx, an answer that cannot be read) is
                # asked about at once, while a stack with this cover can only be neo's: one is recorded as made, none as refused,
                # and with no answer nothing is recorded (the take-apart then looks for the cover). A gateway between neo and
                # Immich that gave up (502, 503, 504) says nothing: Immich may make the stack yet, so no stack there is no refusal
                definite = isinstance(error.status, int) and 400 <= error.status < 500
                gave_up = error.status in (502, 503, 504)
                covers = [] if definite else _covers(api, ids[0])
                if covers is None or len(covers) != 1:
                    if covers == [] and not gave_up:
                        log.append([{"op": "stack_refused", "assets": ids}])
                    counts["undecided" if gave_up else "refused"] += 1
                    continue
                made = {"id": covers[0]}
            if not isinstance(made, dict) or not is_uuid(made.get("id")):
                raise Fail("immich_failed", "The answer is not Immich's")
            log.append([{"op": "stack", "id": made["id"], "assets": ids}])
            counts["stacked"] += 1
            counts["assets"] += len(ids)
            report.emit("progress", done=number + 1, total=len(groups), bytes=0, part=None, parts=None, refused=0)
    except BaseException as error:
        try:
            _run_row(conn, run_id, "stopped" if isinstance(error, Stopped) else "failed", now, counts)
        except Exception:  # noqa: BLE001 - the failure of the run is what is reported
            pass
        raise
    finally:
        log.close()
    _run_row(conn, run_id, "done", now, counts, finished=True)
    for name in ("stacked", "alreadyStacked"):
        report.emit("count", name=name, value=counts[name])
    return counts


# ---- unstack ----


def _covers(api, asset_id):
    """The ids of the stacks that have this asset as their cover, or None when Immich does not answer the question."""
    try:
        found = api.request("GET", "/stacks?primaryAssetId=" + asset_id, missing_ok=True)
    except Fail as error:
        if error.code != "immich_failed":
            raise
        return None
    if not isinstance(found, list):
        return None
    # an Immich that does not know the filter answers with every stack: only the ones with this cover are meant
    return [s["id"] for s in found if isinstance(s, dict) and is_uuid(s.get("id")) and s.get("primaryAssetId") == asset_id]


def _has_stack(api, ids):
    """Whether one of the assets is the cover of a stack that is there already. Immich merges such a stack into the one `POST /stacks`
    makes, so the asset's own `stack` field is not the only thing asked (a version may leave it out). An answer that is not a list, or
    a refusal of the question, says nothing: the field is all there is then."""
    unknown = False
    for asset_id in ids:
        covers = _covers(api, asset_id)
        if covers:
            return True
        unknown = unknown or covers is None
    return None if unknown else False


def unstack(conn, cfg, spec, state, stop, now, api):
    run_id = _run_id(cfg)
    row = conn.execute("SELECT undone FROM stack_run WHERE id=?", (run_id,)).fetchone()
    if row is None:
        raise Fail("internal", "There is no such stacking run")
    counts = {"unstacked": 0, "left": 0, "gone": 0, "already": 0, "unknown": 0}
    if row[0]:
        return {**counts, "journalDamaged": False}
    report.stage("immich_check")
    owner = api.check()
    api.capabilities()
    report.stage("immich")
    reading = journal_module.Reading(journal_module.path_of(state, run_id), journal_module.committed(conn, run_id))
    owners = set()
    intents = []
    made = {}
    primary = {}
    refused = set()
    for record in reading:
        op = record.get("op")
        assets = record.get("assets")
        if op == "immich_owner" and is_uuid(record.get("id")):
            owners.add(record["id"])
        elif op == "stack_intent" and isinstance(assets, list) and all(is_uuid(a) for a in assets) and 2 <= len(assets) <= 1000:
            intents.append(tuple(assets))
            if is_uuid(record.get("primary")):
                primary[tuple(assets)] = record["primary"]
        elif op == "stack_refused" and isinstance(assets, list) and all(is_uuid(a) for a in assets):
            refused.add(tuple(assets))
        elif op == "stack" and is_uuid(record.get("id")) and isinstance(assets, list) and all(is_uuid(a) for a in assets):
            made[tuple(assets)] = record["id"]
    if owners and owner not in owners:
        raise Fail("immich_other", "This is not the Immich the stacks were made in")
    for assets in dict.fromkeys(intents):
        stop.check()
        if assets in refused:
            # Immich refused to make it: neo made no stack of these photos, and one that is there now is the owner's
            counts["already"] += 1
            continue
        infos = [api.asset(a) for a in assets]
        if any(info is None for info in infos):
            counts["gone"] += 1
            continue
        stack_id = made.get(assets)
        if stack_id is None:
            # a kill between the request and the record of it: Immich is asked which stack has the cover neo meant, else the assets are
            covers = _covers(api, primary.get(assets, assets[0]))
            if covers is not None:
                if not covers:
                    # never made (a run that stopped before it), or taken apart already
                    counts["already"] += 1
                    continue
                stack_id = covers[0] if len(covers) == 1 else None
            elif not any("stack" in info for info in infos):
                # no record, no answer about covers and no field on the assets: neo cannot tell whether it made this stack, and says so
                # (the run is then not marked taken apart, so that it can be tried again)
                counts["unknown"] += 1
                continue
            else:
                stacks = [info.get("stack").get("id") if isinstance(info.get("stack"), dict) else None for info in infos]
                if all(s is None for s in stacks):
                    counts["already"] += 1
                    continue
                stack_id = stacks[0] if all(s == stacks[0] for s in stacks) else None
            if not is_uuid(stack_id):
                counts["left"] += 1
                continue
        current = api.request("GET", "/stacks/" + stack_id, missing_ok=True)
        if current is None:
            # the stack neo made is gone already (the owner took it apart)
            counts["already"] += 1
            continue
        listed = current.get("assets") if isinstance(current, dict) else None
        if not isinstance(listed, list) or {a.get("id") for a in listed if isinstance(a, dict)} != set(assets):
            # someone added to it or took from it since: it is not the stack neo made
            counts["left"] += 1
            continue
        if assets in primary and current.get("primaryAssetId") != primary[assets]:
            # the owner chose another cover: that is the owner's stack now
            counts["left"] += 1
            continue
        api.request("DELETE", "/stacks/" + stack_id)
        counts["unstacked"] += 1
    if not reading.damaged and counts["unknown"] == 0:
        conn.execute("BEGIN")
        try:
            conn.execute("UPDATE stack_run SET undone=1, state='undone', finished=coalesce(finished, created) WHERE id=?", (run_id,))
        except BaseException:
            conn.execute("ROLLBACK")
            raise
        index.commit(conn)
    elif reading.damaged:
        # what could be read was taken apart; the rest cannot be found again, so the run is a damaged one and offers nothing more
        conn.execute("BEGIN")
        try:
            conn.execute("UPDATE stack_run SET state='damaged' WHERE id=? AND undone=0", (run_id,))
        except BaseException:
            conn.execute("ROLLBACK")
            raise
        index.commit(conn)
    report.emit("count", name="unstacked", value=counts["unstacked"])
    return {**counts, "journalDamaged": reading.damaged}


ACTIONS = {"check": check, "stack": stack, "unstack": unstack}
