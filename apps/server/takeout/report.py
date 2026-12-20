"""The worker's one way out: JSON lines on stdout, none longer than 64 KiB. No file, album or description name ever goes through
here (the job log is read by API tokens and the Assistant): counts, reasons and codes only. Secrets never reach it.

Events: stage, progress (done, total, bytes, part, parts, refused), count, refused (reason), warning (code and numbers), log
(redacted), error (code, detail), done (result file name).
"""

import json
import re
import sys

MAX_LINE = 64 * 1024
_secrets = []
_URL = re.compile(r"https?://\S+")
_TOKEN = re.compile(r"[A-Za-z0-9+/=_-]{24,}")


def hide(*values):
    """Values that must never appear in a message (the Immich key)."""
    _secrets.extend(v for v in values if v and len(v) >= 3)


def redact(text, limit=300):
    text = str(text)
    for value in _secrets:
        text = text.replace(value, "<redacted>")
    return _TOKEN.sub("<redacted>", _URL.sub("<url>", text[:4096]))[:limit]


def where(error):
    """`Type at file:line` of an exception, the line being the last one in neo's own code: what is safe to show. The message of an
    exception can quote a name from the Takeout, so it never is."""
    import os
    import traceback

    here = os.path.dirname(os.path.abspath(__file__))
    frames = traceback.extract_tb(error.__traceback__)
    ours = [f for f in frames if os.path.dirname(os.path.abspath(f.filename)) == here]
    frame = (ours or frames or [None])[-1]
    return f"{type(error).__name__}" + (f" at {os.path.basename(frame.filename)}:{frame.lineno}" if frame else "")


def emit(event, **fields):
    line = json.dumps({"event": event, **fields}, ensure_ascii=True, separators=(",", ":"))
    if len(line) > MAX_LINE:
        line = json.dumps({"event": "log", "message": "An event was too long and was left out"})
    sys.stdout.write(line + "\n")
    sys.stdout.flush()


def log(message):
    emit("log", message=redact(message))


def stage(name):
    emit("stage", name=name)


def refused(reason):
    """An entry that was not kept: the reason only, never its name."""
    emit("refused", reason=reason)


def warning(code, **numbers):
    emit("warning", code=code, **{k: int(v) for k, v in numbers.items()})
