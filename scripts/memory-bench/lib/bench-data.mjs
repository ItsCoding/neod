// What the measurement of a database reads from the data folder, and what it derives from it. Everything is derived the same
// way on every run, so that all engines are asked the same.
import { closeSync, createReadStream, openSync, readSync } from "node:fs";
import { createInterface } from "node:readline";
import { exactNeighbours } from "./measure.mjs";

/** The projects searches are filtered by: about 30 %, 1 % and 0.1 % of the pieces. */
export const PROJECTS = {
	p30: "kernel-drivers",
	p1: "kernel-core",
	p01: "kernel-mm",
};
/** The project that is deleted at the end. */
export const DELETED = PROJECTS.p1;
/** One word no corpus holds, in one more piece of the deleted project. */
export const MARKER = "ZqxMarker7F3a9C1e5B2d8046Aa";

const ROWS_PER_READ = 10_000;
// Candidates for texts that only the deleted project holds, and how many of them are looked for.
const SLICE_CANDIDATES = 60;
export const SLICES = 10;
// Plain characters only: the same bytes in a file, in JSON and in any other form.
const PLAIN = /[A-Za-z0-9 ,;:()=_.]{48}/;

/** The pieces of `pieces.jsonl`, one at a time. */
export async function* readPieces(path) {
	const lines = createInterface({
		input: createReadStream(path),
		crlfDelay: Number.POSITIVE_INFINITY,
	});
	for await (const line of lines) if (line) yield JSON.parse(line);
}

/** `vectors.f32`: little-endian float32, row after row. `read` gives rows as one array of its own. */
export const openVectors = (path, dims) => {
	const file = openSync(path, "r");
	return {
		read(from, count) {
			const vectors = new Float32Array(count * dims);
			const bytes = new Uint8Array(vectors.buffer);
			for (let done = 0; done < bytes.length; ) {
				const read = readSync(
					file,
					bytes,
					done,
					bytes.length - done,
					from * dims * 4 + done,
				);
				if (read === 0) throw new Error(`${path} ends before row ${from}`);
				done += read;
			}
			return vectors;
		},
		close: () => closeSync(file),
	};
};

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

/** A vector of length 1 near `source`: the larger `noise`, the farther (0.5 gives a cosine near 0.9). */
export const near = (source, seed, noise) => {
	const random = randomFrom(seed);
	const scale = noise / Math.sqrt(source.length);
	const vector = Float32Array.from(source, (number) => {
		// A normally distributed number (Box and Muller).
		const normal =
			Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
		return number + scale * normal;
	});
	const length = Math.hypot(...vector) || 1;
	for (let i = 0; i < vector.length; i++) vector[i] /= length;
	return vector;
};

export const markerRow = (rows, dims, time) => ({
	id: rows,
	project: DELETED,
	kind: "code",
	time,
	text: `Marker line of the deletion proof: ${MARKER} end.`,
	vector: near(new Float32Array(dims), 4242, 1),
});

/** A few words of a text, as someone would type them who remembers it. */
const wordsOf = (text, seed) => {
	const words = text.match(/[\p{L}\p{N}_]{4,}/gu) ?? [];
	if (words.length === 0) return text.slice(0, 40);
	const from = seed % Math.max(1, words.length - 3);
	return words.slice(from, from + 4).join(" ");
};

/** `rows` spread evenly: the `count` numbers in [0, rows) the derived searches and added pieces are taken from. */
const spread = (rows, count) =>
	new Set(
		Array.from({ length: count }, (_, i) =>
			Math.floor(((i + 0.5) * rows) / count),
		),
	);

/**
 * One pass over the pieces: the searches (the asked questions first, then ones made from pieces), the pieces to add while
 * searching, candidates for texts of the deleted project, and the project of every row.
 */
export const gatherInputs = async ({
	piecesFile,
	vectors,
	rows,
	queries,
	queryVectors,
	searches,
	added,
	deletedPieces,
}) => {
	const asked = queries.slice(0, searches).map((query, i) => ({
		text: query.q,
		vector: queryVectors(i),
		expect: query.expect,
	}));
	const fromRows = spread(rows, Math.min(rows, searches - asked.length));
	const addedRows = spread(rows, Math.min(rows, added));
	const everyDeleted = Math.max(
		1,
		Math.floor(deletedPieces / SLICE_CANDIDATES),
	);

	const made = [];
	const toAdd = [];
	const slices = new Set();
	const projectOfRow = [];
	const names = new Map();
	let deleted = 0;
	let row = 0;
	for await (const piece of readPieces(piecesFile)) {
		if (piece.id !== row)
			throw new Error(`piece ${piece.id} is in row ${row} of pieces.jsonl`);
		if (!names.has(piece.project)) names.set(piece.project, piece.project);
		projectOfRow.push(names.get(piece.project));
		if (fromRows.has(row))
			made.push({
				text: wordsOf(piece.text, row),
				vector: near(vectors.read(row, 1), row + 1, 0.5),
			});
		if (piece.project === DELETED) {
			if (deleted++ % everyDeleted === 0 && slices.size < SLICE_CANDIDATES) {
				const slice = piece.text
					.slice(Math.floor(piece.text.length / 3))
					.match(PLAIN)?.[0];
				if (slice) slices.add(slice);
			}
		} else if (addedRows.has(row) && toAdd.length < added) {
			const { kind, time, text } = piece;
			toAdd.push({
				kind,
				time,
				text,
				vector: near(vectors.read(row, 1), row + 2, 0.3),
			});
		}
		row++;
	}
	if (row !== rows)
		throw new Error(`pieces.jsonl has ${row} pieces, expected ${rows}`);

	// Fewer pieces outside the deleted project than asked for: some are added twice.
	for (let i = 0; toAdd.length && toAdd.length < added; i++)
		toAdd.push(toAdd[i]);
	return {
		searches: [...asked, ...made],
		asked: asked.length,
		added: toAdd.map((piece, i) => ({
			...piece,
			id: rows + 1 + i,
			project: "added-during-search",
		})),
		slices,
		projectOfRow,
		deleted,
	};
};

/** The exact 10 nearest rows of every search, for each filter, by brute force. */
export const exactPass = ({ searches, vectors, rows, projectOfRow }) => {
	const exact = exactNeighbours({
		queries: searches.map((search) => search.vector),
		groups: Object.values(PROJECTS),
		k: 10,
	});
	for (let at = 0; at < rows; at += ROWS_PER_READ) {
		const count = Math.min(ROWS_PER_READ, rows - at);
		exact.add(vectors.read(at, count), projectOfRow.slice(at, at + count));
	}
	return exact.result();
};
