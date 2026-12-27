import { MemoryPageSettings } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeAnthropic,
	type FakeTurn,
	startFakeAnthropic,
} from "../../../../../tests/support/fake-anthropic/server.js";
import { createUsage } from "../../assistant/usage.js";
import {
	assistantUsage,
	memoryPageCursor,
	memoryProject,
	memoryRun,
	memoryRunRequest,
} from "../../db/schema.js";
import { createNotesEvents } from "../../notes/events.js";
import { createNotesStore } from "../../notes/store.js";
import { createBatches } from "./batches.js";
import { createCurator } from "./curator.js";
import { referencesIn } from "./doc.js";
import { mayWrite, mayWriteFrom } from "./input.js";
import { readBlocks } from "./notes-doc.js";
import { createSection } from "./section.js";
import { createDocEditor } from "./sync.js";
import { makePages, type PagesHarness } from "./test-support.js";

const HOUR = 3_600_000;
/** 2026-12-25, a day whose 02:00 in UTC the tests pass. */
const DAY = Date.UTC(2026, 11, 25);

let h: PagesHarness;
let fake: FakeAnthropic;
let store: ReturnType<typeof createNotesStore>;
let section: ReturnType<typeof createSection>;
let usage: ReturnType<typeof createUsage>;
let settings: MemoryPageSettings;
let key: string | undefined;
let ready: boolean;
/** What a test does to the next calls: throw before the call leaves, or after it was answered. */
let broken: { method: string; when: "before" | "after" } | undefined;

beforeEach(async () => {
	h = await makePages();
	h.now.value = DAY + HOUR;
	fake = await startFakeAnthropic(0, { expectKey: "test-key" });
	store = createNotesStore(h.db, { clock: h.clock });
	section = createSection({
		db: h.db,
		notes: { store, events: createNotesEvents() },
		pages: h.pages,
	});
	usage = createUsage(h.db, h.clock);
	settings = MemoryPageSettings.parse({ on: true });
	key = "test-key";
	ready = true;
	broken = undefined;
});
afterEach(async () => {
	await fake.close();
	await h.cleanup();
});

/** A curator as a start of neod makes it: a second one is a restart. */
const curator = () =>
	createCurator({
		db: h.db,
		clock: h.clock,
		batches: createBatches({
			apiKey: () => key,
			baseURL: `${fake.url}/v1`,
			fetch: async (url, init) => {
				const hit = broken?.method === init?.method ? broken : undefined;
				if (hit) broken = undefined;
				if (hit?.when === "before") throw new Error("the line is down");
				const answer = await fetch(url, init);
				if (hit) throw new Error("the answer was lost");
				return answer;
			},
		}),
		keyed: () => key !== undefined,
		ready: () => ready,
		settings: () => settings,
		usage,
		section,
		pages: h.pages,
		facts: h.facts,
		store,
		editor: createDocEditor({ store, live: () => undefined }),
		allowed: (project) => mayWrite(h.db, project),
		allowedFrom: (project, device) => mayWriteFrom(h.db, project, device),
		serverZone: "UTC",
	});

const paragraph = (text: string, more: Record<string, unknown> = {}) => ({
	page: 0,
	newPage: null,
	replaces: null,
	text,
	sources: [1],
	links: [],
	...more,
});
const answer = (
	paragraphs: unknown[],
	more: Partial<FakeTurn> = {},
): FakeTurn => ({
	content: [
		{
			type: "text",
			text: JSON.stringify({ paragraphs, drop: [], titles: [] }),
		},
	],
	usage: { input_tokens: 1000, output_tokens: 100 },
	...more,
});
/** A project with one fact, and the answer its request gets. */
const project = (
	id: string,
	name: string,
	turn = answer([paragraph(`What ${name} does.`)]),
) => {
	h.project(id, name);
	const fact = h.fact(id, `${name} keeps its data in one file.`);
	fake.script([turn], { match: `${name} keeps` });
	return fact;
};

const texts = (id: string) =>
	h.pages.paragraphs({ project: id }).map((p) => p.text);
