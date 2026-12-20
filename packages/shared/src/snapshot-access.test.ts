import { describe, expect, test } from "vitest";
import {
	bindSnapshotPath,
	dumpSnapshotPath,
	leaveProblem,
} from "./snapshot-access.js";

describe("what may leave a backup of neod", () => {
	const refused = [
		"/neo-self",
		"/neo-self/database",
		"/neo-self/database/neo.db",
		"/neo-self/vault-key/secret.key",
		"/neo-self/config/neo.env",
		// the stack files: a deploy writes the clear values of sealed secrets and the interpolated model
		"/neo-self/stack-files",
		"/neo-self/stack-files/generated",
		"/neo-self/stack-files/generated/abc/secrets.env",
		"/neo-self/stack-files/generated/abc/frozen.json",
		"/neo-self/stack-files/generated/abc/frozen.env",
		"/neo-self/stack-files/projects",
		"/neo-self/stack-files/projects/app/.env",
		"/neo-self/stack-files/projects/app/compose.yaml",
		// anything neo may learn to keep later is withheld until it is listed as safe
		"/neo-self/something-new/x",
		"/neo-self/desktopx",
		"/etc/passwd",
	];
	test.each(refused)("%s is withheld", (path) => {
		expect(leaveProblem("neo", path)).not.toBeNull();
	});

	const offered = [
		"/neo-self/desktop",
		"/neo-self/desktop/wallpaper/w.jpg",
		"/neo-self/desktop/icons/a.png",
		"/neo-self/notes-files/n.md",
		"/neo-self/notes-files",
	];
	test.each(offered)("%s is offered", (path) => {
		expect(leaveProblem("neo", path)).toBeNull();
	});
});

describe("what may leave a backup of a stack", () => {
	test("volumes and the project folder, as before", () => {
		expect(leaveProblem("stack", "/data/app_data/a.txt")).toBeNull();
		expect(leaveProblem("stack", "/data/_project/compose.yaml")).toBeNull();
		expect(leaveProblem("stack", "/data")).not.toBeNull();
		expect(leaveProblem("stack", "/other/x")).not.toBeNull();
	});

	test("a database dump is a file of its own, never the folder or anything else below it", () => {
		expect(leaveProblem("stack", "/dumps/db.sql.gz")).toBeNull();
		expect(leaveProblem("stack", "/dumps/my-db_1.sql.gz")).toBeNull();
		expect(leaveProblem("stack", "/dumps")).not.toBeNull();
		expect(leaveProblem("stack", "/dumps/db.sql")).not.toBeNull();
		expect(leaveProblem("stack", "/dumps/-x.sql.gz")).not.toBeNull();
		expect(leaveProblem("stack", "/dumps/a/b.sql.gz")).not.toBeNull();
		expect(leaveProblem("stack", "/dumps/../data/x.sql.gz")).not.toBeNull();
		expect(leaveProblem("host-folders", "/dumps/db.sql.gz")).not.toBeNull();
		expect(leaveProblem("neo", "/dumps/db.sql.gz")).not.toBeNull();
	});

	test("the snapshot path of a service's dump", () => {
		expect(dumpSnapshotPath("db")).toBe("/dumps/db.sql.gz");
	});
});

describe("what may leave a backup of a stack: bind mounts (B8)", () => {
	test("a bind mount's folder or file, and what is in it", () => {
		expect(leaveProblem("stack", "/data/_bind/srv-media-0a1b2c3d")).toBeNull();
		expect(
			leaveProblem("stack", "/data/_bind/srv-media-0a1b2c3d/photos/a.jpg"),
		).toBeNull();
	});

	test("not the grouping folder, not a name that is no key, nothing outside", () => {
		expect(leaveProblem("stack", "/data/_bind")).not.toBeNull();
		expect(leaveProblem("stack", "/data/_bind/Not_A_Key")).not.toBeNull();
		expect(leaveProblem("stack", "/data/_bind/-x")).not.toBeNull();
		expect(leaveProblem("stack", "/data/_bind/a/../../etc")).not.toBeNull();
		expect(
			leaveProblem("host-folders", "/data/_bind/a-0a1b2c3d"),
		).not.toBeNull();
		expect(leaveProblem("neo", "/data/_bind/a-0a1b2c3d")).not.toBeNull();
	});

	test("the snapshot path of a bind", () => {
		expect(bindSnapshotPath("srv-media-0a1b2c3d")).toBe(
			"/data/_bind/srv-media-0a1b2c3d",
		);
	});
});

describe("what may leave a backup of another server (B8)", () => {
	test("a file or folder of the mirror, and one database dump", () => {
		expect(leaveProblem("server", "/mirror/data/coolify")).toBeNull();
		expect(
			leaveProblem("server", "/mirror/data/coolify/a b/[1].txt"),
		).toBeNull();
		expect(leaveProblem("server", dumpSnapshotPath("db"))).toBeNull();
	});

	test("not the mirror itself, not the manifest, not what is outside, no dot segments", () => {
		expect(leaveProblem("server", "/mirror")).not.toBeNull();
		expect(leaveProblem("server", "/")).not.toBeNull();
		expect(leaveProblem("server", "/dumps")).not.toBeNull();
		expect(leaveProblem("server", "/dumps/.neo-server.json")).not.toBeNull();
		expect(leaveProblem("server", "/mirror/../dumps/db.sql.gz")).not.toBeNull();
		expect(leaveProblem("server", "/mirror//etc")).not.toBeNull();
		expect(leaveProblem("server", "/mirror/etc/")).not.toBeNull();
		expect(leaveProblem("server", "/data/app_data")).not.toBeNull();
		expect(leaveProblem("server", "/neo-self/desktop")).not.toBeNull();
		expect(leaveProblem("stack", "/mirror/etc")).not.toBeNull();
		expect(leaveProblem("neo", "/mirror/etc")).not.toBeNull();
	});
});
