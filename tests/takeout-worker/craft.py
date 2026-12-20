"""Archives made at test time, hostile ones included: nothing binary is checked in. Never run by the worker."""

import gzip
import io
import struct
import tarfile
import zipfile
import zlib
from pathlib import Path


class RawZip:
    """A zip written by hand, so that a test can say anything: raw names, flags, modes, sizes that lie, entries that share data."""

    def __init__(self):
        self.entries = []

    def add(
        self,
        name,
        data=b"",
        method=0,
        flags=0x800,
        mode=None,
        create_system=3,
        crc=None,
        usize=None,
        csize=None,
        raw=None,
        share=None,
    ):
        name_bytes = name if isinstance(name, bytes) else name.encode("utf-8")
        if raw is None:
            if method == 8:
                comp = zlib.compressobj(9, zlib.DEFLATED, -15)
                raw = comp.compress(data) + comp.flush()
            else:
                raw = data
        self.entries.append(
            {
                "name": name_bytes,
                "raw": raw,
                "method": method,
                "flags": flags,
                "attr": (mode << 16) if mode is not None else 0,
                "system": create_system,
                "crc": zlib.crc32(data) if crc is None else crc,
                "usize": len(data) if usize is None else usize,
                "csize": len(raw) if csize is None else csize,
                "share": share,
            }
        )
        return self

    def build(self, truncate_directory=False, comment=b""):
        out = io.BytesIO()
        offsets = []
        for i, e in enumerate(self.entries):
            if e["share"] is not None:
                offsets.append(offsets[e["share"]])
                continue
            offsets.append(out.tell())
            out.write(
                struct.pack(
                    "<IHHHHHIIIHH",
                    0x04034B50,
                    20,
                    e["flags"],
                    e["method"],
                    0,
                    0x21,
                    e["crc"],
                    e["csize"],
                    e["usize"],
                    len(e["name"]),
                    0,
                )
            )
            out.write(e["name"])
            out.write(e["raw"])
        directory_at = out.tell()
        for e, offset in zip(self.entries, offsets):
            out.write(
                struct.pack(
                    "<IHHHHHHIIIHHHHHII",
                    0x02014B50,
                    (e["system"] << 8) | 20,
                    20,
                    e["flags"],
                    e["method"],
                    0,
                    0x21,
                    e["crc"],
                    e["csize"],
                    e["usize"],
                    len(e["name"]),
                    0,
                    0,
                    0,
                    0,
                    e["attr"],
                    offset,
                )
            )
            out.write(e["name"])
        size = out.tell() - directory_at
        if truncate_directory:
            return out.getvalue()[:directory_at]
        out.write(struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, len(self.entries), len(self.entries), size, directory_at, len(comment)))
        out.write(comment)
        return out.getvalue()

    def write(self, path, **kw):
        Path(path).write_bytes(self.build(**kw))
        return Path(path)


def zip_part(path, files, method=zipfile.ZIP_DEFLATED):
    """A normal zip of `{name: bytes}`."""
    with zipfile.ZipFile(path, "w", method) as zf:
        for name, data in files.items():
            zf.writestr(name, data)
    return Path(path)


def tar_part(path, members, gz=True):
    """A tar (gzip by default) of `[(name, bytes | dict)]`; a dict is `{"type": tarfile.SYMTYPE, "link": "x", "data": b""}`."""
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.GNU_FORMAT, encoding="utf-8", errors="surrogateescape") as tf:
        for name, what in members:
            info = tarfile.TarInfo(name)
            if isinstance(what, dict):
                info.type = what.get("type", tarfile.REGTYPE)
                info.linkname = what.get("link", "")
                data = what.get("data", b"")
                info.pax_headers = what.get("pax", {})
            else:
                data = what
            info.size = len(data) if (info.type in (tarfile.REGTYPE, tarfile.AREGTYPE)) else 0
            info.mtime = 1_500_000_000
            tf.addfile(info, io.BytesIO(data) if info.size else None)
    body = raw.getvalue()
    Path(path).write_bytes(gzip.compress(body) if gz else body)
    return Path(path)


def pax_tar(path, comment_bytes, gz=True):
    """A tar whose first member carries a pax extended header of `comment_bytes` bytes."""
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.PAX_FORMAT) as tf:
        info = tarfile.TarInfo("Takeout/Google Photos/Photos from 2015/a.jpg")
        info.size = 3
        info.pax_headers = {"comment": "x" * comment_bytes}
        tf.addfile(info, io.BytesIO(b"abc"))
    body = raw.getvalue()
    Path(path).write_bytes(gzip.compress(body) if gz else body)
    return Path(path)


def sparse_tar(path):
    """A tar with one member whose type flag is GNU sparse ('S')."""
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.GNU_FORMAT) as tf:
        info = tarfile.TarInfo("Takeout/Google Photos/Photos from 2015/sparse.jpg")
        info.size = 4
        tf.addfile(info, io.BytesIO(b"abcd"))
    body = bytearray(raw.getvalue())
    body[156] = ord("S")
    body[148:156] = b"        "
    checksum = sum(body[:512])
    body[148:156] = f"{checksum:06o}\0 ".encode()
    Path(path).write_bytes(gzip.compress(bytes(body)))
    return Path(path)