const runs = () => h.db.select().from(memoryRun).all();
const lastRun = () => {
	const run = curator().last();
	if (!run) throw new Error("no run");
	return run;
};
const cursor = (id: string) =>
	h.db
		.select()
		.from(memoryPageCursor)
		.where(eq(memoryPageCursor.projectId, id))
		.get();
const spent = () => usage.sourceMonthMicros("pages");
const batches = () => fake.batches.list();
const deletes = () =>
	fake.batches.calls().filter((call) => /^DELETE|cancel$/.test(call));
const refs = (id: string) => {
	const page = h.pages.own(id);
	return page ? referencesIn(readBlocks(store, page.noteId)) : [];
};
const later = (ms: number) => {
	h.now.value += ms;
};
/** The next look at the batch. */
const poll = async (it: ReturnType<typeof curator>) => {
	later(5 * 60_000);
	await it.tick();
};
const block = (id: string) =>
	h.db
		.update(memoryProject)
		.set({ blocked: true })
		.where(eq(memoryProject.id, id))
		.run();

describe("a run", () => {
	test("sends what is new, writes the pages, counts the cost and deletes the batch", async () => {
		project("p1", "garden-planner");
		const it = curator();
		expect(await it.runNow()).toBe("started");
		expect(lastRun().state).toBe("waiting");
		expect(batches()).toHaveLength(1);
		expect(texts("p1")).toEqual([]);

		await curator().tick();

		expect(texts("p1")).toEqual(["What garden-planner does."]);
		expect(refs("p1")).toEqual(h.pages.paragraphs({}).map((p) => p.id));
		expect(cursor("p1")).toBeDefined();
		expect(spent()).toBeGreaterThan(0);
		expect(lastRun()).toMatchObject({
			state: "done",
			pages: 1,
			paragraphs: 1,
			costMicros: spent(),
			reason: null,
		});
		expect(batches()[0]?.deleted).toBe(true);
	});

	const requestModels = () =>
		h.db
			.select()
			.from(memoryRunRequest)
			.all()
			.map((row) => row.model);
	const bookedTo = () =>
		h.db
			.select()
			.from(assistantUsage)
			.all()
			.map((row) => row.model);

	test("a request is stored under the name an older neod prices, and booked to the model that answered", async () => {
		project("p1", "garden-planner");
		await curator().runNow();
		expect(requestModels()).toEqual(["claude-sonnet-5-5"]);
		await curator().tick();
		expect(bookedTo()).toEqual(["claude-sonnet-5-6"]);
		expect(lastRun().state).toBe("done");
	});

	test("an answer of a model without a price ends the run with a reason, and the most it can cost stays counted", async () => {
		project("p1", "garden-planner");
		await curator().runNow();
		h.db.update(memoryRunRequest).set({ model: "claude-future-9" }).run();
		for (const request of batches()[0]?.requests ?? [])
			request.params.model = "claude-future-9";
		const worst = h.db.select().from(memoryRunRequest).get()?.worstMicros;
		await curator().tick();
		expect(lastRun()).toMatchObject({
			state: "failed",
			reason: "model",
			costMicros: worst,
		});
		expect(spent()).toBe(worst);
		expect(texts("p1")).toEqual([]);
		expect(batches()[0]?.deleted).toBe(true);
		expect(await curator().runNow()).toBe("started");
	});

	test("one at a time", async () => {
		project("p1", "garden-planner");
		fake.batches.behave("stays");
		const it = curator();
		expect(await it.runNow()).toBe("started");
		expect(await it.runNow()).toBe("busy");
		h.fact("p1", "Something newer.");
		later(HOUR);
		await it.tick();
		expect(batches()).toHaveLength(1);
	});

	test("nothing new, nothing sent", async () => {
		project("p1", "garden-planner");
		const it = curator();
		await it.runNow();
		await poll(it);
		expect(await it.runNow()).toBe("nothing");
		expect(batches()).toHaveLength(1);
	});

	test("nothing while the switch is off, or while nothing may leave", async () => {
		project("p1", "garden-planner");
		const it = curator();
		settings = { ...settings, on: false };
		expect(await it.runNow()).toBe("off");
		await it.tick();
		later(24 * HOUR);
		await it.tick();
		settings = { ...settings, on: true };
		ready = false;
		expect(await it.runNow()).toBe("busy");
		later(24 * HOUR);
		await it.tick();
		expect(fake.batches.calls()).toEqual([]);
		expect(runs()).toEqual([]);
	});

	test("without a key nothing is sent, and the night says so", async () => {
		project("p1", "garden-planner");
		key = undefined;
		const it = curator();
		expect(await it.runNow()).toBe("no-key");
		await it.tick();
		later(2 * HOUR);
		await it.tick();
		expect(lastRun()).toMatchObject({ state: "failed", reason: "no-key" });
		expect(fake.batches.calls()).toEqual([]);
	});

	test("$0 sends nothing", async () => {
		project("p1", "garden-planner");
		settings = { ...settings, limitUsd: 0 };
		expect(await curator().runNow()).toBe("limit");
		expect(fake.batches.calls()).toEqual([]);
		expect(lastRun()).toMatchObject({ state: "failed", reason: "limit" });
	});

	test("no note of Memory is made while all of it is in the trash", async () => {
		project("p1", "garden-planner");
		const ids = section.ensure();
		store.trash(ids?.root as string);
		expect(await curator().runNow()).toBe("nothing");
		expect(fake.batches.calls()).toEqual([]);
	});
});

