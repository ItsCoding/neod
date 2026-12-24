"""A stand-in Immich on a local port: just the routes the repair uses, with state, a log of every call, and switches for the way it
misbehaves. No real Immich, no network."""

import json
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

KEY = "test-key-0123456789"


def new_id():
    return str(uuid.uuid4())


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _body(self):
        size = int(self.headers.get("content-length") or 0)
        if not size:
            return None
        return json.loads(self.rfile.read(size))

    def _send(self, status, value=None, headers=None, raw=None):
        data = raw if raw is not None else (b"" if value is None else json.dumps(value).encode())
        self.send_response(status)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def handle_any(self, method):
        server = self.server.state
        path = self.path.split("?")[0]
        body = self._body() if method in ("POST", "PUT", "DELETE", "PATCH") else None
        server.calls.append((method, path, body))
        if self.headers.get("x-api-key") != server.key:
            return self._send(401, {"message": "no"})
        if server.redirect and path == server.redirect[0]:
            return self._send(302, headers={"location": server.redirect[1]})
        if server.fail.get((method, path)):
            return self._send(server.fail[(method, path)], {"message": "x"})
        answer = server.override.get((method, path))
        if answer is not None:
            return self._send(200, raw=answer)
        if server.limit.get((method, path), 0) > 0:
            server.limit[(method, path)] -= 1
            return self._send(429, headers={"retry-after": server.retry_after})
        return server.route(self, method, path, body)

    def do_GET(self):
        self.handle_any("GET")

    def do_POST(self):
        self.handle_any("POST")

    def do_PUT(self):
        self.handle_any("PUT")

    def do_DELETE(self):
        self.handle_any("DELETE")

    def do_PATCH(self):
        self.handle_any("PATCH")


