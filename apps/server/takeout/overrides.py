"""The size of `.neo/overrides.json` of the iCloud archive, and the one place that says how big it may get.

The file is written here (apply, undo) and read by the iCloud worker (`apps/server/icloud/overrides.py`), which ignores a file above
its caps: every repaired sidecar would then be put back to Apple's data by the next iCloud copy. So the two workers hold the same two
caps (`FILE_CAP`, `ENTRIES`; `tests/takeout-worker/test_xmp.py` holds the constants equal), and this worker never writes a file the
other would refuse: the preview says `overrides_full` before it is made, and the apply says it before anything is written.

`Budget` is the exact size of the file `apply.save_overrides` writes, kept up to date entry by entry.
"""

import json

from errors import Fail

NAME = "overrides.json"
FILE_CAP = 64 * 2**20
ENTRIES = 500_000
# `{"assets":{},"version":1}`: what the file is with no entry
EMPTY = len(json.dumps({"version": 1, "assets": {}}, ensure_ascii=True, separators=(",", ":"), sort_keys=True))


def encode(overrides):
    """The bytes of the file for these entries (sorted, ASCII, no spaces: the same bytes for the same entries)."""
    return json.dumps({"version": 1, "assets": overrides}, ensure_ascii=True, separators=(",", ":"), sort_keys=True).encode("ascii")


def parse(data):
    """`{asset key: entry}` of the bytes of a file; a file that is not one of ours is read as none (the iCloud worker ignores it too).
    `Fail("overrides_full")` for one that is over a cap: it is not neo's to shrink."""
    try:
        value = json.loads(data)
    except (ValueError, RecursionError):
        return {}
    assets = value.get("assets") if isinstance(value, dict) else None
    if not isinstance(assets, dict):
        return {}
    if len(assets) > ENTRIES:
        raise full()
    return {k: v for k, v in assets.items() if isinstance(k, str) and isinstance(v, dict)}


def _entry_bytes(key, entry):
    """What an entry adds: `"key":{...}` and the comma before it."""
    return len(json.dumps(key, ensure_ascii=True)) + 1 + len(json.dumps(entry, ensure_ascii=True, separators=(",", ":"), sort_keys=True)) + 1


def full():
    return Fail(
        "overrides_full",
        "neo's list of corrected photos for the iCloud copy is full: the next iCloud copy would ignore it and undo the repair",
    )


class Budget:
    """The size and the entry count of the file the entries make; `take` adds a change and refuses one that would not fit."""

    def __init__(self, overrides):
        self.entries = len(overrides)
        self.size = EMPTY + sum(_entry_bytes(key, entry) for key, entry in overrides.items()) - (1 if overrides else 0)
        if self.entries > ENTRIES or self.size > FILE_CAP:
            raise full()

    def take(self, key, previous, merged):
        """`previous` (or None) becomes `merged` for `key`; `Fail("overrides_full")` when the file would be over a cap."""
        entries = self.entries + (0 if previous is not None else 1)
        size = self.size + _entry_bytes(key, merged) - (_entry_bytes(key, previous) if previous is not None else 0)
        if previous is None and self.entries == 0:
            # the first entry has no comma before it
            size -= 1
        if entries > ENTRIES or size > FILE_CAP:
            raise full()
        self.entries, self.size = entries, size
