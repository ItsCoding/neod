"""What the archive holds after a run, for the page: counted from the list of copied files (`.neo/files.json`) and the library
index, in one pass, into a few hundred bytes. neo never reads those lists: they can hold a hundred thousand paths.

A picture is counted once (the original, its Live Photo video, a second original and the edited rendering share a name stem), a
Drive file once. Names of albums and folders are the owner's own, but still text from outside: control and formatting characters are
removed and each is cut."""

import re
import unicodedata

# `digest(photo id)`: the name of every file of one picture starts with it
STEM = re.compile(r"[0-9a-f]{20}")
TOP = 20
NAME = 80
PHOTO_GROUPS = ("photos", "sharedLibrary", "hidden", "sharedAlbums")


def clean(text):
    """Plain text of one line, at most NAME characters."""
    kept = "".join(" " if c.isspace() else c for c in str(text) if unicodedata.category(c) not in ("Cc", "Cf", "Zl", "Zp") or c.isspace())
    return " ".join(kept.split())[:NAME]


def parts_of(key):
    return key.split("/")


def group_of(key):
    """The part of the archive a copied file belongs to: `photos`, `sharedLibrary`, `hidden`, `sharedAlbums`, `drive` or None."""
    parts = parts_of(key)
    head = parts[0]
    if head == "Photos":
        return "sharedLibrary" if len(parts) > 2 and parts[1] == "Shared Library" else "photos"
    return {"Hidden": "hidden", "Shared Albums": "sharedAlbums", "Drive": "drive"}.get(head)


def _stem(name):
    found = STEM.match(name)
    return found.group(0) if found else name


def _size(entry):
    size = entry.get("size") if isinstance(entry, dict) else None
    return size if isinstance(size, int) and size > 0 else 0


def build(files, index, content, fresh):
    """The summary of the parts that are chosen. `fresh`: what this run saved, `{group: {"items", "files", "bytes"}}`."""
    stems = {name: set() for name in PHOTO_GROUPS}
    size = dict.fromkeys(PHOTO_GROUPS, 0)
    albums = set()
    drive = {"files": 0, "bytes": 0, "parents": set(), "top": {}}
    for key, entry in files.items():
        group = group_of(key)
        if group is None:
            continue
        parts = parts_of(key)
        if len(parts) < 2:
            continue
        if group == "drive":
            drive["files"] += 1
            drive["bytes"] += _size(entry)
            if len(parts) > 2:
                drive["parents"].add("/".join(parts[1:-1]))
            top = drive["top"].setdefault(parts[1] if len(parts) > 2 else "", [0, 0])
            top[0] += 1
            top[1] += _size(entry)
            continue
        stems[group].add(_stem(parts[-1]) if group != "sharedAlbums" else (parts[1] if len(parts) > 2 else "", _stem(parts[-1])))
        size[group] += _size(entry)
        if group == "sharedAlbums" and len(parts) > 2:
            albums.add(parts[1])

    def photo_part(group):
        return {
            "items": len(stems[group]),
            "fresh": fresh.get(group, {}).get("items", 0),
            "bytes": size[group],
        }

    out = {}
    if content.get("photos"):
        out["photos"] = photo_part("photos")
        if content.get("sharedLibrary"):
            out["sharedLibrary"] = photo_part("sharedLibrary")
        if content.get("hidden"):
            out["hidden"] = photo_part("hidden")
        if content.get("sharedAlbums"):
            out["sharedAlbums"] = {**photo_part("sharedAlbums"), "albums": len(albums)}
        listed = index.get("albums", {}).values()
        names = sorted({clean(a.get("name", "")) for a in listed if isinstance(a, dict)} - {""}, key=str.casefold)
        out["albums"] = {"count": len(listed), "names": names[:TOP]}
        out["favorites"] = sum(1 for a in index.get("assets", {}).values() if isinstance(a, dict) and a.get("favorite"))
    if content.get("drive"):
        # every folder that holds a file, and the ones above it
        folders = set()
        for parent in drive["parents"]:
            names = parent.split("/")
            folders.update("/".join(names[:n]) for n in range(1, len(names) + 1))
        top = sorted(drive["top"].items(), key=lambda item: (-item[1][1], -item[1][0], item[0]))
        out["drive"] = {
            "folders": len(folders),
            "files": drive["files"],
            "fresh": fresh.get("drive", {}).get("files", 0),
            "bytes": drive["bytes"],
            "top": [{"name": clean(name), "files": n, "bytes": b} for name, (n, b) in top[:TOP]],
            "topCount": len(top),
        }
    return out
