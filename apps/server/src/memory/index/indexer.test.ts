import { readdir, rm } from "node:fs/promises";
import { type MemoryRow, NeoError } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memorySession } from "../../db/schema.js";
import { MemoryLater } from "../errors.js";
import { memoryDirs } from "../location.js";
import { makeStorage, type StorageHarness } from "../test-support.js";
import { createIndexClient, type IndexClient, IndexDown } from "./client.js";
import type { Embedder } from "./embed.js";
import { createIndexer } from "./indexer.js";
import type { ModelState } from "./model.js";
import type { WorkerRequest } from "./protocol.js";
import { plainStore } from "./store-memory.js";
import { inProcessTransport } from "./transport.js";
import { createWorker } from "./worker.js";

const vectorOf = (text: string) => {
	const vector = new Float32Array(384);
	if (/\b(crashed|died)\b/.test(text)) vector[0] = 1;
	vector[383] = 0.01;
	return vector;
};
const embedder: Embedder = {
	dims: 384,
	embed: async (texts) => texts.map(vectorOf),
	close: async () => {},
};

let h: StorageHarness;
let dirs: ReturnType<typeof memoryDirs>;
/** What the raw store holds: the rows of each session, in order. */
let content: Map<string, MemoryRow[]>;
let logged: string[];
let calls: WorkerRequest[];
const closers: (() => unknown)[] = [];

beforeEach(async () => {
	h = await makeStorage();
	dirs = memoryDirs(h.disk);
	content = new Map();
	logged = [];
	calls = [];
});
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
	await h.cleanup();
});

const log = (message: string, detail?: Record<string, unknown>) => {
	logged.push(`${message} ${JSON.stringify(detail)}`);
};

let rowIds = 0;

/** Stores rows as a delivery would: in the raw store, then counted in the database. */
function put(session: { id: string }, ...texts: string[]) {
	const rows = content.get(session.id) ?? [];
	for (const text of texts)
		rows.push({ uuid: `u${++rowIds}`, at: h.now.value, kind: "message", text });
	content.set(session.id, rows);
	h.now.value += 1;
	h.db
		.update(memorySession)
		.set({ rows: rows.length, lastAt: h.now.value })
		.where(eq(memorySession.id, session.id))
		.run();
}

const raw = {
	read: async (session: { id: string }, from: number, count: number) =>
		(content.get(session.id) ?? []).slice(from - 1, from - 1 + count),
};

function client(): IndexClient {
	const made = createIndexClient({
		transport: inProcessTransport(() =>
			createWorker({
				dir: dirs.index,
				store: plainStore,
				embedder: async () => embedder,
				clock: h.clock,
			}),
		),
		dir: dirs.index,
		clock: h.clock,
	});
	closers.push(() => made.close());
	return {
		...made,
		call(request, options) {
			calls.push(request);
			return made.call(request, options);
		},
	};
}

const ready = (): ModelState => ({
	state: "ready",
	doneBytes: 0,
	totalBytes: 0,
});

function make(more: Partial<Parameters<typeof createIndexer>[0]> = {}) {
	const index = more.client ?? client();
	const indexer = createIndexer({
		db: h.db,
		raw,
		client: index,
		places: h.places,
		dirs,
		model: { state: ready },
		clock: h.clock,
		log,
		retryMs: 5,
		free: async () => 100 * 1024 ** 3,
		...more,
	});
	closers.push(() => indexer.stop());
	return { indexer, client: index };
}

async function run(more: Parameters<typeof make>[0] = {}) {
	const made = make(more);
	made.indexer.start();
	await made.indexer.settled();
	return made;
}

/** The texts found by words, and by meaning. */
async function found(index: IndexClient, q: string) {
	const reply = await index.call({
		op: "search",
		q,
		filter: { projects: null },
	});
	// by meaning every embedded piece is a hit: those with one of the words are what the index holds of it
	return (reply.hits ?? [])
		.map((hit) => hit.text)
		.filter((text) => q.split(" ").some((word) => text.includes(word)))
		.sort();
}

