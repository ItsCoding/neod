import calendar
import importlib.util
import os
import random
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import icloud
import overrides as ov
import xmp

FUZZ = int(os.environ.get("TAKEOUT_FUZZ", "400"))


def epoch(y, mo, d, h=0, mi=0, s=0):
    return calendar.timegm((y, mo, d, h, mi, s, 0, 0, 0))


# what pyicloud writes, as far as the audit's tests know it: the date as attributes of one description, and a description as an element
ICLOUD_XMP = (
    b'<?xpacket begin="\xef\xbb\xbf" id="W5M0MpCehiHzreSzNTczkc9d"?>'
    b'<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
    b'<rdf:Description rdf:about="" xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:xmp="http://ns.adobe.com/xap/1.0/"'
    b' xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:custom="urn:example:custom"'
    b' exif:DateTimeOriginal="2024-12-01T10:00:00+00:00" xmp:CreateDate="2024-12-01T10:00:00" exif:SubSecTimeOriginal="123"'
    b' exif:OffsetTimeOriginal="+00:00" custom:Keep="yes" xmp:Rating="3">'
    b'<dc:description><rdf:Alt><rdf:li xml:lang="x-default">Old words</rdf:li></rdf:Alt></dc:description>'
    b"<exif:DateTimeDigitized>2024-12-01T10:00:00</exif:DateTimeDigitized>"
    b"</rdf:Description></rdf:RDF></x:xmpmeta>"
)
WHEN = epoch(2020, 5, 10, 10, 34, 56)


class Make(unittest.TestCase):
    def test_a_made_sidecar_reads_back_as_the_audit_reads_it(self):
        data = xmp.make(WHEN, 7200, 47.5083, 8.5, "Sunset")
        got = icloud.parse_xmp(data)
        self.assertEqual(got["date"], WHEN)
        self.assertAlmostEqual(got["lat"], 47.5083, places=4)
        self.assertAlmostEqual(got["lon"], 8.5, places=4)
        self.assertEqual(got["description"], "Sunset")

    def test_the_date_is_in_every_tag_immich_reads_with_the_offset(self):
        tags = dict(xmp.dates(xmp.make(WHEN, 7200)))
        self.assertEqual(tags, {name: "2020-05-10T12:34:56+02:00" for name in ("DateTimeOriginal", "CreateDate", "DateCreated")})

    def test_a_negative_offset_and_the_hemispheres(self):
        data = xmp.make(WHEN, -(5 * 3600 + 1800), -33.9, -70.65)
        self.assertEqual(dict(xmp.dates(data))["DateTimeOriginal"], "2020-05-10T05:04:56-05:30")
        got = icloud.parse_xmp(data)
        self.assertAlmostEqual(got["lat"], -33.9, places=4)
        self.assertAlmostEqual(got["lon"], -70.65, places=4)
        self.assertIn(b"S", data)
        self.assertIn(b"W", data)

    def test_a_description_with_markup_quotes_and_control_characters_is_text(self):
        text = 'a <b>&amp;</b> "q" \'s\' \x00\x01\x1f tab\t line\nend \ud800 x'
        data = xmp.make(WHEN, 0, description=text)
        self.assertNotIn(b"<b>", data)
        # the whole text is in the file, cleaned of what XML cannot hold
        root = xmp._parse(data)
        item = next(root.iter(xmp.RDF + "li"))
        self.assertEqual(item.text, 'a <b>&amp;</b> "q" \'s\'  tab\t line\nend  x')

    def test_a_description_is_cut_at_2000_characters(self):
        data = xmp.make(WHEN, 0, description="x" * 5000)
        item = next(xmp._parse(data).iter(xmp.RDF + "li"))
        self.assertEqual(len(item.text), 2000)

    def test_a_date_out_of_range_or_not_a_number_is_refused(self):
        for date, offset in ((-(10**12), 0), (10**12, 0), (1.5, 0), (True, 0), (WHEN, 86400), (WHEN, None)):
            with self.subTest(date=date, offset=offset):
                with self.assertRaises(ValueError):
                    xmp.make(date, offset)

    def test_a_place_out_of_range_is_refused(self):
        for lat, lon in ((91, 0), (0, 181), (0, 0), (float("nan"), 1)):
            with self.subTest(lat=lat, lon=lon):
                with self.assertRaises(ValueError):
                    xmp.make(WHEN, 0, lat, lon)


