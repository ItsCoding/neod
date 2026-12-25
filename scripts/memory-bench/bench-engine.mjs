// Measures one search database over all pieces: node bench-engine.mjs <name>, a name of ENGINES below.
// Reads pieces.jsonl, vectors.f32 and the query vectors; keeps its index in engines/<name>/ of the data folder and stores
// results/engine-<name>.json. The exact neighbours all engines are compared with are computed once (results/exact.json).
// At the end it indexes the first pieces once more as many small projects, in a folder it removes again.
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import { open as openLancedb } from "./engines/lancedb.mjs";
import { open as openQdrant } from "./engines/qdrant.mjs";
import {
	HYBRID,
	LANCEDB,
	PER_PROJECT,
	QDRANT,
	SQLITE_PER_PROJECT,
	SQLITE_VEC,
	VEC1,
	WORDS,
	ZVEC,
} from "./engines/settings.mjs";
import { open as openSqlitePerProject } from "./engines/sqlite-per-project.mjs";
import { open as openSqliteVec } from "./engines/sqlite-vec.mjs";
import { open as openVec1PerProject } from "./engines/vec1-per-project.mjs";
import { open as openZvecPerProject } from "./engines/zvec-per-project.mjs";
import {
	DELETED,
	exactPass,
	gatherInputs,
	MARKER,
	markerRow,
	openVectors,
	PROJECTS,
	readPieces,
	SLICES,
} from "./lib/bench-data.mjs";
import {
	dropCache,
	findInFiles,
	listFiles,
	memoryOf,
	percentiles,
	sizeOf,
	watchMemory,
} from "./lib/measure.mjs";
import { runStage } from "./lib/stage.mjs";

const ENGINES = {
	lancedb: { settings: LANCEDB, open: openLancedb },
	qdrant: { settings: QDRANT, open: openQdrant },
	"sqlite-vec": {
		settings: { ...SQLITE_VEC, words: WORDS },
		open: openSqliteVec,
	},
	"sqlite-vec-bit": {
		settings: { ...SQLITE_VEC, words: WORDS },
		open: (dir, dims) => openSqliteVec(dir, dims, { form: "bit" }),
	},
	"sqlite-per-project": {
		settings: { ...PER_PROJECT, ...SQLITE_PER_PROJECT, words: WORDS },
		open: openSqlitePerProject,
	},
	"vec1-per-project": {
		settings: { ...PER_PROJECT, ...VEC1, words: WORDS },
		open: openVec1PerProject,
	},
	"zvec-per-project": {
		settings: ZVEC,
		open: openZvecPerProject,
	},
};
const KINDS = ["words", "meaning", "both"];
const FILTERS = {
	all: undefined,
	...Object.fromEntries(
		Object.entries(PROJECTS).map(([name, project]) => [name, { project }]),
	),
};
const LOAD_BATCH = 5000;
const ADD_BATCH = 100;
// While searching, pieces arrive at 1,000 a second (an engine that is slower takes them as fast as it can): without a pace
// the quick ones are done after two seconds, with too few searches beside them to say anything.
const ADD_BATCH_MS = 100;

const name = process.argv[2];
const chosen = ENGINES[name];
if (!chosen) {
	console.error(`usage: bench-engine.mjs ${Object.keys(ENGINES).join("|")}`);
	process.exit(2);
}
const data = process.env.MEMORY_BENCH_DIR;
if (!data)
	throw new Error("MEMORY_BENCH_DIR is not set; start this through run.sh");
const setting = (variable, standard) =>
	Number(process.env[`MEMORY_BENCH_${variable}`] ?? standard);
