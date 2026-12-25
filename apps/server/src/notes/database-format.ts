import { promisify } from "node:util";
import { gunzipSync, gzip } from "node:zlib";
import { z } from "zod";
import { BackupAncestor, BackupFileRef } from "./backup-format.js";
import { storedJson } from "./stored.js";

// The copy of one Notes database in the Notes storage, in two files:
//
//   <id>.json             what the database is: title, place, columns and views, every entry, the list of its files
//   <id>.history.json.gz  the kept versions of its columns and views
//
// Columns, views and values are written as neod has them, also what only a later neod understands; reading checks only the
// frame around them and gives back exactly what was written. There is no import yet: the reader is for neod's own checks and
// for whoever writes a restore.

export const DATABASE_FORMAT = "neo-notes-database";
export const HISTORY_FORMAT = "neo-notes-database-history";
/** A larger file is never written and never read: 64 MB of values, and what JSON puts around them. */
export const MAX_DATABASE_BYTES = 256 * 1024 * 1024;
/** So many entries, then the server does other things. */
const SLICE = 200;

const Entry = z.looseObject({
	id: z.string(),
	title: z.string(),
	values: z.record(z.string(), z.unknown()),
	sort: z.string(),
	createdAt: z.number(),
	updatedAt: z.number(),
	/** Null: not deleted. */
	deletedAt: z.number().nullable(),
	/** The entry's own note page, if it has one. */
	pageId: z.string().nullable(),
});

const DatabaseFile = z.looseObject({
	format: z.literal(DATABASE_FORMAT),
	version: z.literal(1),
	id: z.string().regex(/^[a-z0-9]{12}$/),
	title: z.string(),
	/** The folders above it, outermost first. */
	folders: z.array(BackupAncestor),
	tags: z.array(z.string()),
	createdAt: z.number().nullable(),
	updatedAt: z.number().nullable(),
	trashedAt: z.number().nullable(),
	rev: z.number(),
	schema: z.record(z.string(), z.unknown()),
	entries: z.array(Entry),
	/** The files the values name: stored in `files/` under `storedName`. */
	files: z.array(BackupFileRef),
});
export type DatabaseFile = z.infer<typeof DatabaseFile>;
export type DatabaseHead = Pick<
	DatabaseFile,
	| "id"
	| "title"
	| "folders"
	| "tags"
	| "createdAt"
	| "updatedAt"
	| "trashedAt"
	| "rev"
	| "schema"
>;
/** An entry as the database stores it: `data` is the JSON of its values. */
export type DatabaseRow = Omit<DatabaseFile["entries"][number], "values"> & {
	data: string;
};

const HistoryFile = z.looseObject({
	format: z.literal(HISTORY_FORMAT),
	version: z.literal(1),
	id: z.string().regex(/^[a-z0-9]{12}$/),
	versions: z.array(
		z.looseObject({
			id: z.string(),
			at: z.number(),
			reason: z.string(),
			name: z.string().nullable(),
			schema: z.unknown(),
		}),
	),
});
export type HistoryFile = z.infer<typeof HistoryFile>;

const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * The bytes of `<id>.json`. Built a slice of entries at a time. `files` is asked once, after every entry went through
 * `each` (which gets the stored text of its values).
 */
export async function makeDatabaseFile(
	head: DatabaseHead,
	rows: readonly DatabaseRow[],
	files: () => DatabaseFile["files"] | Promise<DatabaseFile["files"]>,
	each?: (row: DatabaseRow) => void,
): Promise<Buffer> {
	const parts: Buffer[] = [];
	let size = 0;
	const add = (text: string) => {
		const part = Buffer.from(text, "utf8");
		size += part.byteLength;
		if (size > MAX_DATABASE_BYTES)
			throw new Error("The database is too large to be copied (over 256 MiB)");
		parts.push(part);
	};
	const start = JSON.stringify({
		format: DATABASE_FORMAT,
		version: 1,
		...head,
	});
	add(`${start.slice(0, -1)},"entries":[`);
	for (let i = 0; i < rows.length; i += SLICE) {
		const slice = rows.slice(i, i + SLICE).map((row) => {
			each?.(row);
			const { data, ...entry } = row;
			const values = storedJson(data as string, "values", row.id as string);
			return JSON.stringify({ ...entry, values });
		});
		add(`${i === 0 ? "" : ","}${slice.join(",")}`);
		await breathe();
	}
	add(`],"files":${JSON.stringify(await files())}}\n`);
	return Buffer.concat(parts);
}

/** The bytes of `<id>.history.json.gz`. */
export async function makeHistoryFile(
	id: string,
	versions: HistoryFile["versions"],
): Promise<Buffer> {
	const file = { format: HISTORY_FORMAT, version: 1, id, versions };
	return promisify(gzip)(`${JSON.stringify(file)}\n`);
}

type Read<T> = { ok: true; file: T } | { ok: false; reason: string };

function read<T>(shape: z.ZodType, text: () => string): Read<T> {
	let raw: unknown;
	try {
		raw = JSON.parse(text());
	} catch {
		return { ok: false, reason: "The file is damaged" };
	}
	if (!shape.safeParse(raw).success) {
		const version = (raw as { version?: unknown } | null)?.version;
		return {
			ok: false,
			reason:
				typeof version === "number" && version > 1
					? "The file is of a newer format"
					: "The file is not a copy of a Notes database",
		};
	}
	// as it was written, not as the check would give it back
	return { ok: true, file: raw as T };
}

/** Never throws. */
export function readDatabaseFile(
	bytes: Uint8Array | string,
): Read<DatabaseFile> {
	if (Buffer.byteLength(bytes) > MAX_DATABASE_BYTES)
		return { ok: false, reason: "The file is too large" };
	return read(DatabaseFile, () =>
		typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes),
	);
}

/** Never throws. */
export function readHistoryFile(bytes: Uint8Array): Read<HistoryFile> {
	return read(HistoryFile, () =>
		gunzipSync(bytes, { maxOutputLength: MAX_DATABASE_BYTES }).toString("utf8"),
	);
}
