import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryViewRow } from "@neo/shared";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Embedder } from "./embed.js";
import { engine, engineBuilt } from "./engine.js";
import type { WorkerReply, WorkerRequest } from "./protocol.js";
import { sqliteVecStore } from "./sqlite-vec.js";
import type { IndexStore, Piece, PieceFilter, StoreKind } from "./store.js";
import { describeStore } from "./store-contract.js";
import { VEC1_EXTENSION, vec1Store } from "./vec1.js";
import { createWorker } from "./worker.js";

const DIMS = 384;
const ALL: PieceFilter = { projects: null };

let dir: string;
const stores: IndexStore[] = [];
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "neo-engine-"));
});
afterEach(async () => {
	for (const store of stores.splice(0)) await store.close();
	await rm(dir, { recursive: true, force: true });
});

async function opened(kind: StoreKind = engine, dims = DIMS) {
	const store = await kind.open(dir, dims);
	stores.push(store);
	return store as IndexStore & { settled(): Promise<void> };
}

/** Unit vectors in 20 clusters, the same for the same seed. */
function vectorOf(seed: number): Float32Array {
	let state = seed * 7919 + 1;
	const random = () => {
		state = (state * 48271) % 2147483647;
		return state / 2147483647 - 0.5;
	};
	const vector = new Float32Array(DIMS);
	for (let at = 0; at < DIMS; at++) vector[at] = random();
	vector[seed % 20] = 3;
	const length = Math.hypot(...vector);
	return vector.map((value) => value / length);
}

const piece = (number: number, more: Partial<Piece> = {}): Piece => ({
	session: "s1",
	number,
	part: 0,
	project: "p1",
	device: "d1",
	kind: "message",
	at: number,
	lang: "en",
	text: `the lighthouse keeper counts lamp ${number}`,
	meaning: true,
	...more,
});

/** Adds the pieces numbered `from` to `to` and gives each the vector of its number. */
async function fill(
	store: IndexStore,
	from: number,
	to: number,
	more: Partial<Piece> = {},
) {
	const pieces = Array.from({ length: to - from + 1 }, (_, i) =>
		piece(from + i, more),
	);
	await store.add(pieces);
	await store.setVectors(
		pieces.map((p) => ({ ...p, vector: vectorOf(p.number) })),
	);
}

/** The files below the folder that hold the bytes. */
async function holding(bytes: Uint8Array | string): Promise<string[]> {
	const found: string[] = [];
	for (const entry of await readdir(dir, {
		recursive: true,
		withFileTypes: true,
	}))
		if (
			entry.isFile() &&
			(await readFile(join(entry.parentPath, entry.name))).includes(bytes)
		)
			found.push(entry.name);
	return found;
}

/** A stretch of the vector's bytes, short enough to lie within one page of a file. */
const bytesOf = (number: number) =>
	new Uint8Array(vectorOf(number).buffer, 400, 32);

/** How many vectors the project's index was trained on; 0 for none. */
function trainedOn(project: string): number {
	const db = new Database(join(dir, `p-${project}.db`));
	try {
		db.loadExtension(VEC1_EXTENSION);
		return (
			(db.prepare("SELECT rows FROM trained").pluck().get() as number) ?? 0
		);
	} finally {
		db.close();
	}
}

