"""Exact duplicates (spec 10): the same bytes (SHA-256) under more than one name. Only exact: a near-duplicate is Immich's to find.

Three scopes, rebuilt with every audit (everything here is derived from the index; nothing is read from a disk):
- `takeout`: one Google file whose occurrences have different names (`IMG.jpg` and `IMG_copy.jpg`). The same name in a year folder and
  in an album is one file in two places, not a duplicate;
- `icloud`: different assets of the iCloud archive whose originals have one SHA-256 (`files.json`);
- `across`: a Google file that is also an iCloud original. This is expected (the Takeout is a copy of what was in iCloud too) and is only
  listed, on its own.

A group keeps at most `MEMBER_CAP` members (`members` says how many there are); the order of the members is the order a stack would be
made in: for the iCloud scope, first the one whose date neo trusts most (the highest confidence of the Google photo it matched, then
the oldest Apple date, then the asset key), so that the first member is the one Immich shows. Names are the owner's: they are only in
the index and in the panel, never in a log.

Whether Immich holds a file already (by SHA-1) and what Immich calls duplicates are asked by `stacks.py` and kept in `dupe_meta`.
"""

import index

MEMBER_CAP = 50
GROUP_CAP = 2_000_000
SCOPES = ("takeout", "icloud", "across")

# how much neo trusts the date of the Google photo an iCloud asset matched
RANK = "CASE b.confidence WHEN 'high' THEN 3 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END"
ASSET_RANK = (
    "coalesce((SELECT max(" + RANK + ") FROM match m JOIN best b ON b.file_sha256=m.file_sha256"
    " WHERE m.asset_id=a.id AND m.ambiguous=0), 0)"
)


def build(conn, now):
    """Rebuilds `dupe_group` and `dupe_member` from the index. One transaction: a Stop leaves the groups of the audit before. Returns
    `{scope: [groups, members]}`."""
    conn.execute("BEGIN")
    try:
        conn.execute("DELETE FROM dupe_member")
        conn.execute("DELETE FROM dupe_group")
        conn.execute(
            "INSERT INTO dupe_group(scope, sha256, size, members)"
            " SELECT 'takeout', o.file_sha256, f.size, count(DISTINCT o.name) FROM occurrence o JOIN file f ON f.sha256=o.file_sha256"
            " WHERE f.kind<>'json' GROUP BY o.file_sha256 HAVING count(DISTINCT o.name)>1 ORDER BY o.file_sha256 LIMIT ?",
            (GROUP_CAP,),
        )
        conn.execute(
            "INSERT INTO dupe_group(scope, sha256, size, members)"
            " SELECT 'icloud', a.sha256, max(a.size), count(*) FROM icloud_asset a WHERE a.sha256 IS NOT NULL"
            " GROUP BY a.sha256 HAVING count(*)>1 ORDER BY a.sha256 LIMIT ?",
            (GROUP_CAP,),
        )
        conn.execute(
            "INSERT INTO dupe_group(scope, sha256, size, members)"
            " SELECT 'across', f.sha256, f.size,"
            " (SELECT count(*) FROM icloud_asset a WHERE a.sha256=f.sha256) + (SELECT count(DISTINCT o.name) FROM occurrence o WHERE o.file_sha256=f.sha256)"
            " FROM file f WHERE f.kind<>'json' AND EXISTS (SELECT 1 FROM icloud_asset a WHERE a.sha256=f.sha256) ORDER BY f.sha256 LIMIT ?",
            (GROUP_CAP,),
        )
        conn.execute(
            "INSERT INTO dupe_member(group_id, ord, side, name, folder, asset_key, path, rank, created)"
            " SELECT g.id, row_number() OVER (PARTITION BY g.id ORDER BY o.name) - 1, 'google', o.name, min(o.folder), NULL, NULL, NULL, NULL"
            " FROM dupe_group g JOIN occurrence o ON o.file_sha256=g.sha256 WHERE g.scope='takeout' GROUP BY g.id, o.name"
        )
        conn.execute(
            "INSERT INTO dupe_member(group_id, ord, side, name, folder, asset_key, path, rank, created)"
            " SELECT g.id, row_number() OVER (PARTITION BY g.id ORDER BY " + ASSET_RANK + " DESC, a.created IS NULL, a.created, a.asset_key) - 1,"
            " 'icloud', a.name, NULL, a.asset_key, a.path, " + ASSET_RANK + ", a.created"
            " FROM dupe_group g JOIN icloud_asset a ON a.sha256=g.sha256 WHERE g.scope='icloud'"
        )
        conn.execute(
            "INSERT INTO dupe_member(group_id, ord, side, name, folder, asset_key, path, rank, created)"
            " SELECT x.gid, row_number() OVER (PARTITION BY x.gid ORDER BY x.side_rank, x.name, x.asset_key) - 1, x.side, x.name, x.folder, x.asset_key, x.path, NULL, x.created FROM ("
            "  SELECT g.id AS gid, 0 AS side_rank, 'icloud' AS side, a.name AS name, NULL AS folder, a.asset_key AS asset_key, a.path AS path, a.created AS created"
            "  FROM dupe_group g JOIN icloud_asset a ON a.sha256=g.sha256 WHERE g.scope='across'"
            "  UNION ALL"
            "  SELECT g.id, 1, 'google', o.name, min(o.folder), NULL, NULL, NULL"
            "  FROM dupe_group g JOIN occurrence o ON o.file_sha256=g.sha256 WHERE g.scope='across' GROUP BY g.id, o.name"
            " ) x"
        )
        conn.execute("DELETE FROM dupe_member WHERE ord>=?", (MEMBER_CAP,))
        # `built_at` is what says which report a stacking run was asked for: every build gets a value no earlier build had (two builds
        # in one second, or a clock that was set back, never share one)
        before = conn.execute("SELECT value FROM dupe_meta WHERE key='built_at'").fetchone()
        last = int(before[0]) if before and before[0].isdigit() else 0
        conn.execute("INSERT OR REPLACE INTO dupe_meta(key, value) VALUES('built_at', ?)", (str(max(int(now) * 1000, last + 1)),))
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    index.commit(conn)
    return summary(conn)


def summary(conn):
    """`{scope: [groups, extra copies]}`: how many groups, and how many files beyond the first of each."""
    out = {scope: [0, 0] for scope in SCOPES}
    for scope, groups, extra in conn.execute("SELECT scope, count(*), coalesce(sum(members - 1), 0) FROM dupe_group GROUP BY scope"):
        out[scope] = [groups, extra]
    return out
