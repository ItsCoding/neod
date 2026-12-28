import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeAnthropic,
	type FakeTurn,
	startFakeAnthropic,
} from "../../../../../tests/support/fake-anthropic/server.js";
import { createUsage } from "../../assistant/usage.js";
import { memoryFact, memoryProject, memorySortRun } from "../../db/schema.js";
import { createFacts, type FactInput, type Facts } from "../facts/store.js";
import { createTopics, type Topics } from "../facts/topics.js";
import { createFactKeys, createTopicKey } from "../keys.js";
import { BatchError, createBatches } from "../pages/batches.js";
import { makeStorage, type StorageHarness } from "../test-support.js";
import { createSortRecord } from "./record.js";
import {
	createSorting,
	holdSorting,
	type Sorting,
	type SortingDeps,
} from "./run.js";

// "Sort in what is there" against the fake of the API. Made-up projects and sentences only.

const DAY = 86_400_000;
const PLENTY = 10_000_000;
let h: StorageHarness;
let fake: FakeAnthropic;
let facts: Facts;
let topics: Topics;
let sorting: Sorting;
let deps: SortingDeps;
let deleted: Set<string>;
let key: string | undefined;
/** Runs inside the search for facts to compare with: what happens while a request is put together. */
let meanwhile: (() => void | Promise<void>) | undefined;

beforeEach(async () => {
	h = await makeStorage();
	h.now.value = Date.UTC(2026, 11, 25);
	fake = await startFakeAnthropic(0, { expectKey: "test-key" });
	facts = createFacts({
		db: h.db,
		keys: createFactKeys(h.secrets),
		clock: h.clock,
		record: () => true,
	});
	topics = createTopics({
		db: h.db,
		key: createTopicKey(h.secrets),
		clock: h.clock,
	});
	key = "test-key";
	deleted = new Set();
	meanwhile = undefined;
	deps = {
		db: h.db,
		facts,
		topics,
		clock: h.clock,
		batches: createBatches({
			apiKey: () => key,
			baseURL: `${fake.url}/v1`,
		}),
		usage: createUsage(h.db, h.clock),
		record: createSortRecord(join(h.dir, "sort")),
		keyed: () => key !== undefined,
		open: () => true,
		deleted: (project) => deleted.has(project),
		similar: async () => {
			await meanwhile?.();
			return [];
		},
	};
	sorting = createSorting(deps);
	for (const id of ["p1", "p2"])
		h.db
			.insert(memoryProject)
			.values({ id, name: `project-${id}`, createdAt: 1 })
			.run();
});
afterEach(async () => {
	await fake.close();
	await h.cleanup();
});

const add = (text: string, over: Partial<FactInput> = {}) => {
	h.now.value += 1000;
	const made = facts.add({
		project: "p1",
		kind: "fact",
		text,
		level: "seen",
		origin: "session",
		source: { type: "none" },
		happenedAt: h.now.value,
		...over,
	});
	if (!made.fact) throw new Error(made.outcome);
	return made.fact.id;
};

/** The facts of the request by their number, the newest first. */
const answer = (items: Record<string, unknown>[]): FakeTurn => ({
	content: [
		{
			type: "text",
			text: JSON.stringify({
				facts: items.map((item, i) => ({
					n: i + 1,
					topics: [],
					lasting: true,
					same: null,
					replaces: null,
					opposite: null,
					...item,
				})),
			}),
		},
	],
	usage: { input_tokens: 1000, output_tokens: 100 },
});

const of = (id: string) => facts.get(id)?.fact;
const names = (id: string) =>
	(topics.of([id], null).get(id) ?? []).map((t) => t.name);
const run = () => sorting.view().run;
const settled = async () => {
	// a start and a going on look once by themselves
	await sorting.tick();
};
const sent = () => JSON.stringify(fake.batches.list().map((b) => b.requests));

/** Two sentences that say the same, and one that only mattered for a day. */
function old() {
	const first = add("The beds are watered in the evening");
	const red = add("The build is red today");
	const again = add("The garden gets its water in the evening");
	return { first, red, again };
}
const judged = () =>
	answer([
		{ topics: ["Watering"], same: 3 },
		{ topics: ["Builds"], lasting: false },
		{ topics: ["Watering"] },
	]);

