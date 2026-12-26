import { NeoError } from "@neo/shared";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { setting } from "../db/schema.js";
import {
	assignBoxFolder,
	clearShareRoles,
	LAYOUT_KEY,
	pinLocalBoxFolder,
	readLayout,
	saveLayout,
	writeLayout,
} from "./layout.js";

let db: Db;
const host = () => "Neo-Host.local";

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
});

const stored = () =>
	db.select().from(setting).where(eq(setting.key, LAYOUT_KEY)).get();

const base = {
	v: 1 as const,
	neoShare: null,
	homeShare: null,
	labels: {},
	boxFolders: {},
};

describe("readLayout", () => {
	test("without a row: no roles, the local box folder from the host name, nothing written", () => {
		const l = readLayout(db, host);
		expect(l.neoShare).toBeNull();
		expect(l.homeShare).toBeNull();
		expect(l.boxFolders).toEqual({ local: "neo-host-local" });
		expect(stored()).toBeUndefined();
	});

	test("a damaged row reads as no layout", () => {
		db.insert(setting)
			.values({ key: LAYOUT_KEY, value: { v: 7, junk: true }, updatedAt: 1 })
			.run();
		expect(readLayout(db, host).neoShare).toBeNull();
	});

	test("a stored local folder wins over the host name", () => {
		writeLayout(
			db,
			{ ...base, neoShare: "nas", boxFolders: { local: "mine" } },
			["nas"],
			5,
		);
		const l = readLayout(db, host);
		expect(l.neoShare).toBe("nas");
		expect(l.boxFolders.local).toBe("mine");
	});
});

describe("writeLayout", () => {
	test("stores and returns the layout", () => {
		const out = writeLayout(
			db,
			{
				...base,
				neoShare: "nas",
				homeShare: "private",
				labels: { nas: " neo " },
				boxFolders: { local: "neo-host" },
			},
			["nas", "private"],
			9,
		);
		expect(out.labels.nas).toBe("neo");
		expect(stored()?.updatedAt).toBe(9);
	});

	test("refuses an unknown share and leaves the row as it was", () => {
		writeLayout(db, { ...base, neoShare: "nas" }, ["nas"], 1);
		const before = stored();
		expect(() =>
			writeLayout(db, { ...base, neoShare: "gone" }, ["nas"], 2),
		).toThrow(NeoError);
		expect(() =>
			writeLayout(db, { ...base, labels: { gone: "x" } }, ["nas"], 2),
		).toThrow(NeoError);
		expect(stored()).toEqual(before);
	});

	test("refuses one share in both roles and leaves the row as it was", () => {
		const before = stored();
		expect(() =>
			writeLayout(
				db,
				{ ...base, neoShare: "nas", homeShare: "nas" },
				["nas"],
				2,
			),
		).toThrow(NeoError);
		expect(stored()).toEqual(before);
	});

	test("refuses a value that is not a layout", () => {
		expect(() =>
			writeLayout(db, { ...base, v: 2 } as never, ["nas"], 2),
		).toThrow(NeoError);
	});
});

describe("saveLayout", () => {
	test("stores the local box folder on the first save", () => {
		const out = saveLayout(db, host, { ...base, neoShare: "nas" }, ["nas"], 3);
		expect(out.boxFolders.local).toBe("neo-host-local");
		expect(readLayout(db, () => "renamed").boxFolders.local).toBe(
			"neo-host-local",
		);
	});
});

