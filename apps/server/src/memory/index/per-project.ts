import { closeSync, mkdirSync, openSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { MemoryKind } from "@neo/shared";
import Database from "better-sqlite3";
import type { Lang } from "./language.js";
import { fromSqlite } from "./sqlite-errors.js";
import {
	type Hit,
	type IndexStore,
	type Piece,
	type PieceFilter,
	type PieceKey,
	StoreError,
	type StoreKind,
} from "./store.js";
import { tokensOf } from "./words.js";

// The layout of the stores on SQLite: one database file per project (`p-<project>.db`) with its pieces, a word index
// (FTS5) and a vector index, which is what differs between those stores (`VectorPart`). A project is removed with its
// files; a search of one project looks at its file only; a search of all asks every file and joins the answers:
// meaning by the scores, which are comparable between files, and words, whose BM25 scores are not, by their places.

const FILE = /^p-([A-Za-z0-9_-]{1,100})\.db$/;
const PROJECT = /^[A-Za-z0-9_-]{1,100}$/;
const SUFFIXES = ["", "-wal", "-shm", "-journal"];
/** Files held open at once. A search over more projects opens the others again each time; 256 cost about 80 MB. */
export const MAX_OPEN = 256;
/** Page cache of a file (KiB), and while a removal rewrites its indexes. */
const CACHE_KIB = 512;
const REMOVAL_CACHE_KIB = 65_536;
/** A word that more than this share of the pieces has chooses none, unless no more than `MIN_DOCS` have it. */
const SHARE = 0.05;
const MIN_DOCS = 1000;
/** Each file gives so many more by words than asked for, before the files' places are joined. */
const WORD_EXTRA = 10;
const RRF_K = 60;

export interface Condition {
	/** Empty for a filter that asks nothing of these; otherwise conditions joined with `and`. */
	sql: string;
	values: unknown[];
}

/** The filter's device, time and kind as conditions on the columns named. */
export function conditionsOf(
	filter: PieceFilter,
	columns: { device: string; at: string; kind: string },
): Condition {
	const parts: [string, string, unknown][] = [
		[columns.device, "=", filter.device],
		[
			columns.at,
			">=",
			filter.since === undefined ? undefined : BigInt(filter.since),
		],
		[
			columns.at,
			"<=",
			filter.until === undefined ? undefined : BigInt(filter.until),
		],
		[columns.kind, "=", filter.kind],
	];
	const asked = parts.filter(([, , value]) => value !== undefined);
	return {
		sql: asked.map(([column, is]) => `${column} ${is} ?`).join(" and "),
		values: asked.map(([, , value]) => value),
	};
}

/** The connection's statements, each prepared once. */
export function statementsOf(db: Database.Database) {
	const prepared = new Map<string, Database.Statement>();
	const sql = (text: string): Database.Statement => {
		let found = prepared.get(text);
		if (!found) {
			found = db.prepare(text);
			prepared.set(text, found);
		}
		return found;
	};
	/** Forgets them, after a change of the tables. */
	sql.forget = () => prepared.clear();
	return sql;
}

export const blobOf = (vector: Float32Array) =>
	Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);

/** Work on a file that runs beside the process. */
export interface Improvement {
	/** Resolves when it has ended, however it ended. */
	done: Promise<void>;
	stop(): void;
}

/** The vector index of one project's file, on the connection to it. */
export interface VectorIndex {
	add(
		id: number,
		piece: { kind: MemoryKind; at: number; device: string },
		vector: Float32Array,
	): void;
	remove(id: number): void;
	/** After removals, inside their transaction: no byte of a removed vector stays in the file. */
	scrub(): void;
	/** Higher scores are nearer, and comparable between files. */
	nearest(
		vector: Float32Array,
		k: number,
		filter: PieceFilter,
	): { id: number; score: number }[];
	/**
	 * Starts what is worth doing beside the process now that `vectored` pieces have a vector, if anything. It calls `claim`
	 * right before it writes to the file; writes then wait for `done`.
	 */
	improve?(vectored: number, claim: () => void): Improvement | null;
}

