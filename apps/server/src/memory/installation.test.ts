import type { MemoryAnswer } from "@neo/shared";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { TokenService } from "../api-tokens/service.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import {
	memoryAnswer,
	memoryDevice,
	memoryLift,
	memoryProject,
	memorySame,
} from "../db/schema.js";
import { Decision } from "./decisions.js";
import { createDevices } from "./devices.js";
import { installationHash, installed, saidByComputer } from "./installation.js";
import { mayWriteFrom } from "./pages/input.js";
import { createProjects } from "./projects.js";
import { givenBy } from "./search.js";

// What one computer says over all the connections it had: the strictest of what each of them says holds for what any of them
// sent. Only the owner lets a later answer count for what went before, and can undo a link made by mistake.

let db: Db;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
});
afterEach(() => db.$client.close());

const ID = "0123456789abcdef0123456789abcdef";
const HASH = installationHash(ID);

const computer = (id: string, installation: string | null = HASH) => {
	db.insert(memoryDevice)
		.values({
			id,
			name: "laptop",
			platform: "linux",
			tokenId: `token-${id}`,
			createdAt: 1,
		})
		.run();
	if (installation) installed(db, id, installation);
};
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
			takenAt: at,
		})
		.run();
};
const entry = (device: string, folder = "folder") =>
	db
		.select()
		.from(memoryAnswer)
		.where(
			and(eq(memoryAnswer.deviceId, device), eq(memoryAnswer.localId, folder)),
		)
		.get();
let now = 1000;
beforeEach(() => {
	now = 1000;
});
const projects = () =>
	createProjects({ db, clock: () => now, moveActivity: () => {} });
const lifts = () => db.select().from(memoryLift).all();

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

	test("the strictest connection counts, whoever answered last", () => {
		reconnected("no");
		computer("third");
		answered("third", "p3", "facts", 30);
		computer("fourth");
		answered("fourth", "p4", "yes", 40);
		expect(givenBy(db, "p", "old")).toBe("nothing");
		db.update(memoryAnswer)
			.set({ answer: "yes" })
			.where(eq(memoryAnswer.deviceId, "again"))
			.run();
		expect(givenBy(db, "p", "old")).toBe("facts");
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

	test("that says a second id keeps what the first one linked", () => {
		reconnected("no");
		installed(db, "again", installationHash("e".repeat(32)));
		computer("third", installationHash("e".repeat(32)));
		answered("third", "p3", "yes", 30);
		expect(givenBy(db, "p", "old")).toBe("nothing");
		expect(saidByComputer(db, "p3", "third")).toBe("nothing");
	});
});

describe("the owner's link of two connections", () => {
	const two = () => {
		computer("a", null);
		computer("b", null);
		answered("a", "p", "yes", 10);
		answered("b", "p2", "no", 20);
	};
	const linked = () =>
		db.insert(memorySame).values({ deviceId: "b", asId: "a" }).run();

	test("holds back what either says, and undone brings back what was", () => {
		two();
		linked();
		expect(givenBy(db, "p", "a")).toBe("nothing");
		db.delete(memorySame).run();
		expect(givenBy(db, "p", "a")).toBe("all");
	});

	test("links on from there", () => {
		two();
		computer("c", installationHash("c".repeat(32)));
		computer("d", installationHash("c".repeat(32)));
		answered("c", "p3", "yes", 1, "c");
		answered("d", "p4", "facts", 1);
		linked();
		db.insert(memorySame).values({ deviceId: "c", asId: "b" }).run();
		expect(saidByComputer(db, "p3", "c")).toBe("all");
		expect(saidByComputer(db, "p", "d")).toBe("nothing");
	});
});

