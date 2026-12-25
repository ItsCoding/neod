import type { MemoryAnswer } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { memoryAnswer, memoryDevice, memoryProject } from "../db/schema.js";
import { installationHash, link, saidByComputer } from "./installation.js";
import { mayWriteFrom } from "./pages/input.js";
import { givenBy } from "./search.js";

// What one computer says for all the connections it had: a later No, "Only facts" or block of it holds for what an earlier
// connection sent, and nothing it says ever lets more go.

let db: Db;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
});
afterEach(() => db.$client.close());

const HASH = installationHash("0123456789abcdef0123456789abcdef");

const computer = (id: string, installation: string | null = HASH) =>
	db
		.insert(memoryDevice)
		.values({
			id,
			name: "laptop",
			platform: "linux",
			tokenId: `token-${id}`,
			createdAt: 1,
			installation,
		})
		.run();
const project = (id: string, blocked = false) =>
	db
		.insert(memoryProject)
		.values({ id, name: "garden", createdAt: 1, blocked })
		.onConflictDoNothing()
		.run();
const answered = (
	device: string,
	of: string,
	answer: MemoryAnswer | null,
	at: number,
	folder = "folder",
) => {
	project(of);
	db.insert(memoryAnswer)
		.values({
			projectId: of,
			deviceId: device,
			localId: folder,
			answer,
			decidedAt: at,
		})
		.run();
};

/** `old` said Yes in `p`, `again` is the same computer connected once more. */
function reconnected(later: MemoryAnswer | null, inProject = "p2") {
	computer("old");
	computer("again");
	answered("old", "p", "yes", 10);
	answered("again", inProject, later, 20);
}

describe("a computer connected again", () => {
	test.each([
		["no", "nothing"],
		["facts", "facts"],
		["yes", "all"],
		["later", "all"],
		[null, "all"],
	] as const)(
		"answers %s in the same folder: of the earlier one %s is given",
		(later, given) => {
			reconnected(later);
			expect(givenBy(db, "p", "old")).toBe(given);
		},
	);

	test("is found by the project as well as by the folder", () => {
		computer("old");
		computer("again");
		answered("old", "p", "yes", 10, "a");
		answered("again", "p", "no", 20, "b");
		expect(givenBy(db, "p", "old")).toBe("nothing");
	});

	test("that blocked the folder's project gives nothing of the earlier one", () => {
		reconnected("yes");
		db.update(memoryProject)
			.set({ blocked: true })
			.where(eq(memoryProject.id, "p2"))
			.run();
		expect(givenBy(db, "p", "old")).toBe("nothing");
	});

	test("never gives more than the earlier one's own answer", () => {
		computer("old");
		computer("again");
		answered("old", "p", "no", 10);
		answered("again", "p2", "yes", 20);
		expect(givenBy(db, "p", "old")).toBe("nothing");
		db.update(memoryAnswer)
			.set({ answer: "facts" })
			.where(eq(memoryAnswer.deviceId, "old"))
			.run();
		expect(givenBy(db, "p", "old")).toBe("facts");
	});

	test("goes by the newest of yes, facts and no, and 'later' is none", () => {
		reconnected("no");
		computer("third");
		answered("third", "p3", "later", 30);
		expect(givenBy(db, "p", "old")).toBe("nothing");
		computer("fourth");
		answered("fourth", "p4", "yes", 40);
		expect(givenBy(db, "p", "old")).toBe("all");
	});

	test("may no longer be written from once it says No, and still may for Only facts", () => {
		reconnected("facts");
		expect(mayWriteFrom(db, "p", "old")).toBe(true);
		db.update(memoryAnswer)
			.set({ answer: "no" })
			.where(eq(memoryAnswer.deviceId, "again"))
			.run();
		expect(mayWriteFrom(db, "p", "old")).toBe(false);
	});

	test("holds nothing of another computer, or of one without an id", () => {
		computer("old");
		computer("other", installationHash("f".repeat(32)));
		computer("bare", null);
		computer("bare-again", null);
		answered("old", "p", "yes", 10);
		answered("bare", "p", "yes", 10, "x");
		answered("other", "p2", "no", 20);
		answered("bare-again", "p3", "no", 20, "x");
		expect(givenBy(db, "p", "old")).toBe("all");
		expect(givenBy(db, "p", "bare")).toBe("all");
		expect(saidByComputer(db, "p", "bare")).toBe("all");
	});

	test("that is said to be the same as another takes all of that one's ids along", () => {
		computer("a", null);
		computer("b", null);
		computer("c", installationHash("f".repeat(32)));
		answered("a", "p", "yes", 10);
		answered("c", "p3", "no", 30);
		link(db, "a", HASH);
		link(db, "b", HASH);
		expect(givenBy(db, "p", "a")).toBe("all");
		link(db, "c", HASH);
		expect(givenBy(db, "p", "a")).toBe("nothing");
		// a new id for one of them moves all that were linked
		link(db, "b", installationHash("e".repeat(32)));
		expect(
			new Set(
				db
					.select()
					.from(memoryDevice)
					.all()
					.map((d) => d.installation),
			).size,
		).toBe(1);
		expect(givenBy(db, "p", "a")).toBe("nothing");
	});
});
