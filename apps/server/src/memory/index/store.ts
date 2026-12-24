import type { MemoryKind } from "@neo/shared";
import type { Lang } from "./language.js";

// What the search index asks of its database. Everything that depends on which database it is sits behind this.

export interface PieceKey {
	session: string;
	/** The row's number in its session. */
	number: number;
	/** The piece's number in its row. */
	part: number;
}

export interface Piece extends PieceKey {
	project: string;
	device: string;
	kind: MemoryKind;
	at: number;
	lang: Lang;
	text: string;
	/** Gets a vector, so that it is found by meaning too. */
	meaning: boolean;
}

export interface PieceFilter {
	/** Null: every project. An empty list: none, so nothing is found. */
	projects: string[] | null;
	device?: string;
	/** Both ends belong to the range. */
	since?: number;
	until?: number;
	kind?: MemoryKind;
}

export interface Hit extends Piece {
	/** Higher is better; comparable only within one answer. */
	score: number;
}

export interface IndexStore {
	/** The same key replaces the piece; its vector is gone. */
	add(pieces: Piece[]): Promise<void>;
	/** Pieces that get a vector and have none, newest `at` first. */
	unembedded(limit: number): Promise<(PieceKey & { text: string })[]>;
	/** A vector for a piece that is not there is dropped. */
	setVectors(vectors: (PieceKey & { vector: Float32Array })[]): Promise<void>;
	/** Pieces with any of the words, best first. Every word is a plain word, whatever it holds. */
	searchWords(words: string[], filter: PieceFilter, k: number): Promise<Hit[]>;
	/** The pieces whose vectors are nearest, best first. */
	searchMeaning(
		vector: Float32Array,
		filter: PieceFilter,
		k: number,
	): Promise<Hit[]>;
	/**
	 * When a removal resolves, the text is out of the files (see `StoreKind.plainText`). Ids that are not there are no error.
	 * It rejects when that cannot be said.
	 */
	removeSessions(project: string, sessions: string[]): Promise<void>;
	removeProject(project: string): Promise<void>;
	/** `meaning`: pieces that get a vector; `unembedded`: those of them without one. */
	counts(): Promise<{ pieces: number; meaning: number; unembedded: number }>;
	close(): Promise<void>;
}

export interface StoreKind {
	name: string;
	/**
	 * True: after a removal no file below the store's folder holds the removed text's bytes. False: no search and no stored
	 * record returns it, and no file of a removed project is left where the layout has files per project.
	 */
	plainText: boolean;
	/** Opens or makes the store in `dir`. Rejects, without any stored text in the error, when it cannot be used. */
	open(dir: string, dims: number): Promise<IndexStore>;
}