describe("the answer of now, counted for all the computer sent", () => {
	test("is set on the earlier connections, and on nothing stricter than before", () => {
		computer("old");
		computer("older");
		computer("again");
		answered("old", "p", "no", 10);
		answered("older", "p", null, 5, "x");
		answered("again", "p", "yes", 20);
		expect(givenBy(db, "p", "old")).toBe("nothing");
		expect(mayWriteFrom(db, "p", "old")).toBe(false);
		projects().countNow("p", "again");
		expect(givenBy(db, "p", "old")).toBe("all");
		expect(mayWriteFrom(db, "p", "old")).toBe(true);
		// no answer is rewritten, so the old connection is not made to send
		expect(entry("old")).toMatchObject({ answer: "no", revision: 0 });
		expect(projects().gate("old", "folder")).toMatchObject({ allowed: false });
		expect(entry("older", "x")?.answer).toBeNull();
	});

	test("lifts what stands in another project for the same folder, and held back answers", () => {
		reconnected("yes");
		computer("third");
		project("p9");
		db.insert(memoryAnswer)
			.values({
				projectId: "p9",
				deviceId: "third",
				localId: "folder",
				held: "facts",
				takenAt: 5,
			})
			.run();
		expect(givenBy(db, "p", "old")).toBe("facts");
		projects().countNow("p2", "again");
		expect(givenBy(db, "p", "old")).toBe("all");
		expect(entry("third")).toMatchObject({ answer: null, held: "facts" });
	});

	test("up to the answer of now: Only facts lifts a No to facts, not to all", () => {
		reconnected("facts");
		db.update(memoryAnswer)
			.set({ answer: "no" })
			.where(eq(memoryAnswer.deviceId, "old"))
			.run();
		projects().countNow("p2", "again");
		expect(givenBy(db, "p", "old")).toBe("facts");
	});

	test("goes back where the link it went through is undone", () => {
		computer("a", null);
		computer("b", null);
		answered("a", "p", "no", 10);
		answered("b", "p", "yes", 20);
		db.insert(memorySame).values({ deviceId: "b", asId: "a" }).run();
		projects().countNow("p", "b");
		expect(givenBy(db, "p", "a")).toBe("all");
		db.delete(memorySame).run();
		expect(givenBy(db, "p", "a")).toBe("nothing");
		expect(entry("a")?.answer).toBe("no");
	});

	test("stays where the computer has said something since", () => {
		computer("a", null);
		computer("b", null);
		answered("a", "p", "no", 10);
		answered("b", "p", "yes", 20);
		db.insert(memorySame).values({ deviceId: "b", asId: "a" }).run();
		projects().countNow("p", "b");
		projects().setAnswer("p", "a", "facts");
		expect(givenBy(db, "p", "a")).toBe("facts");
	});

	test("a later No of the connection it was counted from counts again", () => {
		computer("a", null);
		computer("b", null);
		answered("a", "p", "no", 10);
		answered("b", "p", "yes", 20);
		db.insert(memorySame).values({ deviceId: "b", asId: "a" }).run();
		projects().countNow("p", "b");
		projects().setAnswer("p", "b", "no");
		expect(givenBy(db, "p", "a")).toBe("nothing");
	});

	test("needs an answer of now, and no block", () => {
		reconnected(null, "p");
		expect(() => projects().countNow("p", "again")).toThrow("has not answered");
		expect(() => projects().countNow("p", "missing")).toThrow("no folder");
		db.update(memoryProject).set({ blocked: true }).run();
		expect(() => projects().countNow("p", "old")).toThrow("all computers");
	});

	test("is refused for a removed connection", () => {
		computer("old");
		computer("again");
		answered("old", "p", "no", 10);
		answered("again", "p", "yes", 20);
		db.update(memoryDevice)
			.set({ revokedAt: 30 })
			.where(eq(memoryDevice.id, "again"))
			.run();
		expect(() => projects().countNow("p", "again")).toThrow("was removed");
		expect(lifts()).toEqual([]);
	});

	test.each([
		["taken in after it", 30],
		["taken in at the same time", 20],
	])("lifts no No that neod has %s", (_, at) => {
		computer("old");
		computer("again");
		answered("old", "p", "no", at);
		answered("again", "p", "yes", 20);
		expect(() => projects().countNow("p", "again")).toThrow(
			"after that answer",
		);
		expect(lifts()).toEqual([]);
		expect(givenBy(db, "p", "old")).toBe("nothing");
	});

	const yes = (device: string) =>
		projects().answer(device, {
			v: 1,
			localId: "folder",
			name: "garden",
			answer: "yes",
		});
	const no = (device: string) =>
		projects().answer(device, {
			v: 1,
			localId: "folder",
			name: "garden",
			answer: "no",
		});

	test("goes by when neod took an answer in, never by a computer's clock", () => {
		computer("old");
		computer("again");
		answered("old", "p", "yes", 10);
		answered("again", "p", null, 10);
		yes("again");
		// said long ago there, and heard only now
		now = 2000;
		projects().hold("old", [
			{ localId: "folder", answer: "no", revision: 5, age: 1_900 },
		]);
		expect(entry("old")?.decidedAt).toBe(100);
		expect(() => projects().countNow("p", "again")).toThrow(
			"after that answer",
		);
	});

	/** `old` said No, `again` Yes later, and the owner counted the Yes. */
	const counted = () => {
		computer("old");
		computer("again");
		computer("third");
		answered("old", "p", "no", 10);
		answered("again", "p", "yes", 20);
		projects().countNow("p", "again");
		expect(givenBy(db, "p", "old")).toBe("all");
	};

	test.each([
		["at the computer", () => no("old")],
		[
			"in a repeated holds",
			() =>
				projects().hold("old", [
					{ localId: "folder", answer: "no", revision: 0, age: 50 },
				]),
		],
		[
			"in neod",
			() => {
				projects().setAnswer("p", "old", "no");
			},
		],
		[
			"as Only facts",
			() =>
				projects().hold("old", [
					{ localId: "folder", answer: "facts", revision: 0, age: 50 },
				]),
		],
	])("ends where the No is said again %s", (_, again) => {
		counted();
		again();
		expect(lifts()).toEqual([]);
		expect(givenBy(db, "p", "old")).toBe("nothing");
	});

	test.each([
		["another connection", "third"],
		["the one it was counted from", "again"],
	])("ends for good where %s says No, also after a new Yes", (_, device) => {
		counted();
		no(device);
		yes(device);
		expect(givenBy(db, "p", "old")).toBe("nothing");
	});

	test("to Only facts stays where Only facts is said again", () => {
		computer("old");
		computer("again");
		answered("old", "p", "no", 10);
		answered("again", "p", "facts", 20);
		projects().countNow("p", "again");
		projects().setAnswer("p", "again", "facts");
		expect(givenBy(db, "p", "old")).toBe("facts");
	});
});