const SEARCHES = setting("SEARCHES", 200);
const WARMUP = setting("WARMUP", 20);
const IDLE_SECONDS = setting("IDLE_SECONDS", 60);
const ADDED = setting("ADDED", 10_000);
// The many small projects of one more run: how many, and how many pieces each.
const MANY = setting("MANY", 300);
const MANY_PIECES = setting("MANY_PIECES", 100);
// Restarts, for the first search after each; searches without a filter, for their memory and for the many projects.
const RESTARTS = 5;
const SOME_SEARCHES = 50;
// An engine that takes a second to open every closed project would search for hours: a row of searches among the many
// projects ends after this long, but not before the third.
const MANY_SECONDS = setting("MANY_SECONDS", 30);
// The million is measured at night, and one slow step must not take it all: the minutes each step may take
// (MEMORY_BENCH_<STEP>_MINUTES). Without the load or the index there is nothing to measure; any other step that is not
// done in time is noted in `unfinished`, and the next one follows.
const MINUTES = {
	load: 90,
	index: 90,
	cold: 15,
	searches: 90,
	ways: 45,
	first: 15,
	all: 20,
	adding: 20,
	rebuild: 30,
	delete: 15,
	many: 45,
};
const minutesOf = (step) =>
	setting(`${step.toUpperCase()}_MINUTES`, MINUTES[step]);
// One row of searches (one kind with one filter) ends after this long, but not before the third, and says how many it did.
const ROW_MINUTES = setting("ROW_MINUTES", 10);
const queriesFile =
	process.env.MEMORY_BENCH_QUERIES ??
	new URL("./queries.json", import.meta.url);

const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const hashOf = (value) =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");
const round = (number, digits = 1) =>
	Math.round(number * 10 ** digits) / 10 ** digits;
const secondsSince = (started) => (performance.now() - started) / 1000;
const log = (message) => console.log(`${name}: ${message}`);

const inputFiles = () => {
	const prepared = json(join(data, "results", "prepare.json"));
	const embedded = json(join(data, "results", "vectors.json"));
	if (prepared.failed || embedded.failed)
		throw new Error("the prepare or vectors stage failed");
	const vectorsFile = join(data, embedded.file);
	const { size, mtimeMs } = statSync(vectorsFile);
	return {
		prepared,
		embedded,
		vectorsFile,
		size,
		piecesFile: join(data, "pieces.jsonl"),
		queries: json(queriesFile),
		queryVectorsFile: join(data, embedded.queries),
		// Everything the exact neighbours depend on.
		input: hashOf([
			prepared.sha256,
			embedded,
			size,
			mtimeMs,
			json(queriesFile),
			SEARCHES,
			readFileSync(new URL("./lib/bench-data.mjs", import.meta.url), "utf8"),
		]),
	};
};

/** The same for a stored result that may be used again: the input, the settings and the code. */
const fingerprintOf = (input) =>
	hashOf([
		input,
		[WARMUP, IDLE_SECONDS, ADDED, MANY, MANY_PIECES, MANY_SECONDS],
		[ROW_MINUTES, Object.keys(MINUTES).map(minutesOf)],
		[
			"bench-engine.mjs",
			"engines/settings.mjs",
			`engines/${name.replace(/-bit$/, "")}.mjs`,
			"lib/filter.mjs",
			"lib/fts.mjs",
			"lib/lru.mjs",
			"lib/measure.mjs",
			"lib/per-project.mjs",
			"lib/rank.mjs",
			"lib/score.mjs",
			"lib/words.mjs",
		].map((file) => readFileSync(new URL(file, import.meta.url), "utf8")),
	]);

const exactOf = (files, inputs, vectors) => {
	const path = join(data, "results", "exact.json");
	try {
		const stored = json(path);
		if (stored.input === files.input) return stored.neighbours;
	} catch {
		// Not there yet, or cut off: computed again.
	}
	log("comparing every search with every vector");
	const neighbours = exactPass({
		searches: inputs.searches,
		vectors,
		rows: files.prepared.pieces,
		projectOfRow: inputs.projectOfRow,
	});
	writeFileSync(
		`${path}.tmp`,
		JSON.stringify({ input: files.input, neighbours }),
	);
	renameSync(`${path}.tmp`, path);
	return neighbours;
};

/** Whether the kernel killed a process of this container for its memory. */
const ranOutOfMemory = () => {
	try {
		return /^oom_kill [1-9]/m.test(
			readFileSync("/sys/fs/cgroup/memory.events", "utf8"),
		);
	} catch {
		return false;
	}
};

const timed = async (search) => {
	const started = performance.now();
	const hits = await search();
	return [performance.now() - started, hits];
};

const timesOf = (times) =>
	Object.fromEntries(
		Object.entries(percentiles(times)).map(([key, ms]) => [
			key,
			ms === null ? null : round(ms, 2),
		]),
	);

