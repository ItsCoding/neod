import type { BrowseEntry } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { point } from "../test-fixtures";
import {
	browsablePoints,
	canBrowse,
	countWords,
	crumbsOf,
	leavingKindOf,
	nameOf,
	parentOf,
	pickBlocker,
	readOnlyNote,
	restoreBlocker,
	rootOf,
} from "./browse-model";

const entry = (path: string, type: BrowseEntry["type"] = "file") => ({
	path,
	type,
});

describe("where a backup is browsed from", () => {
	it("by kind, and not for a machine or another server", () => {
		expect(rootOf("stack")).toBe("/data");
		expect(rootOf("host-folders")).toBe("/host");
		expect(rootOf("neo")).toBe("/neo-self");
		expect(canBrowse("stack")).toBe(true);
		expect(canBrowse("neo")).toBe(true);
		expect(canBrowse("host-folders")).toBe(true);
		expect(canBrowse("machine")).toBe(false);
		expect(canBrowse("server-folders")).toBe(true);
		expect(canBrowse("server-project")).toBe(true);
		expect(leavingKindOf("server-folders")).toBe("server");
		expect(leavingKindOf("server-project")).toBe("server");
		expect(canBrowse("server-container")).toBe(true);
		expect(leavingKindOf("server-container")).toBe("server");
		expect(leavingKindOf("machine")).toBeNull();
		expect(rootOf("server")).toBe("/mirror");
	});

	it("a server's backup: the copy of its files below /mirror, named as on the server, database dumps in their own folder", () => {
		expect(crumbsOf("server", "coolify", "/mirror/data/coolify")).toEqual([
			{ label: "coolify", path: "/mirror" },
			{ label: "data", path: "/mirror/data" },
			{ label: "coolify", path: "/mirror/data/coolify" },
		]);
		expect(crumbsOf("server", "authentik", "/dumps/db.sql.gz")).toEqual([
			{ label: "authentik", path: "/mirror" },
			{ label: "Database dumps", path: "/dumps" },
			{ label: "db.sql.gz", path: "/dumps/db.sql.gz" },
		]);
		expect(nameOf("server", "/dumps", "dumps")).toBe("Database dumps");
		expect(pickBlocker("server", entry("/mirror/data/a.txt"))).toBeNull();
		expect(pickBlocker("server", entry("/mirror/data", "dir"))).toBeNull();
		expect(pickBlocker("server", entry("/mirror/data/l", "symlink"))).toMatch(
			/link/,
		);
		expect(
			pickBlocker("server", entry("/dumps/.neo-server.json")),
		).not.toBeNull();
		expect(readOnlyNote("server")).toMatch(/links/);
	});

	it("a name with a wildcard character is downloaded but not restored on its own; a dump is restored from its own line", () => {
		expect(restoreBlocker("server", ["/mirror/data/a.txt"])).toBeNull();
		expect(restoreBlocker("server", ["/mirror/data/a[1].txt"])).toMatch(
			/\* \? \[ or \]/,
		);
		expect(restoreBlocker("server", ["/dumps/db.sql.gz"])).toMatch(/dump/);
		expect(restoreBlocker("stack", ["/data/a[1].txt"])).toBeNull();
	});

	it("walks up, never above the root", () => {
		expect(parentOf("/data", "/data/pgdata/base")).toBe("/data/pgdata");
		expect(parentOf("/data", "/data/pgdata")).toBe("/data");
		expect(parentOf("/data", "/data")).toBe("/data");
	});

	it("names the way to a folder, the project folder by its real name", () => {
		expect(crumbsOf("stack", "immich", "/data/pgdata/base")).toEqual([
			{ label: "immich", path: "/data" },
			{ label: "pgdata", path: "/data/pgdata" },
			{ label: "base", path: "/data/pgdata/base" },
		]);
		expect(crumbsOf("stack", "immich", "/data")).toHaveLength(1);
		expect(nameOf("stack", "/data/_project", "_project")).toBe(
			"Project folder",
		);
		expect(nameOf("stack", "/data/_project/x", "x")).toBe("x");
		expect(nameOf("neo", "/data/_project", "_project")).toBe("_project");
	});
});

