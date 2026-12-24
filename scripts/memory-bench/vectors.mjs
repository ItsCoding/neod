// The `vectors` stage: `vectors.f32`, one row per piece in the order of `pieces.jsonl`, for the database measurements. The
// model is the one given (`vectors.mjs <model>`), or the fastest one of the `speed` stage. Beside the pieces the quality
// measurement already embedded, as many are embedded as MEMORY_BENCH_VECTOR_HOURS (default 5) allow at the speed measured
// on a quiet machine, in the order of a hash (so that every project and kind gets its share); each other row is a slightly
// moved copy of a real one of its project. `vectors-real.u8` holds 1 for a real row, 0 for a copy. It is not a measurement and
// may run next to other work. Stopped half way, it goes on where it was; once finished, more hours need `vectors.f32` deleted.
import { createHash } from "node:crypto";
import {
	closeSync,
	createReadStream,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
	BATCH,
	evalSet,
	measureOnce,
	modelDir,
	poolOf,
	THREADS,
	vectorFile,
} from "./embed-models.mjs";
import { loadEmbedder, MODELS } from "./lib/embed.mjs";
import { hashOrder } from "./lib/score.mjs";
import { realNew, vectorModel } from "./lib/speed.mjs";
import {
	cutRows,
	embedToFile,
	movedCopy,
	openPieces,
} from "./lib/vector-file.mjs";

const NOISE = 0.2;

const data = process.env.MEMORY_BENCH_DIR;
if (!data)
	throw new Error("MEMORY_BENCH_DIR is not set; start this through run.sh");

const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const hashOf = (text) => createHash("sha256").update(text).digest("hex");

/** Whether a model passed its reference check in the `models` stage. */
const passed = (model) => {
	try {
		const quality = json(join(data, "results", `model-${model}.json`));
		return !quality.failed && quality.reference.passed;
	} catch {
		return false;
	}
};
const hours = Number(process.env.MEMORY_BENCH_VECTOR_HOURS || 5);

const prepared = json(join(data, "results", "prepare.json"));
const speed = json(join(data, "results", "speed.json"));
if (speed.failed) throw new Error("the speed stage failed; run it again");
const { model, perSecond } = vectorModel(speed.models, process.argv[2], passed);
const quality = json(join(data, "results", `model-${model}.json`));
const { dims } = MODELS[model];
const file = join(data, "vectors.f32");
const vectorsPrint = hashOf(
	JSON.stringify([prepared.sha256, quality.fingerprint, model, NOISE]) +
		["vectors.mjs", "lib/embed.mjs", "lib/vector-file.mjs"]
			.map((name) => readFileSync(new URL(name, import.meta.url), "utf8"))
			.join(""),
);

// The hours are no part of `vectorsPrint`: a run stopped half way goes on also when they were changed.
const resultPrint = hashOf(`${vectorsPrint}${hours}`);

