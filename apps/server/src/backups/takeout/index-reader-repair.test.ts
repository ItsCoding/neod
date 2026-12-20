import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openIndex } from "./index-reader.js";

// The repair's tables of the index (migration 3 of `apps/server/takeout/index.py`), read by the server as untrusted data.

let dir: string;
let path: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-takeout-repair-index-"));
	path = join(dir, "index.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const OBJECTS: [string, string][] = [
	["table", "audit_meta"],
	["table", "plan"],
	["table", "plan_row"],
	["table", "plan_album"],
	["table", "apply"],
	["table", "apply_row"],
];
const schema = { version: 3, objects: OBJECTS, older: {} };

const PLAN_A = "a".repeat(20);
const PLAN_B = "b".repeat(20);
const DIGEST = "c".repeat(64);
const counts = JSON.stringify({
	dates: { high: 2, medium: 1, low: 0 },
	places: 1,
	descriptions: 0,
	favourites: 1,
	albums: 1,
	memberships: 2,
	googleOnly: { items: 1, bytes: 10, archived: 0 },
	skipped: { xmp: 0, trashed: 0, undated: 0, lowDate: 0 },
});
const options = JSON.stringify({
	dates: true,
	places: true,
	descriptions: true,
	favourites: true,
	albums: true,
	lowConfidence: false,
	preferGoogle: false,
	googleOnly: true,
});

function make(extra = "") {
	const db = new Database(path);
	db.exec(`
CREATE TABLE audit_meta(key TEXT, value TEXT);
CREATE TABLE plan(id TEXT, created INTEGER, audit_at INTEGER, zone TEXT, options TEXT, digest TEXT, rows INTEGER, counts TEXT);
CREATE TABLE plan_row(plan_id TEXT, seq INTEGER, kind TEXT, key TEXT, path TEXT, size INTEGER, name TEXT, old_date INTEGER, date INTEGER, date_offset INTEGER, confidence TEXT, source TEXT, lat REAL, lon REAL, description TEXT, favorite INTEGER, archived INTEGER, xmp_sha TEXT, target TEXT);
CREATE TABLE plan_album(plan_id TEXT, seq INTEGER, title TEXT);
CREATE TABLE apply(id TEXT, plan_id TEXT, created INTEGER, finished INTEGER, first20 INTEGER, state TEXT, undone INTEGER, counts TEXT);
CREATE TABLE apply_row(apply_id TEXT, seq INTEGER, state TEXT, reason TEXT, immich_id TEXT);
INSERT INTO plan VALUES ('${PLAN_A}', 100, 5000, 'UTC', '${options}', '${DIGEST}', 3, '${counts}');
INSERT INTO plan VALUES ('${PLAN_B}', 200, 6000, 'UTC', '${options}', '${DIGEST}', 3, '${counts}');
${extra}
PRAGMA user_version = 3;`);
	return db;
}

const rows = (planId: string, n: number) =>
	Array.from(
		{ length: n },
		(_, i) =>
			`INSERT INTO plan_row VALUES ('${planId}', ${i}, '${i % 2 ? "google" : "icloud"}', 'k${i}', 'Photos/x${i}', 1, 'IMG_${i}.HEIC', 1000, 2000, 3600, 'high', 'json', ${i === 0 ? "1.5" : "NULL"}, ${i === 0 ? "2.5" : "NULL"}, ${i === 1 ? "'text'" : "NULL"}, ${i === 2 ? 1 : 0}, ${i === 3 ? 1 : 0}, NULL, NULL);`,
	).join("\n");

describe("the newest preview", () => {
	it("is the newest by its time, with its options, digest and counts", () => {
		make().close();
		const index = openIndex(path, schema);
		expect(index.latestPlan()).toMatchObject({
			id: PLAN_B,
			at: 200_000,
			auditAt: 6000,
			rows: 3,
			digest: DIGEST,
			counts: {
				dates: { high: 2, medium: 1, low: 0 },
				googleOnly: { items: 1 },
			},
			options: { googleOnly: true, lowConfidence: false },
		});
		index.close();
	});

	it("is nothing when there is none, or when the row does not read as one", () => {
		make("DELETE FROM plan;").close();
		let index = openIndex(path, schema);
		expect(index.latestPlan()).toBeNull();
		index.close();
		const db = new Database(path);
		db.exec(
			`INSERT INTO plan VALUES ('${PLAN_A}', 1, 1, 'UTC', 'not json', 'short', 1, '{}');`,
		);
		db.close();
		index = openIndex(path, schema);
		expect(index.latestPlan()).toBeNull();
		index.close();
	});

	it("is nothing in an index of the release before the repair (version 2: no plan tables)", () => {
		const db = new Database(path);
		db.exec(
			"CREATE TABLE audit_meta(key TEXT, value TEXT); INSERT INTO audit_meta VALUES ('complete', '1'), ('at', '7000'), ('icloud.status', 'ok'); PRAGMA user_version = 2;",
		);
		db.close();
		const index = openIndex(path, {
			version: 3,
			objects: OBJECTS,
			older: { "2": [["table", "audit_meta"]] },
		});
		// the report of that release is still read after an update (the repair is not)
		expect(index.reportTiles()?.at).toBe(7000);
		expect(index.latestPlan()).toBeNull();
		expect(index.planRows(PLAN_A, undefined, null, 10)).toEqual({
			rows: [],
			next: null,
		});
		expect(index.applies()).toEqual([]);
		index.close();
	});
});

