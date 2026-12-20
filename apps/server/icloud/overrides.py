"""Corrections of the Google Photos import (spec 9.4, D13): `.neo/overrides.json` of the archive, `{"version": 1, "assets": {<asset key>: entry}}`,
written by neo's Takeout worker (`apps/server/takeout`) and only read here. `<asset key>` is the digest of the asset's id, the stem of its
file name in the archive. An entry holds `date` (epoch seconds) with `offset` (seconds east of UTC), `lat` and `lon`, `description`, and
`apply` (which repair made it); each field is optional.

When the worker makes the XMP of a picture it patches it the way the repair patched the file (`patch`), so that the next run of this worker
does not put Apple's date back and the file keeps the same bytes (no rewrite). The file is read once per run with caps; one that cannot
be read is one line in the log and no correction, never a failed run.

`patch` is a copy of `apps/server/takeout/xmp.py`'s (the two images share no file): `tests/takeout-worker/test_xmp.py` holds both to the
same bytes for the same input. The XMP given here is pyicloud's own output, made off the share a moment ago; it is parsed with the
standard library after a DTD or entity is refused (the Takeout worker uses defusedxml for files it did not make).
"""

import datetime
import json
import os
import stat
import xml.etree.ElementTree as ET

CAP = 256 * 1024
# the same two caps as the Takeout worker's (`apps/server/takeout/overrides.py`), which never writes a file over them
FILE_CAP = 64 * 1024 * 1024
ENTRIES = 500_000
ELEMENTS = 20_000
DESCRIPTION_CHARS = 2000
NAME = "overrides.json"

NS = {
    "x": "adobe:ns:meta/",
    "rdf": "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
    "exif": "http://ns.adobe.com/exif/1.0/",
    "xmp": "http://ns.adobe.com/xap/1.0/",
    "photoshop": "http://ns.adobe.com/photoshop/1.0/",
    "dc": "http://purl.org/dc/elements/1.1/",
    "tiff": "http://ns.adobe.com/tiff/1.0/",
    "xmpMM": "http://ns.adobe.com/xap/1.0/mm/",
    "aux": "http://ns.adobe.com/exif/1.0/aux/",
}
for _prefix, _uri in NS.items():
    ET.register_namespace(_prefix, _uri)

RDF = "{%s}" % NS["rdf"]
XML_LANG = "{http://www.w3.org/XML/1998/namespace}lang"
DATE_TAGS = (("exif", "DateTimeOriginal"), ("xmp", "CreateDate"), ("photoshop", "DateCreated"))
DATE_IF_PRESENT = (("exif", "DateTimeDigitized"),)
DATE_DROP = (
    ("exif", "SubSecTimeOriginal"),
    ("exif", "SubSecTimeDigitized"),
    ("exif", "SubSecTime"),
    ("exif", "OffsetTimeOriginal"),
    ("exif", "OffsetTimeDigitized"),
    ("exif", "OffsetTime"),
)
TEMPLATE = (
    b'<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
    b'<rdf:Description rdf:about="" xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:xmp="http://ns.adobe.com/xap/1.0/"'
    b' xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/"/>'
    b"</rdf:RDF></x:xmpmeta>"
)


def _key(prefix, local):
    return "{%s}%s" % (NS[prefix], local)


def _valid_char(char):
    code = ord(char)
    return code in (0x9, 0xA, 0xD) or 0x20 <= code <= 0xD7FF or 0xE000 <= code <= 0xFFFD or code >= 0x10000


def clean_text(text, limit=DESCRIPTION_CHARS):
    return "".join(c for c in str(text)[: limit * 2] if _valid_char(c))[:limit]


def format_date(date, offset):
    if isinstance(date, bool) or not isinstance(date, int) or isinstance(offset, bool) or not isinstance(offset, int):
        raise ValueError("date and offset are whole numbers")
    if abs(offset) >= 24 * 3600:
        raise ValueError("offset out of range")
    try:
        wall = datetime.datetime(1970, 1, 1) + datetime.timedelta(seconds=date + offset)
    except OverflowError as error:
        raise ValueError("date out of range") from error
    if not 1900 <= wall.year <= 2200:
        raise ValueError("date out of range")
    sign = "-" if offset < 0 else "+"
    minutes = abs(offset) // 60
    return wall.strftime("%Y-%m-%dT%H:%M:%S") + f"{sign}{minutes // 60:02d}:{minutes % 60:02d}"


def format_coordinate(value, positive, negative):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value != value or abs(value) > 180:
        raise ValueError("not a coordinate")
    hemisphere = negative if value < 0 else positive
    degrees = int(abs(value))
    minutes = (abs(value) - degrees) * 60
    return f"{degrees},{minutes:.6f}{hemisphere}"


def _parse(data):
    if not isinstance(data, (bytes, bytearray)) or len(data) > CAP:
        raise ValueError("not XMP neo reads")
    if b"<!DOCTYPE" in data or b"<!ENTITY" in data:
        raise ValueError("not XMP neo reads")
    try:
        root = ET.fromstring(bytes(data))
    except (ET.ParseError, ValueError, RecursionError) as error:
        raise ValueError("not XMP neo reads") from error
    for number, _element in enumerate(root.iter()):
        if number >= ELEMENTS:
            raise ValueError("too many elements")
    return root