const result = await measureOnce("vectors", data, resultPrint, async () => {
	const total = prepared.pieces;
	// Already embedded by the quality measurement: the pieces of the model's pool.
	const { pieces: evalPieces } = await evalSet(data);
	const evaluated = poolOf(evalPieces, quality.pool).map((i) => evalPieces[i]);
	const inEval = new Set(evaluated.map((piece) => piece.id));
	const projects = new Array(total);
	const kinds = new Array(total);
	let id = 0;
	for await (const line of createInterface({
		input: createReadStream(join(data, "pieces.jsonl")),
		crlfDelay: Number.POSITIVE_INFINITY,
	})) {
		const piece = JSON.parse(line);
		projects[id] = piece.project;
		kinds[id++] = piece.kind;
	}
	const rest = hashOrder(
		Array.from({ length: total }, (_, i) => i).filter((i) => !inEval.has(i)),
	);
	const count = realNew(rest.length, perSecond, hours);
	const estimate = total / perSecond / 3600;
	console.log(
		`${model}: ${estimate.toFixed(2)} h for ${total} pieces at ${perSecond} pieces/s, ${count} to embed`,
	);

	const pieces = openPieces(join(data, "pieces.jsonl"));
	const embedder = await loadEmbedder(model, modelDir(data, model), {
		threads: THREADS,
		batchSize: BATCH,
	});
	let windows = 0;
	const embedded = await embedToFile({
		file,
		fingerprint: vectorsPrint,
		rows: total,
		count,
		dims,
		window: 1024,
		slotOf: (i) => rest[i],
		textOf: (i) => pieces.piece(rest[i]).text,
		embed: (texts) => embedder.embed(texts, "passage"),
		onProgress: ({ done, seconds }) => {
			if (++windows % 20 === 0)
				console.log(`${done}/${count} after ${(seconds / 3600).toFixed(2)} h`);
		},
	});
	await embedder.close();
	pieces.close();

	const rowBytes = dims * 4;
	const real = new Uint8Array(total);
	for (const piece of evaluated) real[piece.id] = 1;
	for (let i = 0; i < embedded.done; i++) real[rest[i]] = 1;

	// Every step from here on writes the same bytes again when the stage is run again.
	const out = openSync(embedded.partial, "r+");
	const read = (row) => {
		const bytes = Buffer.alloc(rowBytes);
		readSync(out, bytes, 0, rowBytes, row * rowBytes);
		return new Float32Array(bytes.buffer, bytes.byteOffset, dims);
	};
	const write = (row, vector) =>
		writeSync(
			out,
			new Uint8Array(vector.buffer, vector.byteOffset, rowBytes),
			0,
			rowBytes,
			row * rowBytes,
		);
	// Stored with more numbers than are kept (a longer cut): cut, and of length 1 again.
	const bytes = readFileSync(vectorFile(data, model, quality.pool));
	const known = new Float32Array(
		bytes.buffer,
		bytes.byteOffset,
		bytes.length / 4,
	);
	evaluated.forEach((piece, i) => {
		const row = known.slice(i * quality.dims, i * quality.dims + dims);
		const length = quality.dims === dims ? 1 : Math.hypot(...row);
		write(
			piece.id,
			row.map((x) => x / length),
		);
	});

	const realByProject = new Map();
	real.forEach((is, row) => {
		if (!is) return;
		if (!realByProject.has(projects[row])) realByProject.set(projects[row], []);
		realByProject.get(projects[row]).push(row);
	});
	let copies = 0;
	const anyReal = [...realByProject.values()].flat();
	for (let row = 0; row < total; row++) {
		if (real[row]) continue;
		const from = realByProject.get(projects[row]) ?? anyReal;
		const source = from[(Math.imul(row, 0x9e3779b1) >>> 0) % from.length];
		write(row, movedCopy(read(source), row, NOISE));
		copies++;
	}

	// Every row holds a vector of length 1.
	let shortest = Number.POSITIVE_INFINITY;
	let longest = 0;
	for (let row = 0; row < total; row++) {
		const length = Math.hypot(...read(row));
		shortest = Math.min(shortest, length);
		longest = Math.max(longest, length);
	}
	closeSync(out);
	if (shortest < 0.999 || longest > 1.001)
		throw new Error(`a row is not of length 1: ${shortest} to ${longest}`);
	writeFileSync(join(data, "vectors-real.u8"), real);
	embedded.finish();

	// The questions' vectors as the databases need them: as long as the rows. A model measured at a longer cut stores them
	// longer.
	let questions = `eval/queries-${model}.f32`;
	if (quality.dims !== dims) {
		const stored = readFileSync(join(data, questions));
		const all = new Float32Array(
			stored.buffer,
			stored.byteOffset,
			stored.length / 4,
		);
		questions = `eval/queries-${model}.${dims}.f32`;
		const cut = cutRows(all, quality.dims, dims, all.length / quality.dims);
		writeFileSync(join(data, `${questions}.tmp`), new Uint8Array(cut.buffer));
		renameSync(join(data, `${questions}.tmp`), join(data, questions));
	}

	/** Per project or kind: how many of its rows are real, and how many it has. */
	const shares = (of) => {
		const counts = {};
		of.forEach((name, row) => {
			counts[name] ??= { real: 0, rows: 0 };
			counts[name].real += real[row];
			counts[name].rows++;
		});
		return counts;
	};

	return {
		model,
		dims,
		rows: total,
		real: total - copies,
		copies,
		copyNoise: NOISE,
		hours,
		piecesPerSecondQuiet: perSecond,
		hoursForAll: Math.round(estimate * 100) / 100,
		realByProject: shares(projects),
		realByKind: shares(kinds),
		shortest,
		longest,
		file: "vectors.f32",
		realFile: "vectors-real.u8",
		queries: questions,
	};
});
console.log(result);
if (result.failed) process.exit(1);