def takeout_files(**extra):
    """A small Google Takeout in English: two photos, one video, their sidecars and an album with a copy of a photo."""
    jpeg = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00" + b"A" * 400 + b"\xff\xd9"
    other = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00" + b"B" * 300 + b"\xff\xd9"
    video = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + b"V" * 200
    base = "Takeout/Google Photos"
    files = {
        "Takeout/archive_browser.html": b"<html>",
        f"{base}/Photos from 2015/IMG_0001.jpg": jpeg,
        f"{base}/Photos from 2015/IMG_0001.jpg.json": b'{"title":"IMG_0001.jpg","photoTakenTime":{"timestamp":"1420070400"},"geoData":{"latitude":47.5,"longitude":8.5}}',
        f"{base}/Photos from 2015/IMG_0002.jpg": other,
        f"{base}/Photos from 2015/IMG_0002.jpg.json": b'{"title":"IMG_0002.jpg","photoTakenTime":{"timestamp":"1420070500"}}',
        f"{base}/Photos from 2016/VID_0003.mp4": video,
        f"{base}/Photos from 2016/VID_0003.mp4.json": b'{"title":"VID_0003.mp4","photoTakenTime":{"timestamp":"1451606400"}}',
        f"{base}/Trip/metadata.json": b'{"title":"Trip to Rome"}',
        f"{base}/Trip/IMG_0001.jpg": jpeg,
        f"{base}/Trip/IMG_0001.jpg.json": b'{"title":"IMG_0001.jpg","photoTakenTime":{"timestamp":"1420070400"}}',
        "Takeout/Google Calendar/calendar.ics": b"BEGIN:VCALENDAR",
    }
    files.update(extra)
    return files


# ---- pictures and videos with metadata inside ----


def _entry(tag, kind, count, payload):
    return (tag, kind, count, payload)


def _ascii(text):
    return text.encode("ascii") + b"\x00"


def _rational(values):
    return b"".join(struct.pack("<II", n, d) for n, d in values)


def _ifd_size(entries):
    size = 2 + 12 * len(entries) + 4
    for _tag, _kind, _count, payload in entries:
        if len(payload) > 4:
            size += len(payload) + (len(payload) & 1)
    return size


def _ifd(entries, offset):
    """An IFD (little endian) placed at `offset` of the TIFF; the data that does not fit in 4 bytes follows it."""
    entries = sorted(entries, key=lambda e: e[0])
    head = struct.pack("<H", len(entries))
    data = b""
    data_at = offset + 2 + 12 * len(entries) + 4
    body = b""
    for tag, kind, count, payload in entries:
        if len(payload) <= 4:
            body += struct.pack("<HHI", tag, kind, count) + payload.ljust(4, b"\x00")
        else:
            body += struct.pack("<HHII", tag, kind, count, data_at + len(data))
            data += payload + (b"\x00" if len(payload) & 1 else b"")
    return head + body + struct.pack("<I", 0) + data


def exif_tiff(
    original=None,
    digitized=None,
    offset=None,
    subsec=None,
    lat=None,
    lon=None,
    description=None,
    size=None,
):
    """A TIFF structure with EXIF: dates as `YYYY:MM:DD HH:MM:SS`, `offset` as `+02:00`, `lat`/`lon` as
    `(ref, (deg, min, sec) as floats)`, `size` as (width, height)."""
    ifd0 = []
    exif = []
    gps = []
    if description is not None:
        ifd0.append(_entry(0x010E, 2, len(description) + 1, _ascii(description)))
    if original:
        exif.append(_entry(0x9003, 2, 20, _ascii(original)))
    if digitized:
        exif.append(_entry(0x9004, 2, 20, _ascii(digitized)))
    if offset:
        exif.append(_entry(0x9011, 2, len(offset) + 1, _ascii(offset)))
    if subsec:
        exif.append(_entry(0x9291, 2, len(subsec) + 1, _ascii(subsec)))
    if size:
        exif.append(_entry(0xA002, 4, 1, struct.pack("<I", size[0])))
        exif.append(_entry(0xA003, 4, 1, struct.pack("<I", size[1])))
    if lat:
        gps.append(_entry(0x0001, 2, 2, _ascii(lat[0])))
        gps.append(_entry(0x0002, 5, 3, _rational([(int(round(v * 1000)), 1000) for v in lat[1]])))
    if lon:
        gps.append(_entry(0x0003, 2, 2, _ascii(lon[0])))
        gps.append(_entry(0x0004, 5, 3, _rational([(int(round(v * 1000)), 1000) for v in lon[1]])))
    # the pointers are LONG values; their targets follow IFD0 in the order exif, gps
    pointers = []
    if exif:
        pointers.append([0x8769, "exif"])
    if gps:
        pointers.append([0x8825, "gps"])
    placeholder = ifd0 + [_entry(tag, 4, 1, struct.pack("<I", 0)) for tag, _ in pointers]
    at = 8 + _ifd_size(placeholder)
    where = {}
    if exif:
        where["exif"] = at
        at += _ifd_size(exif)
    if gps:
        where["gps"] = at
    ifd0 += [_entry(tag, 4, 1, struct.pack("<I", where[name])) for tag, name in pointers]
    out = b"II*\x00" + struct.pack("<I", 8) + _ifd(ifd0, 8)
    if exif:
        out += _ifd(exif, where["exif"])
    if gps:
        out += _ifd(gps, where["gps"])
    return out