async function sortAll() {
	fake.script([judged()]);
	await sorting.start("claude-sonnet-5-6", PLENTY);
	await settled();
	fake.batches.finish();
	await sorting.tick();
	await sorting.tick();
}

describe("sorting in what is there", () => {
	test("says what it would cost and what stays, and sends nothing for that", async () => {
		old();
		add("Kept at home", { project: "p2" });
		h.db
			.update(memoryProject)
			.set({ blocked: true })
			.where(eq(memoryProject.id, "p2"))
			.run();
		const estimate = await sorting.estimate();
		expect(estimate).toMatchObject({ facts: 3, stays: 1 });
		const [sonnet, haiku] = estimate.prices;
		expect(sonnet?.capMicros).toBeGreaterThanOrEqual(
			sonnet?.estimateMicros ?? 0,
		);
		expect(haiku?.estimateMicros).toBeLessThan(sonnet?.estimateMicros ?? 0);
		expect(sorting.view()).toMatchObject({ unsorted: 4, run: null });
		await sorting.tick();
		expect(fake.batches.list()).toEqual([]);
	});

	test("gives topics, joins what says the same and marks what was for a day", async () => {
		const { first, red, again } = old();
		await sortAll();
		expect(names(first)).toEqual(["Watering"]);
		expect(names(red)).toEqual(["Builds"]);
		expect(of(again)).toMatchObject({ group: first, said: 2 });
		h.now.value += 30 * DAY;
		expect(of(red)?.faded).toBe(true);
		expect(run()).toMatchObject({
			state: "done",
			total: 3,
			through: 3,
			made: { topics: 2, joined: 1, replaced: 0, asked: 0, faded: 1 },
		});
		expect(run()?.costMicros).toBeGreaterThan(0);
		expect(sorting.view().unsorted).toBe(0);
		expect(fake.batches.list().every((b) => b.deleted)).toBe(true);
	});

	test("sends a fact's words, kind and month, and no quote", async () => {
		add("The shed is red", { quote: "zzquote the shed is red" });
		fake.script([answer([{}])]);
		await sorting.start("claude-haiku-5-5", PLENTY);
		await settled();
		expect(sent()).toContain("The shed is red");
		expect(sent()).toContain("2026-12");
		expect(sent()).not.toContain("zzquote");
		expect(sent()).not.toContain("project-p1");
	});

	test("lets the newer of two replace the older, and asks where the owner wrote it", async () => {
		const mine = add("The copy goes to the old disk", {
			level: "owner",
			origin: "app",
		});
		const drawn = add("The panel is in the hall");
		const moved = add("The panel is in the attic");
		const other = add("The copy goes to the new disk");
		fake.script([answer([{ opposite: 4 }, { replaces: 3 }, {}, {}])]);
		await sorting.start("claude-sonnet-5-6", PLENTY);
		await settled();
		fake.batches.finish();
		await sorting.tick();
		expect(of(drawn)).toMatchObject({ state: "replaced", replacedBy: moved });
		expect(of(mine)?.state).toBe("current");
		expect(of(other)?.contradicts).toBe(mine);
		expect(run()?.made).toMatchObject({ replaced: 1, asked: 1 });
	});

	test("never starts above what was shown, and stops there", async () => {
		old();
		await sorting.start("claude-sonnet-5-6", 1);
		await settled();
		expect(run()).toMatchObject({
			state: "stopped",
			reason: "cap",
			capMicros: 1,
			costMicros: 0,
		});
		expect(fake.batches.list()).toEqual([]);
		fake.script([judged()]);
		await sorting.goOn(PLENTY);
		await settled();
		expect(fake.batches.list()).toHaveLength(1);
	});

	test("stops when asked, and keeps what was judged", async () => {
		old();
		fake.script([judged()]);
		await sorting.start("claude-sonnet-5-6", PLENTY);
		await settled();
		await sorting.stop();
		expect(["stopping", "stopped"]).toContain(run()?.state);
		await sorting.tick();
		await sorting.tick();
		expect(run()?.state).toBe("stopped");
		await sorting.tick();
		expect(fake.batches.list()).toHaveLength(1);
	});

	test("takes back what it made, and leaves what the owner changed since", async () => {
		const { first, red, again } = old();
		await sortAll();
		facts.keep(red);
		topics.assign(red, ["Gardening"], "owner");
		await sorting.undo();
		expect(of(again)?.group).toBeUndefined();
		expect(names(first)).toEqual([]);
		expect(names(red)).toEqual(["Gardening"]);
		expect(of(red)).toMatchObject({ kept: true });
		expect(sorting.view()).toMatchObject({ unsorted: 2, run: null });
		const rows = h.db.select().from(memoryFact).all();
		expect(rows.map((r) => r.sortRun)).toEqual([null, null, null]);
	});

	test("counts a request that came to nothing and does not send its facts again", async () => {
		old();
		fake.script([
			{ content: [{ type: "text", text: "no" }], usage: { input_tokens: 9 } },
		]);
		await sorting.start("claude-sonnet-5-6", PLENTY);
		await settled();
		fake.batches.finish();
		await sorting.tick();
		await sorting.tick();
		expect(run()?.state).toBe("done");
		expect(fake.batches.list()).toHaveLength(1);
	});
});