describe("an unnamed volume of a stack", () => {
	it("is called by its service and path, never by its random name", () => {
		const held = "a".repeat(64);
		const names = { [held]: "web · /data" };
		expect(nameOf("stack", `/data/${held}`, held, names)).toBe("web · /data");
		expect(nameOf("stack", `/data/${held}`, held)).toBe("Unnamed volume");
		expect(
			crumbsOf("stack", "immich", `/data/${held}`, names).at(-1)?.label,
		).toBe("web · /data");
		// a folder inside a volume keeps its own name, whatever it looks like
		expect(nameOf("stack", `/data/pgdata/${held}`, held)).toBe(held);
	});
});

describe("what cannot be picked", () => {
	it("neod's secrets, links and special files", () => {
		expect(pickBlocker("neo", entry("/neo-self/database", "dir"))).toMatch(
			/holds its secrets/,
		);
		expect(pickBlocker("neo", entry("/neo-self/vault-key/k"))).toMatch(
			/holds its secrets/,
		);
		// the stack files hold generated secrets and .env files: withheld like the rest, only a list of safe parts is offered
		expect(
			pickBlocker(
				"neo",
				entry("/neo-self/stack-files/generated/a/secrets.env"),
			),
		).toMatch(/holds its secrets/);
		expect(
			pickBlocker("neo", entry("/neo-self/stack-files/projects", "dir")),
		).toMatch(/holds its secrets/);
		expect(pickBlocker("neo", entry("/neo-self/notes-files/a.md"))).toBeNull();
		expect(pickBlocker("neo", entry("/neo-self/desktop", "dir"))).toBeNull();
		expect(pickBlocker("stack", entry("/data/v/l", "symlink"))).toMatch(/link/);
		expect(pickBlocker("stack", entry("/data/v/s", "other"))).toMatch(
			/Special/,
		);
	});

	it("folders a backup never reads, of a host item", () => {
		expect(pickBlocker("host-folders", entry("/host/var/lib/neo/x"))).toMatch(
			/not restored on its own/,
		);
		expect(
			pickBlocker("host-folders", entry("/host/srv/photos/a.jpg")),
		).toBeNull();
	});

	it("a stack: volumes and the project folder only", () => {
		expect(pickBlocker("stack", entry("/data/pgdata/x"))).toBeNull();
		expect(
			pickBlocker("stack", entry("/data/_project/compose.yaml")),
		).toBeNull();
		expect(pickBlocker("stack", entry("/elsewhere/x"))).toMatch(/not a part/);
	});
});

describe("the backups of the picker", () => {
	it("leaves out those without a snapshot, newest first", () => {
		const list = browsablePoints([
			point({ pointId: "a", snapshotId: "a", at: 1 }),
			point({ pointId: "folder", snapshotId: null, folder: "x", at: 9 }),
			point({ pointId: "c", snapshotId: "c", at: 3 }),
		]);
		expect(list.map((p) => p.pointId)).toEqual(["c", "a"]);
	});

	it("counts in words", () => {
		expect(countWords(1)).toBe("1 item selected");
		expect(countWords(3)).toBe("3 items selected");
	});
});

describe("bind mounts of a stack (B8)", () => {
	it("are named by their host folder, and the folder that holds them by its own name", () => {
		const binds = { "srv-media-0a1b2c3d": "/srv/media" };
		expect(nameOf("stack", "/data/_bind", "_bind", binds)).toBe("Bind mounts");
		expect(
			nameOf(
				"stack",
				"/data/_bind/srv-media-0a1b2c3d",
				"srv-media-0a1b2c3d",
				binds,
			),
		).toBe("/srv/media");
		// one the stack lost is shown by its key, and what is inside is shown as it is
		expect(
			nameOf("stack", "/data/_bind/old-0a1b2c3d", "old-0a1b2c3d", binds),
		).toBe("old-0a1b2c3d");
		expect(
			nameOf("stack", "/data/_bind/srv-media-0a1b2c3d/a.txt", "a.txt", binds),
		).toBe("a.txt");
		expect(
			crumbsOf("stack", "immich", "/data/_bind/srv-media-0a1b2c3d", binds).map(
				(c) => c.label,
			),
		).toEqual(["immich", "Bind mounts", "/srv/media"]);
	});
});