const counts = async (index: IndexClient) =>
	(await index.call({ op: "wake" })).counts;

const indexed = (session: { id: string }) =>
	h.db
		.select()
		.from(memorySession)
		.where(eq(memorySession.id, session.id))
		.get()?.indexedRows;

describe("the indexer", () => {
	it("makes new rows findable by words at once and by meaning after the queue ran", async () => {
		const session = h.session();
		put(session, "nginx crashed", "all is well");
		const { indexer, client: index } = await run();
		expect(await found(index, "well")).toContain("all is well");
		const meant = await index.call({
			op: "search",
			q: "died",
			filter: { projects: null },
		});
		expect(meant.hits?.[0]?.text).toBe("nginx crashed");
		expect(indexed(session)).toBe(2);
		expect(indexer.status()).toMatchObject({
			rowsLeft: 0,
			meaningLeft: 0,
			meaningTotal: 2,
			paused: null,
			setAside: 0,
		});
		// a new delivery
		put(session, "disk is full");
		indexer.stored(session);
		await indexer.settled();
		expect(await found(index, "disk")).toContain("disk is full");
		expect(indexed(session)).toBe(3);
	});

	it("takes words before meaning, the newest conversation first", async () => {
		const sessions = [h.session(), h.session(), h.session()];
		for (const session of sessions) put(session, "nginx");
		await run();
		const ops = calls.map((call) =>
			call.op === "add" ? call.session.session : call.op,
		);
		expect(ops.slice(0, 4)).toEqual([
			"progress",
			"progress",
			...[sessions[2]?.id, sessions[1]?.id],
		]);
		expect(ops.indexOf("embed")).toBeGreaterThan(
			ops.lastIndexOf(sessions[0]?.id as string),
		);
	});

	it("goes on after a restart without doubles", async () => {
		const sessions = Array.from({ length: 40 }, () => h.session());
		for (const session of sessions) put(session, "a", "b", "c");
		let reads = 0;
		const first = make({
			raw: {
				read: async (session, from, count) => {
					if (++reads === 20) first.indexer.stop();
					return raw.read(session, from, count);
				},
			},
		});
		first.indexer.start();
		await first.indexer.settled();
		const half = (await counts(first.client)).pieces;
		expect(half).toBeGreaterThan(0);
		expect(half).toBeLessThan(120);
		first.client.close();
		const second = await run();
		expect(await counts(second.client)).toMatchObject({
			pieces: 120,
			unembedded: 0,
		});
		expect(second.indexer.status()).toMatchObject({
			rowsLeft: 0,
			meaningLeft: 0,
		});
	});

	it("removes what a restore of an older database does not have", async () => {
		const stays = h.session();
		const gone = h.session();
		put(stays, "kept one", "later two");
		put(gone, "vanished");
		const first = await run();
		first.indexer.stop();
		first.client.close();
		// the database of before the second row and the second session
		content.set(stays.id, content.get(stays.id)?.slice(0, 1) as MemoryRow[]);
		h.db
			.update(memorySession)
			.set({ rows: 1 })
			.where(eq(memorySession.id, stays.id))
			.run();
		h.db.delete(memorySession).where(eq(memorySession.id, gone.id)).run();
		const { client: index } = await run();
		expect(await found(index, "later vanished")).toEqual([]);
		expect(await found(index, "kept")).toEqual(["kept one"]);
		expect(indexed(stays)).toBe(1);
	});

	it("is not fooled by rows that arrive before the start comparison", async () => {
		const session = h.session();
		put(session, "a1", "a2", "oldthree", "oldfour", "oldfive");
		const first = await run();
		first.indexer.stop();
		first.client.close();
		content.set(
			session.id,
			content.get(session.id)?.slice(0, 2) as MemoryRow[],
		);
		h.db
			.update(memorySession)
			.set({ rows: 2 })
			.where(eq(memorySession.id, session.id))
			.run();
		const { indexer, client: index } = make();
		put(session, "new3", "new4", "new5", "new6");
		indexer.start();
		await indexer.settled();
		expect(await found(index, "oldthree oldfour oldfive")).toEqual([]);
		expect(await found(index, "new6")).toEqual(["new6"]);
		expect((await counts(index)).pieces).toBe(6);
	});

	it("fills a lost index folder again", async () => {
		const session = h.session();
		put(session, "nginx");
		const first = await run();
		first.indexer.stop();
		first.client.close();
		await rm(dirs.index, { recursive: true });
		const { client: index } = await run();
		expect(await found(index, "nginx")).toEqual(["nginx"]);
	});

	it("compares again when another process answers", async () => {
		const session = h.session();
		put(session, "nginx");
		const made = client();
		let restarted = () => {};
		const { indexer, client: index } = await run({
			client: {
				...made,
				onProcess(listener) {
					restarted = listener;
					return () => {};
				},
			},
		});
		await made.drop();
		expect(await found(index, "nginx")).toEqual([]);
		restarted();
		await indexer.settled();
		expect(await found(index, "nginx")).toEqual(["nginx"]);
	});

	it("stays ready while it compares again", async () => {
		const made = client();
		let restarted = () => {};
		let held = false;
		const { indexer } = await run({
			client: {
				...made,
				onProcess(listener) {
					restarted = listener;
					return () => {};
				},
				call: async (request, options) => {
					while (held && request.op === "progress")
						await new Promise((r) => setTimeout(r, 1));
					return made.call(request, options);
				},
			},
		});
		held = true;
		restarted();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(indexer.ready()).toBe(true);
		held = false;
		await indexer.settled();
	});

	it("sets a session that always fails aside and indexes the others", async () => {
		const bad = h.session();
		const good = h.session();
		put(good, "nginx");
		put(bad, "never read");
		let tries = 0;
		const { indexer } = await run({
			raw: {
				read: async (session, from, count) => {
					if (session.id !== bad.id) return raw.read(session, from, count);
					tries++;
					throw new Error("broken: never read");
				},
			},
		});
		expect(tries).toBe(3);
		expect(indexed(good)).toBe(1);
		expect(indexer.status()).toMatchObject({ rowsLeft: 0, setAside: 1 });
		expect(logged.join("\n")).not.toContain("never read");
	});

	it("sets aside a session whose rows are not there", async () => {
		const session = h.session();
		put(session, "nginx");
		content.delete(session.id);
		const { indexer } = await run();
		expect(indexer.status()).toMatchObject({ rowsLeft: 0, setAside: 1 });
	});

	it("waits for a session that cannot be read now, and counts it as failing only where the place answers", async () => {
		const session = h.session();
		put(session, "nginx");
		let away = true;
		let tries = 0;
		const { indexer } = await run({
			raw: {
				read: async (s, from, count) => {
					tries++;
					if (away) throw new MemoryLater(120);
					return raw.read(s, from, count);
				},
			},
			places: {
				...h.places,
				root: async () => {
					if (away) throw new MemoryLater();
					return h.disk;
				},
				low: async () => false,
			},
		});
		for (let time = 0; time < 5; time++) {
			h.now.value += 120_000;
			await new Promise((resolve) => setTimeout(resolve, 15));
		}
		expect(tries).toBeGreaterThan(3);
		expect(indexer.status()).toMatchObject({ rowsLeft: 1, setAside: 0 });
		away = false;
		h.now.value += 120_000;
		await expect.poll(() => indexed(session)).toBe(1);
	});

	it("pauses on a full disk, says so, and goes on when there is room", async () => {
		const session = h.session();
		put(session, "nginx");
		let full = true;
		const { indexer } = await run({
			places: { ...h.places, low: async () => full },
		});
		expect(indexer.status()).toMatchObject({
			paused: "disk-full",
			rowsLeft: 1,
			secondsLeft: null,
		});
		expect(indexed(session)).toBe(0);
		full = false;
		await expect.poll(() => indexed(session)).toBe(1);
		await expect.poll(() => indexer.status().paused).toBeNull();
	});

	it("pauses while a hardware check runs, and imports nothing while a restore is not done", async () => {
		const session = h.session();
		put(session, "nginx");
		let holds = true;
		let restoring = true;
		const { indexer } = await run({
			holds: () => holds,
			restoring: () => restoring,
		});
		expect(indexer.status().paused).toBe("hardware-check");
		holds = false;
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(indexed(session)).toBe(0);
		restoring = false;
		await expect.poll(() => indexed(session)).toBe(1);
	});

	it("says unavailable while the process cannot be reached, and goes on after", async () => {
		const session = h.session();
		put(session, "nginx");
		const made = client();
		let down = true;
		const { indexer } = await run({
			client: {
				...made,
				call: async (request, options) => {
					if (down) throw new IndexDown("unreachable");
					return made.call(request, options);
				},
			},
		});
		expect(indexer.status().paused).toBe("unavailable");
		expect(indexer.ready()).toBe(false);
		down = false;
		await expect.poll(() => indexed(session)).toBe(1);
		expect(indexer.ready()).toBe(true);
	});

	it("asks a process that did not answer again, also with nothing to index", async () => {
		const made = client();
		let down = false;
		const asked: string[] = [];
		const { indexer } = await run({
			client: {
				...made,
				down: () => down,
				call: async (request, options) => {
					asked.push(request.op);
					const reply = await made.call(request, options);
					down = false;
					return reply;
				},
			},
		});
		down = true;
		expect(indexer.status().paused).toBe("unavailable");
		asked.length = 0;
		indexer.stored(h.session());
		await expect.poll(() => asked).toContain("progress");
		await expect.poll(() => indexer.status().paused).toBeNull();
	});

	it("starts a damaged index over", async () => {
		const session = h.session();
		put(session, "nginx");
		const made = client();
		let damaged = true;
		const { client: index } = await run({
			client: {
				...made,
				call: async (request, options) => {
					if (request.op === "embed" && damaged) {
						damaged = false;
						throw new IndexDown("damaged");
					}
					return made.call(request, options);
				},
			},
		});
		expect(await counts(index)).toMatchObject({ pieces: 1, unembedded: 0 });
		expect(indexed(session)).toBe(1);
	});

	it("asks for no vectors while the model is missing", async () => {
		const session = h.session();
		put(session, "nginx");
		const { indexer } = await run({
			model: {
				state: () => ({ state: "downloading", doneBytes: 1, totalBytes: 2 }),
			},
		});
		expect(indexed(session)).toBe(1);
		expect(calls.map((c) => c.op)).not.toContain("embed");
		expect(indexer.status()).toMatchObject({
			model: { state: "downloading", doneBytes: 1, totalBytes: 2 },
			meaningLeft: 1,
			meaningTotal: 1,
			secondsLeft: null,
		});
	});

	it("gives no estimate before 200 pieces, then what is left divided by the measured rate", async () => {
		let left = 1000;
		let go = 0;
		const reply = () => ({
			ok: true as const,
			model: "ready" as const,
			instance: 1,
			counts: { pieces: 1000, meaning: 1000, unembedded: left },
			sessions: undefined,
		});
		const made = client();
		const { indexer } = make({
			client: {
				...made,
				call: async (request) => {
					if (request.op !== "embed")
						return request.op === "progress" && request.to === "live"
							? { ...reply(), sessions: [] }
							: reply();
					// one call at a time, as the test lets them go
					while (go === 0) await new Promise((r) => setTimeout(r, 1));
					go--;
					h.now.value += 200;
					left -= 4;
					return { ...reply(), embedded: 4 };
				},
			},
		});
		indexer.start();
		go = 49;
		await expect.poll(() => indexer.status().meaningLeft).toBe(804);
		expect(indexer.status().secondsLeft).toBeNull();
		go = 1;
		await expect.poll(() => indexer.status().meaningLeft).toBe(800);
		// 4 pieces in 200 ms: 800 pieces take 40 s
		expect(indexer.status().secondsLeft).toBe(40);
		indexer.stop();
		go = 1000;
		await indexer.settled();
	});

	it("keeps answering during a rebuild, then swaps; a row sent meanwhile is in the new index", async () => {
		const sessions = [h.session(), h.session()];
		for (const session of sessions) put(session, "nginx");
		const { indexer, client: index } = await run();
		let held = true;
		const originalRead = raw.read;
		const slow = make({
			client: index,
			raw: {
				read: async (session, from, count) => {
					while (held) await new Promise((r) => setTimeout(r, 1));
					return originalRead(session, from, count);
				},
			},
		});
		indexer.stop();
		slow.indexer.start();
		await slow.indexer.settled();
		expect(slow.indexer.rebuildPercent()).toBeNull();
		await slow.indexer.rebuild();
		expect(slow.indexer.rebuildPercent()).toBeLessThan(100);
		expect(await found(index, "nginx")).toEqual(["nginx", "nginx"]);
		put(sessions[0] as { id: string }, "meanwhile");
		slow.indexer.stored(sessions[0] as { id: string; projectId: string });
		held = false;
		await expect.poll(() => slow.indexer.rebuildPercent()).toBeNull();
		await slow.indexer.settled();
		expect(calls.map((c) => c.op)).toContain("swap");
		expect(await found(index, "meanwhile")).toEqual(["meanwhile"]);
		expect(await counts(index)).toMatchObject({ pieces: 3, unembedded: 0 });
		expect(indexed(sessions[0] as { id: string })).toBe(2);
	});

	it("goes on with a rebuild after a restart", async () => {
		const session = h.session();
		put(session, "nginx");
		const first = await run();
		first.indexer.stop();
		await first.client.call({ op: "rebuild" });
		first.client.close();
		calls = [];
		const { indexer } = await run();
		await expect.poll(() => indexer.rebuildPercent()).toBeNull();
		await indexer.settled();
		expect(calls.map((c) => c.op)).toContain("swap");
	});

	it("refuses a rebuild without room or without the model, and nothing changes", async () => {
		const session = h.session();
		put(session, "nginx");
		const full = await run({ free: async () => 1 });
		await expect(full.indexer.rebuild()).rejects.toThrow(NeoError);
		await expect(full.indexer.rebuild()).rejects.toThrow(/GB free/);
		full.indexer.stop();
		const without = await run({
			model: {
				state: () => ({ state: "missing", doneBytes: 0, totalBytes: 2 }),
			},
		});
		await expect(without.indexer.rebuild()).rejects.toThrow(NeoError);
		expect(calls.map((c) => c.op)).not.toContain("rebuild");
	});

	it("writes no row's text into the log", async () => {
		const session = h.session();
		put(session, "Zebrakennwort");
		await run({
			client: {
				...client(),
				call: async () => {
					throw new IndexDown("failed");
				},
			},
		});
		expect(logged.join("\n")).not.toContain("Zebra");
	});
});

