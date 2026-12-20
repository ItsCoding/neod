"""What an untrusted name, number, date or JSON from a Takeout may be (spec 6.1, 7.1, 7.2).

Everything that comes out of an archive goes through here before it becomes a path, a row or a word on a page. Nothing in
this file opens a file; nothing builds a regular expression from data.
"""

import hashlib
import json
import math
import time
import unicodedata

# ---- limits (the same numbers as `TAKEOUT_LIMITS` in packages/shared/src/takeout.ts; test_safe.py compares them) ----
TOP_LEVEL_ENTRIES = 10_000
NAME_BYTES = 1024
COMPONENT_BYTES = 255
DEPTH = 12
JSON_BYTES = 1024 * 1024
MEDIA_BYTES = 64 * 2**30
ENTRIES_PER_PART = 1_000_000
ENTRIES_PER_IMPORT = 5_000_000
CENTRAL_DIRECTORY_BYTES = 512 * 2**20
RATIO = 100
RATIO_FROM_BYTES = 10 * 2**20
WATCHDOG_SECONDS = 600
# a pax or GNU long-name header larger than this refuses the part
HEADER_BYTES = 1024 * 1024
JSON_DEPTH = 32
JSON_KEYS = 100_000
JSON_STRING = 64 * 1024
# an archive file name on this host (one component) is cut to this many bytes; room is left for a suffix such as `.xmp`
SAFE_NAME_BYTES = 200

# ---- what Google localizes (spec 1.1, D9); an entry that is none of these is looked at by what it holds ----
PHOTOS_FOLDERS = (
    "Google Photos",
    "Google Fotos",
    "Google Foto",
    "Google Foto's",
    "Fotky Google",
    "Google Фото",
    "Zdjęcia Google",
    "Google Fotók",
    "Google Fotoğraflar",
    "Google Kuvat",
    "Google Bilder",
    "Google フォト",
    "Google 포토",
    "Google 相册",
    "Google 相簿",
)
# the metadata file of an album folder, compared in lower case
METADATA_NAMES = frozenset(
    {
        "metadata.json",
        "métadonnées.json",
        "metadaten.json",
        "metadati.json",
        "metadatos.json",
        "metadados.json",
        "metagegevens.json",
        "metadane.json",
        "метаданные.json",
        "メタデータ.json",
        "메타데이터.json",
        "元数据.json",
        "元資料.json",
        "metadata(1).json",
    }
)
EDITED_SUFFIXES = (
    "-edited",
    "-bearbeitet",
    "-modifié",
    "-modificato",
    "-editado",
    "-bewerkt",
    "-redigerad",
    "-redigeret",
    "-muokattu",
    "-edytowane",
    "-отредактировано",
    "-編集済み",
)
# folders of a Takeout that are no albums
NOT_ALBUM_FOLDERS = frozenset(
    name.casefold()
    for name in (
        "Trash",
        "Papierkorb",
        "Corbeille",
        "Cestino",
        "Papelera",
        "Lixeira",
        "Prullenbak",
        "Kosz",
        "Failed Videos",
        "Fehlgeschlagene Videos",
        "Archive",
        "Archiv",
        "Archives",
        "Archivio",
        "Archivo",
        "Arquivo",
    )
)
TRASH_FOLDERS = frozenset(
    name.casefold()
    for name in (
        "Trash",
        "Papierkorb",
        "Corbeille",
        "Cestino",
        "Papelera",
        "Lixeira",
        "Prullenbak",
        "Kosz",
    )
)

PHOTO_EXTENSIONS = frozenset(
    "jpg jpeg png gif webp avif heic heif tif tiff bmp "
    "cr2 cr3 crw nef nrw arw sr2 srf dng orf rw2 raf srw pef raw x3f".split()
)
VIDEO_EXTENSIONS = frozenset(
    "mp4 mov m4v mpg mpeg mkv mod mmv avi divx tod wmv asf 3gp 3g2 m2t m2ts mts".split()
)
MEDIA_EXTENSIONS = PHOTO_EXTENSIONS | VIDEO_EXTENSIONS