// An older database (a restored backup) knows nothing of what changed after it: the list beside it brings back that a
// link or a lift is gone, and a link that was made. It never counts more for that.
describe("the links, in the list that survives a restore", () => {
	let list: Decision[] = [];
	beforeEach(() => {
		list = [];
	});
	const record = (decision: Decision) =>
		void list.push(Decision.parse(decision));
	const acting = () =>
		createProjects({ db, clock: () => now, record, moveActivity: () => {} });
	const devices = () =>
		createDevices({
			db,
			tokens: {} as TokenService,
			clock: () => now,
			record,
		});
	/** The older database is in place again: the list is applied to it. */
	const restored = () => {
		devices().enforce(list);
		acting().enforce(list);
	};
	const no = (device: string) =>
		acting().answer(device, {
			v: 1,
			localId: "folder",
			name: "garden",
			answer: "no",
		});

	const old = (answer: "no" | "facts" = "no") => {
		computer("old", null);
		computer("again", null);
		answered("old", "p", answer, 10);
		answered("again", "p", "yes", 20);
		devices().same("again", "old");
		now = 2000;
	};

	test("a lift that was ended does not come back", () => {
		old();
		acting().countNow("p", "again");
		const saved = lifts();
		now = 3000;
		no("old");
		expect(lifts()).toEqual([]);
		db.insert(memoryLift).values(saved).run();
		expect(givenBy(db, "p", "old")).toBe("all");
		restored();
		expect(lifts()).toEqual([]);
		expect(givenBy(db, "p", "old")).toBe("nothing");
	});

	test("a lift made again later counts no further than it did last", () => {
		old();
		acting().countNow("p", "again");
		const saved = lifts();
		now = 3000;
		no("old");
		now = 4000;
		acting().setAnswer("p", "again", "facts");
		acting().countNow("p", "again");
		db.delete(memoryLift).run();
		db.insert(memoryLift).values(saved).run();
		restored();
		expect(lifts()).toMatchObject([{ level: 2 }]);
		expect(givenBy(db, "p", "old")).toBe("facts");
	});

	test("a lift the older database does not have is not made", () => {
		old();
		acting().countNow("p", "again");
		db.delete(memoryLift).run();
		restored();
		expect(lifts()).toEqual([]);
	});

	test('"not the same" holds again, and with it what was counted over the link', () => {
		old();
		acting().countNow("p", "again");
		const link = db.select().from(memorySame).all();
		const saved = lifts();
		now = 3000;
		devices().notSame("again", "old");
		db.insert(memorySame).values(link).run();
		db.insert(memoryLift).values(saved).run();
		restored();
		expect(db.select().from(memorySame).all()).toEqual([]);
		expect(lifts()).toEqual([]);
	});

	test('"same as" said after the backup is said again', () => {
		old();
		db.delete(memorySame).run();
		expect(givenBy(db, "p", "old")).toBe("nothing");
		db.update(memoryAnswer)
			.set({ answer: "yes" })
			.where(eq(memoryAnswer.deviceId, "old"))
			.run();
		db.update(memoryAnswer)
			.set({ answer: "no" })
			.where(eq(memoryAnswer.deviceId, "again"))
			.run();
		expect(givenBy(db, "p", "old")).toBe("all");
		restored();
		expect(givenBy(db, "p", "old")).toBe("nothing");
	});

	const saidAgain = () => list.filter((d) => d.kind === "again");

	test.each([
		["at the computer", () => no("old")],
		["in neod", () => void acting().setAnswer("p", "old", "no")],
		[
			"in a repeated holds",
			() =>
				acting().hold("old", [
					{ localId: "folder", answer: "no", revision: 0, age: 0 },
				]),
		],
	])("a No said again %s is as new after a restore", (_, again) => {
		old();
		const older = entry("old")?.takenAt ?? null;
		again();
		db.update(memoryAnswer)
			.set({ takenAt: older })
			.where(eq(memoryAnswer.deviceId, "old"))
			.run();
		restored();
		expect(() => acting().countNow("p", "again")).toThrow("after that answer");
		expect(givenBy(db, "p", "old")).toBe("nothing");
	});

	test("it is written once, however often the computer says it", () => {
		old();
		for (let i = 0; i < 5; i++) {
			now += 1000;
			acting().hold("old", [
				{ localId: "folder", answer: "no", revision: 0, age: 0 },
			]);
		}
		expect(saidAgain()).toMatchObject([
			{ answer: "no", device: "old", folder: "folder" },
		]);
	});

	test("and not at all where no newer Yes of the computer stands", () => {
		computer("old");
		answered("old", "p", "no", 10);
		now = 2000;
		no("old");
		expect(saidAgain()).toEqual([]);
	});

	test("a link to a computer the older database does not have is left out", () => {
		old();
		db.delete(memorySame).run();
		db.delete(memoryDevice).where(eq(memoryDevice.id, "again")).run();
		restored();
		expect(db.select().from(memorySame).all()).toEqual([]);
	});
});