def exif_jpeg(extra_xmp=b"", frame=(640, 480), **kw):
    """A JPEG that is only its markers: SOI, APP1 (EXIF, and XMP when given), SOF0, EOI."""
    tiff = exif_tiff(**kw)
    app1 = b"Exif\x00\x00" + tiff
    out = b"\xff\xd8" + b"\xff\xe1" + struct.pack(">H", len(app1) + 2) + app1
    if extra_xmp:
        xmp = b"http://ns.adobe.com/xap/1.0/\x00" + extra_xmp
        out += b"\xff\xe1" + struct.pack(">H", len(xmp) + 2) + xmp
    width, height = frame
    out += b"\xff\xc0" + struct.pack(">HBHHB", 11, 8, height, width, 1) + b"\x01\x11\x00"
    return out + b"\xff\xd9"


def box(kind, payload=b""):
    kind = kind if isinstance(kind, bytes) else kind.encode("latin-1")
    return struct.pack(">I", 8 + len(payload)) + kind + payload


def full_box(kind, payload=b"", version=0, flags=0):
    return box(kind, struct.pack(">I", (version << 24) | flags) + payload)


def heic(width=4032, height=3024, **kw):
    """A HEIC that is only its boxes: ftyp, meta (Exif item, ispe), mdat with the EXIF item."""
    tiff = exif_tiff(**kw)
    item = struct.pack(">I", 6) + b"Exif\x00\x00" + tiff
    ftyp = box("ftyp", b"heic" + struct.pack(">I", 0) + b"mif1")
    infe = full_box("infe", struct.pack(">HH", 1, 0) + b"Exif" + b"Exif\x00", version=2)
    iinf = full_box("iinf", struct.pack(">H", 1) + infe)
    ispe = full_box("ispe", struct.pack(">II", width, height))
    iprp = box("iprp", box("ipco", ispe))
    hdlr = full_box("hdlr", b"\x00" * 4 + b"pict" + b"\x00" * 12 + b"\x00")
    pitm = full_box("pitm", struct.pack(">H", 1))

    def meta(offset):
        iloc = full_box("iloc", bytes([0x44, 0x00]) + struct.pack(">H", 1) + struct.pack(">HHH", 1, 0, 1) + struct.pack(">II", offset, len(item)))
        return full_box("meta", hdlr + pitm + iinf + iloc + iprp)

    probe = len(ftyp) + len(meta(0)) + 8
    return ftyp + meta(probe) + box("mdat", item)


MAC_EPOCH = 2082844800


def mvhd(created=None, timescale=1000, duration=5000, version=0):
    if version == 0:
        body = struct.pack(">IIII", created or 0, 0, timescale, duration) + b"\x00" * 80
    else:
        body = struct.pack(">QQIQ", created or 0, 0, timescale, duration) + b"\x00" * 80
    return full_box("mvhd", body, version=version)


def apple_meta(creationdate=None, location=None):
    keys, items = [], []
    for key, value in (("com.apple.quicktime.creationdate", creationdate), ("com.apple.quicktime.location.ISO6709", location)):
        if value is None:
            continue
        keys.append(key)
        data = box("data", struct.pack(">II", 1, 0) + value.encode())
        items.append(box(struct.pack(">I", len(keys)), data))
    key_boxes = b"".join(struct.pack(">I", 8 + len(k)) + b"mdta" + k.encode() for k in keys)
    return full_box("meta", box("hdlr", b"\x00" * 8 + b"mdta" + b"\x00" * 13) + full_box("keys", struct.pack(">I", len(keys)) + key_boxes) + box("ilst", b"".join(items)))


def mp4(created_unix=None, duration=5000, creationdate=None, location=None, xyz=None, moov_last=True, version=0, filler=0, nest=0, many=0):
    """A video that is only its boxes. `moov_last` puts the movie box after a `mdat` of `filler` bytes, like a phone does."""
    ftyp = box("ftyp", b"isom" + struct.pack(">I", 0x200) + b"isomiso2mp41")
    parts = [mvhd(None if created_unix is None else created_unix + MAC_EPOCH, 1000, duration, version)]
    if xyz:
        parts.append(box("udta", box(b"\xa9xyz", struct.pack(">HH", len(xyz), 0x15C7) + xyz.encode())))
    if creationdate or location:
        parts.append(apple_meta(creationdate, location))
    for _ in range(many):
        parts.append(box("free"))
    if nest:
        deep = box("udta")
        for _ in range(nest - 1):
            deep = box("udta", deep)
        parts.append(deep)
    inner = b"".join(parts)
    moov = box("moov", inner)
    mdat = box("mdat", b"\x00" * filler)
    return ftyp + (mdat + moov if moov_last else moov + mdat)
