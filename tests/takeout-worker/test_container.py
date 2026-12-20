"""Checks that only make sense inside the container neo starts: run with a read-only bind mount at the path in
`NEO_TAKEOUT_RO_MOUNT` (docs/google-photos-import.md has the command). Skipped everywhere else."""

import errno
import os
import unittest
from pathlib import Path

import errors
import worker

MOUNT = os.environ.get("NEO_TAKEOUT_RO_MOUNT")


@unittest.skipUnless(MOUNT, "needs a read-only mount: set NEO_TAKEOUT_RO_MOUNT")
class ReadOnlySource(unittest.TestCase):
    def test_a_write_to_the_source_raises(self):
        for action in (
            lambda: (Path(MOUNT) / "new.txt").write_bytes(b"x"),
            lambda: os.mkdir(Path(MOUNT) / "new"),
            lambda: os.open(Path(MOUNT) / "new2", os.O_WRONLY | os.O_CREAT),
        ):
            with self.assertRaises(OSError) as raised:
                action()
            self.assertEqual(raised.exception.errno, errno.EROFS)

    def test_the_worker_accepts_a_read_only_source(self):
        worker._check_read_only(MOUNT)

    def test_the_worker_refuses_a_source_that_is_writable(self):
        with self.assertRaises(errors.Fail):
            worker._check_read_only("/tmp")


if __name__ == "__main__":
    unittest.main()