const average = (numbers) =>
	numbers.length
		? round(numbers.reduce((a, b) => a + b, 0) / numbers.length, 4)
		: null;

/**
 * Runs `work(over)`, but no longer than the step's minutes. Then the engine's processes are ended, `over()` tells a loop
 * that still runs to stop, and the message that says so is returned.
 */
const limited = async (state, step, work) => {
	const minutes = minutesOf(step);
	let over = minutes <= 0;
	if (!over) {
		const running = work(() => over);
		// Looked at through the race; once it has lost, its failure says nothing new.
		running.catch(() => {});
		let timer;
		const overdue = new Promise((resolve) => {
			timer = setTimeout(() => {
				over = true;
				resolve();
			}, minutes * 60_000);
		});
		await Promise.race([running, overdue]).finally(() => clearTimeout(timer));
		if (!over) return undefined;
	}
	for (const pid of state.engine.pids())
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Gone already.
		}
	await state.engine.close().catch(() => {});
	return `not finished after ${minutes} minutes`;
};

/** Searches one after the other with `ask`: their times, and the ids each found. */
const rowOf = async (searches, ask, over) => {
	const times = [];
	const found = [];
	const until = performance.now() + ROW_MINUTES * 60_000;
	for (const search of searches) {
		if (over() || (times.length >= 3 && performance.now() > until)) break;
		const [ms, hits] = await timed(() => ask(search));
		times.push(ms);
		found.push(hits.map((hit) => hit.id));
	}
	return { times: { ...timesOf(times), searches: times.length }, found };
};

const warmUp = async (searches, ask, over) => {
	const until = performance.now() + (ROW_MINUTES * 60_000) / 10;
	for (let i = 0; i < WARMUP && !over() && performance.now() < until; i++)
		await ask(searches[i % searches.length]);
};

/** The share of each list of `wanted` that the list of `found` at the same place has, on average. */
const sharedWith = (found, wanted) =>
	average(
		wanted.flatMap((ids, i) =>
			ids.length && found[i]
				? [ids.filter((id) => found[i].includes(id)).length / ids.length]
				: [],
		),
	);

const sized = (paths) => ({ ...sizeOf(paths), files: listFiles(paths).length });

/** Loads the first pieces as many small projects, and measures what their number costs. */
async function manyProjects({
	into,
	state,
	files,
	vectors,
	searches,
	dims,
	over,
}) {
	const count = Math.min(MANY * MANY_PIECES, files.prepared.pieces);
	const dir = join(data, "engines", `${name}-many`);
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	const openEngine = async () => {
		state.engine = await chosen.open(dir, dims);
		return state.engine;
	};
	let engine = await openEngine();
	// Filled as it goes, so that what was measured stays when it takes too long.
	into.manyProjects = {
		projects: Math.ceil(count / MANY_PIECES),
		pieces: count,
	};
	const many = into.manyProjects;

	const chunk = vectors.read(0, count);
	let started = performance.now();
	let batch = [];
	for await (const piece of readPieces(files.piecesFile)) {
		if (piece.id >= count || over()) break;
		const { id, kind, time, text } = piece;
		batch.push({
			id,
			project: `many-${Math.floor(id / MANY_PIECES)}`,
			kind,
			time,
			text,
			vector: chunk.subarray(id * dims, (id + 1) * dims),
		});
		if (batch.length === LOAD_BATCH) {
			await engine.insert(batch);
			batch = [];
		}
	}
	if (batch.length) await engine.insert(batch);
	many.loadSeconds = round(secondsSince(started), 2);
	started = performance.now();
	await engine.buildIndex();
	await engine.settle?.();
	many.indexSeconds = round(secondsSince(started), 2);

	await engine.close();
	// At rest: open databases have their logs beside them.
	many.disk = sized(engine.diskPaths());
	dropCache(engine.diskPaths());
	started = performance.now();
	engine = await openEngine();
	const openMs = performance.now() - started;
	const some = searches.slice(0, SOME_SEARCHES);
	const both = (search, filter) =>
		engine.searchHybrid(search.text, search.vector, 10, filter);
	const [searchMs] = await timed(() => both(some[0]));
	many.firstSearch = {
		openMs: round(openMs, 2),
		searchMs: round(searchMs, 2),
	};

	const run = {
		words: (search, filter) => engine.searchText(search.text, 10, filter),
		meaning: (search, filter) => engine.searchVector(search.vector, 10, filter),
		both,
	};
	const watch = watchMemory(() => engine.pids());
	many.search = {};
	many.oneProject = {};
	for (const kind of KINDS)
		for (const [key, filter] of [
			["search", undefined],
			["oneProject", { project: "many-1" }],
		]) {
			const times = [];
			const until = performance.now() + MANY_SECONDS * 1000;
			for (const search of some) {
				if (over() || (times.length >= 3 && performance.now() > until)) break;
				times.push((await timed(() => run[kind](search, filter)))[0]);
			}
			many[key][kind] = { searches: times.length, ...timesOf(times) };
		}
	many.memory = { search: watch.stop() };
	await sleep(IDLE_SECONDS * 1000);
	many.memory.idle = memoryOf(engine.pids());

	started = performance.now();
	await engine.deleteProject("many-1");
	await engine.compact();
	many.deleteMs = round(performance.now() - started, 2);
	await engine.close();
}

