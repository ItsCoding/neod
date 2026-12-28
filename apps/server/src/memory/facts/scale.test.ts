import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { memoryProject } from "../../db/schema.js";
import { createFactKeys } from "../keys.js";
import { toldFacts } from "../summary.js";
import { makeStorage, type StorageHarness } from "../test-support.js";
import { createMemoryTools, type ToolScope } from "../tools.js";
import { createFacts, type Facts } from "./store.js";

// The server does one thing at a time: no call may open every fact there is. Made-up projects and sentences only.

const FACTS = 40_000;
/** How many of them share one sentence's sealed bytes: writing each through the store takes minutes. */
const COPIES = 10;
/** Well under this is what one call may take; a loaded machine gets the rest. */
const LIMIT_MS = 500;
let h: StorageHarness;
let facts: Facts;

beforeAll(async () => {
	h = await makeStorage();
	// filling the table is not what is measured: the secret store is asked once a key, not once a fact
	const keys = createFactKeys(h.secrets);
	const held = new Map<string | null, Buffer>();
	facts = createFacts({
		db: h.db,
		keys: {
			...keys,
			ensure: (project) => {
				const key = held.get(project) ?? keys.ensure(project);
				held.set(project, key);
				return key;
			},
		},
		clock: h.clock,
		record: () => true,
	});
	for (const id of ["p1", "p2"])
		h.db
			.insert(memoryProject)
			.values({ id, name: `project-${id}`, createdAt: 1 })
			.run();
	h.db.transaction(() => {
		for (let n = 0; n < FACTS / COPIES; n++)
			facts.add({
				project: n % 2 ? "p1" : "p2",
				kind: n % 5 === 0 ? "decision" : "fact",
				text: `The bed number ${n} is watered in the evening`,
				level: n % 7 === 0 ? "said" : "seen",
				origin: "session",
				source: {
					type: "session",
					session: `s${n % 300}`,
					number: n,
					device: `d${n % 3}`,
					stored: true,
				},
				happenedAt: h.clock() - n,
			});
	});
	// the older ones are copies, which no key opens: a call that opened every fact would be slow and log each
	const columns = h.db.$client
		.prepare("select name from pragma_table_info('memory_fact')")
		.all() as { name: string }[];
	const values = columns.map(({ name }) => {
		if (name === "id") return "id || '-' || copy.n";
		if (name === "happened_at") return "happened_at - copy.n * 100000000";
		if (name === "hash") return "hash || copy.n";
		return name;
	});
	h.db.$client.exec(
		`with recursive copy(n) as (select 1 union all select n + 1 from copy where n < ${COPIES - 1}) insert into memory_fact (${columns.map((c) => c.name).join()}) select ${values.join()} from memory_fact, copy`,
	);
}, 300_000);
afterAll(async () => {
	await h.cleanup();
});

async function took<T>(call: () => T): Promise<[T, number]> {
	const from = performance.now();
	const result = await call();
	return [result, performance.now() - from];
}

const everything = {
	projects: null,
	everywhere: true,
	state: "current" as const,
	leading: true,
};
const tools = () =>
	createMemoryTools({
		db: h.db,
		facts,
		views: {
			conversation: () => Promise.reject(new Error("nothing is read")),
		},
		clock: h.clock,
	});
const scope: ToolScope = { projects: null, everywhere: true };

describe("with forty thousand facts", () => {
	test("a page of the list and its count", async () => {
		const [page, listing] = await took(() =>
			facts.list({ ...everything, limit: 50 }),
		);
		expect(page.facts).toHaveLength(50);
		expect(listing).toBeLessThan(LIMIT_MS);
		const [total, counting] = await took(() => facts.total(everything));
		expect(total).toBe(FACTS);
		expect(counting).toBeLessThan(LIMIT_MS);
	});

	test("memory_search", async () => {
		const [answer, ms] = await took(() =>
			tools().search({ query: "bed watered" }, scope),
		);
		expect(answer).toContain("is watered");
		expect(ms).toBeLessThan(LIMIT_MS);
	});

	test("memory_project, of all and of one", async () => {
		const [all, one] = await took(() => tools().project({}, scope));
		expect(all).toContain("20000 facts");
		expect(one).toBeLessThan(LIMIT_MS);
		const [notes, ms] = await took(() =>
			tools().project({ project: "p1" }, scope),
		);
		expect(notes).toContain("Last decisions:");
		expect(ms).toBeLessThan(LIMIT_MS);
	});

	test("what a session is told at its start", async () => {
		const [told, ms] = await took(() =>
			toldFacts(facts, { id: "p1", name: "garden" }, "t4g"),
		);
		expect(told.text).toContain("is watered");
		expect(ms).toBeLessThan(LIMIT_MS);
	});
});