/** The last run's row, to copy and to put back as an older database would hold it. */
const row = () => {
	const [found] = h.db.select().from(memorySortRun).all();
	if (!found) throw new Error("no run");
	return found;
};
const putBack = (old: ReturnType<typeof row>) =>
	h.db.update(memorySortRun).set(old).where(eq(memorySortRun.id, old.id)).run();
const start = async () => {
	await sorting.start("claude-sonnet-5-6", PLENTY);
	await settled();
};
/** Facts enough for more than one request. */
const many = (count: number) =>
	Array.from({ length: count }, (_, i) =>
		add(`Plant number ${i} stands by the south wall of the shed, in the sun`),
	);
const usual = (count: number): FakeTurn => ({
	...answer(Array.from({ length: count }, () => ({}))),
	usage: { input_tokens: 2600, output_tokens: 40 * count + 300 },
});

describe("what goes is checked right before it goes", () => {
	test.each([
		[
			"a No for the project",
			() =>
				h.db
					.update(memoryProject)
					.set({ blocked: true })
					.where(eq(memoryProject.id, "p1"))
					.run(),
		],
		["a noted deletion", () => deleted.add("p1")],
		["the fact forgotten", () => facts.delete([theFact])],
	])("%s while the requests are put together", async (_what, act) => {
		theFact = add("The shed key hangs by the door");
		meanwhile = () => void act();
		await start();
		expect(fake.batches.list()).toEqual([]);
	});

	test("a run taken back and started anew meanwhile sends one batch", async () => {
		old();
		fake.script([judged(), judged()]);
		let once = false;
		meanwhile = async () => {
			if (once) return;
			once = true;
			await sorting.stop();
			await sorting.undo();
			await sorting.start("claude-sonnet-5-6", PLENTY);
		};
		await start();
		await sorting.tick();
		expect(fake.batches.list().length).toBeLessThanOrEqual(1);
		fake.batches.finish();
		await sorting.tick();
		await sorting.tick();
		expect(fake.batches.list()).toHaveLength(1);
		expect(run()?.state).toBe("done");
	});
});
let theFact = "";

