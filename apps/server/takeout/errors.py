"""What ends a run: a failure with a code (`TakeoutErrorCode` in packages/shared/src/takeout.ts) or a Stop."""

import gzip
import sqlite3


class Fail(Exception):
    def __init__(self, code, detail="", status=None):
        super().__init__(detail or code)
        self.code = code
        self.detail = detail
        # the HTTP status of the answer that made it, when there was one (a refusal is a 4xx: a failure of the network or a 5xx is not)
        self.status = status


class Stopped(Exception):
    """SIGTERM or SIGINT arrived; the run commits what it has and exits with 3."""


def is_part_damage(error):
    """Whether an exception that came out of the work on ONE part is that part's damage (it ends as `damaged`, the run goes on) and
    not a failure of the run. The rule, by type and by where it comes from:

    - the run's own endings are never damage: `Fail` (a classified failure: the share, the disk, the copy), `Stopped`, `MemoryError`
      (a clear failure, not a bad part), and everything that is not an `Exception` (Ctrl-C, exit);
    - the index is neo's own: `sqlite3.Error` fails the run;
    - an `OSError` is the machine (the disk, the share, a permission), so it fails the run, except `gzip.BadGzipFile`, which is
      an `OSError` by inheritance but says the part's bytes are not gzip;
    - whatever else comes out of reading a part's bytes or structure (a bad zip or tar, zlib, struct, decoding, a value out of range,
      a library that does not expect the input) is the part's damage. The places that know better (a failed read of the source, a
      full destination) raise `Fail` before they get here."""
    if isinstance(error, gzip.BadGzipFile):
        return True
    if isinstance(error, (Fail, Stopped, MemoryError, sqlite3.Error, OSError)):
        return False
    return isinstance(error, Exception)


class StopFlag:
    """Set by the signal handler; looked at between chunks and entries, so a stop never cuts a statement or a file in two."""

    def __init__(self):
        self.set = False

    def check(self):
        if self.set:
            raise Stopped()
