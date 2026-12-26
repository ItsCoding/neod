import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { fromSqlite } from "./sqlite-errors.js";
import type { PieceKey } from "./store.js";

// What an index has taken in, beside its database: ids and numbers only, never a word of a conversation. It is the
// index's own notes, not the search database, and stays when that changes.

export interface Progress {
	/** The number of the last row of the session that is in the index; 0 for none. */
	last(session: string): number;
	all(): { session: string; project: string; last: number }[];
	set(session: string, project: string, last: number): void;
	remove(sessions: string[]): void;
	removeProject(project: string): void;
	/** Leaves the piece without a vector for good; words still find it. */
	skip(key: PieceKey): void;
	skipped(key: PieceKey): boolean;
	skippedCount(): number;
	/**
	 * Notes the piece that is being embedded; null when it is done. A note found when the file is opened again means the
	 * process ended while embedding it, and counts as one crash of that piece.
	 */
	trying(key: PieceKey | null): void;
	/** Counts a failure against the piece, as a crash. */
	crashed(key: PieceKey): void;
	crashes(key: PieceKey): number;
	/** A clean close: what is noted as being tried did not end the process. */
	close(): void;
	/** Lets go of the file and leaves the note as it is, as a process that dies does. For tests. */
	abandon(): void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS session (session TEXT PRIMARY KEY, project TEXT NOT NULL, last INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS piece (
	session TEXT NOT NULL, number INTEGER NOT NULL, part INTEGER NOT NULL,
	crashes INTEGER NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (session, number, part)
);
CREATE TABLE IF NOT EXISTS trying (
	one INTEGER PRIMARY KEY CHECK (one = 1), session TEXT NOT NULL, number INTEGER NOT NULL, part INTEGER NOT NULL
);
`;

export function openProgress(dir: string): Progress {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = join(dir, "progress.db");
	// made before SQLite opens it, so that it and its journal are the owner's alone
	closeSync(openSync(file, "a", 0o600));
	let db: Database.Database | undefined;
	try {
		db = new Database(file);
		return translated(progressIn(db));
	} catch (error) {
		db?.close();
		throw fromSqlite(error);
	}
}

/** The errors of its methods as the worker knows them. */
function translated(progress: Progress): Progress {
	return Object.fromEntries(
		Object.entries(progress).map(([name, method]) => [
			name,
			(...args: unknown[]) => {
				try {
					return (method as (...all: unknown[]) => unknown)(...args);
				} catch (error) {
					throw fromSqlite(error);
				}
			},
		]),
	) as unknown as Progress;
}

function progressIn(db: Database.Database): Progress {
	db.exec(SCHEMA);

	const note = db.prepare(
		"INSERT INTO trying (one, session, number, part) VALUES (1, @session, @number, @part) ON CONFLICT (one) DO UPDATE SET session = excluded.session, number = excluded.number, part = excluded.part",
	);
	const clear = db.prepare("DELETE FROM trying");
	db.transaction(() => {
		db.prepare(
			"INSERT INTO piece (session, number, part, crashes) SELECT session, number, part, 1 FROM trying WHERE true ON CONFLICT (session, number, part) DO UPDATE SET crashes = crashes + 1",
		).run();
		clear.run();
	})();

	const watermark = db
		.prepare("SELECT last FROM session WHERE session = ?")
		.pluck();
	const sessions = db.prepare(
		"SELECT session, project, last FROM session ORDER BY session",
	);
	const keep = db.prepare(
		"INSERT INTO session (session, project, last) VALUES (?, ?, ?) ON CONFLICT (session) DO UPDATE SET project = excluded.project, last = excluded.last",
	);
	const dropSession = ["session", "piece", "trying"].map((table) =>
		db.prepare(`DELETE FROM ${table} WHERE session = ?`),
	);
	const ofProject = db
		.prepare("SELECT session FROM session WHERE project = ?")
		.pluck();
	const skip = db.prepare(
		"INSERT INTO piece (session, number, part, skipped) VALUES (@session, @number, @part, 1) ON CONFLICT (session, number, part) DO UPDATE SET skipped = 1",
	);
	const count = db.prepare(
		"INSERT INTO piece (session, number, part, crashes) VALUES (@session, @number, @part, 1) ON CONFLICT (session, number, part) DO UPDATE SET crashes = crashes + 1",
	);
	const noted = db.prepare(
		"SELECT crashes, skipped FROM piece WHERE session = @session AND number = @number AND part = @part",
	);
	const skippedCount = db
		.prepare("SELECT count(*) FROM piece WHERE skipped = 1")
		.pluck();

	const only = ({ session, number, part }: PieceKey) => ({
		session,
		number,
		part,
	});
	const read = (key: PieceKey) =>
		noted.get(only(key)) as { crashes: number; skipped: number } | undefined;
	const remove = db.transaction((gone: string[]) => {
		for (const session of gone)
			for (const statement of dropSession) statement.run(session);
	});

	return {
		last: (session) => (watermark.get(session) as number | undefined) ?? 0,
		all: () =>
			sessions.all() as { session: string; project: string; last: number }[],
		set(session, project, last) {
			keep.run(session, project, last);
		},
		remove,
		removeProject(project) {
			remove(ofProject.all(project) as string[]);
		},
		skip(key) {
			skip.run(only(key));
		},
		skipped: (key) => read(key)?.skipped === 1,
		skippedCount: () => skippedCount.get() as number,
		trying(key) {
			if (key) note.run(only(key));
			else clear.run();
		},
		crashed(key) {
			count.run(only(key));
		},
		crashes: (key) => read(key)?.crashes ?? 0,
		close() {
			if (!db.open) return;
			// on a full disk the note may stay; the file is let go of anyway
			try {
				clear.run();
			} finally {
				db.close();
			}
		},
		abandon() {
			db.close();
		},
	};
}