describe("deleting", () => {
	const going = (session: { id: string; projectId: string }) => ({
		projects: [],
		sessions: [session],
	});

	it("takes a session out, and it does not come back", async () => {
		const gone = h.session();
		const stays = h.session();
		put(gone, "nginx gone");
		put(stays, "nginx stays");
		const { indexer, client: index } = await run();
		await indexer.remove(going(gone));
		await indexer.settled();
		expect(await found(index, "nginx")).toEqual(["nginx stays"]);
		// still in the database here, as before its row goes
		put(gone, "nginx late");
		indexer.stored(gone);
		await indexer.settled();
		expect(await found(index, "nginx")).toEqual(["nginx stays"]);
		expect([...indexer.going()]).toEqual([gone.id]);
	});

	it("does not wait for a read, and what was read meanwhile is not added", async () => {
		const session = h.session();
		put(session, "nginx");
		let deleted = false;
		const made = make({
			raw: {
				read: async (s, from, count) => {
					if (!deleted) {
						deleted = true;
						await made.indexer.remove(going(session));
					}
					return raw.read(s, from, count);
				},
			},
		});
		made.indexer.start();
		await made.indexer.settled();
		expect(deleted).toBe(true);
		expect((await counts(made.client)).pieces).toBe(0);
	});

	for (const code of ["unreachable", "no-space", "damaged", "timeout"] as const)
		it(`throws the index away when it cannot delete (${code}), and builds it again`, async () => {
			const gone = h.session();
			const stays = h.session();
			put(gone, "Zebrakennwort");
			put(stays, "nginx stays");
			const made = client();
			const { indexer, client: index } = await run({
				client: {
					...made,
					call: async (request, options) => {
						if (request.op === "remove") throw new IndexDown(code);
						return made.call(request, options);
					},
				},
			});
			indexer.stop();
			await indexer.remove(going(gone));
			expect(await readdir(dirs.index)).toEqual([]);
			expect(indexed(stays)).toBe(0);
			indexer.start();
			await indexer.settled();
			expect(await found(index, "nginx Zebrakennwort")).toEqual([
				"nginx stays",
			]);
			expect(logged.join("\n")).not.toContain("Zebra");
		});

	it("applies a deletion that was noted before neod started, told before it runs", async () => {
		const session = h.session();
		put(session, "nginx");
		const first = await run();
		first.indexer.stop();
		first.client.close();
		const { indexer, client: index } = make();
		await indexer.remove(going(session));
		h.db.delete(memorySession).where(eq(memorySession.id, session.id)).run();
		indexer.start();
		await indexer.settled();
		expect(await found(index, "nginx")).toEqual([]);
	});

	it("keeps the deletion waiting when the folder cannot be emptied", async () => {
		const session = h.session();
		put(session, "nginx");
		const made = client();
		const { indexer } = await run({
			client: {
				...made,
				call: async (request, options) => {
					if (request.op === "remove") throw new IndexDown("failed");
					return made.call(request, options);
				},
				drop: async () => {
					throw new Error("cannot be emptied");
				},
			},
		});
		await expect(indexer.remove(going(session))).rejects.toThrow();
	});

	it("takes a project out as a whole, and reads again what is still there", async () => {
		const known = h.session("p1");
		const unknown = h.session("p1");
		put(known, "nginx known");
		put(unknown, "nginx unknown");
		const { indexer, client: index } = await run();
		indexer.stop();
		// the database has lost it without anyone being told
		h.db.delete(memorySession).where(eq(memorySession.id, unknown.id)).run();
		await indexer.remove({ projects: ["p1"], sessions: [] });
		expect(await found(index, "nginx")).toEqual([]);
		expect(indexed(known)).toBe(0);
		indexer.start();
		await indexer.settled();
		expect(await found(index, "nginx")).toEqual(["nginx known"]);
	});

	it("takes it out of the index in use and of the one being built", async () => {
		const gone = h.session();
		const stays = h.session();
		put(gone, "nginx gone");
		put(stays, "nginx stays");
		let held = false;
		const { indexer, client: index } = await run({
			raw: {
				read: async (s, from, count) => {
					while (held) await new Promise((r) => setTimeout(r, 1));
					return raw.read(s, from, count);
				},
			},
		});
		// half built: the new index has one of the two
		await indexer.rebuild();
		await indexer.settled();
		held = true;
		await indexer.rebuild();
		await indexer.remove(going(gone));
		held = false;
		await indexer.settled();
		expect(await found(index, "nginx")).toEqual(["nginx stays"]);
		await indexer.rebuild();
		await expect.poll(() => indexer.rebuildPercent()).toBeNull();
		await indexer.settled();
		expect(await found(index, "nginx")).toEqual(["nginx stays"]);
	});
});

