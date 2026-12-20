"""The interpreter of the worker image: the fixes the worker's safety rests on come with the patch level (A9)."""

import sys
import unittest
from pathlib import Path

# The pinned base image (Dockerfile) ships this one. A newer digest may only raise it: from 3.13.x on, zipfile refuses
# overlapping entries (gh-109858) and tarfile has its header and filter fixes (CVE-2025-4138, -4330, -4517, -8194).
MINIMUM = (3, 13, 18)


@unittest.skipUnless(Path("/opt/neo_takeout/worker.py").exists(), "runs inside the worker image")
class Interpreter(unittest.TestCase):
    def test_the_image_runs_the_patch_level_the_worker_relies_on(self):
        self.assertGreaterEqual(tuple(sys.version_info[:3]), MINIMUM)