describe("the rows of a preview", () => {
	it("are paged by their number, never over 50, and say whether there is a next page", () => {
		make(rows(PLAN_B, 120)).close();
		const index = openIndex(path, schema);
		const seen: number[] = [];
		let after: number | null = null;
		let pages = 0;
		for (;;) {
			const page = index.planRows(PLAN_B, undefined, after, 500);
			expect(page.rows.length).toBeLessThanOrEqual(50);
			seen.push(...page.rows.map((r) => r.seq));
			pages += 1;
			if (page.next === null) break;
			after = page.next;
		}
		expect(pages).toBe(3);
		expect(seen).toEqual(Array.from({ length: 120 }, (_, i) => i));
		index.close();
	});

	it("carry what each photo gets: date in milliseconds, a place, a description, favourite, archive, albums", () => {
		make(
			`${rows(PLAN_B, 5)}
INSERT INTO plan_album VALUES ('${PLAN_B}', 0, 'Summer');
INSERT INTO plan_album VALUES ('${PLAN_B}', 0, 'Alps');
INSERT INTO plan_album VALUES ('${PLAN_A}', 0, 'Other plan');`,
		).close();
		const index = openIndex(path, schema);
		const page = index.planRows(PLAN_B, undefined, null, 10);
		expect(page.rows[0]).toMatchObject({
			seq: 0,
			kind: "icloud",
			name: "IMG_0.HEIC",
			oldDate: 1_000_000,
			date: 2_000_000,
			confidence: "high",
			place: true,
			description: false,
			albums: ["Alps", "Summer"],
		});
		expect(page.rows[1]).toMatchObject({ kind: "google", description: true });
		expect(page.rows[2]?.favorite).toBe(true);
		expect(page.rows[3]).toMatchObject({ archived: true, place: false });
		index.close();
	});

	it("can be narrowed to the photos only Google has, and a plan's rows are not another's", () => {
		make(`${rows(PLAN_B, 6)}\n${rows(PLAN_A, 2)}`).close();
		const index = openIndex(path, schema);
		const google = index.planRows(PLAN_B, "google", null, 50);
		expect(google.rows.map((r) => r.seq)).toEqual([1, 3, 5]);
		expect(index.planRows(PLAN_A, undefined, null, 50).rows).toHaveLength(2);
		index.close();
	});

	it("leave out a row that does not read as one, and an odd name is only text", () => {
		make(
			`${rows(PLAN_B, 2)}
INSERT INTO plan_row VALUES ('${PLAN_B}', 5, 'weird', 'k', 'p', 1, 'x', 1, 1, 0, 'sure', NULL, NULL, NULL, NULL, 0, 0, NULL, NULL);
INSERT INTO plan_row VALUES ('${PLAN_B}', 6, 'icloud', 'k', 'p', 1, '<script>alert(1)</script>', 1, 1, 0, 'low', NULL, NULL, NULL, NULL, 0, 0, NULL, NULL);`,
		).close();
		const index = openIndex(path, schema);
		const page = index.planRows(PLAN_B, undefined, null, 50);
		expect(page.rows.map((r) => r.seq)).toEqual([0, 1, 6]);
		expect(page.rows[2]?.name).toBe("<script>alert(1)</script>");
		index.close();
	});
});

