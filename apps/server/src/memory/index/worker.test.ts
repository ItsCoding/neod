import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryViewRow } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Embedder } from "./embed.js";
import type { WorkerReply, WorkerRequest } from "./protocol.js";
import type { PieceFilter, StoreKind } from "./store.js";
import { plainStore } from "./store-memory.js";
import { createWorker } from "./worker.js";

/** Each group of words is one direction: what a model would call the same meaning. German and English stay apart. */
const CONCEPTS = [
	["crash", "crashed", "died"],
	["abgestürzt", "absturz"],
	["certificate", "expired"],
];

const vectorOf = (text: string) => {
	const vector = new Float32Array(384);
	const words: string[] = text.toLowerCase().match(/\p{L}+/gu) ?? [];
	for (const [axis, concept] of CONCEPTS.entries())
		if (concept.some((word) => words.includes(word))) vector[axis] = 1;
	vector[383] = 0.01;
	return vector;
};

const embedder = (
	fails: (text: string) => boolean = () => false,
): Embedder => ({
	dims: 384,
	async embed(texts) {
		if (texts.some(fails)) throw new Error("cannot embed this");
		return texts.map(vectorOf);
	},
	async close() {},
});

const SESSION = { session: "s1", project: "p1", device: "d1" };
const ALL: PieceFilter = { projects: null };

const row = (
	number: number,
	text: string,
	more: Partial<MemoryViewRow> = {},
): MemoryViewRow => ({
	uuid: `u${number}`,
	number,
	at: number,
	kind: "message",
	text,
	...more,
});

let dir: string;
let logged: string[];
const workers: ReturnType<typeof createWorker>[] = [];

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "neo-worker-"));
	logged = [];
});
afterEach(async () => {
	vi.useRealTimers();
	for (const worker of workers.splice(0)) await worker.close();
	await rm(dir, { recursive: true, force: true });
});

let now = 0;

function make(more: Partial<Parameters<typeof createWorker>[0]> = {}) {
	const worker = createWorker({
		dir,
		store: plainStore,
		embedder: async () => embedder(),
		clock: () => now,
		log: (message, detail) =>
			logged.push(`${message} ${JSON.stringify(detail)}`),
		...more,
	});
	workers.push(worker);
	return worker;
}

type Ok = WorkerReply & { ok: true };

async function ask(
	worker: ReturnType<typeof createWorker>,
	request: WorkerRequest,
): Promise<Ok> {
	const reply = await worker.handle(request);
	if (!reply.ok) throw new Error(`refused: ${reply.code}`);
	return reply;
}

const add = (
	worker: ReturnType<typeof createWorker>,
	rows: MemoryViewRow[],
	more: Partial<Extract<WorkerRequest, { op: "add" }>> = {},
) =>
	ask(worker, {
		op: "add",
		to: "live",
		session: SESSION,
		rows,
		upto: rows.at(-1)?.number ?? 0,
		...more,
	});

const embedAll = async (
	worker: ReturnType<typeof createWorker>,
	to: "live" | "next" = "live",
) => {
	for (;;) {
		const reply = await ask(worker, { op: "embed", to, max: 100 });
		if (!reply.embedded) return reply;
	}
};

const search = (
	worker: ReturnType<typeof createWorker>,
	q: string,
	more: { also?: string; filter?: PieceFilter } = {},
) => ask(worker, { op: "search", q, filter: ALL, ...more });

const numbers = (reply: Ok) => (reply.hits ?? []).map((hit) => hit.number);

