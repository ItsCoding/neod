import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { memoryDevice, memoryList } from "../db/schema.js";
import { createLists, type Lists } from "./lists.js";

// The list a computer ticked with the `neod` command, on a database as the server opens it (with migration 0163).

const ITEM = {
	name: "garden-planner",
	label: "~/work/garden-planner · a repository",
	answer: "yes" as const,
	older: true,
	sessions: 3,
	notes: null,
};

let db: Db;
let lists: Lists;
let now = 1000;

const computer = (id: string, revokedAt: number | null = null) =>
	db
		.insert(memoryDevice)
		.values({
			id,
			name: `computer ${id}`,
			platform: "darwin",
			tokenId: `token-${id}`,
			createdAt: 1,
			revokedAt,
		})
		.run();

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	lists = createLists({ db, clock: () => now++ });
	computer("a");
	computer("b");
});

afterEach(() => db.$client.close());

describe("memory lists", () => {
	it("keeps a list waiting until the owner decides, once", () => {
		const id = lists.put("a", [ITEM]);
		expect(lists.state("a", id)).toBe("waiting");
		expect(lists.waiting()).toMatchObject([
			{ id, computer: "computer a", replaced: false, items: [ITEM] },
		]);
		expect(lists.decide(id, true)).toEqual({ device: "a" });
		expect(lists.state("a", id)).toBe("confirmed");
		expect(lists.waiting()).toEqual([]);
		expect(lists.decide(id, false)).toBeUndefined();
		expect(lists.state("a", id)).toBe("confirmed");
	});

	it("says refused, and gone for a list another one replaced or another computer's", () => {
		const first = lists.put("a", [ITEM]);
		const second = lists.put("a", [ITEM]);
		expect(lists.state("a", first)).toBe("gone");
		expect(lists.state("b", second)).toBe("gone");
		expect(lists.decide(first, true)).toBeUndefined();
		expect(lists.decide(second, false)).toEqual({ device: "a" });
		expect(lists.state("a", second)).toBe("refused");
	});

	it("says it replaced a waiting one, and keeps no names after the decision", () => {
		lists.put("a", [ITEM]);
		const second = lists.put("a", [ITEM]);
		expect(lists.waiting()[0]?.replaced).toBe(true);
		lists.decide(second, true);
		const row = db.select().from(memoryList).all()[0];
		expect(row?.items).toBe("[]");
		// the folders are said after the click
		expect(lists.notes("a")).toBeUndefined();
		lists.took("b", second, ["f1"]);
		lists.took("a", "another", ["f1"]);
		expect(lists.notes("a")).toBeUndefined();
		lists.took("a", second, ["f1"]);
		expect(lists.notes("a")).toEqual(["f1"]);
		lists.put("a", [ITEM]);
		expect(lists.waiting()[0]?.replaced).toBe(false);
		// an import confirmed before is not forgotten with a new list
		expect(lists.notes("a")).toEqual(["f1"]);
		lists.notesStarted("a");
		expect(lists.notes("a")).toBeUndefined();
	});

	it("takes no folders for notes where no password was asked", () => {
		for (const item of [
			{ ...ITEM, notes: 0 },
			{ ...ITEM, older: false },
			{ ...ITEM, answer: "facts" as const },
		]) {
			const id = lists.put("a", [item]);
			lists.decide(id, true);
			lists.took("a", id, ["f1"]);
			expect(lists.notes("a")).toBeUndefined();
		}
		const refused = lists.put("a", [ITEM]);
		lists.decide(refused, false);
		lists.took("a", refused, ["f1"]);
		expect(lists.notes("a")).toBeUndefined();
	});

	it("drops what waits with the computer, and everything", () => {
		const a = lists.put("a", [ITEM]);
		lists.decide(a, true);
		const b = lists.put("b", [ITEM]);
		lists.dropNotes("a");
		lists.took("a", a, ["f1"]);
		expect(lists.notes("a")).toBeUndefined();
		lists.remove("b");
		expect(lists.state("b", b)).toBe("gone");
		lists.clear();
		expect(db.select().from(memoryList).all()).toEqual([]);
	});

	it("shows no list of a removed computer", () => {
		computer("c", 5);
		lists.put("c", [ITEM]);
		expect(lists.waiting()).toEqual([]);
	});
});
