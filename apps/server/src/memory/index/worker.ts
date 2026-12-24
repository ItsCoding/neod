import { randomInt } from "node:crypto";
import { existsSync } from "node:fs";
import {
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { MemoryViewRow } from "@neo/shared";
import { cutRow } from "./cut.js";
import type { Embedder } from "./embed.js";
import { joinHits } from "./join.js";
import { MODEL } from "./model.js";
import { openProgress, type Progress } from "./progress.js";
import type { Generation, WorkerReply, WorkerRequest } from "./protocol.js";
import type { IndexStore, Piece, StoreKind } from "./store.js";
import { wordsForSearch } from "./words.js";

// What the index process does with a request. The mock host and the tests run the same code in neod's own process.
//
// The index folder holds `current` (a number), the folder of that number (the index in use) and, during a rebuild, the next
// one. Each holds the store's files, `progress.db` and `meta.json`.

/** Changes when rows are cut differently: the index then starts again. */
const CUTTER = 1;
const IDLE_MS = 10 * 60_000;
/** So long a request waits to learn that there are no model files; loading them takes longer. */
const LOAD_WAIT_MS = 50;
const RELOAD_MS = 60_000;
const EMBED_MOST = 4;
/** A piece that failed or ended the process so often stays without a vector. */
const GIVE_UP = 3;
const HITS = 200;

interface Open {
	store: IndexStore;
	progress: Progress;
}

type Model = Extract<WorkerReply, { ok: true }>["model"];
type Extra = Partial<
	Pick<
		Extract<WorkerReply, { ok: true }>,
		"embedded" | "hits" | "meaning" | "sessions"
	>
>;

/** A code or a class name, never a message: a message may quote stored text. */
const codeOf = (error: unknown) => {
	const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
	const said = typeof code === "string" ? code : name;
	return typeof said === "string" && /^\w{1,40}$/.test(said) ? said : "unknown";
};

const kindOf = (code: string) => {
	if (code === "ENOSPC" || code === "STORE_NO_SPACE") return "no-space";
	if (code === "STORE_DAMAGED") return "damaged";
	return "failed";
};

export function createWorker(deps: {
	dir: string;
	store: StoreKind;
	/** Null: no verified model files yet; asked again later. */
	embedder: () => Promise<Embedder | null>;
	clock: () => number;
	idleMs?: number;
	onIdle?: () => void;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}): {
	handle(request: WorkerRequest): Promise<WorkerReply>;
	close(): Promise<void>;
} {
	/** New when this process may have lost something: neod then compares what the index has with what it holds. */
	const newInstance = () => randomInt(1, 2 ** 47);
	let instance = newInstance();
	const meta = {
		revision: MODEL.revision,
		cutter: CUTTER,
		store: deps.store.name,
		storeVersion: deps.store.version,
		dims: MODEL.dims,
	};
	let closed = false;

	// ------------------------------------------------------------------------------------------------------------- the model

	let embedder: Embedder | null = null;
	let found: Model = "missing";
	let failedAt = 0;
	let loading: Promise<void> | undefined;

	/** Starts loading the model if it is not there, and waits only long enough to hear that there are no files. */
	async function wantModel() {
		if (embedder || closed) return;
		if (!loading) {
			if (found === "failed" && deps.clock() - failedAt < RELOAD_MS) return;
			loading = Promise.resolve()
				.then(deps.embedder)
				.then(
					async (loaded) => {
						if (closed) return loaded?.close();
						embedder = loaded;
						found = loaded ? "ready" : "missing";
					},
					(error) => {
						found = "failed";
						failedAt = deps.clock();
						deps.log?.("memory index: the model did not load", {
							code: codeOf(error),
						});
					},
				)
				.finally(() => {
					loading = undefined;
				});
		}
		let timer: NodeJS.Timeout | undefined;
		await Promise.race([
			loading,
			new Promise((resolve) => {
				timer = setTimeout(resolve, LOAD_WAIT_MS);
			}),
		]);
		clearTimeout(timer);
	}

	const model = (): Model => (embedder ? "ready" : loading ? "loading" : found);

	// ------------------------------------------------------------------------------------------------------------ the folder

	let current = 0;
	let starting: Promise<void> | undefined;
	const opened = new Map<number, Promise<Open>>();
	const folder = (n: number) => join(deps.dir, String(n));

	async function point(n: number) {
		const next = join(deps.dir, "current.tmp");
		await writeFile(next, `${n}\n`, { mode: 0o600 });
		await rename(next, join(deps.dir, "current"));
		current = n;
	}

	/** Deletes what is neither in use nor being rebuilt: an old index holds text too. */
	async function sweep() {
		for (const entry of await readdir(deps.dir))
			if (
				/^\d+$/.test(entry) &&
				entry !== String(current) &&
				entry !== String(current + 1)
			)
				await rm(join(deps.dir, entry), { recursive: true, force: true });
	}

	function start(): Promise<void> {
		starting ??= (async () => {
			await mkdir(deps.dir, { recursive: true, mode: 0o700 });
			// only a file that is not there says nothing is in use: any other failure deletes nothing
			const said = await readFile(join(deps.dir, "current"), "utf8").catch(
				(error: NodeJS.ErrnoException) => {
					if (error.code === "ENOENT") return "";
					throw error;
				},
			);
			const n = /^[1-9]\d{0,8}\n?$/.test(said) ? Number(said) : 0;
			if (n) current = n;
			else {
				// which one is in use is not known, so none is
				current = -1;
				await sweep();
				await point(1);
			}
			await sweep();
		})().catch((error) => {
			starting = undefined;
			throw error;
		});
		return starting;
	}

	async function openAt(dir: string): Promise<Open> {
		const store = await deps.store.open(dir, MODEL.dims);
		try {
			return { store, progress: openProgress(dir) };
		} catch (error) {
			await store.close();
			throw error;
		}
	}

	/** Opens the generation; one made by something else, or that is damaged, starts empty. */
	async function load(n: number): Promise<Open> {
		const dir = folder(n);
		try {
			const made = JSON.parse(await readFile(join(dir, "meta.json"), "utf8"));
			if (JSON.stringify(made) === JSON.stringify(meta))
				return await openAt(dir);
			deps.log?.("memory index: made differently, starting empty");
		} catch (error) {
			// no room is no damage: what is there stays, and a removal that cannot be done empties the folder
			if (kindOf(codeOf(error)) === "no-space") throw error;
			if (codeOf(error) !== "ENOENT")
				deps.log?.("memory index: does not open, starting empty", {
					code: codeOf(error),
				});
		}
		await rm(dir, { recursive: true, force: true });
		await mkdir(dir, { recursive: true, mode: 0o700 });
		await writeFile(join(dir, "meta.json"), JSON.stringify(meta), {
			mode: 0o600,
		});
		return openAt(dir);
	}

	function openGeneration(n: number): Promise<Open> {
		let found = opened.get(n);
		if (!found) {
			found = load(n).catch((error) => {
				opened.delete(n);
				throw error;
			});
			opened.set(n, found);
		}
		return found;
	}

	/** Null for `next` when no rebuild is under way. */
	async function generation(to: Generation): Promise<Open | null> {
		await start();
		if (to === "live") return openGeneration(current);
		if (!opened.has(current + 1) && !existsSync(folder(current + 1)))
			return null;
		return openGeneration(current + 1);
	}

	async function live(): Promise<Open> {
		await start();
		return openGeneration(current);
	}

	async function must(to: Generation): Promise<Open> {
		const found = await generation(to);
		if (!found) throw new Error("no rebuild is under way");
		return found;
	}

	async function shut(n: number) {
		const found = opened.get(n);
		if (!found) return;
		opened.delete(n);
		const { store, progress } = await found;
		try {
			await store.close();
		} finally {
			progress.close();
		}
	}

	// ----------------------------------------------------------------------------------------------------------------- order

	// What changes the index goes one at a time: a removal never runs beside an addition. Reading runs beside it, except
	// while the indexes change places.
	let writes: Promise<unknown> = Promise.resolve();
	const write = <T>(job: () => Promise<T>): Promise<T> => {
		const run = writes.then(job);
		writes = run.catch(() => {});
		return run;
	};
	const reading = new Set<Promise<unknown>>();
	let swapping: Promise<unknown> | undefined;
	async function read<T>(job: () => Promise<T>): Promise<T> {
		while (swapping) await swapping.catch(() => {});
		const run = job();
		reading.add(run);
		try {
			return await run;
		} finally {
			reading.delete(run);
		}
	}

	// --------------------------------------------------------------------------------------------------------------- requests

	async function reply(at: Open, extra: Extra = {}): Promise<WorkerReply> {
		const counts = await at.store.counts();
		return {
			ok: true,
			model: model(),
			instance,
			counts: {
				...counts,
				// what is left out is not waiting
				unembedded: Math.max(0, counts.unembedded - at.progress.skippedCount()),
			},
			...extra,
		};
	}

	async function add(
		at: Open,
		{ session: { session, project, device }, rows, upto }: AddRequest,
	) {
		const known = at.progress.last(session);
		// named before anything of it is stored, so that a start comparison finds it after a crash in between
		if (known === 0) at.progress.set(session, project, 0);
		// an index that started again, or was never given the rows before these, would claim to have them
		if ((rows[0]?.number ?? 0) > known + 1)
			return [{ session, project, last: known }];
		const pieces = rows
			// a row that stands for a lost one holds nothing to find
			.filter((row: MemoryViewRow) => !row.uuid.startsWith("lost-"))
			.flatMap((row) =>
				cutRow(row).map(
					(cut): Piece => ({
						...cut,
						session,
						number: row.number,
						project,
						device,
						kind: row.kind,
						at: row.at,
					}),
				),
			);
		await at.store.add(pieces);
		at.progress.set(session, project, upto);
		return [{ session, project, last: upto }];
	}

	async function works(model: Embedder) {
		try {
			await model.embed(["test"]);
			return true;
		} catch {
			return false;
		}
	}

	async function embed(at: Open, max: number): Promise<number> {
		if (!embedder) return 0;
		const most = Math.max(0, Math.min(max, EMBED_MOST));
		// those left out are still listed by the store
		const waiting = await at.store.unembedded(
			most + at.progress.skippedCount(),
		);
		let embedded = 0;
		for (const { text, ...key } of waiting
			.filter((key) => !at.progress.skipped(key))
			.slice(0, most)) {
			if (at.progress.crashes(key) >= GIVE_UP) {
				at.progress.skip(key);
				continue;
			}
			// noted first: a piece that ends the process is found by this
			at.progress.trying(key);
			try {
				let vector: Float32Array;
				try {
					[vector] = (await embedder.embed([text])) as [Float32Array];
				} catch (error) {
					// the piece's fault only while the model works on another text
					if (await works(embedder)) at.progress.crashed(key);
					throw error;
				}
				await at.store.setVectors([{ ...key, vector }]);
				embedded += 1;
			} finally {
				at.progress.trying(null);
			}
		}
		return embedded;
	}

	async function search(at: Open, { q, also, filter }: SearchRequest) {
		const texts = also === undefined ? [q] : [q, also];
		const vectors: Float32Array[] = [];
		if (embedder)
			try {
				for (const text of texts)
					vectors.push(...(await embedder.embed([text])));
			} catch (error) {
				vectors.length = 0;
				deps.log?.("memory index: a question could not be embedded", {
					code: codeOf(error),
				});
			}
		const byMeaning = vectors.length > 0;
		const words = [
			...new Set(texts.flatMap((text) => wordsForSearch(text, byMeaning))),
		];
		const meant = [];
		for (const vector of vectors)
			meant.push(await at.store.searchMeaning(vector, filter, HITS));
		const hits = joinHits(
			meant,
			words.length ? await at.store.searchWords(words, filter, HITS) : [],
			{ most: HITS },
		);
		const meaning = byMeaning
			? ("on" as const)
			: model() === "loading"
				? ("loading" as const)
				: ("off" as const);
		return { hits, meaning };
	}

	async function remove({ projects, sessions }: RemoveRequest) {
		await start();
		await sweep();
		const byProject = new Map<string, string[]>();
		for (const { session, project } of sessions) {
			const list = byProject.get(project);
			if (list) list.push(session);
			else byProject.set(project, [session]);
		}
		for (const to of ["live", "next"] as const) {
			const at = await generation(to);
			if (!at) continue;
			for (const project of projects) {
				await at.store.removeProject(project);
				at.progress.removeProject(project);
			}
			for (const [project, gone] of byProject) {
				await at.store.removeSessions(project, gone);
				at.progress.remove(gone);
			}
		}
	}

	/** The rebuilt index takes the place of the one in use, whose folder is deleted. */
	async function swap() {
		await must("next");
		const old = current;
		const run = (async () => {
			await Promise.allSettled(reading);
			await point(old + 1);
			await shut(old);
			await rm(folder(old), { recursive: true, force: true });
		})();
		swapping = run;
		try {
			await run;
		} finally {
			swapping = undefined;
		}
	}

	async function close() {
		if (closed) return;
		closed = true;
		clearTimeout(idle);
		await writes;
		await Promise.allSettled(reading);
		for (const n of [...opened.keys()]) await shut(n).catch(() => {});
		await embedder?.close();
		embedder = null;
	}

	/** The open indexes with a part that can no longer be read, and the projects of those parts. */
	async function damaged() {
		const found: { at: Open; projects: string[] }[] = [];
		for (const opening of [...opened.values()]) {
			const at = await opening.catch(() => null);
			const projects = at ? await at.store.damaged() : [];
			if (at && projects.length) found.push({ at, projects });
		}
		return found;
	}

	/** Removes the damaged parts and forgets what was taken in of them, so that neod sends it again. */
	async function heal(): Promise<boolean> {
		// outside the order of writes unless there is something to do: a search does not wait behind them
		if (closed || !(await damaged()).length) return false;
		await write(async () => {
			for (const { at, projects } of await damaged())
				for (const project of projects) {
					// forgotten first: a process that ends in between finds the damage again
					at.progress.removeProject(project);
					await at.store.removeProject(project);
					deps.log?.("memory index: a part of the index is damaged, it goes");
				}
		});
		instance = newInstance();
		return true;
	}

	async function answer(request: WorkerRequest): Promise<WorkerReply> {
		switch (request.op) {
			case "wake":
				await wantModel();
				return read(async () => reply(await live()));
			case "search":
				await wantModel();
				return read(async () => {
					const at = await live();
					return reply(at, await search(at, request));
				});
			case "progress":
				return read(async () => {
					const at = await generation(request.to);
					return at
						? reply(at, { sessions: at.progress.all() })
						: reply(await live());
				});
			case "add":
				return write(async () => {
					const at = await must(request.to);
					const sessions = await add(at, request);
					return reply(at, { sessions });
				});
			case "embed":
				await wantModel();
				// outside the order of writes: a removal does not wait for the model to load
				await loading;
				return write(async () => {
					const at = await must(request.to);
					return reply(at, { embedded: await embed(at, request.max) });
				});
			case "remove":
				return write(async () => {
					await remove(request);
					return reply(await live());
				});
			case "rebuild":
				return write(async () => {
					await start();
					await openGeneration(current + 1);
					return reply(await live());
				});
			case "swap":
				return write(async () => {
					await swap();
					return reply(await live());
				});
			case "quit":
				await close();
				return {
					ok: true,
					model: "missing",
					instance,
					counts: { pieces: 0, meaning: 0, unembedded: 0 },
				};
		}
	}

	let busy = 0;
	let idle: NodeJS.Timeout | undefined;
	function rest() {
		clearTimeout(idle);
		if (!deps.onIdle || busy || closed) return;
		idle = setTimeout(deps.onIdle, deps.idleMs ?? IDLE_MS);
		idle.unref();
	}
	rest();

	return {
		async handle(request) {
			if (closed && request.op !== "quit") return { ok: false, code: "failed" };
			busy += 1;
			clearTimeout(idle);
			try {
				try {
					const done = await answer(request);
					// found while reading, which goes on without the part
					return (await heal()) && done.ok ? { ...done, instance } : done;
				} catch (error) {
					// found while writing: without the part the request is tried once more
					if (!(await heal())) throw error;
					return await answer(request);
				}
			} catch (error) {
				const code = codeOf(error);
				deps.log?.("memory index: a request failed", { op: request.op, code });
				return { ok: false, code: kindOf(code) };
			} finally {
				busy -= 1;
				rest();
			}
		},
		close,
	};
}

type AddRequest = Extract<WorkerRequest, { op: "add" }>;
type SearchRequest = Extract<WorkerRequest, { op: "search" }>;
type RemoveRequest = Extract<WorkerRequest, { op: "remove" }>;
