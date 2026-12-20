"""A JSON file of up to 512 MiB (the iCloud archive's `library.json` and `files.json`) read one member at a time, so that memory
stays at about one item and not at ten times the file (spec 7.1).

Limits: the whole file at most `FILE_BYTES`; one value at most `ITEM_BYTES`; at most `MEMBERS` members in one object; every
value inside the limits of `safe` (depth, keys, strings); `NaN` and `Infinity` refused; invalid UTF-8 refused. Anything over a
limit is `JsonDamaged`: a fact about the file, never about the machine (an `OSError` of the read passes through as it is).
"""

import codecs
import json
import re

import safe

# a walk past a broken value that is longer than this many items (of the length of the ones read) lost more than that value
UNCERTAIN_ITEMS = 2.5
FILE_BYTES = 512 * 2**20
ITEM_BYTES = 1024 * 1024
MEMBERS = 2_000_000
CHUNK = 64 * 1024
ITEM_KEYS = 1000

_DELIMITERS = frozenset(' \t\n\r,]}:')
_WHITE = re.compile(r"[ \t\n\r]*")
# the inside of a string up to its closing quote, escapes included, in C (a Python step per escape took a minute at the file cap)
_STRING_BODY = re.compile(r'[^"\\]*(?:\\.[^"\\]*)*', re.S)
_STRUCTURE = re.compile(r'["\[\]{}]')
# a number or a literal (or what is not one): up to the next delimiter
_TOKEN = re.compile(r'[^ \t\n\r,\]}:]*')


class JsonDamaged(ValueError):
    """The file is not JSON of the shape and size neo reads. The message says which limit; it never quotes the file."""


class ItemDamaged(JsonDamaged):
    """One value is over a limit (size, keys, depth). The stream is past it, so a caller that reads items one by one drops that item
    and goes on: a bad field is dropped, not the document (spec 7.1)."""


def _refuse(_name):
    raise ValueError("not JSON")