describe("assignBoxFolder", () => {
	const box = "box-0a1b2c3d";
	test("makes a folder from the name and keeps it", () => {
		expect(assignBoxFolder(db, box, "Garage Box", 1, host)).toBe("garage-box");
		expect(assignBoxFolder(db, box, "Renamed box", 2, host)).toBe("garage-box");
		expect(readLayout(db, host).boxFolders[box]).toBe("garage-box");
	});

	test("each box has its own folder", () => {
		expect(assignBoxFolder(db, box, "neo-host", 1, host)).toBe("neo-host");
		expect(assignBoxFolder(db, "box-11111111", "neo-host", 2, host)).toBe(
			"neo-host-2",
		);
		expect(assignBoxFolder(db, "box-22222222", "NEO-HOST", 3, host)).toBe(
			"neo-host-3",
		);
	});

	test("the local folder, stored or not, is taken", () => {
		expect(assignBoxFolder(db, box, "neo-host.local", 1, host)).toBe(
			"neo-host-local-2",
		);
	});

	test("a long name keeps the folder within 31 characters", () => {
		const long = "x".repeat(40);
		expect(assignBoxFolder(db, box, long, 1, host)).toBe("x".repeat(31));
		const second = assignBoxFolder(db, "box-11111111", long, 2, host);
		expect(second).toHaveLength(31);
		expect(second.endsWith("-2")).toBe(true);
	});

	test("does not touch roles or labels", () => {
		writeLayout(
			db,
			{ ...base, neoShare: "nas", labels: { nas: "neo" } },
			["nas"],
			1,
		);
		assignBoxFolder(db, box, "neo-host", 2, host);
		const l = readLayout(db, host);
		expect(l.neoShare).toBe("nas");
		expect(l.labels.nas).toBe("neo");
	});

	test("refuses a box id that is not one", () => {
		expect(() => assignBoxFolder(db, "../x", "neo-host", 1, host)).toThrow(
			NeoError,
		);
	});
});

describe("pinLocalBoxFolder (before the host is renamed)", () => {
	const renamed = () => "attic";

	test("keeps the folder of the old name, on a host that never saved a layout", () => {
		pinLocalBoxFolder(db, host, 5);
		expect(readLayout(db, renamed).boxFolders.local).toBe("neo-host-local");
		expect(readLayout(db, renamed).neoShare).toBeNull();
	});

	test("adds only the folder to a saved layout", () => {
		writeLayout(
			db,
			{ ...base, neoShare: "nas", labels: { nas: "Big" } },
			["nas"],
			1,
		);
		pinLocalBoxFolder(db, host, 5);
		expect(readLayout(db, renamed)).toEqual({
			...base,
			neoShare: "nas",
			labels: { nas: "Big" },
			boxFolders: { local: "neo-host-local" },
		});
	});

	test("leaves a stored folder as it is", () => {
		writeLayout(db, { ...base, boxFolders: { local: "kept" } }, [], 1);
		pinLocalBoxFolder(db, host, 5);
		expect(stored()?.updatedAt).toBe(1);
		expect(readLayout(db, renamed).boxFolders.local).toBe("kept");
	});

	test("refuses rather than writing over a row that is not a layout", () => {
		db.insert(setting)
			.values({ key: LAYOUT_KEY, value: { v: 9 }, updatedAt: 1 })
			.run();
		expect(() => pinLocalBoxFolder(db, host, 5)).toThrowError(
			expect.objectContaining({ code: "CONFLICT" }),
		);
		expect(stored()?.value).toEqual({ v: 9 });
	});
});

describe("clearShareRoles", () => {
	test("clears the role and the label of a removed share only", () => {
		writeLayout(
			db,
			{
				...base,
				neoShare: "nas",
				homeShare: "private",
				labels: { nas: "neo", private: "Personal" },
				boxFolders: { local: "neo-host" },
			},
			["nas", "private"],
			1,
		);
		clearShareRoles(db, "nas", 2);
		const l = readLayout(db, host);
		expect(l.neoShare).toBeNull();
		expect(l.homeShare).toBe("private");
		expect(l.labels).toEqual({ private: "Personal" });
		expect(l.boxFolders.local).toBe("neo-host");
	});

	test("does nothing, and writes nothing, when the share has no role or label", () => {
		clearShareRoles(db, "nas", 2);
		expect(stored()).toBeUndefined();
		writeLayout(db, { ...base, neoShare: "nas" }, ["nas"], 1);
		clearShareRoles(db, "other", 5);
		expect(stored()?.updatedAt).toBe(1);
	});
});
