import type { MemoryKind } from "@neo/shared";
import type { Lang } from "./language.js";

// What the search index asks of its database. Everything that depends on which database it is sits behind this.
//
// Another search database
// -----------------------
// The database holds nothing that cannot be made again: every piece in it comes from the stored conversations. To use
// another one:
// 1. Write a `StoreKind` in a file of its own in this folder, for an `IndexStore`. It may be files or a service of its
//    own; every method is asynchronous and takes and gives only what is declared here. `plainText` says how a removal is
//    proven: by the bytes of the files below the folder, or only by searches and stored records.
// 2. Call `describeStore(kind)` (store-contract.ts) from its test file, and add what only its layout can show (a damaged
//    file, a full disk, what a removal leaves behind). `proof.test.ts` runs the deletion proof with the store in use.
// 3. Name it in engine.ts, the one place that says which store is used. Nothing else in the feature may know it
//    (database-words.test.ts checks that).
// At the next start the index process finds that its folder was made by another store (`meta.json` holds `name` and
// `version`), throws the folder away and makes it again from the conversations: words first, then meaning, with the
// progress the app already shows. Change `version` in the same way when a store's own files change.

/** What a piece is of: a kind of row of a conversation or chat, a fact, a running note, a session's summary, or a paragraph of a page. */
export type PieceKind = MemoryKind | "fact" | "note" | "summary" | "page";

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
	kind: PieceKind;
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
	kind?: PieceKind;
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
	/**
	 * Projects of which a part can no longer be read. It is left out of every search. The caller forgets what it took in of
	 * them and removes them (`removeProject`), so that they are made again.
	 */
	damaged(): Promise<string[]>;
	close(): Promise<void>;
}

/** What a store throws when it knows why. The worker reads only `code`: no message of a database is passed on. */
export class StoreError extends Error {
	constructor(readonly code: "STORE_NO_SPACE" | "STORE_DAMAGED") {
		super(code);
		this.name = "StoreError";
	}
}

export interface StoreKind {
	name: string;
	/** Changes when files that an older one wrote cannot be used any more. */
	version: string;
	/**
	 * True: after a removal no file below the store's folder holds the removed text's bytes. False: no search and no stored
	 * record returns it, and no file of a removed project is left where the layout has files per project.
	 */
	plainText: boolean;
	/** Opens or makes the store in `dir`. Rejects, without any stored text in the error, when it cannot be used. */
	open(dir: string, dims: number): Promise<IndexStore>;
}