# Characters a CIFS server (and so a Windows file system behind it) refuses.
ILLEGAL = frozenset('<>:"/\\|?*')
RESERVED = frozenset(["CON", "PRN", "AUX", "NUL"] + [f"{p}{n}" for p in ("COM", "LPT") for n in range(1, 10)])
BIDI = frozenset("‪‫‬‭‮⁦⁧⁨⁩")


def digest(value):
    """A short stable mark of a text (an album, a name): 20 hex characters."""
    return hashlib.sha256(str(value).encode("utf-8", "surrogateescape")).hexdigest()[:20]


def _cut(text, limit):
    return text.encode("utf-8", "replace")[:limit].decode("utf-8", "ignore")


def decode_name(raw):
    """The text of a raw entry name and whether bytes that were not UTF-8 had to be replaced (`bytes`, or a `str` that
    holds escaped bytes the way `tarfile` gives them)."""
    if isinstance(raw, str):
        try:
            raw.encode("utf-8")
            return raw, False
        except UnicodeEncodeError:
            raw = raw.encode("utf-8", "surrogateescape")
    try:
        return raw.decode("utf-8"), False
    except UnicodeDecodeError:
        return raw.decode("utf-8", "replace"), True


def _is_control(char):
    code = ord(char)
    return code < 32 or 127 <= code <= 159


def clean_name(raw):
    """A relative path made of safe components, or None (spec 6.1, row "Name").

    Refused: absolute paths, `.`/`..`/empty components, backslashes, control characters, a total over 1024 bytes, a component
    over 255 bytes, more than 12 components. Bidi controls are removed.
    """
    text, _replaced = decode_name(raw)
    if not text or "\\" in text or text.startswith("/"):
        return None
    if len(text.encode("utf-8", "replace")) > NAME_BYTES:
        return None
    parts = text.split("/")
    if len(parts) > DEPTH:
        return None
    out = []
    for part in parts:
        if part in ("", ".", ".."):
            return None
        if any(_is_control(c) for c in part):
            return None
        part = "".join(c for c in part if c not in BIDI)
        if not part or part in (".", ".."):
            return None
        if len(part.encode("utf-8", "replace")) > COMPONENT_BYTES:
            return None
        out.append(part)
    return "/".join(out)


def safe_name(name, mark=""):
    """A file name every supported file system takes (the iCloud archive's rule). `mark` sets apart two items whose names would
    collide."""
    text = str(name).encode("utf-8", "replace").decode("utf-8")
    text = "".join("_" if c in ILLEGAL or ord(c) < 32 or ord(c) == 127 else c for c in text)
    text = text.rstrip(" .") or "_"
    if text.split(".")[0].upper() in RESERVED:
        text = "_" + text
    stem, dot, extension = text.rpartition(".")
    if not dot or not stem or len(extension.encode()) > 20:
        stem, extension = text, ""
    tail = (f"~{mark}" if mark else "") + (f".{extension}" if extension else "")
    return (_cut(stem, SAFE_NAME_BYTES - len(tail.encode())).rstrip(" .") or "_") + tail


def safe_folder(rel):
    """The folder of an entry as neo's own path: each component made safe, nothing from the archive used as it is."""
    return "/".join(safe_name(part) for part in rel.split("/")) if rel else ""


def extension_of(name):
    """The extension of a file name in lower case without the dot ('' when there is none)."""
    stem, dot, extension = name.rpartition(".")
    return extension.lower() if dot and stem and len(extension) <= 20 else ""


def display(text, limit=200):
    """Text for a page or a CSV: control and format characters (bidi controls) removed, cut with an ellipsis."""
    text = "".join(" " if c in "\t\n\r\x0b\x0c\x85  " else c for c in str(text))
    text = "".join(c for c in text if unicodedata.category(c) not in ("Cc", "Cf", "Cs", "Zl", "Zp"))
    text = " ".join(text.split())
    return text if len(text) <= limit else text[: max(limit - 1, 0)] + "…"


def utf16_units(text):
    """A text as UTF-16 code units (bytes of 2 each): Google cuts names by these."""
    return text.encode("utf-16-le", "surrogatepass")


# ---- JSON ----


def _depth_ok(data, limit):
    depth = 0
    in_string = False
    escaped = False
    for byte in data:
        if in_string:
            if escaped:
                escaped = False
            elif byte == 0x5C:
                escaped = True
            elif byte == 0x22:
                in_string = False
        elif byte == 0x22:
            in_string = True
        elif byte == 0x7B or byte == 0x5B:
            depth += 1
            if depth > limit:
                return False
        elif byte == 0x7D or byte == 0x5D:
            depth -= 1
    return True