describe("its time", () => {
	test("starts at the set time, not when the switch is turned on", async () => {
		project("p1", "garden-planner");
		h.now.value = DAY + 3 * HOUR;
		const it = curator();
		await it.tick();
		later(HOUR);
		await it.tick();
		expect(batches()).toHaveLength(0);
		h.now.value = DAY + 26 * HOUR - 60_000;
		await it.tick();
		expect(batches()).toHaveLength(0);
		later(120_000);
		await it.tick();
		expect(batches()).toHaveLength(1);
	});

	test("is made up after a downtime, once", async () => {
		project("p1", "garden-planner");
		h.now.value = DAY + HOUR;
		await curator().tick();
		h.now.value = DAY + 4 * 24 * HOUR + 14 * HOUR;
		const it = curator();
		await it.tick();
		expect(batches()).toHaveLength(1);
		later(60_000);
		await it.tick();
		later(60_000);
		await it.tick();
		expect(batches()).toHaveLength(1);
	});

	test("asks for the state every five minutes", async () => {
		project("p1", "garden-planner");
		fake.batches.behave("stays");
		const it = curator();
		await it.runNow();
		const looks = () =>
			fake.batches.calls().filter((c) => c.startsWith("GET")).length;
		later(60_000);
		await it.tick();
		expect(looks()).toBe(0);
		later(5 * 60_000);
		await it.tick();
		await it.tick();
		expect(looks()).toBe(1);
	});
});