describe.skipIf(!engineBuilt)("the store in use", () => {
	describeStore(engine);

	it("answers a search over 300 projects of 10 pieces in under 1 s", async () => {
		const store = await opened();
		for (let p = 0; p < 300; p++)
			await fill(store, 1, 10, { project: `p${p}`, session: `s${p}` });
		for (const search of [
			() => store.searchWords(["lighthouse", "lamp"], ALL, 200),
			() => store.searchMeaning(vectorOf(5), ALL, 200),
		]) {
			await search();
			// the fastest of three: what the store takes, not what else the machine does
			const took: number[] = [];
			for (let round = 0; round < 3; round++) {
				const from = performance.now();
				expect(await search()).toHaveLength(200);
				took.push(performance.now() - from);
			}
			expect(Math.min(...took)).toBeLessThan(1000);
		}
	}, 120_000);

	it("trains an index for a large project, beside the process, and finds the same first", async () => {
		const store = await opened(vec1Store({ trainRows: 600 }));
		await store.add(Array.from({ length: 700 }, (_, i) => piece(i + 1)));
		await fill(store, 701, 710);
		expect(trainedOn("p1")).toBe(0);
		await store.settled();
		await store.setVectors(
			Array.from({ length: 700 }, (_, i) => ({
				...piece(i + 1),
				vector: vectorOf(i + 1),
			})),
		);
		const first = async (number: number) =>
			(await store.searchMeaning(vectorOf(number), ALL, 3))[0]?.number;
		expect(await first(123)).toBe(123);
		await store.settled();
		expect(trainedOn("p1")).toBe(710);
		for (const number of [1, 123, 456, 710])
			expect(await first(number)).toBe(number);
		// a filter that leaves few: found through all of the index
		const late = await store.searchMeaning(
			vectorOf(3),
			{ projects: null, since: 700 },
			5,
		);
		expect(late).toHaveLength(5);
	}, 120_000);

	it("leaves no byte of a removed vector, in an exact index and in a trained one", async () => {
		for (const trainRows of [100_000, 600]) {
			const store = await opened(vec1Store({ trainRows }));
			const project = `p${trainRows}`;
			// every seventh goes: a vector that shares its block with ones that stay is the hard case
			const pieces = Array.from({ length: 700 }, (_, i) =>
				piece(i + 1, {
					project,
					session: `${(i + 1) % 7 ? "stays" : "gone"}${trainRows}`,
				}),
			);
			await store.add(pieces);
			await store.setVectors(
				pieces.map((p) => ({ ...p, vector: vectorOf(p.number) })),
			);
			await store.settled();
			expect(trainedOn(project) > 0).toBe(trainRows === 600);
			expect(await holding(bytesOf(350))).not.toEqual([]);
			await store.removeSessions(project, [`gone${trainRows}`]);
			for (const number of [7, 350, 700])
				expect(await holding(bytesOf(number)), `${number}`).toEqual([]);
			expect(await holding(bytesOf(5))).not.toEqual([]);
			await store.removeProject(project);
		}
	}, 120_000);

	it("removes while the index is being trained", async () => {
		const store = await opened(vec1Store({ trainRows: 600 }));
		const marker = "Zebrakennwortq7x";
		await fill(store, 1, 2000);
		await fill(store, 2001, 2100, { session: "gone", text: marker });
		await store.removeSessions("p1", ["gone"]);
		expect(await holding(marker)).toEqual([]);
		expect(await holding(bytesOf(2050))).toEqual([]);
		expect(await store.counts()).toMatchObject({ pieces: 2000 });
		await store.settled();
		await store.removeProject("p1");
		expect(await readdir(dir)).toEqual([]);
	}, 120_000);

	it("loses only the project of a damaged file, and makes it again", async () => {
		let store = await opened();
		await fill(store, 1, 3);
		await fill(store, 4, 6, { project: "p2", session: "s2" });
		await store.close();
		await writeFile(join(dir, "p-p1.db"), "not a database".repeat(1000));
		for (const suffix of ["-wal", "-shm"])
			await rm(join(dir, `p-p1.db${suffix}`), { force: true });
		store = await opened();
		const hits = await store.searchWords(["lighthouse"], ALL, 10);
		expect(hits.map((hit) => hit.project)).toEqual(["p2", "p2", "p2"]);
		expect(await store.counts()).toMatchObject({ pieces: 3 });
		expect(await store.damaged()).toEqual(["p1"]);
		await expect(store.add([piece(9)])).rejects.toMatchObject({
			code: "STORE_DAMAGED",
		});
		await store.removeProject("p1");
		expect(await store.damaged()).toEqual([]);
		await fill(store, 1, 3);
		expect(await store.counts()).toMatchObject({ pieces: 6 });
	});

	it("lets no statement load an extension", () => {
		const db = new Database(":memory:");
		try {
			db.loadExtension(VEC1_EXTENSION);
			expect(() =>
				db.prepare("SELECT load_extension(?)").get(VEC1_EXTENSION),
			).toThrow(/not authorized/);
		} finally {
			db.close();
		}
	});
});