describe("after a restore", () => {
	test("a run a database brought back waits for a click, and counts what was spent since", async () => {
		many(70);
		fake.batches.behave("stays");
		fake.script([usual(60), usual(10)]);
		await start();
		const before = row();
		fake.batches.finish();
		await sorting.tick();
		const spent = run()?.costMicros ?? 0;
		expect(spent).toBeGreaterThan(0);
		putBack(before);
		const sent = fake.batches.list().length;
		sorting = createSorting(deps);
		await sorting.tick();
		await sorting.tick();
		expect(run()).toMatchObject({ state: "stopped", reason: "restored" });
		expect(run()?.costMicros).toBeGreaterThanOrEqual(spent);
		expect(fake.batches.list()).toHaveLength(sent);
	});

	test("so does one the restore of neod is seen for", async () => {
		old();
		fake.batches.behave("stays");
		await start();
		holdSorting(h.db, h.clock());
		await sorting.tick();
		await sorting.tick();
		expect(run()).toMatchObject({ state: "stopped", reason: "restored" });
		expect(run()?.costMicros).toBeGreaterThan(0);
		expect(fake.batches.list()).toHaveLength(1);
		// what was out is only deleted
		fake.batches.finish();
		await sorting.tick();
		expect(fake.batches.list()[0]?.deleted).toBe(true);
		expect(sorting.view().unsorted).toBe(3);
	});

	test("a plain restart goes on as before", async () => {
		old();
		fake.script([judged()]);
		await start();
		sorting = createSorting(deps);
		await sorting.tick();
		expect(run()?.state).toBe("done");
	});
});

describe("money", () => {
	test("an ordinary run of 120 facts is through under its cap", async () => {
		many(120);
		fake.script([usual(60), usual(60)]);
		const { prices } = await sorting.estimate();
		await sorting.start("claude-sonnet-5-6", prices[0]?.capMicros ?? 0);
		for (let i = 0; i < 6; i++) await sorting.tick();
		expect(run()).toMatchObject({ state: "done", sorted: 120 });
		expect(run()?.costMicros).toBeLessThanOrEqual(run()?.capMicros ?? 0);
	});

	test("a removed key ends the run, and it can be taken back", async () => {
		old();
		fake.batches.behave("stays");
		await start();
		key = undefined;
		await sorting.tick();
		expect(run()).toMatchObject({ state: "failed", reason: "no-key" });
		await sorting.tick();
		await sorting.undo();
		expect(run()).toBeNull();
	});

	test.each(["waits for the look", "is stopped at once"] as const)(
		"going on with a key that is still refused never hangs: it %s",
		async (how) => {
			old();
			fake.batches.behave("stays");
			await start();
			key = "refused-key";
			await sorting.tick();
			expect(run()).toMatchObject({ state: "failed", reason: "no-key" });
			await sorting.goOn(PLENTY);
			if (how === "is stopped at once") await sorting.stop();
			await sorting.tick();
			await sorting.tick();
			if (how === "is stopped at once") expect(run()?.state).toBe("stopped");
			else expect(run()).toMatchObject({ state: "failed", reason: "no-key" });
			await sorting.undo();
			expect(run()).toBeNull();
		},
	);

	test.each(["taken back", "started anew"] as const)(
		"a batch still to be deleted is deleted also after the run is %s",
		async (how) => {
			old();
			fake.batches.behave("stays");
			await start();
			key = "refused-key";
			await sorting.tick();
			if (how === "taken back") await sorting.undo();
			// the key works again
			key = "test-key";
			if (how === "started anew") {
				fake.script([judged()]);
				await sorting.start("claude-sonnet-5-6", PLENTY);
			}
			for (let i = 0; i < 3; i++) await sorting.tick();
			fake.batches.finish();
			for (let i = 0; i < 4; i++) await sorting.tick();
			expect(fake.batches.list().every((b) => b.deleted)).toBe(true);
			expect(fake.batches.list()).toHaveLength(how === "taken back" ? 1 : 2);
			if (how === "taken back") {
				expect(run()).toBeNull();
				expect(h.db.select().from(memorySortRun).all()).toEqual([]);
			} else expect(run()?.state).toBe("done");
		},
	);

	test("a key removed before a batch goes ends the run with that reason", async () => {
		old();
		meanwhile = () => {
			key = undefined;
		};
		await start();
		expect(run()).toMatchObject({ state: "failed", reason: "no-key" });
		expect(fake.batches.list()).toEqual([]);
		await sorting.undo();
		expect(run()).toBeNull();
	});

	test("a batch whose id never came back is found at Anthropic, and counted once", async () => {
		old();
		fake.script([judged()]);
		const submit = deps.batches.submit;
		deps.batches = {
			...deps.batches,
			submit: async (requests, still) => {
				await submit(requests, still);
				throw new BatchError("api", null, true);
			},
		};
		sorting = createSorting(deps);
		await start();
		expect(fake.batches.list()).toHaveLength(1);
		// one not ended yet may be it: nothing is sent again
		await sorting.tick();
		expect(fake.batches.list()).toHaveLength(1);
		fake.batches.finish();
		for (let i = 0; i < 3; i++) await sorting.tick();
		expect(run()).toMatchObject({ state: "done", sorted: 3 });
		expect(fake.batches.list()).toHaveLength(1);
		expect(fake.batches.list()[0]?.deleted).toBe(true);
		const once = run()?.costMicros ?? 0;
		expect(once).toBe(createUsage(h.db, h.clock).sourceMonthMicros("sort"));
	});

	test("a restart between the results of a batch counts each once", async () => {
		many(70);
		fake.script([usual(60), usual(10)]);
		await start();
		fake.batches.finish();
		const results = deps.batches.results;
		let broke = false;
		deps.batches = {
			...deps.batches,
			results: async function* (batch) {
				for await (const result of results(batch)) {
					yield result;
					if (!broke) {
						broke = true;
						throw new BatchError("api", 500, false);
					}
				}
			},
		};
		sorting = createSorting(deps);
		for (let i = 0; i < 4; i++) await sorting.tick();
		expect(run()).toMatchObject({ state: "done", sorted: 70 });
		expect(run()?.costMicros).toBe(
			createUsage(h.db, h.clock).sourceMonthMicros("sort"),
		);
	});

	test("Go on is offered for what the run will still send", async () => {
		const [first] = many(3);
		h.db
			.insert(memorySortRun)
			.values({
				id: "r1",
				state: "stopped",
				model: "claude-sonnet-5-6",
				capMicros: 1,
				total: 3,
				createdAt: 1,
			})
			.run();
		facts.sortSkip("r1", [first ?? ""]);
		expect((await sorting.estimate()).facts).toBe(2);
	});
});