describe("stopped half way", () => {
	test("while collecting: the run is dropped, nothing was sent", async () => {
		h.db
			.insert(memoryRun)
			.values({ id: "r1", state: "collecting", startedAt: h.clock() })
			.run();
		await curator().tick();
		expect(lastRun().state).toBe("failed");
		expect(fake.batches.calls()).toEqual([]);
	});

	test("after the submit, before the id was stored: the ended batch with its ids is taken", async () => {
		project("p1", "garden-planner");
		broken = { method: "POST", when: "after" };
		await curator().runNow();
		expect(lastRun().state).toBe("submitting");

		const it = curator();
		await it.tick();
		// not ended: it cannot be told whose it is, so it is left alone
		expect(lastRun().state).toBe("submitting");
		expect(deletes()).toEqual([]);
		fake.batches.finish();
		await it.tick();

		expect(texts("p1")).toEqual(["What garden-planner does."]);
		expect(lastRun().state).toBe("done");
		expect(batches()).toHaveLength(1);
		expect(batches()[0]?.deleted).toBe(true);
	});

	test("a submit that never arrived fails, and its worst case stays counted", async () => {
		project("p1", "garden-planner");
		broken = { method: "POST", when: "before" };
		await curator().runNow();
		await curator().tick();
		expect(lastRun()).toMatchObject({ state: "failed", reason: "api" });
		const [request] = h.db.select().from(memoryRunRequest).all();
		expect(request?.appliedAt).toBeNull();
		expect(cursor("p1")).toBeUndefined();
		// what is left of the limit does not hold it a second time
		settings = {
			...settings,
			limitUsd: (request?.worstMicros ?? 0) * 1.5 * 1e-6,
		};
		expect(await curator().runNow()).toBe("limit");
		expect(batches()).toHaveLength(0);
	});

	test("a batch that cannot be told to be neod's is never cancelled or deleted", async () => {
		project("p1", "garden-planner");
		broken = { method: "POST", when: "before" };
		await curator().runNow();
		fake.batches.behave("stays");
		await createBatches({
			apiKey: () => key,
			baseURL: `${fake.url}/v1`,
		}).submit(
			[
				{
					id: "somebody-elses",
					params: {
						model: "claude-haiku-5-5",
						max_tokens: 10,
						system: "s",
						messages: [{ role: "user", content: "c" }],
						output_config: {
							effort: "low",
							format: { type: "json_schema", schema: {} },
						},
					},
				},
			],
			() => true,
		);
		const it = curator();
		await it.tick();
		later(2 * HOUR);
		await it.tick();
		expect(lastRun().state).toBe("submitting");
		later(25 * HOUR);
		await it.tick();
		await it.tick();
		expect(runs()[0]).toMatchObject({ state: "failed" });
		expect(deletes()).toEqual([]);
		expect(batches()[0]).toMatchObject({
			status: "in_progress",
			deleted: false,
		});
	});

	test("while waiting: polling goes on", async () => {
		project("p1", "garden-planner");
		await curator().runNow();
		later(10 * HOUR);
		await curator().tick();
		expect(texts("p1")).toHaveLength(1);
	});

	test("while applying: what was applied is not applied again", async () => {
		project("p1", "garden-planner");
		project("p2", "recipe-site");
		await curator().runNow();
		h.db.update(memoryRun).set({ state: "applying" }).run();
		h.db
			.update(memoryRunRequest)
			.set({ appliedAt: h.clock() })
			.where(eq(memoryRunRequest.projectId, "p1"))
			.run();
		// the fake ends it at a look, which a run that was applying has had
		fake.batches.finish();

		await curator().tick();

		expect(texts("p1")).toEqual([]);
		expect(texts("p2")).toEqual(["What recipe-site does."]);
		expect(lastRun().state).toBe("done");
	});

	test("after applying, before the documents: the start brings them in step", () => {
		h.project("p1", "garden-planner");
		const fact = h.fact("p1", "A fact.");
		const page = section.page({ kind: "project", project: "p1" });
		h.paragraph(page?.id as string, "p1", "A paragraph.", [fact]);
		expect(refs("p1")).toEqual([]);
		curator().sync();
		expect(refs("p1")).toHaveLength(1);
	});

	test("before the batch is deleted: tried again until it works", async () => {
		project("p1", "garden-planner");
		await curator().runNow();
		broken = { method: "DELETE", when: "before" };
		await curator().tick();
		expect(texts("p1")).toHaveLength(1);
		expect(batches()[0]?.deleted).toBe(false);
		await curator().tick();
		expect(batches()[0]?.deleted).toBe(true);
		expect(texts("p1")).toHaveLength(1);
	});
});

