import {
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type {
	Hit,
	IndexStore,
	Piece,
	PieceFilter,
	PieceKey,
	StoreKind,
} from "./store.js";
import { tokensOf } from "./words.js";

// The plain store: every piece in memory and in one JSON file. It is what the mock host and the tests of the index use; it
// searches by going through all pieces, which is right for them and nothing else.

interface Kept {
	piece: Piece;
	vector?: Float32Array;
}

const keyOf = ({ session, number, part }: PieceKey) =>
	JSON.stringify([session, number, part]);

const passes = (piece: Piece, filter: PieceFilter) =>
	(filter.projects === null || filter.projects.includes(piece.project)) &&
	(filter.device === undefined || piece.device === filter.device) &&
	(filter.since === undefined || piece.at >= filter.since) &&
	(filter.until === undefined || piece.at <= filter.until) &&
	(filter.kind === undefined || piece.kind === filter.kind);

/** How often the tokens of `phrase` follow each other in `tokens`. */
function occurrences(tokens: string[], phrase: string[]) {
	let count = 0;
	for (let at = 0; at + phrase.length <= tokens.length; at++)
		if (phrase.every((token, i) => tokens[at + i] === token)) count++;
	return count;
}

function cosine(a: Float32Array, b: Float32Array) {
	let dot = 0;
	let left = 0;
	let right = 0;
	for (let i = 0; i < a.length; i++) {
		const x = a[i] as number;
		const y = b[i] as number;
		dot += x * y;
		left += x * x;
		right += y * y;
	}
	return dot / (Math.sqrt(left * right) || 1);
}

const toBase64 = (vector: Float32Array) =>
	Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString(
		"base64",
	);
const fromBase64 = (text: string) =>
	new Float32Array(new Uint8Array(Buffer.from(text, "base64")).buffer);

function load(file: string, dims: number): Map<string, Kept> {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
		throw error;
	}
	try {
		const stored = JSON.parse(text) as {
			dims: number;
			pieces: (Piece & { vector?: string })[];
		};
		if (stored.dims !== dims) throw new Error();
		return new Map(
			stored.pieces.map(({ vector, ...piece }) => [
				keyOf(piece),
				vector === undefined
					? { piece }
					: { piece, vector: fromBase64(vector) },
			]),
		);
	} catch {
		// not with its cause: a parser's message quotes what it was reading
		throw new Error("The search store is damaged");
	}
}

function open(dir: string, dims: number): IndexStore {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = join(dir, "store.json");
	const next = `${file}.tmp`;
	const discard = () => {
		try {
			rmSync(next, { force: true });
		} catch {
			// it could not be written either
		}
	};
	// left by a process that died while writing: it may hold what was removed since
	discard();
	let kept = load(file, dims);
	/** The file may hold what was removed. */
	let behind = false;
	let closed = false;

	const check = () => {
		if (closed) throw new Error("The search store is closed");
	};
	/** Writes the new file beside the old one and puts it in its place. */
	function write(pieces: Map<string, Kept>) {
		const stored = [...pieces.values()].map(({ piece, vector }) =>
			vector ? { ...piece, vector: toBase64(vector) } : piece,
		);
		try {
			writeFileSync(next, JSON.stringify({ dims, pieces: stored }), {
				mode: 0o600,
			});
			renameSync(next, file);
		} catch (error) {
			discard();
			throw error;
		}
		behind = false;
	}
	/** A change that holds only once it is written. */
	function change(edit: (pieces: Map<string, Kept>) => void) {
		check();
		const pieces = new Map(kept);
		edit(pieces);
		write(pieces);
		kept = pieces;
	}
	/** A removal holds for every search at once, written or not. */
	function remove(goes: (piece: Piece) => boolean) {
		check();
		for (const [key, { piece }] of kept)
			if (goes(piece)) {
				kept.delete(key);
				behind = true;
			}
		if (behind) write(kept);
	}
	const waiting = () =>
		[...kept.values()].filter(({ piece, vector }) => piece.meaning && !vector);
	const ranked = (
		filter: PieceFilter,
		k: number,
		scoreOf: (entry: Kept) => number | null,
	): Hit[] => {
		check();
		const hits: Hit[] = [];
		for (const entry of kept.values()) {
			if (!passes(entry.piece, filter)) continue;
			const score = scoreOf(entry);
			if (score !== null) hits.push({ ...entry.piece, score });
		}
		return hits.sort((a, b) => b.score - a.score || b.at - a.at).slice(0, k);
	};

	return {
		async add(pieces) {
			change((all) => {
				for (const piece of pieces)
					all.set(keyOf(piece), { piece: { ...piece } });
			});
		},
		async unembedded(limit) {
			check();
			return waiting()
				.sort((a, b) => b.piece.at - a.piece.at)
				.slice(0, limit)
				.map(({ piece: { session, number, part, text } }) => ({
					session,
					number,
					part,
					text,
				}));
		},
		async setVectors(vectors) {
			if (vectors.some(({ vector }) => vector.length !== dims))
				throw new Error("A vector of another length");
			change((all) => {
				for (const { vector, ...key } of vectors) {
					const entry = all.get(keyOf(key));
					if (entry)
						all.set(keyOf(key), {
							piece: entry.piece,
							vector: Float32Array.from(vector),
						});
				}
			});
		},
		async searchWords(words, filter, k) {
			const phrases = words.map(tokensOf).filter((phrase) => phrase.length);
			return ranked(filter, k, ({ piece }) => {
				const tokens = tokensOf(piece.text);
				const counts = phrases.map((phrase) => occurrences(tokens, phrase));
				const found = counts.filter((count) => count > 0).length;
				const times = counts.reduce((sum, count) => sum + count, 0);
				// more of the words first, then more of their places
				return found === 0 ? null : found + times / (times + 1);
			});
		},
		async searchMeaning(vector, filter, k) {
			return ranked(filter, k, (entry) =>
				entry.vector ? cosine(vector, entry.vector) : null,
			);
		},
		async removeSessions(project, sessions) {
			const gone = new Set(sessions);
			remove((piece) => piece.project === project && gone.has(piece.session));
		},
		async removeProject(project) {
			remove((piece) => piece.project === project);
		},
		async counts() {
			check();
			return {
				pieces: kept.size,
				meaning: [...kept.values()].filter(({ piece }) => piece.meaning).length,
				unembedded: waiting().length,
			};
		},
		// one file: a damaged one fails to open, and the index starts again
		async damaged() {
			return [];
		},
		async close() {
			closed = true;
			kept = new Map();
		},
	};
}

export const plainStore: StoreKind = {
	name: "plain",
	version: "1",
	plainText: true,
	open: async (dir, dims) => open(dir, dims),
};