async function measure(result, state) {
	// What is measured so far stays readable when a later step dies.
	const save = () =>
		writeFileSync(
			join(data, "results", `engine-${name}.partial.json`),
			JSON.stringify({ ...result, next: state.phase }, null, "\t"),
		);
	const phase = (next) => {
		state.phase = next;
		save();
		log(next);
	};

	phase("inputs");
	const files = inputFiles();
	result.fingerprint = fingerprintOf(files.input);
	const { pieces: rows, byProject } = files.prepared;
	const { dims, model } = files.embedded;
	if (files.size !== rows * dims * 4)
		throw new Error(
			`vectors.f32 has ${files.size} bytes, expected ${rows * dims * 4}`,
		);
	Object.assign(result, {
		model,
		dims,
		rows,
		copiedVectors: files.embedded.copies,
		settings: { ...chosen.settings, hybrid: HYBRID },
	});
	const vectors = openVectors(files.vectorsFile, dims);
	const queryVectors = openVectors(files.queryVectorsFile, dims);
	const inputs = await gatherInputs({
		piecesFile: files.piecesFile,
		vectors,
		rows,
		queries: files.queries,
		queryVectors: (i) => queryVectors.read(i, 1),
		searches: SEARCHES,
		added: ADDED,
		deletedPieces: byProject[DELETED]?.pieces ?? 0,
	});
	queryVectors.close();
	result.searches = inputs.searches.length;
	result.askedQueries = inputs.asked;
	const exact = exactOf(files, inputs, vectors);

	const dir = join(data, "engines", name);
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	const openEngine = async () => {
		state.engine = await chosen.open(dir, dims);
		return state.engine;
	};
	let engine = await openEngine();
	const pids = () => engine.pids();
	result.memory = {};
	result.unfinished = {};
	/** A step the run can do without: noted when it takes too long, and the engine is opened again for the next. */
	const step = async (key, work) => {
		const message = await limited(state, key, work);
		if (message) {
			result.unfinished[key] = message;
			log(`${key}: ${message}`);
			engine = await openEngine();
		}
		save();
		return message;
	};
	/** A step without which there is nothing to measure. */
	const needed = async (key, work) => {
		const message = await limited(state, key, work);
		if (message) throw new Error(`${key}: ${message}`);
	};

	phase("load");
	const marker = markerRow(rows, dims, 0);
	let watch = watchMemory(pids);
	let batch = [];
	let inserting = 0;
	const flush = async () => {
		const started = performance.now();
		await engine.insert(batch);
		inserting += secondsSince(started);
		batch = [];
	};
	const loadStarted = performance.now();
	let chunk;
	let marked = false;
	await needed("load", async (over) => {
		for await (const piece of readPieces(files.piecesFile)) {
			if (over()) return;
			const at = piece.id % LOAD_BATCH;
			if (at === 0)
				chunk = vectors.read(piece.id, Math.min(LOAD_BATCH, rows - piece.id));
			const { id, project, kind, time, text } = piece;
			batch.push({
				id,
				project,
				kind,
				time,
				text,
				vector: chunk.subarray(at * dims, (at + 1) * dims),
			});
			if (project !== DELETED) {
				// Only texts that no other project holds prove anything.
				for (const slice of inputs.slices)
					if (text.includes(slice)) inputs.slices.delete(slice);
			} else if (!marked) {
				batch.push({ ...marker, time });
				marked = true;
			}
			if (batch.length >= LOAD_BATCH) await flush();
			if (id % 100_000 === 99_999) log(`${id + 1} pieces loaded`);
		}
		if (!marked) batch.push(marker);
		await flush();
	});
	result.load = {
		// Time inside the engine; `wallSeconds` also has the reading of the files.
		seconds: round(inserting, 2),
		wallSeconds: round(secondsSince(loadStarted), 2),
		piecesPerSecond: Math.round(rows / inserting),
	};
	result.memory.load = watch.stop();

	phase("index");
	watch = watchMemory(pids);
	let started = performance.now();
	await needed("index", async () => {
		await engine.buildIndex();
		result.index = { seconds: round(secondsSince(started), 2) };
		result.memory.index = watch.stop();
		result.disk = sized(engine.diskPaths());
		result.info = await engine.info();
	});

	const run = {
		words: (search, filter) => engine.searchText(search.text, 10, filter),
		meaning: (search, filter) => engine.searchVector(search.vector, 10, filter),
		both: (search, filter) =>
			engine.searchHybrid(search.text, search.vector, 10, filter),
	};

	phase("cold searches");
	result.search = { words: {}, meaning: {}, both: {} };
	const starts = [];
	await step("cold", async (over) => {
		let next = 0;
		for (const kind of KINDS)
			for (const [filterName, filter] of Object.entries(FILTERS)) {
				if (over()) return;
				await engine.close();
				dropCache(engine.diskPaths());
				started = performance.now();
				engine = await openEngine();
				starts.push(secondsSince(started));
				const search = inputs.searches[next++ % inputs.searches.length];
				const [ms] = await timed(() => run[kind](search, filter));
				result.search[kind][filterName] = { cold: round(ms, 2) };
			}
	});
	const { p50 } = percentiles(starts);
	result.startSeconds = p50 === null ? null : round(p50, 3);

	phase("searches");
	watch = watchMemory(pids);
	// The hits of every warm search, to compare.
	const hits = { words: {}, meaning: {}, both: {} };
	await step("searches", async (over) => {
		for (const kind of KINDS)
			for (const [filterName, filter] of Object.entries(FILTERS)) {
				if (over()) return;
				const ask = (search) => run[kind](search, filter);
				await warmUp(inputs.searches, ask, over);
				const row = await rowOf(inputs.searches, ask, over);
				if (over()) return;
				hits[kind][filterName] = row.found;
				result.search[kind][filterName] = {
					...result.search[kind][filterName],
					...row.times,
				};
				save();
				log(`${kind} ${filterName}: p50 ${row.times.p50} ms`);
			}
	});
	result.memory.search = watch.stop();
	result.top = { words: hits.words.all ?? [] };

	// The other ways to search words that the engine has, each against its default.
	if (result.info.wordWays?.length) {
		phase("other ways to search words");
		result.wordWays = {};
		await step("ways", async (over) => {
			for (const way of result.info.wordWays) {
				const measured = {};
				const found = [];
				for (const [filterName, filter] of Object.entries(FILTERS)) {
					if (over()) return;
					const ask = (search) =>
						engine.searchText(search.text, 10, filter, { way });
					await warmUp(inputs.searches, ask, over);
					const row = await rowOf(inputs.searches, ask, over);
					if (over()) return;
					measured[filterName] = row.times;
					found.push(
						...row.found.map((list, i) => [list, hits.words[filterName]?.[i]]),
					);
					if (filterName === "all") measured.top = row.found;
				}
				// How much of what this way finds the default finds too, over every filter.
				measured.sameAsDefault = sharedWith(
					found.map(([, standard]) => standard),
					found.map(([list]) => list),
				);
				result.wordWays[way] = measured;
				save();
			}
		});
	}

	phase("idle");
	await sleep(IDLE_SECONDS * 1000);
	result.memory.idle = memoryOf(pids());

	// Found in the first 10 against exact search.
	result.found10 = {};
	for (const [filterName, filter] of Object.entries(FILTERS)) {
		const truth = exact[filter?.project ?? "all"];
		const shares = (hits.meaning[filterName] ?? []).flatMap((found, i) =>
			truth[i].length
				? [truth[i].filter((id) => found.includes(id)).length / truth[i].length]
				: [],
		);
		result.found10[filterName] = {
			searches: average(shares),
			queries: average(shares.slice(0, inputs.asked)),
		};
	}

	// The asked questions, by the documents that answer them.
	const lists = {
		words: hits.words.all ?? [],
		meaning: hits.meaning.all ?? [],
		both: hits.both.all ?? [],
		exact: exact.all,
		...Object.fromEntries(
			Object.entries(result.wordWays ?? {}).map(([way, { top }]) => [
				`way ${way}`,
				top,
			]),
		),
	};
	const wanted = new Set(
		Object.values(lists).flatMap((list) => list.slice(0, inputs.asked).flat()),
	);
	const paths = new Map();
	for await (const piece of readPieces(files.piecesFile))
		if (wanted.has(piece.id)) paths.set(piece.id, piece.path);
	const answeredBy = (list) => ({
		found: inputs.searches
			.slice(0, inputs.asked)
			.filter((search, i) =>
				list[i]?.some((id) => search.expect.includes(paths.get(id))),
			).length,
		of: inputs.asked,
	});
	result.answered = Object.fromEntries(
		["words", "meaning", "both", "exact"].map((kind) => [
			kind,
			answeredBy(lists[kind]),
		]),
	);
	for (const [way, measured] of Object.entries(result.wordWays ?? {}))
		measured.answered = answeredBy(lists[`way ${way}`]);

	phase("first search after start");
	result.firstSearch = {};
	await step("first", async (over) => {
		for (const kind of KINDS) {
			const opens = [];
			const firsts = [];
			for (let i = 0; i < RESTARTS && !over(); i++) {
				await engine.close();
				dropCache(engine.diskPaths());
				started = performance.now();
				engine = await openEngine();
				opens.push(performance.now() - started);
				const search = inputs.searches[i % inputs.searches.length];
				firsts.push((await timed(() => run[kind](search)))[0]);
			}
			if (over()) return;
			result.firstSearch[kind] = {
				openMs: round(percentiles(opens).p50, 2),
				searchMs: round(percentiles(firsts).p50, 2),
			};
		}
	});

	// A process that only ever searched all projects: what that alone takes.
	phase("searches over all projects");
	await engine.close();
	engine = await openEngine();
	watch = watchMemory(pids);
	await step("all", async (over) => {
		for (const kind of KINDS)
			await rowOf(
				inputs.searches.slice(0, SOME_SEARCHES),
				(search) => run[kind](search),
				over,
			);
	});
	result.memory.allProjects = watch.stop();

	phase("searches while adding");
	const adds = await step("adding", async (over) => {
		const times = { words: [], meaning: [], both: [] };
		let added = false;
		started = performance.now();
		let addSeconds = 0;
		let insertSeconds = 0;
		const adding = (async () => {
			try {
				for (let at = 0; at < inputs.added.length; at += ADD_BATCH) {
					const due = started + (at / ADD_BATCH) * ADD_BATCH_MS;
					await sleep(Math.max(0, due - performance.now()));
					if (over()) return;
					const inserted = performance.now();
					await engine.insert(inputs.added.slice(at, at + ADD_BATCH));
					insertSeconds += secondsSince(inserted);
				}
				addSeconds = secondsSince(started);
			} finally {
				added = true;
			}
		})();
		// Looked at below; without this, a failure before that would end the program.
		adding.catch(() => {});
		for (let i = 0; !added && !over(); i++) {
			const kind = KINDS[i % KINDS.length];
			const search = inputs.searches[i % inputs.searches.length];
			const [ms] = await timed(() => run[kind](search));
			times[kind].push(ms);
			await setImmediate();
		}
		if (over()) return;
		await adding;
		result.whileAdding = {
			added: inputs.added.length,
			seconds: round(addSeconds, 2),
			// Of that, the time inside the engine.
			insertSeconds: round(insertSeconds, 2),
			...Object.fromEntries(
				KINDS.map((kind) => [
					kind,
					{ searches: times[kind].length, ...timesOf(times[kind]) },
				]),
			),
		};
	});
	if (adds) result.whileAdding = { notFinished: adds };

	phase("rebuild");
	await step("rebuild", async () => {
		// Only Qdrant works on after a write was answered; that is not part of the rebuild.
		await engine.settle?.();
		started = performance.now();
		await engine.rebuild();
		result.rebuildSeconds = round(secondsSince(started), 2);
	});

	phase("delete");
	const slices = [...inputs.slices].slice(0, SLICES);
	const lower = MARKER.toLowerCase();
	const markerNeedles = [MARKER, lower, lower.slice(9)];
	// A word index keeps a text's words in lower case.
	const needles = [...markerNeedles, ...slices].map((text) =>
		Buffer.from(text),
	);
	const vectorNeedle = Buffer.from(marker.vector.buffer);
	const look = () => {
		const found = findInFiles(engine.diskPaths(), [...needles, vectorNeedle]);
		return {
			marker: found.slice(0, 3).some((list) => list.length),
			texts: found.slice(3, -1).filter((list) => list.length).length,
			vector: found.at(-1).length > 0,
		};
	};
	const deleting = await step("delete", async () => {
		await engine.settle?.();
		const seenBefore = look();
		const filesBefore = new Set(listFiles(engine.diskPaths()));
		watch = watchMemory(pids);
		started = performance.now();
		await engine.deleteProject(DELETED);
		await engine.compact();
		const deleteSeconds = secondsSince(started);
		const memoryPeak = watch.stop();
		const left = look();
		result.delete = {
			project: DELETED,
			pieces: inputs.deleted,
			// Removing files takes less than a hundredth.
			seconds: round(deleteSeconds, 4),
			memory: memoryPeak,
			markerGone: !left.marker,
			textsChecked: slices.length,
			textsLeft: left.texts,
			vectorGone: !left.vector,
			// Files from before that are still there: 0 where everything was written anew.
			filesKept: listFiles(engine.diskPaths()).filter((file) =>
				filesBefore.has(file),
			).length,
			// A search of the bytes proves nothing where it did not see them before (compressed or encoded storage).
			seenBefore,
			proof: await engine.proof(),
			markerFound: (await engine.searchText(MARKER, 10)).length,
		};
	});
	if (deleting) result.delete = { notFinished: deleting };

	phase("many projects");
	// Its memory and, for a server, its port are free for the next.
	await engine.close();
	try {
		const late = await limited(state, "many", (over) =>
			manyProjects({
				into: result,
				state,
				files,
				vectors,
				searches: inputs.searches,
				dims,
				over,
			}),
		);
		if (late) {
			result.unfinished.many = late;
			result.manyProjects = { ...result.manyProjects, notFinished: late };
		}
	} catch (error) {
		result.manyProjects = {
			...result.manyProjects,
			failed: ranOutOfMemory()
				? "ran out of memory"
				: String(error?.message ?? error),
		};
	}
	rmSync(join(data, "engines", `${name}-many`), {
		recursive: true,
		force: true,
	});
	phase("done");
	vectors.close();
	return result;
}

// A result is only used again for the same input, settings and code. Otherwise it is set aside (hours of measuring are not
// thrown away) and the measurement runs; when the input is missing, it says so.
const stored = join(data, "results", `engine-${name}.json`);
const isCurrent = () => {
	try {
		return json(stored).fingerprint === fingerprintOf(inputFiles().input);
	} catch {
		return false;
	}
};
if (existsSync(stored) && !isCurrent())
	renameSync(stored, join(data, "results", `engine-${name}.previous.json`));

const result = await runStage(`engine-${name}`, data, async () => {
	const measured = { engine: name };
	const state = {};
	try {
		return await measure(measured, state);
	} catch (error) {
		return {
			...measured,
			failed: ranOutOfMemory()
				? "ran out of memory"
				: String(error?.message ?? error),
			phase: state.phase,
		};
	} finally {
		await state.engine?.close().catch(() => {});
	}
});
console.log(JSON.stringify(result));
process.exit(result.failed ? 1 : 0);
