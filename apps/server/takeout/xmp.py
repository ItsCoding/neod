"""The XMP sidecar neo writes next to a picture (spec 9.2): a fixed template (`make`) and a patcher (`patch`) for the one that is
already there (pyicloud's, with Apple's date). Immich reads the sidecar before the file's own tags, so a repair is the corrected
sidecar plus a "refresh metadata" job.

Everything that is read is untrusted bytes: at most 256 KiB, defusedxml with no DTD and no entity, at most 20,000 elements. Whatever
is not a date, a place or a description is kept as it is (in meaning: the XML is written again; a namespace the file declares that
neo does not know gets a generated prefix). The patch
logic is copied into the iCloud worker (`apps/server/icloud/overrides.py`, the two images share no file); a test holds both to
the same bytes.
"""

import datetime
import xml.etree.ElementTree as ET

import defusedxml.ElementTree as safe_xml
from defusedxml import DefusedXmlException

CAP = 256 * 1024
ELEMENTS = 20_000
DESCRIPTION_CHARS = 2000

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

# the date tags Immich reads, in the order it prefers them (spec 1.1): set to the best date, whichever form (attribute or element)
# they are in; the first three are made when they are missing
DATE_TAGS = (("exif", "DateTimeOriginal"), ("xmp", "CreateDate"), ("photoshop", "DateCreated"))
# set only where they are already there (they would otherwise keep the old date)
DATE_IF_PRESENT = (("exif", "DateTimeDigitized"),)
# a fraction or an offset of the old date would be added to the new one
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
    """`text` with the characters XML cannot hold left out (control characters, lone surrogates), cut to `limit` characters."""
    return "".join(c for c in str(text)[: limit * 2] if _valid_char(c))[:limit]


def format_date(date, offset):
    """`2020-05-10T12:34:56+02:00` for epoch seconds `date` and an offset in seconds east of UTC. ValueError out of range."""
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
    """The XMP form `47,30.5000N` (degrees, minutes with a decimal part, hemisphere)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value != value or abs(value) > 180:
        raise ValueError("not a coordinate")
    hemisphere = negative if value < 0 else positive
    degrees = int(abs(value))
    minutes = (abs(value) - degrees) * 60
    return f"{degrees},{minutes:.6f}{hemisphere}"


def _parse(data):
    if not isinstance(data, (bytes, bytearray)) or len(data) > CAP:
        raise ValueError("not XMP neo reads")
    try:
        root = safe_xml.fromstring(bytes(data), forbid_dtd=True)
    except (DefusedXmlException, ET.ParseError, ValueError, RecursionError) as error:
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
    """`value` into every place `key` is (an attribute or an element, in any description); made as an attribute of the first
    description when it is nowhere and `create`. Returns whether it was there."""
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
    """The XMP `existing` with `change` applied: `date` (epoch seconds) with `offset` (seconds east of UTC) into every date tag
    Immich reads, `lat` and `lon` and `description` when they are given (not None). Everything else stays. ValueError for
    what is not XMP neo reads, for a change out of range and for a result over 256 KiB."""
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


def build(existing, change):
    """The sidecar for `change`: `existing` patched, or (None: the picture has no sidecar yet) the template with the change."""
    return patch(TEMPLATE if existing is None else existing, change)


def make(date, offset, lat=None, lon=None, description=None):
    """A new sidecar from the fixed template: the best date with its offset, a place and a description when they are given."""
    return patch(TEMPLATE, {"date": date, "offset": offset, "lat": lat, "lon": lon, "description": description})


def dates(existing):
    """`[(tag, text), ...]` of the date tags of the sidecar Immich reads (in the order of the file; attribute or element form)."""
    root = _parse(existing)
    wanted = {_key(p, l): l for p, l in DATE_TAGS + DATE_IF_PRESENT}
    found = []
    for element in root.iter():
        if element.tag in wanted and element.text and element.text.strip():
            found.append((wanted[element.tag], element.text.strip()))
        for name, value in element.attrib.items():
            if name in wanted:
                found.append((wanted[name], value))
    return found
