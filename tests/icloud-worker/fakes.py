"""Just enough of pyicloud's objects for the worker. No Apple, no network."""

import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace as Obj

from pyicloud.services.photos.service import SmartPhotoAlbum


class Download:
    def __init__(self, data, headers=None):
        self.data = data
        self.headers = headers or {}

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def raise_for_status(self):
        pass

    def iter_content(self, size):
        yield self.data


class Session:
    """`get(url)` answers with the URL's own text, or with what `fail` raises for it."""

    def __init__(self, fail=None):
        self.fail = fail or {}
        self.urls = []

    def get(self, url, **kwargs):
        self.urls.append(url)
        if url in self.fail:
            raise self.fail[url]
        return Download(url.encode())


def resource(url, filename="IMG.HEIC", checksum=None):
    return Obj(url=url, filename=filename, size=len(url), checksum=checksum or url)


def photo(ident, created=None, filename="IMG.HEIC", fields=None, live=False, **resources):
    if not resources:
        resources = {"original": resource(f"orig-{ident}", filename)}
    return Obj(
        id=ident,
        filename=filename,
        created=created or datetime(2026, 3, 4, tzinfo=timezone.utc),
        is_live_photo=live,
        resources=resources,
        asset_record={"fields": {k: {"value": v} for k, v in (fields or {}).items()}},
    )


class Album(list):
    def __init__(self, ident, name, items):
        super().__init__(items)
        self.id = ident
        self.fullname = name


class Hidden(SmartPhotoAlbum):
    name = "Hidden"
    fullname = "Hidden"
    id = "Hidden"

    def __init__(self, items):
        self.items = items

    def __iter__(self):
        return iter(self.items)

    def __len__(self):
        return len(self.items)


def library(items=(), albums=(), shared=(), streams=(), fail=None):
    return Obj(
        all=list(items),
        albums=list(albums),
        libraries={f"shared:{i}": Obj(scope="shared-library", all=list(x)) for i, x in enumerate(shared)},
        shared_streams=list(streams),
        session=Session(fail),
    )


def node(name, kind="file", content=b"x", etag="1", children=(), **extra):
    data = {"drivewsid": extra.get("ident", f"id-{name}"), "etag": etag}
    return Obj(
        name=name,
        type=kind,
        data=data,
        size=len(content),
        date_modified=extra.get("modified"),
        get_children=lambda: list(children),
        open=lambda **kwargs: Download(content),
    )


def drive_service(*children):
    return Obj(root=node("root", "folder", children=children))


class Case(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.root = self.base / "archive"
        self.root.mkdir()
        self.out = io.StringIO()
        capture = redirect_stdout(self.out)
        capture.__enter__()
        self.addCleanup(capture.__exit__, None, None, None)

    def events(self, name=None):
        found = [json.loads(line) for line in self.out.getvalue().splitlines()]
        return [e for e in found if name is None or e["event"] == name]

    def skipped(self):
        return {e["path"]: e["reason"] for e in self.events("skipped")}