export interface VectorPart {
	name: string;
	version: string;
	/** On every connection, before anything else. */
	load(db: Database.Database): void;
	/** The tables of a new file. */
	create(db: Database.Database, dims: number): void;
	index(db: Database.Database, file: string): VectorIndex;
}

const SCHEMA = `
CREATE TABLE pieces (
	id INTEGER PRIMARY KEY, session TEXT NOT NULL, number INTEGER NOT NULL, part INTEGER NOT NULL, device TEXT NOT NULL,
	kind TEXT NOT NULL, at INTEGER NOT NULL, lang TEXT NOT NULL, meaning INTEGER NOT NULL,
	vectored INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL, UNIQUE (session, number, part)
);
CREATE INDEX pieces_waiting ON pieces (at) WHERE meaning = 1 AND vectored = 0;
CREATE TABLE tally (pieces INTEGER NOT NULL, meaning INTEGER NOT NULL, waiting INTEGER NOT NULL);
INSERT INTO tally VALUES (0, 0, 0);
CREATE TRIGGER pieces_in AFTER INSERT ON pieces BEGIN
	UPDATE tally SET pieces = pieces + 1, meaning = meaning + new.meaning, waiting = waiting + (new.meaning AND NOT new.vectored);
END;
CREATE TRIGGER pieces_out AFTER DELETE ON pieces BEGIN
	UPDATE tally SET pieces = pieces - 1, meaning = meaning - old.meaning, waiting = waiting - (old.meaning AND NOT old.vectored);
END;
CREATE TRIGGER pieces_vectored AFTER UPDATE OF vectored ON pieces BEGIN
	UPDATE tally SET waiting = waiting - (old.meaning AND NOT old.vectored) + (new.meaning AND NOT new.vectored);
END;
CREATE VIRTUAL TABLE words USING fts5(text, content = 'pieces', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2');
INSERT INTO words (words, rank) VALUES ('secure-delete', 1);
`;

interface Connection {
	db: Database.Database;
	vectors: VectorIndex;
	sql: ReturnType<typeof statementsOf>;
	/** How many pieces have the token. */
	withToken(token: string): number;
}

/** What is known of a file without opening it again. */
interface Known {
	pieces: number;
	meaning: number;
	waiting: number;
	/** The `at` of the newest piece without a vector. */
	newest: number;
	sessions: Set<string>;
	/** Pieces that have a token, as counted; forgotten after changes of 1 % of the pieces. */
	counts: Map<string, number>;
	changed: number;
}

interface Found {
	project: string;
	id: number;
	score: number;
}

/** Words as the word index takes them: each a quoted string, so that nothing of it is search syntax. */
const anyOf = (words: string[]) =>
	words.map((word) => `"${word.replaceAll('"', '""')}"`).join(" OR ");

/**
 * The queries of a word search whose pieces only the `choosing` words pick, while every word still counts in the order:
 * the pieces with a choosing word that have another word too, and those that have no other. No piece is in both.
 */
function queriesOf(words: string[], choosing: string[]): string[] {
	const others = words.filter((word) => !choosing.includes(word));
	if (!others.length) return [anyOf(choosing)];
	return ["AND", "NOT"].map(
		(join) => `(${anyOf(choosing)}) ${join} (${anyOf(others)})`,
	);
}

/**
 * The words that choose the pieces of a search: a very common one is in so many that scoring them all costs much and
 * changes little. When all are common, the rarest chooses.
 */
function choosingOf(counted: Map<string, number>, total: number): string[] {
	const limit = Math.max(MIN_DOCS, SHARE * total);
	const present = [...counted].filter(([, count]) => count > 0);
	const rare = present.filter(([, count]) => count <= limit);
	if (rare.length) return rare.map(([word]) => word);
	const rarest = present.sort((a, b) => a[1] - b[1])[0];
	return rarest ? [rarest[0]] : [];
}