describe("an answer that cannot be used", () => {
	test.each([
		["expired", "expired", () => fake.batches.behave("expires")],
		["errored", "api", () => fake.batches.error(1)],
		[
			"refused",
			"refused",
			() =>
				fake.script([answer([paragraph("Half.")], { stopReason: "refusal" })], {
					match: "garden-planner keeps",
				}),
		],
		[
			"against its schema",
			"api",
			() =>
				fake.script(
					[
						answer([paragraph("Half.")], {
							stopReason: "schema_enforcement_failed",
						}),
					],
					{ match: "garden-planner keeps" },
				),
		],
		[
			"cut",
			"api",
			() =>
				fake.script(
					[answer([paragraph("Half.")], { stopReason: "max_tokens" })],
					{ match: "garden-planner keeps" },
				),
		],
		[
			"no JSON",
			"api",
			() =>
				fake.script([{ content: [{ type: "text", text: "Sorry." }] }], {
					match: "garden-planner keeps",
				}),
		],
	])("%s: applies nothing", async (_, reason, how) => {
		project("p1", "garden-planner");
		how();
		const it = curator();
		await it.runNow();
		await poll(it);
		expect(texts("p1")).toEqual([]);
		expect(cursor("p1")).toBeUndefined();
		expect(lastRun()).toMatchObject({ state: "failed", reason });
		expect(batches()[0]?.deleted).toBe(true);

		fake.batches.behave("ends");
		fake.script([answer([paragraph("Now it is there.")])], {
			match: "garden-planner keeps",
		});
		expect(await it.runNow()).toBe("started");
		await poll(it);
		expect(texts("p1")).toEqual(["Now it is there."]);
	});

	test("three nights in a row: Home says how many projects, not which", async () => {
		project("p1", "garden-planner", answer([], { stopReason: "refusal" }));
		const it = curator();
		const night = async () => {
			fake.script([answer([], { stopReason: "refusal" })], {
				match: "garden-planner keeps",
			});
			expect(await it.runNow()).toBe("started");
			await poll(it);
			later(24 * HOUR);
		};
		await night();
		// twice in one night is one night
		later(-24 * HOUR);
		await night();
		await night();
		expect(it.attention()).toEqual([]);
		await night();
		const [item] = it.attention();
		expect(item?.detail).toContain("one project");
		expect(JSON.stringify(item)).not.toContain("garden");

		fake.script([answer([paragraph("Written.")])], {
			match: "garden-planner keeps",
		});
		await it.runNow();
		await poll(it);
		expect(it.attention()).toEqual([]);
	});

	test.each([
		["answered No meanwhile", () => block("p1")],
		["a fact deleted", (id: string) => h.facts.delete([id])],
		["a fact marked wrong", (id: string) => h.facts.markWrong([id])],
	])("%s: thrown away, cost counted", async (_, change) => {
		const fact = project("p1", "garden-planner");
		const it = curator();
		await it.runNow();
		change(fact.id);
		await poll(it);
		expect(texts("p1")).toEqual([]);
		expect(cursor("p1")).toBeUndefined();
		expect(spent()).toBeGreaterThan(0);
		expect(lastRun().state).toBe("done");
		expect(batches()[0]?.deleted).toBe(true);
		expect(it.attention()).toEqual([]);
	});

	test("results older than 29 days: failed, gone", async () => {
		project("p1", "garden-planner");
		fake.batches.behave("stays");
		await curator().runNow();
		fake.batches.archive(batches()[0]?.id as string);
		await curator().tick();
		expect(lastRun()).toMatchObject({ state: "failed", reason: "gone" });
		expect(texts("p1")).toEqual([]);
	});

	test("a paragraph changed meanwhile: nothing of the answer, so that no new fact is lost", async () => {
		project("p1", "garden-planner");
		const it = curator();
		await it.runNow();
		await poll(it);
		const [first] = h.pages.paragraphs({ project: "p1" });
		const id = first?.id as string;

		h.fact("p1", "It writes a log too.");
		const rewrite = answer([
			paragraph("Both in one.", { replaces: 1, sources: [1, 2] }),
		]);
		fake.script([rewrite], { match: "writes a log" });
		expect(await it.runNow()).toBe("started");
		const before = cursor("p1");
		// another wording of the paragraph takes its place while the batch is out
		h.pages.apply(
			[
				{
					type: "rewrite",
					paragraph: id,
					version: first?.version as number,
					text: "Another wording.",
					links: [],
					facts: first?.facts as string[],
					level: "owner",
				},
			],
			"x",
		);
		await poll(it);
		expect(texts("p1")).toEqual(["Another wording."]);
		expect(cursor("p1")).toEqual(before);

		fake.script([rewrite], { match: "writes a log" });
		expect(await it.runNow()).toBe("started");
		await poll(it);
		expect(texts("p1")).toEqual(["Both in one."]);
	});
});

