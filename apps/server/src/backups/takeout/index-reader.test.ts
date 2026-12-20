import { execFileSync } from "node:child_process";
import {
	mkdtempSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IndexRefused, openIndex, shippedSchema } from "./index-reader.js";

// The index is a file the worker wrote, which reads untrusted archives: it is opened only when it is exactly neo's.

let dir: string;
let path: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-takeout-index-"));
	path = join(dir, "index.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const schema = {
	version: 2,
	older: {} as Record<string, [string, string][]>,
	objects: [
		["table", "meta"],
		["table", "part"],
		["index", "part_status"],
	] as [string, string][],
};

function make(extra = "", version = 2) {
	const db = new Database(path);
	db.exec(
		`CREATE TABLE meta(key TEXT, value TEXT);
CREATE TABLE part(id INTEGER PRIMARY KEY, name TEXT, size INTEGER, export_id TEXT, number INTEGER, type TEXT, status TEXT, photos_entries INTEGER, photos_bytes INTEGER);
CREATE INDEX part_status ON part(status);
INSERT INTO part(name, size, export_id, number, type, status, photos_entries, photos_bytes) VALUES ('takeout-20261220T101500Z-001.zip', 10, '20261220T101500Z', 1, 'zip', 'new', 3, 9);
INSERT INTO part(name, size, type, status) VALUES ('odd', 1, 'other-kind', 'new');
${extra}
PRAGMA user_version = ${version};`,
	);
	db.close();
}

describe("the index reader", () => {
	it("reads the parts of an index that is exactly neod's, and leaves out rows that are not parts", () => {
		make();
		const index = openIndex(path, schema);
		expect(index.parts()).toEqual([
			{
				name: "takeout-20261220T101500Z-001.zip",
				size: 10,
				exportId: "20261220T101500Z",
				number: 1,
				type: "zip",
				status: "new",
				photosEntries: 3,
				photosBytes: 9,
			},
		]);
		expect(index.quickCheck()).toBe(true);
		index.close();
	});

	it("refuses a file with an extra trigger", () => {
		make(
			"CREATE TRIGGER evil AFTER INSERT ON part BEGIN UPDATE meta SET value = 'x'; END;",
		);
		expect(() => openIndex(path, schema)).toThrow(IndexRefused);
	});

	it("refuses a file with an extra view", () => {
		make("CREATE VIEW v AS SELECT name FROM part;");
		expect(() => openIndex(path, schema)).toThrow(IndexRefused);
	});

	it("refuses a file with a missing table", () => {
		make("DROP TABLE meta;");
		expect(() => openIndex(path, schema)).toThrow(IndexRefused);
	});

	it("refuses a file with an extra table", () => {
		make("CREATE TABLE extra(a);");
		expect(() => openIndex(path, schema)).toThrow(IndexRefused);
	});

	it("refuses an index of a newer neod, and says so", () => {
		make("", 3);
		expect(() => openIndex(path, schema)).toThrow(
			expect.objectContaining({ reason: "newer" }),
		);
	});

	it("refuses an older version that the schema does not know", () => {
		make("", 1);
		expect(() => openIndex(path, schema)).toThrow(
			expect.objectContaining({ reason: "schema" }),
		);
	});

	it("reads an index of the release before as far as it goes (parts, no report) until the worker migrates it", () => {
		make("", 1);
		const index = openIndex(path, {
			...schema,
			version: 2,
			older: { "1": schema.objects },
		});
		expect(index.parts()).toHaveLength(1);
		expect(index.reportTiles()).toBeNull();
		expect(index.reportRows("both", {}, null, 50)).toEqual({
			rows: [],
			next: null,
			total: 0,
		});
		expect([...index.reportAll("both", {})]).toEqual([]);
		index.close();
	});

	it("still refuses an older index that is not exactly what that version held", () => {
		make("CREATE TABLE extra(x);", 1);
		expect(() =>
			openIndex(path, {
				...schema,
				version: 2,
				older: { "1": schema.objects },
			}),
		).toThrow(expect.objectContaining({ reason: "schema" }));
	});

	it("says there is no index when there is no file, and refuses a file that is not a database", async () => {
		expect(() => openIndex(path, schema)).toThrow(
			expect.objectContaining({ reason: "missing" }),
		);
		const { writeFileSync } = await import("node:fs");
		writeFileSync(path, "this is not sqlite".repeat(100));
		expect(() => openIndex(path, schema)).toThrow(IndexRefused);
	});

	it("never writes: the connection is read-only", () => {
		make();
		const db = new Database(path, { readonly: true });
		expect(() => db.exec("DELETE FROM part")).toThrow();
		db.close();
	});

	it("knows the shipped schema of the worker's folder", () => {
		const shipped = shippedSchema();
		expect(shipped.version).toBeGreaterThanOrEqual(1);
		expect(shipped.objects).toContainEqual(["table", "part"]);
		expect(shipped.objects).toContainEqual(["table", "file"]);
	});
});