class Stream:
    def __init__(self, fp, cap=None, stop=None):
        self.fp = fp
        self.stop = stop
        self.cap = FILE_BYTES if cap is None else cap
        self.read = 0
        self.eof = False
        self.text = ""
        self.pos = 0
        self.decoder = codecs.getincrementaldecoder("utf-8")("strict")
        self.parser = json.JSONDecoder(parse_constant=_refuse)
        # one value must be consumed by the caller after each key; counted to catch a caller that forgets
        self.consumed = 0
        # what the damage branches walked past, so that a caller can tell a dropped item from a lost part of the file:
        # `base` characters were trimmed from the buffer, `skipped` characters were walked past, `uncertain` walks were of a broken
        # value (where it ends is a guess) and longer than a few items of the file, `items`/`item_chars` the dicts read whole
        self.base = 0
        self.skipped = 0
        self.uncertain = 0
        self.items = 0
        self.item_chars = 0

    @property
    def chars(self):
        """How far into the file the stream is, in characters."""
        return self.base + self.pos

    def _dropped(self, start, guess):
        """Counts the walk from `start` (an absolute position) to here as dropped; `guess`: it began at a broken value, so its end
        was found by counting brackets with a quote parity that the damage may have turned over."""
        span = self.chars - start
        self.skipped += span
        # before three entries are known any guess is uncertain; a dict of the file is about `item_chars / items` long; a walk over several of them swallowed more than the broken one
        limit = max(UNCERTAIN_ITEMS * self.item_chars / self.items, 64) if self.items >= 3 else 0
        if guess and span > limit:
            self.uncertain += 1

    def _fill(self, size):
        if self.eof:
            return False
        if self.stop is not None:
            self.stop.check()
        data = self.fp.read(size)
        # a reader that gives less than it was asked for (a pipe, a share) must not make every value a re-parse of a short buffer
        while data and len(data) < size:
            more = self.fp.read(size - len(data))
            if not more:
                break
            data += more
        self.read += len(data)
        if self.read > self.cap:
            raise JsonDamaged("The file is larger than neo reads")
        try:
            more = self.decoder.decode(data, final=not data)
        except UnicodeDecodeError as error:
            raise JsonDamaged("The file is not UTF-8") from error
        if not data:
            self.eof = True
        if self.pos > CHUNK:
            self.base += self.pos
            self.text = self.text[self.pos :]
            self.pos = 0
        self.text += more
        return bool(data)

    def peek(self):
        """The next character that is not white space ('' at the end of the file)."""
        while True:
            self.pos = _WHITE.match(self.text, self.pos).end()
            if self.pos < len(self.text):
                return self.text[self.pos]
            if not self._fill(CHUNK):
                return ""

    def expect(self, char):
        if self.peek() != char:
            raise JsonDamaged("The file is not the JSON neo expects")
        self.pos += 1

    def value(self):
        """The next value, whole (at most `ITEM_BYTES`)."""
        self.peek()
        size = CHUNK
        start = self.chars
        while True:
            try:
                value, end = self.parser.raw_decode(self.text, self.pos)
            except RecursionError as error:
                self._walk_past()
                self._dropped(start, False)
                self.consumed += 1
                raise ItemDamaged("A value is nested too deeply") from error
            except ValueError as error:
                # cut short by the end of what was read so far, or really wrong: read more until the cap tells which
                if self.eof:
                    raise JsonDamaged("The file is not JSON") from error
                if len(self.text) - self.pos > ITEM_BYTES:
                    # over the size of one value (or broken inside it): walk past it, so that the item alone is dropped
                    self._walk_past()
                    self._dropped(start, True)
                    self.consumed += 1
                    raise ItemDamaged("A value is larger than neo reads or is not JSON") from error
                size = min(size * 2, ITEM_BYTES)
                self._fill(size)
                continue
            # a number or a literal that is not followed by a delimiter yet may go on in the next chunk (`1`, then `e5`)
            if isinstance(value, (int, float, bool)) or value is None:
                if self.text[end : end + 1] not in _DELIMITERS and not self.eof and len(self.text) - end < 32:
                    self._fill(CHUNK)
                    continue
            too_big = end - self.pos > ITEM_BYTES
            span = end - self.pos
            self.pos = end
            self.consumed += 1
            if too_big:
                self.skipped += span
                raise ItemDamaged("A value is larger than neo reads")
            if not safe._within_limits(value, ITEM_KEYS, safe.JSON_STRING):
                self.skipped += span
                raise ItemDamaged("A value is over the limits")
            if isinstance(value, dict):
                self.items += 1
                self.item_chars += span
            return value

    def skip(self):
        """Reads past the next value without keeping it, whatever its size (the file's own cap still holds). A scan in C for the
        next quote or bracket: no text is built. A value nested deeper than `safe.JSON_DEPTH` is walked to its end and then refused
        as `ItemDamaged`. Never calls `value()`: a broken value cannot make it recurse."""
        self._walk_past()
        self.consumed += 1
        if self._deepest > safe.JSON_DEPTH:
            raise ItemDamaged("A value is nested too deeply")

    _deepest = 0

    def _walk_past(self):
        """Moves past the next value (a container or a string by its brackets and quotes, anything else up to its delimiter),
        iteratively, and leaves how deep it went in `_deepest`."""
        self._deepest = 0
        if self.peek() not in ("{", "[", '"'):
            self._skip_token()
            return
        depth = deepest = 0
        in_string = False
        while True:
            if in_string:
                found = _STRING_BODY.match(self.text, self.pos)
                self.pos = found.end()
                if self.pos < len(self.text) and self.text[self.pos] == '"':
                    self.pos += 1
                    in_string = False
                    if depth == 0:
                        break
                    continue
                # the buffer ends inside the string (or on a backslash that needs its next character)
                if not self._fill(CHUNK):
                    raise JsonDamaged("The file is cut short")
                continue
            found = _STRUCTURE.search(self.text, self.pos)
            if found is None:
                self.pos = len(self.text)
                if not self._fill(CHUNK):
                    raise JsonDamaged("The file is cut short")
                continue
            char = found.group()
            self.pos = found.end()
            if char == '"':
                in_string = True
            elif char in "{[":
                depth += 1
                deepest = max(deepest, depth)
            else:
                depth -= 1
                if depth <= 0:
                    break
        self._deepest = deepest

    def _skip_token(self):
        """Past a number, a literal or what stands where a value should (`tru`, `#`), up to the next delimiter."""
        length = 0
        while True:
            found = _TOKEN.match(self.text, self.pos)
            length += found.end() - self.pos
            self.pos = found.end()
            if self.pos < len(self.text):
                break
            if not self._fill(CHUNK):
                break
        if length == 0:
            raise JsonDamaged("The file is not the JSON neo expects")


def members(stream):
    """`key` of each member of the object at the stream's position. After each key the caller reads the member's value with
    `stream.value()`, or walks it with `members(stream)` when it is an object itself."""
    stream.expect("{")
    count = 0
    if stream.peek() == "}":
        stream.pos += 1
        stream.consumed += 1
        return
    while True:
        key = stream.value()
        if not isinstance(key, str):
            raise JsonDamaged("The file is not the JSON neo expects")
        stream.expect(":")
        before = stream.consumed
        count += 1
        if count > MEMBERS:
            raise JsonDamaged("The file holds more items than neo reads")
        yield key
        if stream.consumed == before:
            raise JsonDamaged("A value was not read")
        char = stream.peek()
        stream.pos += 1
        if char == "}":
            stream.consumed += 1
            return
        if char != ",":
            raise JsonDamaged("The file is not the JSON neo expects")


def finish(stream):
    """Nothing but white space may follow the top-level value."""
    if stream.peek() != "":
        raise JsonDamaged("The file is not the JSON neo expects")