class Patch(unittest.TestCase):
    def test_every_date_tag_gets_the_new_date_and_the_old_fraction_and_offset_go(self):
        out = xmp.patch(ICLOUD_XMP, {"date": WHEN, "offset": 3600})
        tags = xmp.dates(out)
        self.assertEqual({v for _, v in tags}, {"2020-05-10T11:34:56+01:00"})
        self.assertEqual({n for n, _ in tags}, {"DateTimeOriginal", "CreateDate", "DateCreated", "DateTimeDigitized"})
        self.assertNotIn(b"SubSecTimeOriginal", out)
        self.assertNotIn(b"OffsetTimeOriginal", out)
        self.assertEqual(icloud.parse_xmp(out)["date"], WHEN)

    def test_everything_else_is_kept(self):
        out = xmp.patch(ICLOUD_XMP, {"date": WHEN, "offset": 0})
        self.assertIn(b"Keep=\"yes\"", out)
        self.assertIn(b'xmp:Rating="3"', out)
        self.assertIn(b"urn:example:custom", out)
        self.assertEqual(icloud.parse_xmp(out)["description"], "Old words")

    def test_a_place_and_a_description_replace_the_old_ones_only_when_given(self):
        out = xmp.patch(ICLOUD_XMP, {"date": None, "lat": 10.5, "lon": 20.25})
        got = icloud.parse_xmp(out)
        self.assertEqual((got["description"], got["date"]), ("Old words", icloud.parse_xmp(ICLOUD_XMP)["date"]))
        self.assertAlmostEqual(got["lat"], 10.5, places=4)
        out = xmp.patch(out, {"description": "New words"})
        self.assertEqual(icloud.parse_xmp(out)["description"], "New words")
        self.assertEqual(out.count(b"New words"), 1)

    def test_patching_twice_gives_the_same_bytes(self):
        change = {"date": WHEN, "offset": 7200, "lat": 1.5, "lon": 2.5, "description": "x"}
        once = xmp.patch(ICLOUD_XMP, change)
        self.assertEqual(xmp.patch(once, change), once)

    def test_a_date_in_element_form_is_replaced_too(self):
        data = (
            b'<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
            b'<rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/"><exif:DateTimeOriginal>2001-01-01T00:00:00</exif:DateTimeOriginal>'
            b"</rdf:Description></rdf:RDF></x:xmpmeta>"
        )
        out = xmp.patch(data, {"date": WHEN, "offset": 0})
        self.assertEqual(dict(xmp.dates(out))["DateTimeOriginal"], "2020-05-10T10:34:56+00:00")
        self.assertNotIn(b"2001-01-01", out)

    def test_a_file_without_a_description_gets_one(self):
        data = b'<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"></rdf:RDF>'
        self.assertEqual(icloud.parse_xmp(xmp.patch(data, {"date": WHEN, "offset": 0}))["date"], WHEN)

    def test_what_is_not_xmp_is_refused(self):
        for data in (b"", b"not xml", b"<a/>", b"<?xml version='1.0'?><a><b/></a>", b"\xff\xfe\x00"):
            with self.subTest(data=data):
                with self.assertRaises(ValueError):
                    xmp.patch(data, {"date": WHEN, "offset": 0})

    def test_a_dtd_or_an_entity_is_refused(self):
        bomb = b'<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;">]><lolz>&lol2;</lolz>'
        external = b'<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><x>&e;</x>'
        for data in (bomb, external, b"<!DOCTYPE a><a/>"):
            with self.subTest(data=data[:30]):
                with self.assertRaises(ValueError):
                    xmp.patch(data, {"date": WHEN, "offset": 0})
                with self.assertRaises(ValueError):
                    xmp.dates(data)

    def test_the_size_cap_is_256_kib(self):
        pad = b" " * (xmp.CAP - len(ICLOUD_XMP))
        xmp._parse(ICLOUD_XMP + pad)
        with self.assertRaises(ValueError):
            xmp._parse(ICLOUD_XMP + pad + b" ")
        with self.assertRaises(ValueError):
            xmp.patch(ICLOUD_XMP + pad + b" ", {"date": WHEN, "offset": 0})

    def test_a_result_over_the_cap_is_refused(self):
        room = xmp.CAP - len(ICLOUD_XMP) - len(b"<exif:F></exif:F>") - 50
        data = ICLOUD_XMP.replace(b"</rdf:Description>", b"<exif:F>" + b"x" * room + b"</exif:F></rdf:Description>")
        self.assertLessEqual(len(data), xmp.CAP)
        with self.assertRaises(ValueError):
            xmp.patch(data, {"date": WHEN, "offset": 0, "description": "\U0001d11e" * 2000})

    def test_too_many_elements_are_refused(self):
        data = ICLOUD_XMP.replace(b"</rdf:Description>", b"<a/>" * 21_000 + b"</rdf:Description>")
        self.assertLessEqual(len(data), xmp.CAP)
        with self.assertRaises(ValueError):
            xmp.patch(data, {"date": WHEN, "offset": 0})

    def test_a_deep_nesting_is_refused_not_a_crash(self):
        data = b"<a>" * 100_000 + b"</a>" * 100_000
        with self.assertRaises(ValueError):
            xmp.patch(data[: xmp.CAP], {"date": WHEN, "offset": 0})

    def test_a_large_file_is_refused_fast(self):
        started = time.monotonic()
        with self.assertRaises(ValueError):
            xmp.patch(b"<a>" + b"x" * (4 * 2**20), {"date": WHEN, "offset": 0})
        self.assertLess(time.monotonic() - started, 0.05)

    def test_a_single_byte_change_never_ends_in_anything_but_a_value_or_a_refusal(self):
        rng = random.Random(20261229)
        change = {"date": WHEN, "offset": 3600, "lat": 5.5, "lon": -6.5, "description": "d"}
        kept = refused = 0
        for _ in range(max(FUZZ, 400)):
            at = rng.randrange(len(ICLOUD_XMP))
            replacement = bytes([rng.choice(b'<>&"\'/= \x00\xff:!?[]-')]) if rng.random() < 0.8 else bytes([rng.randrange(256)])
            data = ICLOUD_XMP[:at] + replacement + ICLOUD_XMP[at + 1 :]
            try:
                out = xmp.patch(data, change)
            except ValueError:
                refused += 1
                continue
            kept += 1
            # what comes out is XMP neo reads, with the new date, and patching it again changes nothing
            self.assertEqual({v for _, v in xmp.dates(out)}, {"2020-05-10T11:34:56+01:00"})
            self.assertEqual(xmp.patch(out, change), out)
        self.assertGreater(kept, 0)
        self.assertGreater(refused, 0)