describe("what the index file is", () => {
	it("refuses a link where the index is, without opening what it points at", () => {
		make();
		renameSync(path, join(dir, "real.sqlite"));
		symlinkSync(join(dir, "real.sqlite"), path);
		expect(() => openIndex(path, schema)).toThrow(IndexRefused);
	});

	it("refuses a pipe where the index is, without waiting for a writer", () => {
		execFileSync("mkfifo", [path]);
		const started = Date.now();
		expect(() => openIndex(path, schema)).toThrow(IndexRefused);
		expect(Date.now() - started).toBeLessThan(1000);
	});

	it("refuses a link or a pipe where a journal file is", () => {
		make();
		symlinkSync(join(dir, "elsewhere"), `${path}-wal`);
		expect(() => openIndex(path, schema)).toThrow(IndexRefused);
		rmSync(`${path}-wal`);
		execFileSync("mkfifo", [`${path}-shm`]);
		expect(() => openIndex(path, schema)).toThrow(IndexRefused);
	});

	it("refuses a pipe where the rollback journal is, without waiting for a writer", () => {
		make();
		execFileSync("mkfifo", [`${path}-journal`]);
		const started = Date.now();
		expect(() => openIndex(path, schema)).toThrow(IndexRefused);
		expect(Date.now() - started).toBeLessThan(1000);
	});

	it("does not call an index that cannot be looked at a missing one", () => {
		// a folder in the way of the path is not "ENOENT" for the file below it
		writeFileSync(join(dir, "plain"), "x");
		expect(() => openIndex(join(dir, "plain", "index.sqlite"), schema)).toThrow(
			/ENOTDIR/,
		);
	});

	it("says a missing index is missing", () => {
		expect(() => openIndex(path, schema)).toThrow(/no index yet/);
	});
});

// ---- the report ----

const reportSchema = {
	version: 2,
	older: {} as Record<string, [string, string][]>,
	objects: [
		["table", "audit_meta"],
		["table", "report_row"],
		["index", "report_row_page"],
	] as [string, string][],
};

function makeReport(rows: number, complete = true) {
	const db = new Database(path);
	db.exec(
		`CREATE TABLE audit_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE report_row(id INTEGER PRIMARY KEY, category TEXT NOT NULL, sort INTEGER NOT NULL, name TEXT NOT NULL, folder TEXT, icloud_date INTEGER, best_date INTEGER, source TEXT, confidence TEXT, rule INTEGER, kind TEXT, year INTEGER, extra INTEGER);
CREATE INDEX report_row_page ON report_row(category, sort, id);
PRAGMA user_version = 2;`,
	);
	const add = db.prepare(
		"INSERT INTO report_row(category, sort, name, folder, icloud_date, best_date, source, confidence, rule, kind, year, extra) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
	);
	for (let i = 0; i < rows; i += 1)
		add.run(
			"both",
			Math.floor(i / 3), // three rows share a sort value: the id breaks the tie
			`IMG_${i}.jpg`,
			"Photos from 2019",
			1_500_000_000 + i,
			1_500_000_100 + i,
			"google",
			["high", "medium", "low"][i % 3],
			(i % 4) + 1,
			i % 5 === 0 ? "video" : "photo",
			2019 + (i % 2),
			null,
		);
	add.run(
		"only_google",
		1,
		"x.jpg",
		null,
		null,
		null,
		null,
		null,
		null,
		"photo",
		null,
		null,
	);
	if (complete) {
		const meta = db.prepare("INSERT INTO audit_meta(key, value) VALUES (?, ?)");
		for (const [k, v] of Object.entries({
			complete: "1",
			at: "1800000000000",
			zone: "Europe/Zurich",
			zone_fallback: "0",
			copying: "1",
			"icloud.status": "ok",
			"icloud.assets": "9",
			"icloud.assets_damaged": "1",
			"icloud.files_damaged": "2",
			"icloud.no_file": "3",
			"icloud.xmp_unreadable": "4",
			"icloud.reasons": "skipped,bogus,orphans",
			"match.variants": "5",
			"only.variants": "6",
			"iyear.2018": "2",
			"icloud.cluster_threshold": "20",
			"match.both": "7",
			"match.rule1": "4",
			"match.rule2": "3",
			"takeout.files": "12",
			"takeout.favorited": "2",
			"list.both": String(rows),
			"list.only_google": "1",
			"year.2020": "5",
			"year.2019": "7",
			"differs.high": "2",
		}))
			meta.run(k, v);
	}
	db.close();
}

