// Vectors on disk: rows of little-endian 32 bit floats. Embedding many texts takes hours, so it writes into `<file>.partial`
// and notes after each window how far it is; a run that was stopped goes on there. Only a finished file gets its name.
import {
	closeSync,
	existsSync,
	fdatasyncSync,
	ftruncateSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";

const readState = (path) => {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
};

const sizeOf = (path) => (existsSync(path) ? statSync(path).size : -1);

/**
 * Embeds the texts `textOf(0 .. count - 1)` and writes the vector of text i into row `slotOf(i)` of a file of `rows` rows.
 * `fingerprint` names everything the vectors depend on: with another one, the work starts again. The rows are in `partial`
 * until `finish()` gives the file its name.
 */
export async function embedToFile({
	file,
	fingerprint,
	rows,
	count,
	dims,
	window = 512,
	slotOf = (i) => i,
	textOf,
	embed,
	onProgress = () => {},
}) {
	const partial = `${file}.partial`;
	const stateFile = `${file}.state.json`;
	const bytes = rows * dims * 4;
	let state = readState(stateFile);
	if (state?.fingerprint === fingerprint && sizeOf(file) === bytes)
		return { ...state, partial: file, finish: () => {} };

	if (state?.fingerprint !== fingerprint || sizeOf(partial) !== bytes) {
		for (const path of [stateFile, file, partial])
			rmSync(path, { force: true });
		const fresh = openSync(partial, "w");
		ftruncateSync(fresh, bytes);
		closeSync(fresh);
		state = { fingerprint, done: 0, seconds: 0 };
	}

	const save = () => {
		writeFileSync(`${stateFile}.tmp`, JSON.stringify(state));
		renameSync(`${stateFile}.tmp`, stateFile);
	};
	save();

	const out = openSync(partial, "r+");
	try {
		while (state.done < count) {
			const texts = [];
			for (let i = state.done; i < Math.min(state.done + window, count); i++)
				texts.push(textOf(i));
			const started = performance.now();
			const vectors = await embed(texts);
			const seconds = (performance.now() - started) / 1000;
			vectors.forEach((vector, k) => {
				writeSync(
					out,
					new Uint8Array(vector.buffer, vector.byteOffset, dims * 4),
					0,
					dims * 4,
					slotOf(state.done + k) * dims * 4,
				);
			});
			// The rows are on the disk before the note that they are.
			fdatasyncSync(out);
			state.done += texts.length;
			state.seconds += seconds;
			save();
			onProgress(state);
		}
	} finally {
		closeSync(out);
	}

	return {
		...state,
		partial,
		finish: () => renameSync(partial, file),
	};
}

/** The first `count` rows of `from` numbers each, cut to their first `to` numbers and of length 1 again. */
export function cutRows(rows, from, to, count) {
	const cut = new Float32Array(count * to);
	for (let r = 0; r < count; r++) {
		const row = rows.subarray(r * from, r * from + to);
		const length = Math.hypot(...row);
		row.forEach((x, i) => {
			cut[r * to + i] = x / length;
		});
	}
	return cut;
}

/** The pieces of a `pieces.jsonl` by their number, without holding their texts in memory. */
export function openPieces(path) {
	const file = openSync(path, "r");
	const starts = [0];
	const chunk = Buffer.alloc(1 << 22);
	for (let at = 0; ; ) {
		const read = readSync(file, chunk, 0, chunk.length, at);
		if (read === 0) break;
		const bytes = chunk.subarray(0, read);
		for (let i = bytes.indexOf(10); i >= 0; i = bytes.indexOf(10, i + 1))
			starts.push(at + i + 1);
		at += read;
	}
	return {
		count: starts.length - 1,
		piece(id) {
			const bytes = Buffer.alloc(starts[id + 1] - starts[id]);
			readSync(file, bytes, 0, bytes.length, starts[id]);
			return JSON.parse(bytes.toString("utf8"));
		},
		close: () => closeSync(file),
	};
}

/** A repeatable stream of numbers in [0, 1) (mulberry32). */
const randomFrom = (seed) => {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
};

/**
 * A vector close to `source` (cosine about 0.98 with the default noise), of length 1, the same for the same seed. It fills the
 * rows that could not be embedded in time, so that a database still holds as many distinct rows as asked.
 */
export function movedCopy(source, seed, noise = 0.2) {
	const random = randomFrom(seed);
	const copy = new Float32Array(source.length);
	const scale = noise / Math.sqrt(source.length);
	let sum = 0;
	for (let i = 0; i < source.length; i++) {
		// A normally distributed number (Box and Muller).
		const normal =
			Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
		copy[i] = source[i] + scale * normal;
		sum += copy[i] * copy[i];
	}
	const length = Math.sqrt(sum);
	for (let i = 0; i < source.length; i++) copy[i] /= length;
	return copy;
}