describe("what a computer says again", () => {
	const say = (
		device: string,
		answer: "no" | "facts",
		revision = 3,
		localId = "folder",
	) => projects().hold(device, [{ localId, answer, revision, age: 100 }]);

	test("a No holds on a new connection that has no folder yet", () => {
		computer("old");
		computer("again");
		answered("old", "p", "yes", 10);
		say("again", "no");
		expect(entry("again")).toMatchObject({
			projectId: "p",
			answer: "no",
			revision: 3,
			decidedAt: 900,
		});
		expect(givenBy(db, "p", "old")).toBe("nothing");
	});

	test("Only facts holds back without letting anything leave the computer", () => {
		computer("old");
		computer("again");
		answered("old", "p", "yes", 10);
		say("again", "facts");
		expect(entry("again")).toMatchObject({ answer: null, held: "facts" });
		expect(givenBy(db, "p", "old")).toBe("facts");
		expect(projects().gate("again", "folder")).toMatchObject({
			allowed: false,
		});
		// the person's own newer answer on this connection takes its place
		projects().answer("again", {
			v: 1,
			localId: "folder",
			name: "garden",
			answer: "yes",
		});
		expect(entry("again")).toMatchObject({ answer: "yes", held: null });
	});

	test("the stricter of the two is kept: never a looser one", () => {
		computer("a");
		answered("a", "p", "no", 10);
		say("a", "facts");
		expect(entry("a")?.answer).toBe("no");
		db.update(memoryAnswer).set({ answer: "yes" }).run();
		say("a", "facts");
		expect(entry("a")).toMatchObject({ answer: "facts", revision: 3 });
	});

	test("what neod decided since counts: the computer adopts it", () => {
		computer("a");
		answered("a", "p", "yes", 10);
		db.update(memoryAnswer).set({ revision: 3 }).run();
		say("a", "no", 3);
		expect(entry("a")?.answer).toBe("yes");
	});

	/** The computer said No at 1000 over `old`; the owner made it Yes in neod at 2000; now it is 3000. */
	const clicked = (answer: "yes" | "later" = "yes") => {
		computer("old");
		computer("again");
		answered("old", "p", "yes", 10);
		projects().answer("old", {
			v: 1,
			localId: "folder",
			name: "garden",
			answer: "no",
		});
		now = 2000;
		projects().setAnswer("p", "old", answer);
		now = 3000;
	};
	const remembered = (
		age: number,
		answer: "no" | "facts" = "no",
		device = "again",
	) =>
		projects().hold(device, [{ localId: "folder", answer, revision: 9, age }]);

	test.each(["no", "facts"] as const)(
		"a remembered %s does not beat what the owner clicked in neod after it",
		(answer) => {
			clicked();
			remembered(2_000, answer);
			expect(entry("again")).toBeUndefined();
			expect(givenBy(db, "p", "old")).toBe("all");
		},
	);

	test("also on the connection the owner clicked, and for Ask later", () => {
		clicked("later");
		remembered(2_000, "no", "old");
		expect(entry("old")?.answer).toBe("later");
	});

	test.each([
		["after the click", 500],
		["at the same moment as the click", 1_000],
	])("a No said at the computer %s holds", (_, age) => {
		clicked();
		remembered(age);
		expect(entry("again")?.answer).toBe("no");
		expect(givenBy(db, "p", "old")).toBe("nothing");
	});

	test("an unchanged answer clicked in neod is a click too", () => {
		computer("old");
		computer("again");
		answered("old", "p", "yes", 10);
		now = 2000;
		projects().setAnswer("p", "old", "yes");
		now = 3000;
		remembered(2_000);
		expect(givenBy(db, "p", "old")).toBe("all");
	});

	test("another computer's Yes is no click of the owner", () => {
		computer("old");
		computer("again");
		answered("old", "p", "no", 10);
		now = 2000;
		projects().answer("old", {
			v: 1,
			localId: "folder",
			name: "garden",
			answer: "yes",
		});
		now = 3000;
		remembered(2_000);
		expect(entry("again")?.answer).toBe("no");
		expect(givenBy(db, "p", "old")).toBe("nothing");
	});

	test("a folder nobody of this computer has is left alone", () => {
		computer("a");
		computer("other", installationHash("f".repeat(32)));
		answered("other", "p", "yes", 10);
		say("a", "no");
		expect(entry("a")).toBeUndefined();
	});
});
