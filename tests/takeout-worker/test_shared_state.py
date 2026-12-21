"""The worker as the login user (the copy is theirs): it keeps the index and the undo logs in neo's state group-writable, so that neo
(and a later run as neo) can go on with them; and a folder in the home folder, which neo cannot look into, has no identity to check."""

import json
import os
import stat
import unittest

import craft
import journal
from test_worker import Run

PART = "takeout-20261220T101500Z-001.zip"


class SharedState(Run):
    def setUp(self):
        super().setUp()
        self.umask = os.umask(0o027)
        self.modes = (journal.DIR_MODE, journal.FILE_MODE)

    def tearDown(self):
        os.umask(self.umask)
        journal.DIR_MODE, journal.FILE_MODE = self.modes
        super().tearDown()

    def mode(self, path):
        return stat.S_IMODE(os.stat(path).st_mode)

    def test_a_run_as_neo_keeps_the_index_to_itself(self):
        craft.zip_part(self.source / PART, craft.takeout_files())
        code, _ = self.start("survey", now=5)
        self.assertEqual(code, 0)
        self.assertEqual(self.mode(self.state / "index.sqlite") & 0o022, 0)

    def test_a_run_as_the_login_user_makes_the_index_group_writable(self):
        craft.zip_part(self.source / PART, craft.takeout_files())
        code, _ = self.start("survey", now=5, sharedState=True)
        self.assertEqual(code, 0)
        self.assertEqual(self.mode(self.state / "index.sqlite") & 0o060, 0o060)
        # the others have no access at all
        self.assertEqual(self.mode(self.state / "index.sqlite") & 0o007, 0)
        self.assertEqual(self.mode(self.job / "result.json") & 0o007, 0)

    def test_the_undo_log_and_its_folder_follow_the_same_rule(self):
        apply_id = "0123456789abcdef0123"
        journal.Journal(str(self.state), apply_id).close()
        folder = self.state / "undo"
        self.assertEqual(self.mode(folder), 0o700)
        self.assertEqual(self.mode(folder / (apply_id + ".jsonl.gz")), 0o600)
        journal.share_state()
        other = "fedcba9876543210fedc"
        os.umask(0o007)
        shared = self.state / "shared"
        shared.mkdir()
        journal.Journal(str(shared), other).close()
        self.assertEqual(self.mode(shared / "undo"), 0o770)
        self.assertEqual(self.mode(shared / "undo" / (other + ".jsonl.gz")), 0o660)

    def test_a_folder_in_the_home_folder_has_no_identity_to_compare(self):
        craft.zip_part(self.source / PART, craft.takeout_files())
        code, lines = self.start("survey", now=5, source={"ino": None, "dev": None})
        self.assertEqual(code, 0)
        self.assertEqual(lines[-1], {"event": "done", "result": "result.json"})

    def test_a_copy_without_identity_is_still_checked_for_its_marker(self):
        craft.zip_part(self.source / PART, craft.takeout_files())
        code, _ = self.start(
            "import",
            now=5,
            sharedState=True,
            source={"ino": None, "dev": None},
            archive={"id": None, "reserveBytes": 0, "ino": None, "dev": None, "requireShare": False},
        )
        self.assertEqual(code, 0)
        marker = json.loads((self.copy / ".neo-takeout").read_text())
        self.assertRegex(marker["id"], r"^[0-9a-f]{20}$")
        # a copy of another import is refused whatever is said about its identity
        code, lines = self.start(
            "import",
            now=6,
            sharedState=True,
            source={"ino": None, "dev": None},
            archive={"id": "0" * 20, "reserveBytes": 0, "ino": None, "dev": None, "requireShare": False},
        )
        self.assertEqual(code, 1)
        self.assertEqual(self.events(lines, "error")[0]["code"], "archive_other")


if __name__ == "__main__":
    unittest.main()
