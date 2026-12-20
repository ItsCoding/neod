"""The worker's one way out: JSON lines on stdout. Secrets and signed URLs never reach it."""

import json
import re
import sys

_secrets: list[str] = []
_URL = re.compile(r"https?://\S+")
_TOKEN = re.compile(r"[A-Za-z0-9+/=_-]{24,}")


def hide(*values):
    """Values that must never appear in a message (the address, the password, the API key)."""
    _secrets.extend(v for v in values if v and len(v) >= 3)


def redact(text):
    text = str(text)
    for value in _secrets:
        text = text.replace(value, "<redacted>")
    return _TOKEN.sub("<redacted>", _URL.sub("<url>", text))[:300]


def emit(event, **fields):
    sys.stdout.write(json.dumps({"event": event, **fields}) + "\n")
    sys.stdout.flush()


def log(message):
    emit("log", message=message)