class State:
    def __init__(self):
        self.key = KEY
        self.calls = []
        self.fail = {}
        self.override = {}
        self.limit = {}
        self.redirect = None
        self.owner = new_id()
        self.assets = {}
        self.libraries = {}
        self.albums = {}
        self.to_discover = {}
        self.reads = {}
        self.lag = 0
        self.enum = ["refresh-metadata", "regenerate-thumbnail"]
        self.bulk = ["ids", "isFavorite", "visibility"]
        self.refreshed = []
        self.retry_after = "1"
        # whether this Immich can search by album (a switch: older ones cannot)
        self.album_search = True
        # stacks, the look-up by checksum and the duplicates list (switches: older ones cannot)
        self.stacks_api = True
        self.stacks_search = True
        # an Immich that does not know the `primaryAssetId` filter answers with every stack
        self.stacks_filter_ignored = False
        self.upload_check = True
        self.stacks = {}
        self.duplicates = []

    # ---- helpers for the test ----

    def library(self, import_path, owner=None, name="Library"):
        ident = new_id()
        self.libraries[ident] = {"id": ident, "name": name, "ownerId": owner or self.owner, "importPaths": [import_path]}
        return ident

    def asset(self, library, path, favorite=False, visibility="timeline", date=None, checksum=None):
        ident = new_id()
        self.assets[ident] = {
            "checksum": checksum,
            "id": ident,
            "originalPath": path,
            "libraryId": library,
            "isFavorite": favorite,
            "visibility": visibility,
            "exifInfo": {"dateTimeOriginal": date},
            # the real Immich sends `null` for an asset that is in no stack; a test of one without the field pops it
            "stack": None,
        }
        return ident

    def album(self, name, description="", members=()):
        ident = new_id()
        self.albums[ident] = {"id": ident, "albumName": name, "description": description, "shared": False, "assets": list(members)}
        return ident

    def mutations(self):
        return [c for c in self.calls if c[0] != "GET" and c[1] not in ("/api/search/metadata",)]

    # ---- the routes ----

    def route(self, h, method, path, body):
        send = h._send
        if path == "/api/server/ping":
            return send(200, {"res": "pong"})
        if path == "/api/users/me":
            return send(200, {"id": self.owner, "email": "x@example.test"})
        if path == "/api/spec.json":
            return send(
                200,
                {
                    "components": {
                        "schemas": {
                            "AssetJobName": {"enum": self.enum},
                            "AssetBulkUpdateDto": {"properties": {k: {} for k in self.bulk}},
                            "MetadataSearchDto": {"properties": {"libraryId": {}, **({"albumIds": {}} if self.album_search else {})}},
                            **({"StackCreateDto": {}} if self.stacks_api else {}),
                            **({"AssetBulkUploadCheckDto": {}} if self.upload_check else {}),
                        }
                    }
                },
            )
        if path == "/api/libraries" and method == "GET":
            return send(200, list(self.libraries.values()))
        if path == "/api/libraries" and method == "POST":
            ident = new_id()
            self.libraries[ident] = {"id": ident, "name": body["name"], "ownerId": body["ownerId"], "importPaths": body["importPaths"]}
            return send(201, self.libraries[ident])
        if path.startswith("/api/libraries/") and path.endswith("/scan"):
            lib = path.split("/")[3]
            for p in self.to_discover.pop(lib, []):
                self.asset(lib, p)
            return send(204)
        if path.startswith("/api/libraries/") and method == "GET":
            found = self.libraries.get(path.split("/")[3])
            return send(200, found) if found else send(404, {"message": "no"})
        if path == "/api/search/metadata":
            if body.get("albumIds"):
                wanted = {i for a in body["albumIds"] for i in self.albums.get(a, {}).get("assets", [])}
                every = [a for i, a in self.assets.items() if i in wanted]
            else:
                library = body["libraryId"]
                every = [a for a in self.assets.values() if a["libraryId"] == library]
            page = body.get("page", 1)
            size = body.get("size", 100)
            chunk = every[(page - 1) * size : page * size]
            more = str(page + 1) if page * size < len(every) else None
            return send(200, {"assets": {"items": chunk, "nextPage": more, "total": len(every)}})
        if path == "/api/assets/bulk-upload-check":
            results = []
            for item in body["assets"]:
                found = next((a for a in self.assets.values() if a.get("checksum") and a["checksum"] == item["checksum"]), None)
                if found:
                    results.append({"id": item["id"], "action": "reject", "reason": "duplicate", "assetId": found["id"]})
                else:
                    results.append({"id": item["id"], "action": "accept"})
            return send(200, {"results": results})
        if path == "/api/duplicates" and method == "GET":
            return send(200, self.duplicates)
        if path == "/api/stacks" and method == "GET" and self.stacks_search:
            wanted = parse_qs(urlparse(h.path).query).get("primaryAssetId", [None])[0]
            return send(200, [{"id": s["id"], "primaryAssetId": s["primaryAssetId"], "assets": [{"id": i} for i in s["assetIds"]]} for s in self.stacks.values() if wanted in (None, s["primaryAssetId"]) or self.stacks_filter_ignored])
        if path == "/api/stacks" and method == "POST":
            ids = body["assetIds"]
            if len(ids) < 2 or any(i not in self.assets or self.assets[i].get("stack") for i in ids):
                return send(400, {"message": "cannot stack"})
            ident = new_id()
            self.stacks[ident] = {"id": ident, "primaryAssetId": ids[0], "assetIds": list(ids)}
            for i in ids:
                self.assets[i]["stack"] = {"id": ident, "primaryAssetId": ids[0], "assetCount": len(ids)}
            return send(201, {"id": ident, "primaryAssetId": ids[0], "assets": [{"id": i} for i in ids]})
        if path.startswith("/api/stacks/"):
            stack = self.stacks.get(path.split("/")[3])
            if stack is None:
                return send(400, {"message": "Not found or no stack.read access", "error": "Bad Request", "statusCode": 400})
            if method == "DELETE":
                for i in stack["assetIds"]:
                    if i in self.assets:
                        self.assets[i]["stack"] = None
                self.stacks.pop(stack["id"])
                return send(204)
            return send(200, {"id": stack["id"], "primaryAssetId": stack["primaryAssetId"], "assets": [{"id": i} for i in stack["assetIds"]]})
        if path == "/api/assets/jobs":
            if body["name"] not in self.enum:
                return send(400, {"message": "bad name"})
            self.refreshed.append(list(body["assetIds"]))
            if self.lag > 0:
                self.lag -= 1
            else:
                for ident in body["assetIds"]:
                    if ident in self.reads and ident in self.assets:
                        self.assets[ident]["exifInfo"]["dateTimeOriginal"] = self.reads[ident]
            return send(204)
        if path == "/api/assets" and method == "PUT":
            for ident in body["ids"]:
                asset = self.assets.get(ident)
                if asset is None:
                    continue
                if "isFavorite" in body:
                    asset["isFavorite"] = body["isFavorite"]
                if "visibility" in body:
                    asset["visibility"] = body["visibility"]
            return send(204)
        if path.startswith("/api/assets/") and method == "GET":
            found = self.assets.get(path.split("/")[3])
            return send(200, found) if found else send(400, {"message": "Not found or no asset.read access", "error": "Bad Request", "statusCode": 400})
        if path == "/api/albums" and method == "GET":
            return send(200, [{k: v for k, v in a.items() if k != "assets"} for a in self.albums.values()])
        if path == "/api/albums" and method == "POST":
            ident = self.album(body["albumName"], body.get("description", ""))
            return send(201, {k: v for k, v in self.albums[ident].items() if k != "assets"})
        if path.startswith("/api/albums/") and path.endswith("/assets"):
            album = self.albums.get(path.split("/")[3])
            if album is None:
                return send(404, {"message": "no"})
            results = []
            for ident in body["ids"]:
                if method == "PUT":
                    if ident in album["assets"]:
                        results.append({"id": ident, "success": False, "error": "duplicate"})
                    else:
                        album["assets"].append(ident)
                        results.append({"id": ident, "success": True})
                else:
                    if ident in album["assets"]:
                        album["assets"].remove(ident)
                    results.append({"id": ident, "success": True})
            return send(200, results)
        if path.startswith("/api/albums/") and method == "GET":
            album = self.albums.get(path.split("/")[3])
            if album is None:
                return send(400, {"message": "Not found or no album.read access", "error": "Bad Request", "statusCode": 400})
            return send(200, {**album, "assets": [{"id": i} for i in album["assets"]]})
        if path.startswith("/api/albums/") and method == "DELETE":
            self.albums.pop(path.split("/")[3], None)
            return send(204)
        return send(404, {"message": "unknown route"})


class Server:
    def __enter__(self):
        self.state = State()
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.state = self.state
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        return self

    def __exit__(self, *args):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(5)