_here = Path(__file__).resolve().parents
ICLOUD_OVERRIDES = _here[2] / "apps" / "server" / "icloud" / "overrides.py" if len(_here) > 2 else None


def _icloud_overrides():
    """The iCloud worker's own copy of the patch (the two images share no file), loaded from its folder."""
    spec = importlib.util.spec_from_file_location("icloud_overrides", ICLOUD_OVERRIDES)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@unittest.skipUnless(ICLOUD_OVERRIDES is not None and ICLOUD_OVERRIDES.is_file(), "the iCloud worker's files are not mounted (image run)")
class TheIcloudCopy(unittest.TestCase):
    """What the iCloud worker makes of pyicloud's XMP is, byte for byte, what the repair made of the file: so the next iCloud run
    leaves the repaired file alone."""

    changes = (
        {"date": WHEN, "offset": 7200},
        {"date": WHEN, "offset": -(5 * 3600 + 1800), "lat": -33.9, "lon": -70.65},
        {"lat": 47.5, "lon": 8.5, "description": "Sunset <b> & 'quotes' \"more\""},
        {"description": "x" * 3000},
        {"date": WHEN, "offset": 0, "lat": 1.5, "lon": 2.5, "description": "d"},
    )

    def test_the_same_bytes_for_the_same_input(self):
        copy = _icloud_overrides()
        for data in (ICLOUD_XMP, xmp.TEMPLATE, xmp.make(WHEN, 3600, 1.0, 2.0, "other")):
            for change in self.changes:
                with self.subTest(change=change):
                    self.assertEqual(copy.patch(data, change), xmp.patch(data, change))

    def test_the_same_refusals(self):
        copy = _icloud_overrides()
        for data in (b"", b"not xml", b"<a/>", b'<!DOCTYPE a [<!ENTITY e "x">]><a>&e;</a>', ICLOUD_XMP + b" " * xmp.CAP):
            with self.subTest(data=data[:20]):
                with self.assertRaises(ValueError):
                    copy.patch(data, {"date": WHEN, "offset": 0})
                with self.assertRaises(ValueError):
                    xmp.patch(data, {"date": WHEN, "offset": 0})

    def test_the_same_constants(self):
        copy = _icloud_overrides()
        for name in ("CAP", "ELEMENTS", "DESCRIPTION_CHARS", "NS", "DATE_TAGS", "DATE_IF_PRESENT", "DATE_DROP", "TEMPLATE"):
            self.assertEqual(getattr(copy, name), getattr(xmp, name), name)

    def test_the_overrides_caps_are_the_same_and_the_file_the_repair_writes_is_read_whole_at_the_cap(self):
        # review I-1: the iCloud worker ignored a file the repair had written (above its 16 MiB) and put every repaired sidecar back
        copy = _icloud_overrides()
        self.assertEqual((copy.FILE_CAP, copy.ENTRIES), (ov.FILE_CAP, ov.ENTRIES))
        self.assertEqual(copy.NAME, ov.NAME)
        entries = {
            f"{n:064x}": {"date": WHEN + n, "offset": 3600, "lat": 1.5, "lon": 2.5, "description": "d" * n, "apply": "0" * 20} for n in range(40)
        }
        data = ov.encode(entries)
        self.assertEqual(ov.Budget(entries).size, len(data))
        with tempfile.TemporaryDirectory() as meta:
            (Path(meta) / ov.NAME).write_bytes(data)
            seen = []
            for cap, count, reads in ((len(data), 40, True), (len(data) - 1, 40, False), (len(data), 39, False)):
                with self.subTest(cap=cap, count=count):
                    with mock.patch.object(copy, "FILE_CAP", cap), mock.patch.object(copy, "ENTRIES", count):
                        got = copy.load(meta, seen.append)
                    self.assertEqual(len(got), 40 if reads else 0)
                    # the repair side says the same: it writes this file at this cap, and refuses to write the one the other ignores
                    if reads:
                        with mock.patch.object(ov, "FILE_CAP", cap), mock.patch.object(ov, "ENTRIES", count):
                            ov.Budget(entries)
                    else:
                        with mock.patch.object(ov, "FILE_CAP", cap), mock.patch.object(ov, "ENTRIES", count):
                            with self.assertRaises(Exception):
                                ov.Budget(entries)

    def test_a_single_byte_change_gives_the_same_answer_or_both_refuse(self):
        copy = _icloud_overrides()
        rng = random.Random(20261231)
        change = {"date": WHEN, "offset": 3600, "lat": 5.5, "lon": -6.5, "description": "d"}
        for _ in range(max(FUZZ, 400)):
            at = rng.randrange(len(ICLOUD_XMP))
            data = ICLOUD_XMP[:at] + bytes([rng.randrange(256)]) + ICLOUD_XMP[at + 1 :]
            try:
                mine = xmp.patch(data, change)
            except ValueError:
                mine = None
            try:
                theirs = copy.patch(data, change)
            except ValueError:
                theirs = None
            self.assertEqual(theirs, mine)


if __name__ == "__main__":
    unittest.main()
