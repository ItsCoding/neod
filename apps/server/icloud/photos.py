"""iCloud Photos as far as pyicloud offers it: the personal library, the Shared Photo Library, the Hidden album,
shared albums, and both the original and the edited rendering of each item. Nothing is uploaded or changed."""

import tempfile
from datetime import timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from pyicloud.exceptions import PyiCloudServiceUnavailable
from pyicloud.services.photos.mappers import build_photo_resource, record_field_value
from pyicloud.services.photos.materialize import write_xmp_sidecar
from pyicloud.services.photos.service import PhotoAlbumFolder, PhotoAsset, SmartPhotoAlbum

import overrides
import report
from archive import digest, place
from errors import RUN_WIDE, TRANSIENT, Fail, classify

# The renderings of an edited item are fields of its asset record; pyicloud asks for them but does not list them.
EDITED = (("edited", "resJPEGFull", ".JPG"), ("edited-video", "resVidFull", ".MOV"))


def _zone(name):
    try:
        return ZoneInfo(name)
    except Exception:
        return timezone.utc


def _taken(photo, zone):
    """When the picture was taken, on the clock of the place it was taken (New Year's Eve stays in its year)."""
    created = photo.created
    offset = record_field_value(photo.asset_record, "timeZoneOffset")
    if isinstance(offset, (int, float)) and abs(offset) <= 18 * 3600:
        return created.astimezone(timezone(timedelta(seconds=int(offset))))
    return created.astimezone(_zone(zone))


def _count(album):
    try:
        return len(album)
    except Exception:
        return None


def _keep_going(archive, label, error):
    """A part of the library that cannot be listed: recorded, unless the whole run is affected."""
    code = classify(error)
    if code in RUN_WIDE or code in TRANSIENT:
        raise error
    archive.skip(label, code, f"{type(error).__name__}: {error}")


def _download(service, resource):
    if not resource.url:
        raise Fail("missing_file", "iCloud offers no download for it")
    return lambda: service.session.get(resource.url, stream=True, timeout=(15, 120))


def _copy(archive, service, photo, resource, kind, path):
    checksum = resource.checksum
    if isinstance(checksum, bytes):
        checksum = checksum.hex()
    return archive.copy(path, [photo.id, kind, checksum, resource.size], resource.size, _download(service, resource))


def _edited(photo):
    for kind, prefix, fallback in EDITED:
        resource = build_photo_resource(
            key=kind,
            prefix=prefix,
            master_record=photo.asset_record,
            filename=photo.filename,
            item_type_extensions=PhotoAsset.FILE_TYPE_EXTENSIONS,
            is_live_photo=False,
            item_type_lookup=PhotoAsset.ITEM_TYPES,
        )
        if resource is not None and resource.url:
            yield kind, resource, PhotoAsset.FILE_TYPE_EXTENSIONS.get(resource.type, fallback)


def _sidecar(archive, photo, folder, name):
    """The XMP next to the picture. It is made off the share, so that a link there can never be written through."""
    try:
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "item"
            write_xmp_sidecar(path=target, asset_record=photo.asset_record, dry_run=False)
            made = Path(str(target) + ".xmp")
            if not made.exists():
                return
            data = made.read_bytes()
        # a repair of the Google Photos import: the XMP is made the way the repair made the file, so the next run keeps the date it
        # fixed and the file keeps its bytes
        entry = getattr(archive, "overrides", {}).get(digest(photo.id))
        if entry:
            data, applied = overrides.corrected(data, entry)
            if not applied:
                report.log("One correction of the Google Photos import could not be applied")
        path = archive.child(folder, name + ".xmp")
        if not path.exists() or path.read_bytes() != data:
            archive.write(path, [data])
    except OSError:
        raise
    except Exception as error:
        report.log(f"No metadata file for one item: {report.redact(type(error).__name__)}")


def _suffix(resource, photo, fallback=""):
    suffix = Path(resource.filename or "").suffix or Path(photo.filename or "").suffix or fallback
    if not suffix or len(suffix) > 16 or "/" in suffix or "\0" in suffix:
        return fallback or ".bin"
    return suffix


def _save(archive, service, photo, folder, assets, edited):
    """Every file of one item. The original decides whether the item counts as kept."""
    resources = photo.resources
    stem = digest(photo.id)
    label = f"{archive.relative(folder)}/{photo.filename}"
    main = resources.get("original") or resources.get("medium")
    if main is None:
        archive.skip(label, "missing_file", "iCloud offers no original")
        return
    path = archive.child(folder, stem + _suffix(main, photo))
    changed = []
    if not archive.attempt(label, lambda: changed.append(_copy(archive, service, photo, main, "original", path))):
        return
    if changed and changed[-1]:
        archive.fresh_item(path)
    entry = {
        "path": archive.relative(path),
        "name": photo.filename,
        "created": photo.created.isoformat(),
        "favorite": bool(record_field_value(photo.asset_record, "isFavorite")),
    }
    assets[photo.id] = entry
    _sidecar(archive, photo, folder, path.name)

    motion = resources.get("original_video")
    if motion is not None:
        target = archive.child(folder, stem + ".MOV")
        archive.attempt(f"{label} (video)", lambda: _copy(archive, service, photo, motion, "original_video", target))
    elif photo.is_live_photo:
        archive.skip(f"{label} (video)", "missing_file", "The video of this Live Photo is not offered yet")
    other = resources.get("alternative")
    if other is not None:
        target = archive.child(folder, stem + "-alt" + _suffix(other, photo))
        archive.attempt(f"{label} (second original)", lambda: _copy(archive, service, photo, other, "alternative", target))
    try:
        edits = list(_edited(photo)) if edited else []
    except Exception as error:
        _keep_going(archive, f"{label} (edited)", error)
        edits = []
    for kind, resource, suffix in edits:
        target = archive.child(folder, stem + "-edited" + suffix)
        if archive.attempt(f"{label} (edited)", lambda: _copy(archive, service, photo, resource, kind, target)):
            entry["edited"] = archive.relative(target)