/** Joins the files' rankings by places: each place adds 1 / (k + place), the first being 1. */
function byPlaces(rankings: Omit<Found, "score">[][]): Found[] {
	return rankings
		.flatMap((ranking) =>
			ranking.map((found, at) => ({ ...found, score: 1 / (RRF_K + at + 1) })),
		)
		.sort((a, b) => b.score - a.score);
}

const isDamage = (error: unknown) =>
	error instanceof StoreError && error.code === "STORE_DAMAGED";

export function perProjectStore(
	part: VectorPart,
	{ maxOpen = MAX_OPEN }: { maxOpen?: number } = {},
): StoreKind {
	return {
		name: part.name,
		version: part.version,
		plainText: true,
		open: async (dir, dims) => openIn(dir, dims, part, maxOpen),
	};
}

function openIn(
	dir: string,
	dims: number,
	part: VectorPart,
	maxOpen: number,
): IndexStore & { settled(): Promise<void> } {
	// a part that cannot be loaded is no damage of a file: the store cannot be used at all
	const probe = new Database(":memory:");
	try {
		part.load(probe);
		part.create(probe, dims);
	} finally {
		probe.close();
	}
	mkdirSync(dir, { recursive: true, mode: 0o700 });

	const fileOf = (project: string) => join(dir, `p-${project}.db`);
	const files = new Set(
		readdirSync(dir).flatMap((name) => FILE.exec(name)?.[1] ?? []),
	);
	const broken = new Set<string>();
	/** Least recently used first. */
	const connections = new Map<string, Connection>();
	const known = new Map<string, Known>();
	/** The project a session's pieces are in. */
	const owners = new Map<string, string>();
	let closed = false;

	const check = () => {
		if (closed) throw new Error("The search store is closed");
	};

	// --------------------------------------------------------------------------------------------------------------- files

	const remove = (project: string) => {
		for (const suffix of SUFFIXES)
			rmSync(fileOf(project) + suffix, { force: true });
	};

	function disconnect(project: string) {
		const connection = connections.get(project);
		if (!connection) return;
		connections.delete(project);
		connection.db.close();
	}

	function connect(project: string): Connection {
		const held = connections.get(project);
		if (held) {
			connections.delete(project);
			connections.set(project, held);
			return held;
		}
		const file = fileOf(project);
		const made = !files.has(project);
		// made before SQLite opens it, so that it and its journal are the owner's alone
		if (made) closeSync(openSync(file, "a", 0o600));
		let db: Database.Database | undefined;
		try {
			db = new Database(file, { fileMustExist: true });
			part.load(db);
			db.pragma("journal_mode = WAL");
			db.pragma("synchronous = NORMAL");
			db.pragma("secure_delete = ON");
			db.pragma(`cache_size = -${CACHE_KIB}`);
			const opened = db;
			if (made)
				db.transaction(() => {
					opened.exec(SCHEMA);
					part.create(opened, dims);
				})();
			else if (
				!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'tally'").get()
			)
				throw new StoreError("STORE_DAMAGED");
			const sql = statementsOf(opened);
			let vocabulary: Database.Statement | undefined;
			const connection: Connection = {
				db,
				vectors: part.index(db, file),
				sql,
				withToken(token) {
					if (!vocabulary) {
						// a table of this connection only: nothing is written
						opened.exec(
							"CREATE VIRTUAL TABLE temp.vocabulary USING fts5vocab('main', 'words', 'row')",
						);
						vocabulary = opened
							.prepare("SELECT doc FROM temp.vocabulary WHERE term = ?")
							.pluck();
					}
					return (vocabulary.get(token) as number | undefined) ?? 0;
				},
			};
			files.add(project);
			connections.set(project, connection);
			for (const [oldest] of connections) {
				if (connections.size <= maxOpen) break;
				disconnect(oldest);
			}
			return connection;
		} catch (error) {
			db?.close();
			if (made) remove(project);
			throw fromSqlite(error);
		}
	}

	/** Runs `work` on the project's file. A file that turns out damaged is left out from then on. */
	function on<T>(project: string, work: (connection: Connection) => T): T {
		try {
			return work(connect(project));
		} catch (error) {
			const said = fromSqlite(error);
			if (isDamage(said)) {
				broken.add(project);
				known.delete(project);
				disconnect(project);
			}
			throw said;
		}
	}

	/** `on` for a search: a damaged file gives nothing. */
	function readOf<T>(
		project: string,
		work: (connection: Connection) => T,
	): T | undefined {
		try {
			return on(project, work);
		} catch (error) {
			if (isDamage(error)) return undefined;
			throw error;
		}
	}

	const tallyOf = ({ sql }: Connection) => ({
		...(sql("SELECT pieces, meaning, waiting FROM tally").get() as {
			pieces: number;
			meaning: number;
			waiting: number;
		}),
		newest:
			(sql(
				"SELECT at FROM pieces WHERE meaning = 1 AND vectored = 0 ORDER BY at DESC LIMIT 1",
			)
				.pluck()
				.get() as number | undefined) ?? 0,
	});

	function measure(project: string): Known | undefined {
		if (broken.has(project)) return undefined;
		let found = known.get(project);
		if (!found) {
			found = readOf(project, (connection) => ({
				...tallyOf(connection),
				sessions: new Set(
					connection
						.sql("SELECT DISTINCT session FROM pieces")
						.pluck()
						.all() as string[],
				),
				counts: new Map(),
				changed: 0,
			}));
			if (!found) return undefined;
			known.set(project, found);
			for (const session of found.sessions) owners.set(session, project);
		}
		return found;
	}

	/** Every readable file with what is known of it. */
	const all = () =>
		[...files].flatMap((project): [string, Known][] => {
			const found = measure(project);
			return found ? [[project, found]] : [];
		});

	/** After a change of `changed` pieces. */
	function refresh(project: string, changed: number) {
		const found = known.get(project);
		if (!found) return;
		Object.assign(found, on(project, tallyOf));
		found.changed += changed;
		if (found.changed > found.pieces / 100) {
			found.counts.clear();
			found.changed = 0;
		}
	}

	// ---------------------------------------------------------------------------------------------------- work beside it

	/** One at a time: it takes processors and memory. */
	let job:
		| (Improvement & { project: string; writing: boolean; halted: boolean })
		| undefined;

	function consider(project: string) {
		const found = known.get(project);
		if (job || closed || !found) return;
		let writing = false;
		const started = readOf(project, (connection) =>
			connection.vectors.improve?.(found.meaning - found.waiting, () => {
				writing = true;
				if (job?.project === project) job.writing = true;
			}),
		);
		if (!started) return;
		const running = { project, writing, halted: false, ...started };
		job = running;
		void running.done.then(() => {
			if (job === running) job = undefined;
			// a project that had to wait, and may get no new vector any more
			if (running.halted) return;
			try {
				for (const other of known.keys()) {
					consider(other);
					if (job) break;
				}
			} catch {
				// its next vector asks again
			}
		});
	}

	/** Resolves when nothing beside the process writes to the file. */
	async function writable(project: string) {
		while (job?.project === project && job.writing) await job.done;
	}

	/** Ends the work beside the process: it holds its file open, and may be working on what is being removed. */
	async function stop() {
		const running = job;
		if (!running) return;
		running.halted = true;
		running.stop();
		await running.done;
	}

	const halt = async (project: string) => {
		if (job?.project === project) await stop();
	};

	// ------------------------------------------------------------------------------------------------------------- reading

	const rows = (found: Found[]): Hit[] => {
		const byProject = new Map<string, number[]>();
		for (const { project, id } of found) {
			const ids = byProject.get(project);
			if (ids) ids.push(id);
			else byProject.set(project, [id]);
		}
		const pieces = new Map<string, Omit<Piece, "project">>();
		for (const [project, ids] of byProject)
			for (const row of readOf(project, ({ sql }) =>
				sql(
					"SELECT id, session, number, part, device, kind, at, lang, text, meaning FROM pieces WHERE id IN (SELECT value FROM json_each(?))",
				).all(JSON.stringify(ids)),
			) ?? []) {
				const { id, meaning, lang, ...piece } = row as PieceKey & {
					id: number;
					device: string;
					kind: MemoryKind;
					at: number;
					lang: Lang;
					text: string;
					meaning: number;
				};
				pieces.set(`${project}/${id}`, {
					...piece,
					lang,
					meaning: meaning === 1,
				});
			}
		return found.flatMap(({ project, id, score }) => {
			const piece = pieces.get(`${project}/${id}`);
			return piece ? [{ ...piece, project, score }] : [];
		});
	};

	/** The readable projects a filter names, those with an open file first: they are not opened again. */
	const scope = ({ projects }: PieceFilter) =>
		(projects === null ? [...files] : projects.filter((p) => files.has(p)))
			.filter((project) => !broken.has(project))
			.sort((a, b) => Number(connections.has(b)) - Number(connections.has(a)));

	/** How many of the project's pieces have the word; for a word of several tokens, its rarest one. */
	function countOf(project: string, found: Known, word: string): number {
		const tokens = tokensOf(word);
		let least = tokens.length ? Number.POSITIVE_INFINITY : 0;
		for (const token of tokens) {
			let count = found.counts.get(token);
			if (count === undefined) {
				count = readOf(project, (c) => c.withToken(token)) ?? 0;
				found.counts.set(token, count);
			}
			least = Math.min(least, count);
		}
		return least;
	}

	/** The best `k` of one file for the queries, by its own BM25. */
	function matches(
		project: string,
		queries: string[],
		filter: PieceFilter,
		k: number,
	): Found[] {
		const { sql: where, values } = conditionsOf(filter, {
			device: "p.device",
			at: "p.at",
			kind: "p.kind",
		});
		const text = `SELECT words.rowid AS id, -words.rank AS score FROM words${where ? " JOIN pieces p ON p.id = words.rowid" : ""} WHERE words MATCH ?${where ? ` AND ${where}` : ""} ORDER BY words.rank LIMIT ?`;
		const found = readOf(project, ({ sql }) =>
			queries.flatMap(
				(query) =>
					sql(text).all(query, ...values, k) as { id: number; score: number }[],
			),
		);
		return (found ?? [])
			.sort((a, b) => b.score - a.score || a.id - b.id)
			.slice(0, k)
			.map(({ id, score }) => ({ project, id, score }));
	}

	// ------------------------------------------------------------------------------------------------------------ removing

	/** Removes the sessions' pieces from the file so that no byte of them stays in it. */
	function erase(project: string, sessions: string[]) {
		on(project, ({ db, sql, vectors }) => {
			db.pragma(`cache_size = -${REMOVAL_CACHE_KIB}`);
			try {
				db.transaction(() => {
					const gone = sql(
						"SELECT id, vectored FROM pieces WHERE session IN (SELECT value FROM json_each(?))",
					).all(JSON.stringify(sessions)) as {
						id: number;
						vectored: number;
					}[];
					if (!gone.length) return;
					for (const { id, vectored } of gone) if (vectored) vectors.remove(id);
					sql(
						"DELETE FROM pieces WHERE session IN (SELECT value FROM json_each(?))",
					).run(JSON.stringify(sessions));
					// made anew: a removed word may otherwise stay as the start of a page's key
					sql("INSERT INTO words (words) VALUES ('rebuild')").run();
					vectors.scrub();
				})();
				// what was overwritten is in the log until the log is emptied
				const [log] = db.pragma("wal_checkpoint(TRUNCATE)") as {
					busy: number;
				}[];
				if (log?.busy !== 0)
					throw new Error("The search store could not empty its log");
			} finally {
				db.pragma(`cache_size = -${CACHE_KIB}`);
			}
		});
	}

	return {
		async add(pieces) {
			check();
			const byProject = new Map<string, Piece[]>();
			for (const piece of pieces) {
				if (!PROJECT.test(piece.project))
					throw new Error("A project id that names no file");
				const list = byProject.get(piece.project);
				if (list) list.push(piece);
				else byProject.set(piece.project, [piece]);
			}
			// so that `owners` knows every session
			all();
			for (const [project, list] of byProject) {
				await writable(project);
				if (broken.has(project)) throw new StoreError("STORE_DAMAGED");
				// the same key in another project's file is replaced too
				for (const piece of list) {
					const owner = owners.get(piece.session);
					if (!owner || owner === project || broken.has(owner)) continue;
					await writable(owner);
					on(owner, ({ sql, vectors }) => {
						const old = sql(
							"SELECT id, text, vectored FROM pieces WHERE session = ? AND number = ? AND part = ?",
						).get(piece.session, piece.number, piece.part) as
							| { id: number; text: string; vectored: number }
							| undefined;
						if (!old) return;
						sql(
							"INSERT INTO words (words, rowid, text) VALUES ('delete', ?, ?)",
						).run(old.id, old.text);
						if (old.vectored) vectors.remove(old.id);
						sql("DELETE FROM pieces WHERE id = ?").run(old.id);
					});
					refresh(owner, 1);
				}
				const found = files.has(project) ? measure(project) : undefined;
				on(project, ({ db, sql, vectors }) => {
					db.transaction(() => {
						for (const piece of list) {
							const key = [piece.session, piece.number, piece.part];
							const old = sql(
								"SELECT id, text, vectored FROM pieces WHERE session = ? AND number = ? AND part = ?",
							).get(...key) as
								| { id: number; text: string; vectored: number }
								| undefined;
							if (old) {
								sql(
									"INSERT INTO words (words, rowid, text) VALUES ('delete', ?, ?)",
								).run(old.id, old.text);
								if (old.vectored) vectors.remove(old.id);
								sql("DELETE FROM pieces WHERE id = ?").run(old.id);
							}
							const { lastInsertRowid } = sql(
								"INSERT INTO pieces (session, number, part, device, kind, at, lang, meaning, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
							).run(
								...key,
								piece.device,
								piece.kind,
								piece.at,
								piece.lang,
								piece.meaning ? 1 : 0,
								piece.text,
							);
							sql("INSERT INTO words (rowid, text) VALUES (?, ?)").run(
								lastInsertRowid,
								piece.text,
							);
						}
					})();
				});
				if (found) {
					refresh(project, list.length);
					for (const { session } of list) {
						found.sessions.add(session);
						owners.set(session, project);
					}
				} else measure(project);
			}
		},

		async unembedded(limit) {
			check();
			const waiting = all()
				.filter(([, found]) => found.waiting > 0)
				.sort((a, b) => b[1].newest - a[1].newest);
			let best: (PieceKey & { text: string; at: number })[] = [];
			for (const [project, found] of waiting) {
				const last = best[limit - 1];
				if (last && last.at >= found.newest) break;
				const rows = readOf(
					project,
					({ sql }) =>
						sql(
							"SELECT session, number, part, text, at FROM pieces WHERE meaning = 1 AND vectored = 0 ORDER BY at DESC LIMIT ?",
						).all(limit) as (PieceKey & { text: string; at: number })[],
				);
				best = [...best, ...(rows ?? [])]
					.sort((a, b) => b.at - a.at)
					.slice(0, limit);
			}
			return best.map(({ at, ...piece }) => piece);
		},

		async setVectors(vectors) {
			check();
			if (vectors.some(({ vector }) => vector.length !== dims))
				throw new Error("A vector of another length");
			all();
			const byProject = new Map<string, typeof vectors>();
			for (const entry of vectors) {
				const project = owners.get(entry.session);
				if (project === undefined || broken.has(project)) continue;
				const list = byProject.get(project);
				if (list) list.push(entry);
				else byProject.set(project, [entry]);
			}
			for (const [project, list] of byProject) {
				await writable(project);
				on(project, ({ db, sql, vectors: index }) => {
					db.transaction(() => {
						for (const { session, number, part, vector } of list) {
							const piece = sql(
								"SELECT id, kind, at, device, vectored FROM pieces WHERE session = ? AND number = ? AND part = ?",
							).get(session, number, part) as
								| {
										id: number;
										kind: MemoryKind;
										at: number;
										device: string;
										vectored: number;
								  }
								| undefined;
							if (!piece) continue;
							if (piece.vectored) index.remove(piece.id);
							index.add(piece.id, piece, vector);
							sql("UPDATE pieces SET vectored = 1 WHERE id = ?").run(piece.id);
						}
					})();
				});
				refresh(project, 0);
				consider(project);
			}
		},

		async searchWords(words, filter, k) {
			check();
			const projects = words.length ? scope(filter) : [];
			const counted = new Map(words.map((word) => [word, 0]));
			let total = 0;
			/** The words each file has: it is asked again only when it has one that chooses. */
			const having = new Map<string, Set<string>>();
			for (const project of projects) {
				const found = measure(project);
				if (!found) continue;
				total += found.pieces;
				const has = new Set<string>();
				for (const word of words) {
					const count = countOf(project, found, word);
					if (!count) continue;
					counted.set(word, (counted.get(word) ?? 0) + count);
					has.add(word);
				}
				having.set(project, has);
			}
			const choosing = choosingOf(counted, total);
			if (!choosing.length) return [];
			const holding = [...having.keys()].filter((project) =>
				choosing.some((word) => having.get(project)?.has(word)),
			);
			const queries = queriesOf([...counted.keys()], choosing);
			// one file: its own scores are the right ones
			if (projects.length === 1)
				return rows(matches(projects[0] as string, queries, filter, k));
			return rows(
				byPlaces(
					holding.map((project) =>
						matches(project, queries, filter, k + WORD_EXTRA),
					),
				).slice(0, k),
			);
		},

		async searchMeaning(vector, filter, k) {
			check();
			const found: Found[] = [];
			for (const project of scope(filter))
				for (const near of readOf(project, ({ vectors }) =>
					vectors.nearest(vector, k, filter),
				) ?? [])
					found.push({ project, ...near });
			return rows(found.sort((a, b) => b.score - a.score).slice(0, k));
		},

		async removeSessions(project, sessions) {
			check();
			if (!sessions.length || !files.has(project)) return;
			await halt(project);
			if (!broken.has(project))
				try {
					erase(project, sessions);
				} catch (error) {
					if (!isDamage(error)) throw error;
				}
			// nothing can be taken out of a damaged file: it goes, and `damaged` says so
			if (broken.has(project)) remove(project);
			const found = known.get(project);
			for (const session of sessions) {
				found?.sessions.delete(session);
				if (owners.get(session) === project) owners.delete(session);
			}
			if (found) {
				found.changed = found.pieces;
				refresh(project, 0);
			}
		},

		async removeProject(project) {
			check();
			if (!PROJECT.test(project)) return;
			await halt(project);
			disconnect(project);
			// an error here means the files are still there: the caller tries again
			remove(project);
			files.delete(project);
			broken.delete(project);
			for (const session of known.get(project)?.sessions ?? [])
				if (owners.get(session) === project) owners.delete(session);
			known.delete(project);
		},

		async counts() {
			check();
			const sum = { pieces: 0, meaning: 0, unembedded: 0 };
			for (const [, found] of all()) {
				sum.pieces += found.pieces;
				sum.meaning += found.meaning;
				sum.unembedded += found.waiting;
			}
			return sum;
		},

		async damaged() {
			return [...broken];
		},

		async settled() {
			while (job) await job.done;
		},

		async close() {
			if (closed) return;
			closed = true;
			await stop();
			for (const project of [...connections.keys()]) disconnect(project);
		},
	};
}