def _refuse_constant(_name):
    raise ValueError("not JSON")


def _within_limits(value, max_keys, max_string):
    keys = 0
    stack = [value]
    while stack:
        item = stack.pop()
        if isinstance(item, dict):
            keys += len(item)
            if keys > max_keys:
                return False
            for key, child in item.items():
                if len(key) > max_string:
                    return False
                stack.append(child)
        elif isinstance(item, list):
            keys += len(item)
            if keys > max_keys:
                return False
            stack.extend(item)
        elif isinstance(item, str) and len(item) > max_string:
            return False
    return True


def load_json(data, cap=JSON_BYTES, max_depth=JSON_DEPTH, max_keys=JSON_KEYS, max_string=JSON_STRING):
    """The value of a JSON document, or None when it is over the size cap, nested deeper than `max_depth` (a linear scan before
    parsing), holds more than `max_keys` keys and items, a string over `max_string`, `NaN`/`Infinity`, or is not JSON."""
    if not isinstance(data, (bytes, bytearray)) or len(data) > cap:
        return None
    if not _depth_ok(data, max_depth):
        return None
    try:
        value = json.loads(bytes(data).decode("utf-8"), parse_constant=_refuse_constant)
    except (ValueError, RecursionError, UnicodeDecodeError):
        return None
    return value if _within_limits(value, max_keys, max_string) else None


# ---- times and places ----

EARLIEST = -2208988800  # 1900-01-01
DAY = 86400


def _number(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = float(value)
    elif isinstance(value, str) and 0 < len(value) <= 40:
        try:
            number = float(value)
        except ValueError:
            return None
    else:
        return None
    return number if math.isfinite(number) else None


def valid_time(value, now=None):
    """Epoch seconds (a number or a numeric string) between 1900-01-01 and now + 1 day, else None."""
    number = _number(value)
    if number is None:
        return None
    seconds = int(number)
    limit = int(now if now is not None else time.time()) + DAY
    return seconds if EARLIEST <= seconds <= limit else None


def valid_place(lat, lon):
    """`(lat, lon)` when both are in range and not (0, 0), else None."""
    a, b = _number(lat), _number(lon)
    if a is None or b is None or not (-90 <= a <= 90) or not (-180 <= b <= 180):
        return None
    if a == 0 and b == 0:
        return None
    return a, b


# ---- what a file is, by its first bytes (spec 6.1, row "What is kept"): `(kind, family)` or None ----

_STILL_BRANDS = frozenset(
    [b"heic", b"heix", b"hevc", b"hevx", b"heim", b"heis", b"hevm", b"hevs", b"mif1", b"msf1", b"avif", b"avis", b"crx "]
)


def sniff(head):
    """`("photo" | "video", family)` by magic bytes, or None when the bytes say nothing neo keeps."""
    head = bytes(head[:32])
    if head[:3] == b"\xff\xd8\xff":
        return "photo", "jpeg"
    if head[:8] == b"\x89PNG\r\n\x1a\n":
        return "photo", "png"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return "photo", "gif"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "photo", "webp"
    if head[:4] == b"RIFF" and head[8:12] == b"AVI ":
        return "video", "riff"
    if head[:4] in (b"II*\x00", b"MM\x00*", b"IIRO", b"IIU\x00", b"FUJI"):
        return "photo", "tiff"
    if head[:2] == b"BM" and len(head) >= 14 and head[6:10] == b"\x00\x00\x00\x00":
        return "photo", "bmp"
    if head[4:8] == b"ftyp":
        brand = head[8:12]
        if brand in _STILL_BRANDS:
            return "photo", "heic"
        return "video", "bmff"
    if head[:4] == b"\x1a\x45\xdf\xa3":
        return "video", "mkv"
    if head[:8] == b"\x30\x26\xb2\x75\x8e\x66\xcf\x11":
        return "video", "asf"
    if head[:4] in (b"\x00\x00\x01\xba", b"\x00\x00\x01\xb3"):
        return "video", "mpeg"
    return None
