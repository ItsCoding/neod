"""iCloud Drive into `Drive/`, folder by folder."""

import report
from archive import place
from errors import RUN_WIDE, TRANSIENT, classify

FOLDERS = ("folder", "app_library", "app_container")


def _key(node):
    return str(node.data.get("drivewsid") or node.name)


def _children(archive, node):
    for number in (1, 2, 3):
        try:
            return list(node.get_children())
        except Exception as error:
            if classify(error) not in TRANSIENT or number == 3:
                raise
            archive.sleep(2 if number == 1 else 10)
    return []


def top_folders(service):
    """The names the owner can choose from."""
    return sorted(node.name for node in service.root.get_children() if node.type in FOLDERS)


def export(archive, service, selected):
    root = _children(archive, service.root)
    missing = set(selected) - {node.name for node in root}
    for name in sorted(missing):
        archive.skip(f"Drive/{name}", "missing", "The chosen folder is not in iCloud Drive")
    if selected:
        root = [node for node in root if node.name in selected]
    base = archive.directory("Drive")
    # the folder of the top level that a list belongs to, for the progress line
    stack = [(root, base, 0, None)]
    while stack:
        nodes, folder, depth, top = stack.pop()
        archive.where = top
        names = place([(_key(node), node.name) for node in nodes])
        if depth == 0:
            # Drive's items lie directly in the folder of Drive: none may take the name of neod's own `.neo`
            names = {key: archive.top_name(name) for key, name in names.items()}
        for node in nodes:
            name = names[_key(node)]
            label = f"{archive.relative(folder)}/{name}"
            kind = node.type
            if kind == "trash":
                continue
            if kind in FOLDERS:
                if depth >= 60:
                    archive.skip(label, "too_deep")
                    continue
                try:
                    stack.append((_children(archive, node), archive.folder(folder, name), depth + 1, top or name))
                except Exception as error:
                    code = classify(error)
                    if code in RUN_WIDE or code in TRANSIENT:
                        raise
                    archive.skip(label, code, f"{type(error).__name__}: {error}")
            elif kind == "file":
                archive.attempt(label, lambda node=node, folder=folder, name=name: _file(archive, node, folder, name))
            else:
                report.log(f"Drive item of a kind neo does not know: {kind}")
                archive.skip(label, "unknown_type")


def _file(archive, node, folder, name):
    modified = node.date_modified
    tag = node.data.get("etag") or (modified.isoformat() if modified else None)
    size = node.size
    if size is None and node.data.get("size") in (0, "0"):
        size = 0
    archive.copy(
        archive.child(folder, name),
        [node.data.get("drivewsid"), tag, size] if tag else None,
        size,
        lambda: node.open(stream=True, timeout=(15, 120)),
        # A package (Pages, Numbers) downloads as an archive of its own size.
        exact=False,
        versioned=True,
    )