describe("the repairs that were applied", () => {
	const apply = (
		id: string,
		plan: string,
		created: number,
		state: string,
		undone = 0,
		count = "{}",
	) =>
		`INSERT INTO apply VALUES ('${id}', '${plan}', ${created}, ${state === "done" ? created + 5 : "NULL"}, 0, '${state}', ${undone}, '${count}');`;

	it("says how many rows no repair has done: a repair that is taken back does not count, a row the repair left alone is dealt with (review I-4, m-a)", () => {
		const id = "8".repeat(20);
		const marks = (state: string, from: number, to: number) =>
			Array.from(
				{ length: to - from },
				(_, i) =>
					`INSERT INTO apply_row VALUES ('${id}', ${from + i}, '${state}', NULL, NULL);`,
			).join("\n");
		const left = (extra: string) => {
			rmSync(path, { force: true });
			make(`${rows(PLAN_B, 30)}\n${extra}`).close();
			const index = openIndex(path, schema);
			const plan = index.latestPlan();
			index.close();
			return [plan?.left, plan?.leftFirst];
		};
		// no repair yet: everything is left, the first 20 are the try
		expect(left("")).toEqual([30, 20]);
		// 25 rows done (files) and 3 pending: 5 are left, none of the first 20
		expect(
			left(
				`${apply(id, PLAN_B, 10, "done")}\n${marks("files", 0, 22)}\n${marks("pending", 22, 25)}`,
			),
		).toEqual([5, 0]);
		// the same repair taken back: all of it is left again
		expect(
			left(`${apply(id, PLAN_B, 10, "undone", 1)}\n${marks("undone", 0, 25)}`),
		).toEqual([30, 20]);
		// a row left alone would be left alone again by the same preview: it is not "left", or "Apply to all" would make empty repairs
		expect(
			left(
				`${apply(id, PLAN_B, 10, "done")}\n${marks("files", 0, 10)}\n${marks("skipped", 10, 12)}`,
			),
		).toEqual([18, 8]);
	});

	it("come newest first, and only the newest that is not undone can be taken back", () => {
		make(
			`${apply("1".repeat(20), PLAN_A, 10, "done")}
${apply("2".repeat(20), PLAN_A, 20, "done")}
${apply("3".repeat(20), PLAN_B, 30, "undone", 1)}`,
		).close();
		const index = openIndex(path, schema);
		const out = index.applies();
		expect(out.map((a) => [a.id[0], a.undoable, a.undone])).toEqual([
			["3", false, true],
			["2", true, false],
			["1", false, false],
		]);
		expect(out[1]).toMatchObject({ at: 20_000, finishedAt: 25_000 });
		index.close();
	});

	it("count the rows by what became of them and the skipped ones by reason, from the rows and not from a number the file states", () => {
		const id = "4".repeat(20);
		make(
			`${apply(id, PLAN_A, 10, "files", 0, JSON.stringify({ written: 3, links: 1, skipped: { x: 9 }, immich: { applied: 2, favourites: 1 } }))}
INSERT INTO apply_row VALUES ('${id}', 0, 'files', NULL, NULL);
INSERT INTO apply_row VALUES ('${id}', 1, 'files', NULL, NULL);
INSERT INTO apply_row VALUES ('${id}', 2, 'pending', NULL, NULL);
INSERT INTO apply_row VALUES ('${id}', 3, 'skipped', 'xmp_changed', NULL);
INSERT INTO apply_row VALUES ('${id}', 4, 'skipped', 'xmp_changed', NULL);
INSERT INTO apply_row VALUES ('${id}', 5, 'skipped', 'source_missing', NULL);`,
		).close();
		const index = openIndex(path, schema);
		const [one] = index.applies();
		expect(one).toMatchObject({
			state: "files",
			rows: { files: 2, pending: 1, skipped: 3 },
			skipped: { xmp_changed: 2, source_missing: 1 },
			pending: 1,
			files: { written: 3, links: 1 },
			immich: { applied: 2, favourites: 1 },
		});
		index.close();
	});

	it("are read from a file with damaged counts as repairs with no counts, and a row that is not one is left out", () => {
		make(
			`INSERT INTO apply VALUES ('${"5".repeat(20)}', '${PLAN_A}', 10, NULL, 0, 'files', 0, 'not json');
INSERT INTO apply VALUES ('${"6".repeat(20)}', '${PLAN_A}', 20, NULL, 0, 'exploded', 0, '{}');
INSERT INTO apply VALUES ('${"7".repeat(20)}', '${PLAN_A}', 30, NULL, 0, 'files', 0, '{"written":-1,"links":"x","skipped":{"a":1}}');`,
		).close();
		const index = openIndex(path, schema);
		const out = index.applies();
		expect(out.map((a) => a.id[0])).toEqual(["7", "5"]);
		expect(out[0]?.files).toEqual({});
		index.close();
	});
});
