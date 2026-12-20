"""The name a file is compared by across the Takeout and the iCloud archive (spec 8.2, rules 2 to 4): Unicode NFC, case-folded,
an edited suffix ("-edited" and what Google writes in other languages) taken off, and the extension kept apart as its own key
(`jpeg` and `jpg` are one, `tiff` and `tif` are one). Nothing here builds an expression from data.
"""

import unicodedata

import safe

NAME_CAP = safe.NAME_BYTES
_SUFFIXES = tuple(unicodedata.normalize("NFC", s).casefold() for s in safe.EDITED_SUFFIXES)
_SAME_EXTENSION = {"jpeg": "jpg", "jpe": "jpg", "tiff": "tif"}


def key(name):
    """`(name_key, ext)` of a file name; `("", "")` for what is not a usable name."""
    if not isinstance(name, str) or not name:
        return "", ""
    name = name.encode("utf-8", "replace")[:NAME_CAP].decode("utf-8", "ignore").rsplit("/", 1)[-1]
    ext = safe.extension_of(name)
    stem = name[: -(len(ext) + 1)] if ext else name
    stem = unicodedata.normalize("NFC", stem).casefold().strip()
    for suffix in _SUFFIXES:
        if stem.endswith(suffix) and len(stem) > len(suffix):
            stem = stem[: -len(suffix)]
            break
    return stem, _SAME_EXTENSION.get(ext, ext)
