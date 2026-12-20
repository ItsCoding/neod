import json
import time
import unittest

import safe


class CleanName(unittest.TestCase):
    def test_a_plain_path_is_kept(self):
        self.assertEqual(safe.clean_name("Takeout/Google Photos/Photos from 2015/IMG_1.jpg"), "Takeout/Google Photos/Photos from 2015/IMG_1.jpg")
        self.assertEqual(safe.clean_name("Takeout/Google Fotos/Fotos von 2015/Bär ä.jpg".encode()), "Takeout/Google Fotos/Fotos von 2015/Bär ä.jpg")

    def test_each_refusal(self):
        for name in [
            "/abs/path",
            "../x",
            "a/../../b",
            "a/./b",
            "a//b",
            "a/b/",
            "",
            "a\\b",
            "a\x00b",
            "a\x01b",
            "a\nb",
            "a\x7fb",
            "a\x85b",
            "x" * 256,
            "/".join(["a"] * 13),
            "a/" + "é" * 128,  # 256 bytes in one component
            "/".join("d" * 100 for _ in range(11)),  # 1,109 bytes in total
        ]:
            self.assertIsNone(safe.clean_name(name), repr(name))

    def test_the_limits_are_exact(self):
        self.assertIsNotNone(safe.clean_name("x" * 255))
        self.assertIsNone(safe.clean_name("x" * 256))
        self.assertIsNotNone(safe.clean_name("/".join(["a"] * 12)))
        self.assertIsNone(safe.clean_name("/".join(["a"] * 13)))
        self.assertIsNotNone(safe.clean_name("/".join(["a" * 92] * 10 + ["a" * 94])))  # exactly 1,024 bytes
        self.assertIsNone(safe.clean_name("/".join(["a" * 92] * 10 + ["a" * 95])))

    def test_bidi_controls_are_removed_not_refused(self):
        self.assertEqual(safe.clean_name("a/‮exe.jpg‬"), "a/exe.jpg")
        self.assertIsNone(safe.clean_name("a/‮"))

    def test_bytes_that_are_not_utf8_are_replaced(self):
        name = safe.clean_name(b"a/caf\xe9.jpg")
        self.assertEqual(name, "a/caf�.jpg")
        self.assertEqual(safe.decode_name(b"caf\xe9"), ("caf�", True))
        self.assertEqual(safe.decode_name("caf\udce9"), ("caf�", True))
        self.assertEqual(safe.decode_name("café"), ("café", False))


class SafeName(unittest.TestCase):
    def test_illegal_characters_and_reserved_names(self):
        self.assertEqual(safe.safe_name('a<b>c:"d|e?f*.jpg'), "a_b_c__d_e_f_.jpg")
        self.assertEqual(safe.safe_name("CON.jpg"), "_CON.jpg")
        self.assertEqual(safe.safe_name("trailing. "), "trailing")
        self.assertEqual(safe.safe_name(""), "_")
        self.assertEqual(safe.safe_name(".."), "_")
        self.assertEqual(safe.safe_name("a\x00b"), "a_b")

    def test_a_name_is_cut_to_200_bytes_and_keeps_its_extension_and_mark(self):
        name = safe.safe_name("é" * 300 + ".jpg", "abcd1234")
        self.assertLessEqual(len(name.encode()), 200)
        self.assertTrue(name.endswith("~abcd1234.jpg"))
        long_ext = safe.safe_name("x" * 10 + "." + "e" * 30)
        self.assertLessEqual(len(long_ext.encode()), 200)

    def test_two_colliding_names_are_set_apart_by_the_mark(self):
        a = safe.safe_name("IMG:1.jpg")
        b = safe.safe_name("IMG?1.jpg")
        self.assertEqual(a, b)
        self.assertNotEqual(safe.safe_name("IMG:1.jpg", "11111111"), safe.safe_name("IMG?1.jpg", "22222222"))

    def test_a_folder_is_made_safe_component_by_component(self):
        self.assertEqual(safe.safe_folder("Photos from 2015/Trip: Rome"), "Photos from 2015/Trip_ Rome")
        self.assertEqual(safe.safe_folder(""), "")

    def test_extension(self):
        self.assertEqual(safe.extension_of("IMG.JPG"), "jpg")
        self.assertEqual(safe.extension_of(".hidden"), "")
        self.assertEqual(safe.extension_of("noext"), "")


class Display(unittest.TestCase):
    def test_control_and_bidi_are_gone_and_long_text_is_cut(self):
        self.assertEqual(safe.display("a‮b\x1bc\n d"), "abc d")
        self.assertEqual(safe.display("x" * 300, 200), "x" * 199 + "…")
        self.assertEqual(safe.display("short", 200), "short")