describe("the index worker", () => {
	it("answers by words while the model loads, by meaning after", async () => {
		let loaded = (_: Embedder) => {};
		const worker = make({
			embedder: () =>
				new Promise<Embedder>((resolve) => {
					loaded = resolve;
				}),
		});
		await add(worker, [row(1, "nginx crashed"), row(2, "all is well")]);
		const before = await search(worker, "well");
		expect(before).toMatchObject({ meaning: "loading", model: "loading" });
		expect(numbers(before)).toEqual([2]);
		loaded(embedder());
		await embedAll(worker);
		const after = await search(worker, "died");
		expect(after).toMatchObject({ meaning: "on", model: "ready" });
		expect(numbers(after)[0]).toBe(1);
	});

	it("answers by words and says off without model files, and asks again later", async () => {
		let asked = 0;
		let files = false;
		const worker = make({
			embedder: async () => {
				asked++;
				return files ? embedder() : null;
			},
		});
		await add(worker, [row(1, "nginx crashed")]);
		// all words: without meaning, the rule for names does not choose among them
		const reply = await search(worker, "why is nginx gone today");
		expect(reply).toMatchObject({ meaning: "off", model: "missing" });
		expect(numbers(reply)).toEqual([1]);
		expect(
			(await ask(worker, { op: "embed", to: "live", max: 4 })).embedded,
		).toBe(0);
		files = true;
		expect(await search(worker, "nginx")).toMatchObject({ meaning: "on" });
		expect(asked).toBeGreaterThan(1);
	});

	it("says off when the model does not load, and tries again after a minute", async () => {
		let asked = 0;
		const worker = make({
			embedder: async () => {
				asked++;
				throw new Error("broken model");
			},
		});
		await add(worker, [row(1, "nginx crashed")]);
		expect(await search(worker, "nginx")).toMatchObject({
			meaning: "off",
			model: "failed",
		});
		await search(worker, "nginx");
		expect(asked).toBe(1);
		now += 60_000;
		await search(worker, "nginx");
		expect(asked).toBe(2);
	});

	it("also asks in the second language", async () => {
		const worker = make({ embedder: async () => null });
		await add(worker, [row(1, "the certificate expired"), row(2, "Kaffee")]);
		expect(numbers(await search(worker, "Zertifikat abgelaufen"))).toEqual([]);
		const reply = await search(worker, "Zertifikat abgelaufen", {
			also: "certificate expired",
		});
		expect(numbers(reply)).toEqual([1]);
	});

	it("asks by meaning in both languages", async () => {
		const worker = make();
		await add(worker, [row(1, "it died"), row(2, "Tee"), row(3, "Kaffee")]);
		await embedAll(worker);
		expect(numbers(await search(worker, "Absturz"))).toEqual([3, 2, 1]);
		const reply = await search(worker, "Absturz", { also: "crash" });
		expect(numbers(reply)).toEqual([3, 1, 2]);
	});

	it("skips lost rows", async () => {
		const worker = make();
		const reply = await add(worker, [
			row(1, "kept nginx"),
			row(2, "nginx gone", { uuid: "lost-2" }),
		]);
		expect(reply.counts.pieces).toBe(1);
		expect(numbers(await search(worker, "nginx"))).toEqual([1]);
		const progress = await ask(worker, { op: "progress", to: "live" });
		expect(progress.sessions).toEqual([
			{ session: "s1", project: "p1", last: 2 },
		]);
	});

	it("finds a row by words right after add, by meaning after embed", async () => {
		const worker = make();
		const added = await add(worker, [row(1, "nginx crashed")]);
		expect(added.counts).toEqual({ pieces: 1, meaning: 1, unembedded: 1 });
		expect(numbers(await search(worker, "nginx"))).toEqual([1]);
		expect(numbers(await search(worker, "died"))).toEqual([]);
		const done = await embedAll(worker);
		expect(done.counts.unembedded).toBe(0);
		expect(numbers(await search(worker, "died"))).toEqual([1]);
	});

	it("embeds at most four pieces at a time", async () => {
		const worker = make();
		await add(
			worker,
			Array.from({ length: 6 }, (_, i) => row(i + 1, `message ${i}`)),
		);
		const reply = await ask(worker, { op: "embed", to: "live", max: 100 });
		expect(reply.embedded).toBe(4);
		expect(reply.counts.unembedded).toBe(2);
	});

	it("leaves out a piece that ends the process three times", async () => {
		const stuck: Embedder = {
			dims: 384,
			embed: () => new Promise(() => {}),
			close: async () => {},
		};
		const first = make({ embedder: async () => embedder() });
		await add(first, [row(1, "good"), row(2, "poison")]);
		for (let time = 0; time < 3; time++) {
			// never closed, as a process that dies
			const dies = createWorker({
				dir,
				store: plainStore,
				embedder: async () => stuck,
				clock: () => now,
			});
			await dies.handle({ op: "wake" });
			void dies.handle({ op: "embed", to: "live", max: 1 });
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		const worker = make();
		const done = await embedAll(worker);
		// left out for good, and not counted as waiting
		expect(done.counts).toEqual({ pieces: 2, meaning: 2, unembedded: 0 });
		// words still find it
		expect(numbers(await search(worker, "poison"))).toContain(2);
	});

	it("leaves out a piece the model fails on three times, but none when the model fails on all", async () => {
		let broken = true;
		const worker = make({
			embedder: async () =>
				embedder((text) => broken || text.includes("poison")),
		});
		await add(worker, [row(1, "poison"), row(2, "good")]);
		for (let time = 0; time < 5; time++)
			expect(
				(await worker.handle({ op: "embed", to: "live", max: 4 })).ok,
			).toBe(false);
		broken = false;
		for (let time = 0; time < 3; time++)
			await worker.handle({ op: "embed", to: "live", max: 4 });
		const done = await embedAll(worker);
		expect(done.counts.unembedded).toBe(0);
		expect(logged.join("\n")).not.toContain("poison");
	});

	it("calls onIdle after 10 minutes without a request", async () => {
		vi.useFakeTimers();
		const onIdle = vi.fn();
		const worker = make({ onIdle });
		await ask(worker, { op: "progress", to: "live" });
		await vi.advanceTimersByTimeAsync(9 * 60_000);
		await ask(worker, { op: "progress", to: "live" });
		await vi.advanceTimersByTimeAsync(9 * 60_000);
		expect(onIdle).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(onIdle).toHaveBeenCalledTimes(1);
	});

	it("starts an empty index for another model revision", async () => {
		const first = make();
		await add(first, [row(1, "nginx crashed")]);
		await first.close();
		const meta = join(dir, "1", "meta.json");
		const stored = JSON.parse(await readFile(meta, "utf8"));
		expect(stored).toMatchObject({ cutter: 1, store: "plain", dims: 384 });
		await writeFile(meta, JSON.stringify({ ...stored, revision: "old" }));
		const worker = make();
		expect((await ask(worker, { op: "wake" })).counts.pieces).toBe(0);
		expect(
			(await ask(worker, { op: "progress", to: "live" })).sessions,
		).toEqual([]);
	});

	it("starts an empty index when the store does not open", async () => {
		const first = make();
		await add(first, [row(1, "nginx crashed")]);
		await first.close();
		await writeFile(join(dir, "1", "store.json"), "nginx{");
		const worker = make();
		expect((await ask(worker, { op: "wake" })).counts.pieces).toBe(0);
	});

	it("keeps the index when it only cannot be opened for lack of room", async () => {
		const first = make();
		await add(first, [row(1, "nginx crashed")]);
		await first.close();
		const full: StoreKind = {
			...plainStore,
			open: async () => {
				throw Object.assign(new Error("full"), { code: "ENOSPC" });
			},
		};
		expect(await make({ store: full }).handle({ op: "wake" })).toEqual({
			ok: false,
			code: "no-space",
		});
		expect(numbers(await search(make(), "nginx"))).toEqual([1]);
	});

	it("deletes nothing when it cannot read which index is in use", async () => {
		await mkdir(join(dir, "current"), { recursive: true });
		await mkdir(join(dir, "4"));
		expect((await make().handle({ op: "wake" })).ok).toBe(false);
		expect((await readdir(dir)).sort()).toEqual(["4", "current"]);
	});

	it("takes no rows that would leave a gap, and says how far it really is", async () => {
		const worker = make();
		const first = await add(worker, [row(1, "one"), row(2, "two")]);
		expect(first.sessions).toEqual([{ session: "s1", project: "p1", last: 2 }]);
		const gap = await add(worker, [row(5, "five")]);
		expect(gap.sessions?.[0]?.last).toBe(2);
		expect(gap.counts.pieces).toBe(2);
		const next = await add(worker, [row(3, "three")]);
		expect(next.sessions?.[0]?.last).toBe(3);
		// a session the index does not know starts at its first row
		const other = { session: "s9", project: "p1", device: "d1" };
		const unknown = await add(worker, [row(4, "four")], { session: other });
		expect(unknown.sessions?.[0]?.last).toBe(0);
		expect(unknown.counts.pieces).toBe(3);
	});

	it("removes from the live index and from the one being rebuilt", async () => {
		const worker = make();
		await add(worker, [row(1, "nginx crashed")]);
		expect(
			(await ask(worker, { op: "progress", to: "next" })).sessions,
		).toBeUndefined();
		await ask(worker, { op: "rebuild" });
		await add(worker, [row(1, "nginx crashed")], { to: "next" });
		const other = { session: "s2", project: "p2", device: "d1" };
		await add(worker, [row(1, "nginx too")], { to: "next", session: other });
		await ask(worker, {
			op: "remove",
			projects: ["p2"],
			sessions: [{ session: "s1", project: "p1" }],
		});
		expect(numbers(await search(worker, "nginx"))).toEqual([]);
		expect(
			(await ask(worker, { op: "progress", to: "next" })).sessions,
		).toEqual([]);
		const swapped = await ask(worker, { op: "swap" });
		expect(swapped.counts.pieces).toBe(0);
	});

	it("searches the old index until the rebuilt one takes its place, and then deletes the old", async () => {
		const worker = make();
		await add(worker, [row(1, "nginx old")]);
		await ask(worker, { op: "rebuild" });
		await add(worker, [row(1, "kaffee"), row(2, "nginx new")], { to: "next" });
		expect(numbers(await search(worker, "nginx"))).toEqual([1]);
		// a rebuild that was interrupted goes on with what it has
		await ask(worker, { op: "rebuild" });
		await ask(worker, { op: "swap" });
		expect(numbers(await search(worker, "nginx"))).toEqual([2]);
		expect((await readdir(dir)).sort()).toEqual(["2", "current"]);
		await worker.close();
		expect(numbers(await search(make(), "nginx"))).toEqual([2]);
		expect((await worker.handle({ op: "wake" })).ok).toBe(false);
	});

	it("refuses a swap and rows for a rebuild that is not under way", async () => {
		const worker = make();
		expect((await worker.handle({ op: "swap" })).ok).toBe(false);
		const reply = await worker.handle({
			op: "add",
			to: "next",
			session: SESSION,
			rows: [row(1, "x")],
			upto: 1,
		});
		expect(reply.ok).toBe(false);
	});

	it("clears folders that are neither in use nor being rebuilt, and all of them without a number", async () => {
		await mkdir(join(dir, "7"), { recursive: true });
		await writeFile(join(dir, "7", "store.json"), "left over");
		await writeFile(join(dir, "current"), "3\n");
		await ask(make(), { op: "wake" });
		expect((await readdir(dir)).sort()).toEqual(["3", "current"]);
		await writeFile(join(dir, "current"), "garbled");
		await ask(make(), { op: "wake" });
		expect((await readdir(dir)).sort()).toEqual(["1", "current"]);
	});

	it("says failed, no-space or damaged, and keeps stored text out of reply and log", async () => {
		for (const [code, want] of [
			[undefined, "failed"],
			["ENOSPC", "no-space"],
			["STORE_NO_SPACE", "no-space"],
			["STORE_DAMAGED", "damaged"],
		] as const) {
			const throwing: StoreKind = {
				...plainStore,
				open: async (at, dims) => ({
					...(await plainStore.open(at, dims)),
					add: async () => {
						throw Object.assign(new Error("near Zebrakennwort"), { code });
					},
				}),
			};
			const worker = make({ store: throwing });
			const reply = await worker.handle({
				op: "add",
				to: "live",
				session: SESSION,
				rows: [row(1, "Zebrakennwort")],
				upto: 1,
			});
			expect(reply).toEqual({ ok: false, code: want });
			await worker.close();
		}
		expect(logged).toHaveLength(4);
		expect(logged.join("\n")).not.toContain("Zebra");
	});

	it("holds the watermark only for what the store took", async () => {
		let full = true;
		const filling: StoreKind = {
			...plainStore,
			open: async (at, dims) => {
				const store = await plainStore.open(at, dims);
				return {
					...store,
					add: async (pieces) => {
						if (full) throw new Error("full");
						await store.add(pieces);
					},
				};
			},
		};
		const worker = make({ store: filling });
		const request: WorkerRequest = {
			op: "add",
			to: "live",
			session: SESSION,
			rows: [row(1, "x")],
			upto: 5,
		};
		await worker.handle(request);
		// named already, so that the start comparison finds what a crash in between left
		expect(
			(await ask(worker, { op: "progress", to: "live" })).sessions,
		).toEqual([{ session: "s1", project: "p1", last: 0 }]);
		full = false;
		await ask(worker, request);
		expect(
			(await ask(worker, { op: "progress", to: "live" })).sessions?.[0]?.last,
		).toBe(5);
	});
});
