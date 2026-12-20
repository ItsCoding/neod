"""The patterns that redact a worker message must not be slow on hostile input (spec 7.4: each pattern gets a timing test)."""

import time
import unittest

import report

LIMIT_SECONDS = 0.05
# 64 KiB (more than a message is ever allowed) within 50 ms; 4 MiB is 64 times that, so linear time is under a second where a
# quadratic pattern would take minutes
LIMITS = {64 * 1024: LIMIT_SECONDS, 4 * 1024 * 1024: 1.0}

HOSTILE = {
    "url prefixes": lambda n: "http://" * (n // 7),
    "one long url": lambda n: "https://" + "a" * n,
    "token alphabet": lambda n: "A" * n,
    "almost tokens": lambda n: ("A" * 23 + " ") * (n // 24),
    "alphabet then a break": lambda n: "a/b+c=d_e-" * (n // 10) + "\n",
    "no match at all": lambda n: " " * n,
}


class Timing(unittest.TestCase):
    def test_no_pattern_is_slow_on_hostile_input(self):
        for pattern in (report._URL, report._TOKEN):
            for name, make in HOSTILE.items():
                for size, limit in LIMITS.items():
                    text = make(size)
                    started = time.perf_counter()
                    pattern.sub("x", text)
                    took = time.perf_counter() - started
                    self.assertLess(took, limit, f"{pattern.pattern} on {name} at {size} bytes took {took:.3f} s")

    def test_redact_cuts_its_input_before_the_patterns_run(self):
        started = time.perf_counter()
        report.redact("http://" * (4 * 1024 * 1024 // 7))
        self.assertLess(time.perf_counter() - started, LIMIT_SECONDS)
