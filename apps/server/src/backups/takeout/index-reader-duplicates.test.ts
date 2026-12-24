import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TAKEOUT_DUPLICATE_PAGE } from "@neo/shared";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IndexRefused, openIndex } from "./index-reader.js";

// The duplicate tables of the index (migration 5 of `apps/server/takeout/index.py`), read by the server as untrusted data.

let dir: string;
let path: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-takeout-dupes-index-"));
	path = join(dir, "index.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const DDL = `
CREATE TABLE audit_meta(key TEXT, value TEXT);
CREATE TABLE dupe_group(id INTEGER PRIMARY KEY, scope TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER, members INTEGER NOT NULL);
CREATE TABLE dupe_member(group_id INTEGER NOT NULL, ord INTEGER NOT NULL, side TEXT NOT NULL, name TEXT NOT NULL, folder TEXT, asset_key TEXT, path TEXT, rank INTEGER, created INTEGER, PRIMARY KEY(group_id, ord)) WITHOUT ROWID;
CREATE TABLE dupe_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE stack_run(id TEXT PRIMARY KEY, created INTEGER NOT NULL, finished INTEGER, state TEXT NOT NULL, undone INTEGER NOT NULL DEFAULT 0, counts TEXT NOT NULL) WITHOUT ROWID;
CREATE INDEX dupe_group_scope ON dupe_group(scope, id);
PRAGMA user_version = 5;`;

function make(extra = ""): { schema: never } {
	const db = new Database(path);
	db.exec(DDL);
	if (extra) db.exec(extra);
	const objects = (
		db.prepare("SELECT type, name FROM sqlite_master").all() as {
			type: string;
			name: string;
		}[]
	).map((row) => [row.type, row.name]);
	db.close();
	return { schema: { version: 5, objects, older: {} } as never };
}

const GROUPS = `
INSERT INTO dupe_group VALUES (1, 'takeout', 'aa', 2048, 2), (2, 'takeout', 'bb', 10, 3), (3, 'icloud', 'cc', NULL, 2), (4, 'across', 'dd', 5, 2);
INSERT INTO dupe_member VALUES (1, 0, 'google', 'IMG_1.jpg', 'Photos from 2019', NULL, NULL, NULL, NULL), (1, 1, 'google', 'IMG_1(1).jpg', 'Photos from 2019', NULL, NULL, NULL, NULL),
 (2, 0, 'google', 'a.jpg', 'x', NULL, NULL, NULL, NULL), (2, 1, 'google', 'b.jpg', 'y', NULL, NULL, NULL, NULL), (2, 2, 'google', 'c.jpg', NULL, NULL, NULL, NULL, NULL),
 (3, 0, 'icloud', 'IMG_9.HEIC', NULL, 'k1', NULL, 3, 1), (3, 1, 'icloud', 'IMG_9 copy.HEIC', NULL, 'k2', NULL, 2, 2),
 (4, 0, 'icloud', 'IMG_3.HEIC', NULL, 'k3', NULL, 3, 1), (4, 1, 'google', 'IMG_3.jpg', 'Photos from 2020', NULL, NULL, NULL, NULL);
INSERT INTO dupe_meta VALUES ('built_at', '5000'), ('immich.checked_at', '6000'), ('immich.files', '10'), ('immich.have', '7'), ('immich.neo', '4'), ('immich.other', '2'), ('immich.unclassified', '1'), ('immich.duplicateGroups', '3'), ('immich.duplicateAssets', '');
INSERT INTO stack_run VALUES ('${"1".repeat(20)}', 7000, 8000, 'done', 0, '{"groups":2,"stacked":2,"assets":4}'), ('${"2".repeat(20)}', 9000, NULL, 'running', 0, '{}'), ('${"3".repeat(20)}', 6000, 6500, 'damaged', 0, '{"groups":1,"stacked":1,"assets":2}');`;

describe("the duplicate tables", () => {
	it("count the groups and the extra files of each list, and say when they were made", () => {
		const { schema } = make(GROUPS);
		const index = openIndex(path, schema);
		const found = index.duplicates();
		expect(found.builtAt).toBe(5000);
		expect(found.scopes).toEqual({
			takeout: { groups: 2, extra: 3 },
			icloud: { groups: 1, extra: 1 },
			across: { groups: 1, extra: 1 },
		});
		expect(found.immich).toEqual({
			checkedAt: 6000,
			files: 10,
			have: 7,
			neo: 4,
			other: 2,
			unclassified: 1,
			duplicateGroups: 3,
			duplicateAssets: null,
		});
		// newest run first
		// a run whose record is damaged is listed like any other, not dropped
		expect(found.runs.map((r) => r.state)).toEqual([
			"running",
			"done",
			"damaged",
		]);
		expect(found.runs[1]?.counts).toEqual({ groups: 2, stacked: 2, assets: 4 });
		index.close();
	});

	it("are read as empty from an index of an earlier version", () => {
		const db = new Database(path);
		db.exec(
			"CREATE TABLE audit_meta(key TEXT, value TEXT); PRAGMA user_version = 4;",
		);
		db.close();
		const index = openIndex(path, {
			version: 5,
			objects: [["table", "unused"]],
			older: { "4": [["table", "audit_meta"]] },
		} as never);
		expect(index.duplicates().builtAt).toBeNull();
		expect(index.duplicates().scopes.takeout).toEqual({ groups: 0, extra: 0 });
		expect(index.duplicateGroups("takeout", null, 10)).toEqual({
			groups: [],
			next: null,
			total: 0,
		});
		expect([...index.duplicateAll("takeout")]).toEqual([]);
		index.close();
	});

	it("page a list by the id of its last group", () => {
		const { schema } = make(GROUPS);
		const index = openIndex(path, schema);
		const first = index.duplicateGroups("takeout", null, 1);
		expect(first.total).toBe(2);
		expect(first.next).toBe(1);
		expect(first.groups[0]).toEqual({
			id: 1,
			size: 2048,
			members: 2,
			items: [
				{ side: "google", name: "IMG_1.jpg", folder: "Photos from 2019" },
				{ side: "google", name: "IMG_1(1).jpg", folder: "Photos from 2019" },
			],
		});
		const second = index.duplicateGroups("takeout", 1, 1);
		expect(second.total).toBeNull();
		expect(second.next).toBeNull();
		expect(second.groups.map((g) => g.id)).toEqual([2]);
		expect(second.groups[0]?.items.at(-1)?.folder).toBeNull();
		// a page is never longer than the page of the contract
		expect(
			index.duplicateGroups("icloud", null, 10_000).groups.length,
		).toBeLessThanOrEqual(TAKEOUT_DUPLICATE_PAGE);
		index.close();
	});

	it("give the CSV every member of a list, in order, from one snapshot", () => {
		const { schema } = make(GROUPS);
		const index = openIndex(path, schema);
		index.snapshot();
		const rows = [...index.duplicateAll("takeout")];
		expect(rows.map((r) => [r.group, r.position, r.name])).toEqual([
			[1, 0, "IMG_1.jpg"],
			[1, 1, "IMG_1(1).jpg"],
			[2, 0, "a.jpg"],
			[2, 1, "b.jpg"],
			[2, 2, "c.jpg"],
		]);
		expect(rows[0]).toMatchObject({
			scope: "takeout",
			size: 2048,
			members: 2,
			side: "google",
		});
		expect([...index.duplicateAll("takeout", 2)]).toHaveLength(2);
		index.close();
	});

	it("read a row that is not what the worker writes as nothing, and cut a long name", () => {
		const { schema } = make(`
INSERT INTO dupe_group VALUES (1, 'takeout', 'aa', 1, 2), (2, 'bogus', 'bb', 1, 2), (3, 'takeout', 'cc', 1, 2);
INSERT INTO dupe_member VALUES (1, 0, 'google', '${"n".repeat(1000)}', NULL, NULL, NULL, NULL, NULL), (1, 1, 'weird', 'x', NULL, NULL, NULL, NULL, NULL),
 (3, 0, 'google', 'ok.jpg', NULL, NULL, NULL, NULL, NULL), (3, 1, 'google', 'ok2.jpg', NULL, NULL, NULL, NULL, NULL);
INSERT INTO dupe_meta VALUES ('built_at', 'not a number');
INSERT INTO stack_run VALUES ('short', 1, NULL, 'done', 0, '{}'), ('${"3".repeat(20)}', 2, NULL, 'exploded', 0, '{}'), ('${"4".repeat(20)}', 3, NULL, 'done', 0, 'not json');`);
		const index = openIndex(path, schema);
		const found = index.duplicates();
		expect(found.builtAt).toBeNull();
		// no run with an id or a state that is not the worker's; a count that is not JSON is no count
		expect(found.runs.map((r) => r.id)).toEqual(["4".repeat(20)]);
		expect(found.runs[0]?.counts).toEqual({});
		const page = index.duplicateGroups("takeout", null, 10);
		// the group with a member of a side that is not one is left out, not shown wrongly
		expect(page.groups.map((g) => g.id)).toEqual([3]);
		const csv = [...index.duplicateAll("takeout")];
		expect(csv.every((r) => r.name.length <= 400)).toBe(true);
		expect(csv.map((r) => r.side)).not.toContain("weird");
		index.close();
	});

	it("are not read from an index with objects that are not neod's", () => {
		const { schema } = make();
		const db = new Database(path);
		db.exec("CREATE TABLE extra(x);");
		db.close();
		expect(() => openIndex(path, schema)).toThrow(IndexRefused);
	});
});
