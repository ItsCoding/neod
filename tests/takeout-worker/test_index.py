import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

import index


class Index(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = Path(self.dir.name) / "index.sqlite"

    def tearDown(self):
        self.dir.cleanup()

    def test_a_new_index_is_migrated_from_zero(self):
        conn = index.open(self.path)
        self.assertEqual(conn.execute("PRAGMA user_version").fetchone()[0], index.SCHEMA_VERSION)
        self.assertEqual(index.get(conn, "schema_version"), str(index.SCHEMA_VERSION))
        self.assertEqual(conn.execute("PRAGMA journal_mode").fetchone()[0], "wal")
        self.assertEqual(conn.execute("PRAGMA foreign_keys").fetchone()[0], 1)
        conn.close()

    def test_a_second_open_changes_nothing(self):
        conn = index.open(self.path)
        index.put(conn, "archive", "abc")
        before = index.objects(conn)
        conn.close()
        again = index.open(self.path)
        self.assertEqual(index.objects(again), before)
        self.assertEqual(index.get(again, "archive"), "abc")
        again.close()

    def test_a_newer_index_is_refused(self):
        conn = index.open(self.path)
        conn.execute(f"PRAGMA user_version={index.SCHEMA_VERSION + 1}")
        conn.close()
        with self.assertRaises(index.IndexNewer):
            index.open(self.path)

    def test_the_expected_objects_are_exactly_what_the_database_has(self):
        conn = index.open(self.path)
        self.assertEqual(index.objects(conn), index.EXPECTED_OBJECTS)
        kinds = {t for t, _ in index.EXPECTED_OBJECTS}
        self.assertEqual(kinds, {"table", "index"})  # no views, no triggers
        names = {n for t, n in index.EXPECTED_OBJECTS if t == "table"}
        for table in ("meta", "part", "entry", "file", "occurrence", "sidecar", "pairing", "album", "album_member"):
            self.assertIn(table, names)
        conn.close()

    def test_schema_json_is_in_the_folder_and_is_current(self):
        shipped = Path(index.__file__).parent / "schema.json"
        self.assertTrue(shipped.exists(), "run: python -c 'import index; print(index.schema_json(), end=\"\")' > schema.json")
        self.assertEqual(shipped.read_text(), index.schema_json())
        parsed = json.loads(shipped.read_text())
        self.assertEqual(parsed["version"], index.SCHEMA_VERSION)

    def test_foreign_keys_hold(self):
        conn = index.open(self.path)
        with self.assertRaises(sqlite3.IntegrityError):
            conn.execute("INSERT INTO entry(part_id, name, ordinal, size, status) VALUES(99, 'x', 0, 1, 'kept')")
        conn.close()

    def test_every_join_key_has_an_index(self):
        conn = index.open(self.path)
        indexed = {n for t, n in index.EXPECTED_OBJECTS if t == "index"}
        for name in ("occurrence_file", "occurrence_folder", "occurrence_album", "sidecar_folder", "pairing_file", "album_member_file"):
            self.assertIn(name, indexed)
        conn.close()


if __name__ == "__main__":
    unittest.main()