describe("what a run says of itself", () => {
	test("counts what was sorted, what stayed and what got no answer apart", async () => {
		old();
		add("Kept at home", { project: "p2" });
		h.db
			.update(memoryProject)
			.set({ blocked: true })
			.where(eq(memoryProject.id, "p2"))
			.run();
		fake.script([answer([{}, {}])]);
		await start();
		for (let i = 0; i < 3; i++) await sorting.tick();
		expect(run()).toMatchObject({
			state: "done",
			sorted: 2,
			stayed: 1,
			unanswered: 1,
		});
	});

	test("takes a large run back in steps, letting others in between", async () => {
		const ids = many(1200);
		h.db
			.insert(memorySortRun)
			.values({
				id: "r1",
				state: "done",
				model: "claude-sonnet-5-6",
				capMicros: 1,
				total: ids.length,
				createdAt: 1,
			})
			.run();
		facts.sortIn(
			"r1",
			ids.map((id) => ({ id, lasting: false })),
		);
		const states: string[] = [];
		let over = false;
		const watch = () => {
			if (over) return;
			states.push(run()?.state ?? "gone");
			setImmediate(watch);
		};
		const done = sorting.undo();
		setImmediate(watch);
		await done;
		over = true;
		expect(states).toContain("undoing");
		expect(states.length).toBeGreaterThan(2);
		expect(run()).toBeNull();
		expect(sorting.view().unsorted).toBe(1200);
	}, 60_000);

	test("undo brings back what gave way to a fact deleted since", async () => {
		const first = add("The panel is in the hall");
		const moved = add("The panel is in the attic");
		fake.script([answer([{ replaces: 2 }, {}])]);
		await start();
		for (let i = 0; i < 2; i++) await sorting.tick();
		expect(of(first)?.state).toBe("replaced");
		facts.delete([moved]);
		await sorting.undo();
		expect(of(first)?.state).toBe("current");
	});
});