describe("facts and chats", () => {
	/** A fact or a chat as the database has it: its texts, and a number that changes with them. */
	const items = new Map<
		string,
		{ project: string; version: number; texts: string[] }
	>();
	const docs = {
		list: () =>
			[...items].map(([session, { project, version }]) => ({
				session,
				project,
				version,
			})),
		read: (session: string) =>
			(items.get(session)?.texts ?? []).map((text, i) => ({
				number: i + 1,
				uuid: `${session}-${i}`,
				at: h.now.value,
				kind: "fact" as const,
				text,
			})),
	};
	beforeEach(() => {
		items.clear();
		items.set("fact_one", {
			project: "_facts",
			version: 10,
			texts: ["nginx runs in the shed"],
		});
		items.set("chat_two", {
			project: "_assistant",
			version: 3,
			texts: ["is nginx up?", "nginx is up"],
		});
	});

	it("are indexed, kept over a restart and brought back by a rebuild", async () => {
		const all = ["is nginx up?", "nginx is up", "nginx runs in the shed"];
		const first = await run({ docs });
		expect(await found(first.client, "nginx")).toEqual(all);
		first.indexer.stop();
		calls.length = 0;
		const again = await run({ docs, client: first.client });
		expect(await found(again.client, "nginx")).toEqual(all);
		// what is there as it is now is not sent again
		expect(calls.filter((c) => c.op === "add")).toEqual([]);
		await again.indexer.rebuild();
		await expect.poll(() => again.indexer.rebuildPercent()).toBeNull();
		await again.indexer.settled();
		expect(await found(again.client, "nginx")).toEqual(all);
	});

	/** So many facts, each with a word of its own. */
	const many = (count: number) => {
		items.clear();
		for (let i = 0; i < count; i++)
			items.set(`fact_${i}`, {
				project: "_facts",
				version: 1,
				texts: [`shed number ${i}`],
			});
	};

	it("are not all looked through for each one that is taken in", async () => {
		const count = 300;
		many(count);
		let looked = 0;
		const counted = {
			...docs,
			list: () =>
				docs.list().map(({ session, ...rest }) => ({
					...rest,
					get session() {
						looked++;
						return session;
					},
				})),
		};
		await run({ docs: counted });
		expect(calls.filter((c) => c.op === "add")).toHaveLength(count);
		expect(looked).toBeLessThan(count * 20);
	});

	it("take in what changes while many of them wait", async () => {
		many(60);
		let made: ReturnType<typeof make> | undefined;
		let reads = 0;
		const changing = {
			...docs,
			read(session: string) {
				// after some are in: one of them is rewritten, one is deleted and one is new
				if (++reads === 20) {
					items.set("fact_0", {
						project: "_facts",
						version: 2,
						texts: ["cellar number 0"],
					});
					items.delete("fact_1");
					items.set("fact_new", {
						project: "_facts",
						version: 1,
						texts: ["attic number 0"],
					});
					made?.indexer.changed();
				}
				return docs.read(session);
			},
		};
		made = make({ docs: changing });
		made.indexer.start();
		await made.indexer.settled();
		expect(await found(made.client, "cellar")).toEqual(["cellar number 0"]);
		expect(await found(made.client, "attic")).toEqual(["attic number 0"]);
		expect(await found(made.client, "shed")).toHaveLength(58);
	});

	it("a deleted one goes at once when asked, also while the disk is full", async () => {
		let full = false;
		const places = { ...h.places, low: async () => full };
		const { indexer, client: index } = await run({ docs, places });
		full = true;
		items.delete("fact_one");
		await indexer.forget();
		expect(await found(index, "nginx")).toEqual([
			"is nginx up?",
			"nginx is up",
		]);
	});

	it("follow their changes: what was changed or deleted is out of the index", async () => {
		const { indexer, client: index } = await run({ docs });
		items.set("fact_one", {
			project: "_facts",
			version: 11,
			texts: ["nginx runs in the cellar"],
		});
		items.delete("chat_two");
		indexer.changed();
		await indexer.settled();
		expect(await found(index, "nginx")).toEqual(["nginx runs in the cellar"]);
	});
});