// ---------------------------------------------------------------------------------------------------------------- worker

const embedder: Embedder = {
	dims: DIMS,
	embed: async (texts) =>
		texts.map((text) => vectorOf(Number(/\d+/.exec(text)?.[0] ?? 1))),
	close: async () => {},
};

const row = (number: number): MemoryViewRow => ({
	uuid: `u${number}`,
	number,
	at: number,
	kind: "message",
	text: `lighthouse ${number}`,
});

describe.skipIf(!engineBuilt)("the worker on the store in use", () => {
	const workers: ReturnType<typeof createWorker>[] = [];
	afterEach(async () => {
		for (const worker of workers.splice(0)) await worker.close();
	});

	const make = (store: StoreKind = engine) => {
		const worker = createWorker({
			dir,
			store,
			embedder: async () => embedder,
			clock: Date.now,
		});
		workers.push(worker);
		return worker;
	};
	const ask = async (
		worker: ReturnType<typeof createWorker>,
		request: WorkerRequest,
	) => {
		const reply = await worker.handle(request);
		expect(reply.ok, request.op).toBe(true);
		return reply as Extract<WorkerReply, { ok: true }>;
	};
	const add = (session: string, project: string): WorkerRequest => ({
		op: "add",
		to: "live",
		session: { session, project, device: "d1" },
		rows: [row(1), row(2)],
		upto: 2,
	});
	const search: WorkerRequest = {
		op: "search",
		q: "lighthouse",
		filter: ALL,
	};
	const progress: WorkerRequest = { op: "progress", to: "live" };

	it("forgets what it took in of a damaged project, and says so by a new instance", async () => {
		let worker = make();
		await ask(worker, add("s1", "p1"));
		await ask(worker, add("s2", "p2"));
		await worker.close();
		const file = join(dir, "1", "p-p1.db");
		await writeFile(file, "not a database".repeat(1000));
		for (const suffix of ["-wal", "-shm"])
			await rm(file + suffix, { force: true });
		worker = make();
		const found = await ask(worker, search);
		expect(found.hits?.map((hit) => hit.session)).toEqual(["s2", "s2"]);
		const after = await ask(worker, progress);
		expect(after.sessions?.map((s) => s.session)).toEqual(["s2"]);
		expect(after.instance).toBe(found.instance);
		const again = await ask(worker, add("s1", "p1"));
		expect(again.sessions).toEqual([{ session: "s1", project: "p1", last: 2 }]);
		expect((await ask(worker, search)).hits).toHaveLength(4);
	});

	it("tries an addition again that met the damage", async () => {
		let worker = make();
		await ask(worker, add("s1", "p1"));
		await worker.close();
		const file = join(dir, "1", "p-p1.db");
		await writeFile(file, "not a database".repeat(1000));
		for (const suffix of ["-wal", "-shm"])
			await rm(file + suffix, { force: true });
		worker = make();
		const added = await ask(worker, add("s3", "p1"));
		expect(added.sessions).toEqual([{ session: "s3", project: "p1", last: 2 }]);
		const after = await ask(worker, progress);
		expect(after.sessions?.map((s) => s.session)).toEqual(["s3"]);
	});

	it("starts again with another store in its place, and finds everything again", async () => {
		for (const [before, after] of [
			[sqliteVecStore(), engine],
			[engine, sqliteVecStore()],
		] as const) {
			await rm(dir, { recursive: true, force: true });
			let found: string[] = [];
			for (const kind of [before, after]) {
				const worker = make(kind);
				await ask(worker, { op: "wake" });
				// what the store before held is gone with its folder
				expect((await ask(worker, progress)).sessions).toEqual([]);
				await ask(worker, add("s1", "p1"));
				while (
					(await ask(worker, { op: "embed", to: "live", max: 4 })).embedded
				);
				const reply = await ask(worker, search);
				found = (reply.hits ?? []).map((hit) => `${hit.session}/${hit.number}`);
				expect(found, kind.name).toEqual(["s1/1", "s1/2"]);
				expect(reply.meaning).toBe("on");
				expect(reply.counts).toEqual({
					pieces: 2,
					meaning: 2,
					unembedded: 0,
				});
				await worker.close();
			}
		}
	});
});