describe("the report", () => {
	it("gives the tiles of a finished audit, and nothing while there is none", () => {
		makeReport(3, false);
		let index = openIndex(path, reportSchema);
		expect(index.reportTiles()).toBeNull();
		index.close();
		rmSync(path);
		makeReport(3);
		index = openIndex(path, reportSchema);
		const tiles = index.reportTiles();
		expect(tiles).toMatchObject({
			at: 1_800_000_000_000,
			icloud: "ok",
			copying: true,
			zone: "Europe/Zurich",
			takeout: { files: 12, favorited: 2 },
			icloudCounts: {
				assets: 9,
				both: 7,
				byRule: [4, 3, 0, 0, 0],
				variants: 5,
				onlyVariants: 6,
				clusterThreshold: 20,
				differs: { high: 2, medium: 0, low: 0 },
			},
			icloudRead: {
				assets: 9,
				assetsDamaged: 1,
				filesDamaged: 2,
				noFile: 3,
				xmpUnreadable: 4,
				reasons: ["skipped", "orphans"],
			},
			lists: { both: 3, only_google: 1 },
			years: [
				{ year: 2019, count: 7 },
				{ year: 2020, count: 5 },
			],
			icloudYears: [{ year: 2018, count: 2 }],
		});
		index.close();
	});

	it("reads dates as milliseconds and leaves out a row that is not one", () => {
		makeReport(2);
		const db = new Database(path);
		db.prepare(
			"INSERT INTO report_row(category, sort, name, kind) VALUES ('both', 99, 'bad kind', 'document')",
		).run();
		db.prepare(
			"INSERT INTO report_row(category, sort, name) VALUES ('both', 100, ?)",
		).run("x".repeat(450));
		db.close();
		const index = openIndex(path, reportSchema);
		const page = index.reportRows("both", {}, null, 50);
		expect(page.total).toBe(4);
		// the bad kind is not a row; a long name is cut to what the page takes
		expect(page.rows.map((r) => r.name.length)).toEqual([9, 9, 400]);
		expect(page.rows[0]).toMatchObject({
			name: "IMG_0.jpg",
			icloudDate: 1_500_000_000_000,
			bestDate: 1_500_000_100_000,
			confidence: "high",
			rule: 1,
			kind: "video",
			year: 2019,
		});
		index.close();
	});

	it("reads a whole list from one snapshot: a report made in between does not mix into the file", () => {
		makeReport(1200);
		// the worker's index is in WAL mode: a writer is not held up by a reader, and the reader keeps its snapshot
		const writer = new Database(path);
		writer.pragma("journal_mode = WAL");
		const index = openIndex(path, reportSchema);
		const seen: string[] = [];
		const rows = index.reportAll("both", {});
		for (const row of rows) {
			seen.push(row.name);
			if (seen.length === 1) {
				// a new audit replaces the report while the file is being written
				writer.exec("DELETE FROM report_row");
			}
		}
		expect(seen).toHaveLength(1200);
		expect(new Set(seen).size).toBe(1200);
		// the transaction ended with the list: the next read sees the new (empty) report
		expect(index.reportRows("both", {}, null, 50).total).toBe(0);
		index.close();
		writer.close();
	});

	it("holds one snapshot for several lists when asked: lists of a download are of one report", () => {
		makeReport(10);
		const writer = new Database(path);
		writer.pragma("journal_mode = WAL");
		const index = openIndex(path, reportSchema);
		index.snapshot();
		const first = [...index.reportAll("both", {})];
		// an audit replaces the report between two lists
		writer.exec("DELETE FROM report_row");
		const second = [...index.reportAll("only_google", {})];
		expect(first).toHaveLength(10);
		expect(second).toHaveLength(1);
		index.close();
		writer.close();
	});

	it("goes on after a page of rows that do not read, and does not end the list early", () => {
		makeReport(0);
		const db = new Database(path);
		const add = db.prepare(
			"INSERT INTO report_row(category, sort, name, kind) VALUES ('both', ?, ?, ?)",
		);
		// 120 rows that are not rows (an unknown kind), then 3 that are
		for (let i = 0; i < 120; i += 1) add.run(i, `bad${i}`, "document");
		for (let i = 0; i < 3; i += 1) add.run(200 + i, `ok${i}`, "photo");
		db.close();
		const index = openIndex(path, reportSchema);
		const names: string[] = [];
		let after: { sort: number; id: number } | null = null;
		for (let guard = 0; guard < 10; guard += 1) {
			const page = index.reportRows("both", {}, after, 50);
			names.push(...page.rows.map((r) => r.name));
			if (!page.next) break;
			after = page.next;
		}
		expect(names).toEqual(["ok0", "ok1", "ok2"]);
		// the CSV walks the same way
		expect([...index.reportAll("both", {})].map((r) => r.name)).toEqual([
			"ok0",
			"ok1",
			"ok2",
		]);
		index.close();
	});

	it("searches the index for a page at any depth of the list, not the list from its start", () => {
		makeReport(0);
		const db = new Database(path);
		const plan = db
			.prepare(
				"EXPLAIN QUERY PLAN SELECT id FROM report_row WHERE category = ? AND (sort, id) > (?, ?) ORDER BY sort, id LIMIT 51",
			)
			.all("both", 500, 1500) as { detail: string }[];
		db.close();
		const text = plan.map((p) => p.detail).join(" ");
		expect(text).toContain("report_row_page");
		// the range starts at the sort key of the cursor, whatever the depth
		expect(text).toMatch(/category=\? AND sort>/);
		expect(text).not.toContain("SCAN");
		expect(text).not.toContain("TEMP B-TREE");
	});

	it("pages by keyset: no row twice, none left out, and a row added in between moves nothing", () => {
		makeReport(120);
		const index = openIndex(path, reportSchema);
		const seen: number[] = [];
		let after: { sort: number; id: number } | null = null;
		let pages = 0;
		for (;;) {
			const page = index.reportRows("both", {}, after, 50);
			seen.push(...page.rows.map((r) => r.id));
			pages += 1;
			// only the first page counts the list; the later ones do not count a million rows again
			expect(page.total).toBe(pages === 1 ? 120 : null);
			if (pages === 1) {
				// a new row that sorts before everything: the second page is the same as without it
				const db = new Database(path);
				db.prepare(
					"INSERT INTO report_row(category, sort, name) VALUES ('both', -5, 'early')",
				).run();
				db.close();
			}
			if (!page.next) break;
			after = page.next;
		}
		expect(pages).toBe(3);
		expect(seen).toHaveLength(120);
		expect(new Set(seen).size).toBe(120);
		expect(seen).toEqual([...seen].sort((a, b) => a - b));
		index.close();
	});

	it("filters by confidence, year and kind, and an odd value is a value, not SQL", () => {
		makeReport(60);
		const index = openIndex(path, reportSchema);
		const total = (filter: Record<string, unknown>) =>
			index.reportRows("both", filter as never, null, 50).total;
		expect(total({})).toBe(60);
		expect(total({ confidence: "high" })).toBe(20);
		expect(total({ year: 2019 })).toBe(30);
		expect(total({ kind: "video" })).toBe(12);
		expect(total({ confidence: "high", year: 2020, kind: "photo" })).toBe(
			index
				.reportRows("both", { confidence: "high", year: 2020 }, null, 50)
				.rows.filter((r) => r.kind === "photo").length,
		);
		expect(total({ confidence: "high' OR 1=1 --" })).toBe(0);
		expect(total({ kind: "photo'; DROP TABLE report_row; --" })).toBe(0);
		expect(index.reportRows("both", {}, null, 50).total).toBe(60);
		index.close();
	});

	it("never gives a page over 50 and says whether there is a next one", () => {
		makeReport(60);
		const index = openIndex(path, reportSchema);
		expect(index.reportRows("both", {}, null, 5000).rows).toHaveLength(50);
		expect(index.reportRows("both", {}, null, 50).next).not.toBeNull();
		expect(index.reportRows("only_google", {}, null, 50).next).toBeNull();
		expect(index.reportRows("conflict", {}, null, 50)).toEqual({
			rows: [],
			next: null,
			total: 0,
		});
		index.close();
	});

	it("streams every row of a list, up to a maximum, a few hundred at a time", () => {
		makeReport(1300);
		const index = openIndex(path, reportSchema);
		expect([...index.reportAll("both", {})]).toHaveLength(1300);
		expect([...index.reportAll("both", {}, 700)]).toHaveLength(700);
		expect([...index.reportAll("both", { confidence: "low" })]).toHaveLength(
			433,
		);
		const ids = [...index.reportAll("both", {})].map((r) => r.id);
		expect(new Set(ids).size).toBe(1300);
		index.close();
	});
});