class Json(unittest.TestCase):
    def test_a_document(self):
        self.assertEqual(safe.load_json(b'{"a": [1, 2, {"b": "c"}]}'), {"a": [1, 2, {"b": "c"}]})

    def test_depth_32_is_ok_and_33_is_refused(self):
        deep = lambda n: b"[" * n + b"]" * n
        self.assertIsNotNone(safe.load_json(deep(32)))
        self.assertIsNone(safe.load_json(deep(33)))
        # brackets inside a string are not nesting
        self.assertIsNotNone(safe.load_json(json.dumps({"a": "[" * 100}).encode()))
        # an escaped quote does not end the string
        self.assertIsNotNone(safe.load_json(json.dumps({"a": '\\"' + "[" * 100}).encode()))
        self.assertIsNone(safe.load_json(b"[" * 100000))

    def test_size_cap_is_exact(self):
        body = b'{"a":"' + b"x" * 100 + b'"}'
        self.assertIsNotNone(safe.load_json(body, cap=len(body)))
        self.assertIsNone(safe.load_json(body, cap=len(body) - 1))
        big = b'["' + b"x" * (safe.JSON_BYTES - 4) + b'"]'
        self.assertEqual(len(big), safe.JSON_BYTES - 0)
        self.assertIsNone(safe.load_json(big + b" "))

    def test_key_and_string_caps(self):
        many = json.dumps({str(i): 0 for i in range(101)}).encode()
        self.assertIsNone(safe.load_json(many, max_keys=100))
        self.assertIsNotNone(safe.load_json(many, max_keys=101))
        self.assertIsNone(safe.load_json(json.dumps(["x" * 200]).encode(), max_string=100))

    def test_not_json_and_special_constants(self):
        for data in (b"", b"nope", b"NaN", b'{"a": Infinity}', b"\xff\xfe", b"[1,", "[1]".encode("utf-16")):
            self.assertIsNone(safe.load_json(data), data)
        self.assertIsNone(safe.load_json("not bytes"))
        self.assertIsNone(safe.load_json(b"1" * 5000))  # a number of 5,000 digits

    def test_a_json_that_is_only_a_scalar_is_returned_for_the_caller_to_judge(self):
        self.assertEqual(safe.load_json(b"3"), 3)


class TimesAndPlaces(unittest.TestCase):
    def test_times(self):
        now = 1_800_000_000
        self.assertEqual(safe.valid_time("1500000000", now), 1_500_000_000)
        self.assertEqual(safe.valid_time(1_500_000_000.9, now), 1_500_000_000)
        self.assertEqual(safe.valid_time(safe.EARLIEST, now), safe.EARLIEST)
        self.assertIsNone(safe.valid_time(safe.EARLIEST - 1, now))
        self.assertEqual(safe.valid_time(now + 86400, now), now + 86400)
        self.assertIsNone(safe.valid_time(now + 86401, now))
        for bad in (None, True, "x", "", float("nan"), float("inf"), [], {}, "9" * 50):
            self.assertIsNone(safe.valid_time(bad, now), repr(bad))
        self.assertIsNotNone(safe.valid_time(time.time()))

    def test_places(self):
        self.assertEqual(safe.valid_place("47.5", 8), (47.5, 8.0))
        self.assertEqual(safe.valid_place(-90, 180), (-90.0, 180.0))
        self.assertIsNone(safe.valid_place(0, 0))
        self.assertIsNone(safe.valid_place("0.0", "0.0"))
        self.assertIsNone(safe.valid_place(90.0001, 0))
        self.assertIsNone(safe.valid_place(0, -180.5))
        self.assertIsNone(safe.valid_place("x", 1))
        self.assertIsNone(safe.valid_place(float("nan"), 1))
        self.assertIsNone(safe.valid_place(None, None))
        self.assertEqual(safe.valid_place(0, 5), (0.0, 5.0))


class Constants(unittest.TestCase):
    def test_the_spec_numbers(self):
        self.assertEqual(safe.NAME_BYTES, 1024)
        self.assertEqual(safe.COMPONENT_BYTES, 255)
        self.assertEqual(safe.DEPTH, 12)
        self.assertEqual(safe.JSON_BYTES, 1024 * 1024)
        self.assertEqual(safe.MEDIA_BYTES, 64 * 2**30)
        self.assertEqual(safe.ENTRIES_PER_PART, 1_000_000)
        self.assertEqual(safe.ENTRIES_PER_IMPORT, 5_000_000)
        self.assertEqual(safe.RATIO, 100)
        self.assertEqual(safe.RATIO_FROM_BYTES, 10 * 2**20)
        self.assertEqual(safe.WATCHDOG_SECONDS, 600)
        self.assertEqual(safe.TOP_LEVEL_ENTRIES, 10_000)
        self.assertIn("Google Fotos", safe.PHOTOS_FOLDERS)
        self.assertIn("metadaten.json", safe.METADATA_NAMES)
        self.assertIn("-bearbeitet", safe.EDITED_SUFFIXES)


if __name__ == "__main__":
    unittest.main()