def _descriptions(root):
    found = list(root.iter(RDF + "Description"))
    if found:
        return found
    holder = root if root.tag == RDF + "RDF" else next(root.iter(RDF + "RDF"), None)
    if holder is None:
        raise ValueError("not XMP neo reads")
    created = ET.SubElement(holder, RDF + "Description")
    created.set(RDF + "about", "")
    return [created]


def _set(descriptions, key, value, create):
    there = False
    for d in descriptions:
        if key in d.attrib:
            d.attrib[key] = value
            there = True
        for child in d:
            if child.tag == key:
                for sub in list(child):
                    child.remove(sub)
                child.attrib.clear()
                child.text = value
                there = True
    if not there and create:
        descriptions[0].set(key, value)
    return there


def _drop(descriptions, key):
    for d in descriptions:
        d.attrib.pop(key, None)
        for child in [c for c in d if c.tag == key]:
            d.remove(child)


def patch(existing, change):
    """The XMP `existing` with `change` (`date`, `offset`, `lat`, `lon`, `description`; each optional) applied. ValueError for what cannot be."""
    root = _parse(existing)
    descriptions = _descriptions(root)
    date = change.get("date")
    if date is not None:
        text = format_date(date, change.get("offset"))
        for prefix, local in DATE_TAGS:
            _set(descriptions, _key(prefix, local), text, True)
        for prefix, local in DATE_IF_PRESENT:
            _set(descriptions, _key(prefix, local), text, False)
        for prefix, local in DATE_DROP:
            _drop(descriptions, _key(prefix, local))
    lat, lon = change.get("lat"), change.get("lon")
    if lat is not None and lon is not None:
        if not (-90 <= lat <= 90 and -180 <= lon <= 180) or (lat == 0 and lon == 0):
            raise ValueError("not a place")
        _set(descriptions, _key("exif", "GPSLatitude"), format_coordinate(lat, "N", "S"), True)
        _set(descriptions, _key("exif", "GPSLongitude"), format_coordinate(lon, "E", "W"), True)
    description = change.get("description")
    if description is not None:
        text = clean_text(description)
        _drop(descriptions, _key("dc", "description"))
        if text:
            holder = ET.SubElement(descriptions[0], _key("dc", "description"))
            alt = ET.SubElement(holder, RDF + "Alt")
            item = ET.SubElement(alt, RDF + "li")
            item.set(XML_LANG, "x-default")
            item.text = text
    out = ET.tostring(root, encoding="utf-8", xml_declaration=True)
    if len(out) > CAP:
        raise ValueError("the result is too large")
    return out


# ---- the file ----


def _whole_number(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and value == value


def entry_of(raw):
    """The correction of one asset from what the file says, or None when it holds nothing usable. Anything that is not the right type is
    left out; a date needs its offset."""
    if not isinstance(raw, dict):
        return None
    out = {}
    if _whole_number(raw.get("date")) and _whole_number(raw.get("offset")):
        out["date"], out["offset"] = raw["date"], raw["offset"]
    if _number(raw.get("lat")) and _number(raw.get("lon")):
        out["lat"], out["lon"] = raw["lat"], raw["lon"]
    if isinstance(raw.get("description"), str):
        out["description"] = raw["description"]
    return out or None


def load(meta_dir, log=lambda message: None):
    """`{asset key: correction}` from `<meta_dir>/overrides.json`: read once, never through a link, at most 64 MiB and 500,000 entries.
    No file is no corrections; one that cannot be read is one line in the log and no corrections."""
    path = os.path.join(meta_dir, NAME)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0))
    except FileNotFoundError:
        return {}
    except OSError as error:
        log(f"The corrections of the Google Photos import were not read (errno {error.errno or 0})")
        return {}
    try:
        with os.fdopen(fd, "rb") as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > FILE_CAP:
                log("The corrections of the Google Photos import were not read (not a plain file or too large)")
                return {}
            document = json.loads(handle.read(FILE_CAP + 1))
    except (OSError, ValueError, RecursionError):
        log("The corrections of the Google Photos import were not read (the file is damaged)")
        return {}
    assets = document.get("assets") if isinstance(document, dict) else None
    if not isinstance(assets, dict) or len(assets) > ENTRIES:
        log("The corrections of the Google Photos import were not read (the file is not in the expected shape)")
        return {}
    out = {}
    for key, raw in assets.items():
        entry = entry_of(raw)
        if isinstance(key, str) and entry is not None:
            out[key] = entry
    return out


def corrected(data, entry):
    """pyicloud's XMP `data` with the correction `entry` applied; `data` itself when there is none or it cannot be (the caller logs
    nothing that names the asset)."""
    if not entry:
        return data, True
    try:
        return patch(data, entry), True
    except ValueError:
        return data, False
