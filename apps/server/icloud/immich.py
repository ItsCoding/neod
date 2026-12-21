"""Immich on the same host: an external library over `Photos/`, favourites and albums. Nothing is ever deleted."""

import time
from urllib.parse import quote

import requests

from archive import digest
from errors import Fail

PHOTOS = "Photos/"


class Immich:
    def __init__(self, url, key, sleep=time.sleep):
        self.url = url.rstrip("/")
        self.key = key
        self.sleep = sleep

    def api(self, method, path, body=None):
        try:
            response = requests.request(
                method,
                f"{self.url}/api{path}",
                headers={"x-api-key": self.key},
                json=body,
                timeout=(15, 90),
                allow_redirects=False,
            )
        except requests.RequestException as error:
            raise Fail("immich_unreachable", f"Immich did not answer ({type(error).__name__})") from error
        if response.status_code in (401, 403):
            raise Fail("immich_auth", f"Immich refused the API key (HTTP {response.status_code} on {path})")
        if not 200 <= response.status_code < 300:
            raise Fail("immich_failed", f"Immich answered HTTP {response.status_code} on {path}")
        try:
            return response.json() if response.content else None
        except ValueError as error:
            raise Fail("immich_failed", "The answer is not Immich's") from error

    def _libraries_at(self, import_path):
        return [
            item
            for item in self.api("GET", "/libraries")
            if import_path in [p.rstrip("/") for p in item["importPaths"]]
        ]

    def _checked(self, library, import_path):
        found = self.api("GET", "/libraries/" + quote(library, safe=""))
        if import_path not in [p.rstrip("/") for p in found["importPaths"]]:
            raise Fail("immich_path", f"The Immich library does not import {import_path}")
        return library

    def library(self, wanted, import_path, exclude=()):
        """The library over `import_path`, created when there is none. `exclude`: patterns of what Immich leaves out."""
        if wanted:
            return self._checked(wanted, import_path)
        owner = self.api("GET", "/users/me")["id"]
        matches = self._libraries_at(import_path)
        if not matches:
            body = {"name": "iCloud (neo)", "ownerId": owner, "importPaths": [import_path]}
            if exclude:
                body["exclusionPatterns"] = list(exclude)
            return self.api("POST", "/libraries", body)["id"]
        if len(matches) == 1 and matches[0]["ownerId"] == owner:
            return matches[0]["id"]
        raise Fail("immich_path", f"More than one Immich library, or another user's, imports {import_path}")

    def retarget(self, wanted, old_path, new_path):
        """The library that imports `old_path` imports `new_path` instead (the folder was moved and the volume of Immich changed).
        Nothing else of the library is touched; a library that does not import the old path (or already the new one) is not changed
        twice. Returns the library's id."""
        old, new = old_path.rstrip("/"), new_path.rstrip("/")
        if wanted:
            found = self.api("GET", "/libraries/" + quote(wanted, safe=""))
            library = wanted
        else:
            matches = self._libraries_at(old)
            if not matches:
                matches = self._libraries_at(new)
            owner = self.api("GET", "/users/me")["id"]
            matches = [m for m in matches if m["ownerId"] == owner]
            if len(matches) != 1:
                raise Fail("immich_path", f"No single Immich library of yours imports {old}")
            found, library = matches[0], matches[0]["id"]
        paths = [p.rstrip("/") for p in found["importPaths"]]
        if new in paths and old not in paths:
            return library
        if old not in paths:
            raise Fail("immich_path", f"The Immich library does not import {old}")
        paths = [new if p == old else p for p in paths]
        self.api("PUT", "/libraries/" + quote(library, safe=""), {"importPaths": paths})
        return library

    def test(self, wanted, import_path):
        """Changes nothing."""
        self.api("GET", "/server/ping")
        self.api("GET", "/users/me")
        if wanted:
            self._checked(wanted, import_path)
        else:
            self._libraries_at(import_path)

    def sync(self, assets, albums, wanted_library, import_path, exclude=()):
        """Returns how many pictures Immich has not imported yet."""
        prefix = import_path.rstrip("/")
        library = self.library(wanted_library, prefix, exclude)
        self.api("POST", f"/libraries/{library}/scan")
        wanted = {
            f"{prefix}/{entry['path'][len(PHOTOS):]}": key
            for key, entry in assets.items()
            if entry["path"].startswith(PHOTOS)
        }
        ids = self._match(library, wanted, assets)
        self._albums(library, albums, ids)
        return len(wanted) - len(ids)

    def _match(self, library, wanted, assets):
        ids = {}
        # Scans run in the background; what is still missing is picked up by the next run.
        for delay in (0, 3, 10, 30):
            self.sleep(delay)
            page = 1
            while True:
                body = {"libraryId": library, "size": 500, "page": page}
                result = self.api("POST", "/search/metadata", body)["assets"]
                for asset in result["items"]:
                    key = wanted.get(asset["originalPath"])
                    if key is None:
                        continue
                    ids[key] = asset["id"]
                    if assets[key]["favorite"] and not asset.get("isFavorite"):
                        self.api("PUT", "/assets/" + quote(asset["id"], safe=""), {"isFavorite": True})
                if not result.get("nextPage"):
                    break
                page += 1
            if len(ids) == len(wanted):
                break
        return ids

    def _albums(self, library, albums, ids):
        known = {a.get("description"): a for a in self.api("GET", "/albums") if not a.get("shared")}
        for key, album in albums.items():
            members = [ids[x] for x in album["members"] if x in ids]
            if not members:
                continue
            # The description marks the albums neo manages; albums made in Immich are never touched.
            marker = f"neo:icloud:{library}:{digest(key)}"
            current = known.get(marker)
            if current is None:
                current = self.api("POST", "/albums", {"albumName": album["name"], "description": marker})
            endpoint = "/albums/" + quote(current["id"], safe="")
            if current["albumName"] != album["name"]:
                self.api("PATCH", endpoint, {"albumName": album["name"]})
            for start in range(0, len(members), 500):
                results = self.api("PUT", endpoint + "/assets", {"ids": members[start : start + 500]})
                if any(not r["success"] and r.get("error") != "duplicate" for r in results):
                    raise Fail("immich_failed", "Immich refused to add pictures to an album")
