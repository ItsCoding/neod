// Measures one search database over all pieces: node bench-engine.mjs lancedb|qdrant|sqlite-vec|sqlite-vec-bit
// Reads pieces.jsonl, vectors.f32 and the query vectors; keeps its index in engines/<name>/ of the data folder and stores
// results/engine-<name>.json. The exact neighbours all engines are compared with are computed once (results/exact.json).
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
import { HYBRID, LANCEDB, QDRANT, SQLITE_VEC } from "./engines/settings.mjs";
import { open as openSqliteVec } from "./engines/sqlite-vec.mjs";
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
	"sqlite-vec": { settings: SQLITE_VEC, open: openSqliteVec },
	"sqlite-vec-bit": {
		settings: SQLITE_VEC,
		open: (dir, dims) => openSqliteVec(dir, dims, { form: "bit" }),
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
		[WARMUP, IDLE_SECONDS, ADDED],
		[
			"bench-engine.mjs",
			"engines/settings.mjs",
			`engines/${name.replace(/-bit$/, "")}.mjs`,
			"lib/measure.mjs",
			"lib/rank.mjs",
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

async function measure(result, state) {
	const phase = (next) => {
		state.phase = next;
		// What is measured so far stays readable when a later step dies.
		writeFileSync(
			join(data, "results", `engine-${name}.partial.json`),
			JSON.stringify({ ...result, next }, null, "\t"),
		);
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
	for await (const piece of readPieces(files.piecesFile)) {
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
	await engine.buildIndex();
	result.index = { seconds: round(secondsSince(started), 2) };
	result.memory.index = watch.stop();
	result.disk = sizeOf(engine.diskPaths());
	result.info = await engine.info();

	const run = {
		words: (search, filter) => engine.searchText(search.text, 10, filter),
		meaning: (search, filter) => engine.searchVector(search.vector, 10, filter),
		both: (search, filter) =>
			engine.searchHybrid(search.text, search.vector, 10, filter),
	};

	phase("cold searches");
	result.search = { words: {}, meaning: {}, both: {} };
	const starts = [];
	let next = 0;
	for (const kind of KINDS)
		for (const [filterName, filter] of Object.entries(FILTERS)) {
			await engine.close();
			dropCache(engine.diskPaths());
			started = performance.now();
			engine = await openEngine();
			starts.push(secondsSince(started));
			const search = inputs.searches[next++ % inputs.searches.length];
			const [ms] = await timed(() => run[kind](search, filter));
			result.search[kind][filterName] = { cold: round(ms, 2) };
		}
	result.startSeconds = round(percentiles(starts).p50, 3);

	phase("searches");
	watch = watchMemory(pids);
	// The hits of every warm search, to compare.
	const hits = { words: {}, meaning: {}, both: {} };
	for (const kind of KINDS)
		for (const [filterName, filter] of Object.entries(FILTERS)) {
			for (let i = 0; i < WARMUP; i++)
				await run[kind](inputs.searches[i % inputs.searches.length], filter);
			const times = [];
			hits[kind][filterName] = [];
			for (const search of inputs.searches) {
				const [ms, found] = await timed(() => run[kind](search, filter));
				times.push(ms);
				hits[kind][filterName].push(found.map((hit) => hit.id));
			}
			Object.assign(result.search[kind][filterName], timesOf(times));
			log(
				`${kind} ${filterName}: p50 ${result.search[kind][filterName].p50} ms`,
			);
		}
	result.memory.search = watch.stop();

	phase("idle");
	await sleep(IDLE_SECONDS * 1000);
	result.memory.idle = memoryOf(pids());

	// Found in the first 10 against exact search.
	result.found10 = {};
	for (const [filterName, filter] of Object.entries(FILTERS)) {
		const truth = exact[filter?.project ?? "all"];
		const shares = hits.meaning[filterName].flatMap((found, i) =>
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
		words: hits.words.all,
		meaning: hits.meaning.all,
		both: hits.both.all,
		exact: exact.all,
	};
	const wanted = new Set(
		Object.values(lists).flatMap((list) => list.slice(0, inputs.asked).flat()),
	);
	const paths = new Map();
	for await (const piece of readPieces(files.piecesFile))
		if (wanted.has(piece.id)) paths.set(piece.id, piece.path);
	result.answered = Object.fromEntries(
		Object.entries(lists).map(([kind, list]) => [
			kind,
			{
				found: inputs.searches
					.slice(0, inputs.asked)
					.filter((search, i) =>
						list[i].some((id) => search.expect.includes(paths.get(id))),
					).length,
				of: inputs.asked,
			},
		]),
	);

	phase("searches while adding");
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
	for (let i = 0; !added; i++) {
		const kind = KINDS[i % KINDS.length];
		const search = inputs.searches[i % inputs.searches.length];
		const [ms] = await timed(() => run[kind](search));
		times[kind].push(ms);
		await setImmediate();
	}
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

	phase("rebuild");
	// Only Qdrant works on after a write was answered; that is not part of the rebuild.
	await engine.settle?.();
	started = performance.now();
	await engine.rebuild();
	result.rebuildSeconds = round(secondsSince(started), 2);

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
		seconds: round(deleteSeconds, 2),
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