def _walk(archive, service, album, base, zone, assets, previous, dated, edited):
    for photo in album:
        before = previous.get(photo.id)
        try:
            if dated:
                taken = _taken(photo, zone)
                folder = archive.directory(*base, f"{taken.year:04}", f"{taken.month:02}")
                archive.where = f"{taken.year:04}-{taken.month:02}"
            else:
                folder = archive.directory(*base)
                archive.where = base[-1]
            _save(archive, service, photo, folder, assets, edited)
        except Exception as error:
            _keep_going(archive, f"{'/'.join(base)}/{digest(str(getattr(photo, 'id', '?')))}", error)
        if photo.id not in assets and before is not None:
            assets[photo.id] = before
        if base == ("Photos",):
            # `total` counts the items of the personal library, so progress is counted over the same.
            archive.totals["items"] += 1
        archive.progress()


def _sources(archive, service, content, notes):
    """`(folder parts, album, dated)` for every chosen part."""
    yield ("Photos",), service.all, True
    if content.get("sharedLibrary"):
        shared = []
        try:
            shared = [lib for lib in service.libraries.values() if getattr(lib, "scope", "") == "shared-library"]
        except Exception as error:
            _keep_going(archive, "Photos/Shared Library", error)
        if not shared:
            notes.append("no_shared_library")
        for library in shared:
            try:
                yield ("Photos", "Shared Library"), library.all, True
            except Exception as error:
                _keep_going(archive, "Photos/Shared Library", error)
    if content.get("hidden"):
        hidden = None
        try:
            hidden = next(
                (a for a in service.albums if isinstance(a, SmartPhotoAlbum) and a.name == "Hidden"), None
            )
        except Exception as error:
            _keep_going(archive, "Hidden", error)
        if hidden is None:
            notes.append("no_hidden_album")
        else:
            yield ("Hidden",), hidden, True
    if content.get("sharedAlbums"):
        albums = []
        try:
            albums = list(service.shared_streams)
        except PyiCloudServiceUnavailable:
            notes.append("no_shared_albums")
        except Exception as error:
            _keep_going(archive, "Shared Albums", error)
        names = place([(album.id, album.fullname) for album in albums])
        for album in albums:
            yield ("Shared Albums", names[album.id]), album, False


def export(archive, service, content, zone):
    """Returns the notes about parts that are not there."""
    previous = archive.index()
    assets, albums, notes = {}, {}, []
    if archive.total is None:
        report.emit("stage", name="counting")
        archive.total = _count(service.all)
    for base, album, dated in _sources(archive, service, content, notes):
        report.emit("stage", name=_stage(base))
        try:
            _walk(archive, service, album, base, zone, assets, previous["assets"], dated, bool(content.get("edited")))
        except Exception as error:
            if base == ("Photos",):
                raise
            _keep_going(archive, "/".join(base), error)
    archive.checkpoint()
    report.emit("stage", name="albums")
    try:
        for album in service.albums:
            if isinstance(album, (SmartPhotoAlbum, PhotoAlbumFolder)):
                continue
            try:
                albums[album.id] = {
                    "name": album.fullname,
                    "members": [p.id for p in album if p.id in assets],
                }
            except Exception as error:
                _keep_going(archive, f"album {album.fullname}", error)
                if album.id in previous["albums"]:
                    albums[album.id] = previous["albums"][album.id]
    except Exception as error:
        _keep_going(archive, "albums", error)
        albums = {**previous["albums"], **albums}
    archive.save_index(assets, albums)
    return notes


def _stage(base):
    return {
        ("Photos",): "library",
        ("Photos", "Shared Library"): "shared-library",
        ("Hidden",): "hidden",
    }.get(base, "shared-albums")


def probe(service):
    """What the account has, for Test connection. Each answer is None when Apple does not give it."""
    out = {"sharedLibrary": None, "sharedAlbums": None}
    try:
        out["sharedLibrary"] = any(getattr(lib, "scope", "") == "shared-library" for lib in service.libraries.values())
    except Exception as error:
        report.log(f"The Shared Photo Library could not be checked ({type(error).__name__})")
    try:
        out["sharedAlbums"] = len(list(service.shared_streams))
    except PyiCloudServiceUnavailable:
        out["sharedAlbums"] = 0
    except Exception as error:
        report.log(f"Shared albums could not be checked ({type(error).__name__})")
    return out