describe("stopping", () => {
	test("the switch turned off while waiting cancels and deletes the batch", async () => {
		project("p1", "garden-planner");
		fake.batches.behave("stays");
		const it = curator();
		await it.runNow();
		settings = { ...settings, on: false };
		await it.tick();
		expect(lastRun().state).toBe("stopped");
		expect(batches()[0]?.status).toBe("canceling");
		// it has ended by the next look, over a restart too
		await curator().tick();
		expect(batches()[0]?.deleted).toBe(true);
		expect(texts("p1")).toEqual([]);
		expect(spent()).toBe(0);
		const calls = fake.batches.calls().length;
		await curator().tick();
		expect(fake.batches.calls()).toHaveLength(calls);
	});

	test("stopped after it had ended: what it cost is counted, nothing of it applied", async () => {
		project("p1", "garden-planner");
		const it = curator();
		await it.runNow();
		await it.stop();
		await it.tick();
		expect(texts("p1")).toEqual([]);
		expect(spent()).toBeGreaterThan(0);
		expect(batches()[0]?.deleted).toBe(true);
	});

	test("without a key it waits to be deleted until there is one", async () => {
		project("p1", "garden-planner");
		fake.batches.behave("stays");
		const it = curator();
		await it.runNow();
		key = undefined;
		await it.tick();
		expect(lastRun().state).toBe("stopped");
		expect(deletes()).toEqual([]);
		key = "test-key";
		await it.tick();
		await it.tick();
		expect(batches()[0]?.deleted).toBe(true);
	});

	test("a deletion: the run stops, the batch goes, nothing of it is applied", async () => {
		project("p1", "garden-planner");
		project("p2", "recipe-site");
		fake.batches.behave("stays");
		const it = curator();
		await it.runNow();
		h.db.delete(memoryProject).where(eq(memoryProject.id, "p1")).run();
		await it.without(["p1"]);
		expect(lastRun().state).toBe("stopped");
		await it.tick();
		expect(batches()[0]?.deleted).toBe(true);
		expect(texts("p2")).toEqual([]);
		expect(cursor("p2")).toBeUndefined();
		// the other project's facts are asked again
		fake.batches.behave("ends");
		expect(await it.runNow()).toBe("started");
		expect(JSON.stringify(batches()[1]?.requests)).not.toContain("garden");
	});
});

describe("a project kept to itself while its request is out", () => {
	const shared = (madeBy: string) => {
		const page = section.page({ kind: "topic", title: "Releases", madeBy });
		if (!page) throw new Error("no page");
		return page;
	};
	const keep = (id: string) =>
		h.db
			.update(memoryProject)
			.set({ apart: true })
			.where(eq(memoryProject.id, id))
			.run();

	test.each([
		["the writing one", "p1"],
		["the one whose page it sent", "p2"],
	])("the answer is left unused: %s is kept", async (_who, kept) => {
		h.project("p2", "recipe-box");
		shared("p2");
		project("p1", "garden-planner", answer([paragraph("Seen.", { page: 1 })]));
		await curator().runNow();
		keep(kept);
		await curator().tick();
		expect(h.pages.paragraphs({})).toEqual([]);
		expect(cursor("p1")).toBeUndefined();
		expect(lastRun().state).toBe("done");
	});

	test("a page a kept project made is listed for nobody else, also one that wrote on it", async () => {
		h.project("p2", "recipe-box");
		const releases = shared("p2");
		project("p1", "garden-planner", answer([paragraph("Seen.")]));
		h.paragraph(releases.id, "p1", "A release went out on Monday.", [
			h.fact("p1", "The release goes out on Monday."),
		]);
		keep("p2");
		await curator().runNow();
		await curator().tick();
		expect(JSON.stringify(batches()[0]?.requests)).not.toContain("Releases");
		expect(cursor("p1")).toBeDefined();
		expect(texts("p1")).toContain("Seen.");
		// and the next night there is nothing of it left to pay for again
		later(DAY);
		await curator().runNow();
		await curator().tick();
		expect(batches()).toHaveLength(1);
	});

	test("an answer that sent no page of another is written", async () => {
		project("p1", "garden-planner");
		await curator().runNow();
		keep("p1");
		await curator().tick();
		expect(texts("p1")).toEqual(["What garden-planner does."]);
	});
});
