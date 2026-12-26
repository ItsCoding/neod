import { createHash, randomInt } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import {
	type DbSchema,
	NeoError,
	type NotesDbVersionInfo,
	type NotesDbVersionReason,
	type NotesVersionsSettings,
	thinningClock,
	thinVersions,
} from "@neo/shared";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { hostZone } from "../backups/time.js";
import type { Db } from "../db/open.js";
import { noteDatabaseVersion, setting } from "../db/schema.js";
import { canonicalContent, FIRST_VERSIONS } from "./versions.js";

// The kept versions of the columns and views of Notes databases: each a full copy of the schema. When one is kept is decided
// where the change happens (databases.ts). They are thinned by the settings of page versions.

/** The "now" the last thinning went by (see `thinningClock`). */
const THINNED_KEY = "notes.db.versions.thinnedAt";
const DAY = 24 * 3_600_000;
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

const newId = (): string =>
	Array.from(
		{ length: 12 },
		() => ID_ALPHABET[randomInt(ID_ALPHABET.length)],
	).join("");

export const schemaHash = (schema: DbSchema): string =>
	createHash("sha256").update(canonicalContent(schema)).digest("hex");

/** A version as stored: `device` is the id, not yet the device's name. */
export type StoredDbVersion = Omit<NotesDbVersionInfo, "device"> & {
	device: string;
};

export interface DbVersionInput {
	databaseId: string;
	schema: DbSchema;
	/** When these columns and views were last changed. */
	at: number;
	device: string;
	reason: NotesDbVersionReason;
	name?: string;
}

interface Stamp {
	id: string;
	/** When it was kept. */
	at: number;
	name: string | null;
	changedAt: number;
	reason: NotesDbVersionReason;
	unnamedAt: number | null;
}

/**
 * THE one call of the thinning rule of page versions. Beside that rule, here: a copy kept before a column went, a type
 * changed or a restore stays through the days the settings keep one a day (what it alone knows would otherwise be removed
 * with it), and one that just lost its name stays as long as a new one.
 */
function thinned(
	rows: Stamp[],
	options: {
		settings: NotesVersionsSettings;
		now: number;
		timeZone: string;
	},
): string[] {
	const { settings, now } = options;
	const gone = new Set(thinVersions(rows, options));
	for (const row of rows) {
		const beforeLoss =
			row.reason !== "edit" && now - row.at <= settings.dailyDays * DAY;
		const unnamed =
			row.unnamedAt !== null &&
			now - row.unnamedAt <= settings.keepAllHours * 3_600_000;
		if (beforeLoss || unnamed) gone.delete(row.id);
	}
	return [...gone];
}

export interface DbVersions {
	/** Whether the interval of the settings is over since the last copy of this database. */
	due(databaseId: string): boolean;
	/**
	 * Keeps a copy and returns its id. When the newest one is the same, that one stands for it (and counts as taken now).
	 * Throws when it cannot be saved.
	 */
	save(input: DbVersionInput): string;
	/** Newest content first. */
	list(databaseId: string): StoredDbVersion[];
	/** Throws NOT_FOUND. */
	get(databaseId: string, versionId: string): StoredDbVersion;
	/** Throws when there is no such version or the stored copy is not what was saved. */
	schema(databaseId: string, versionId: string): DbSchema;
	setName(databaseId: string, versionId: string, name: string | null): void;
	/** Removes what the settings no longer keep, one database per turn of the event loop. */
	thin(stopped: () => boolean): Promise<void>;
}

const COLUMNS = {
	id: noteDatabaseVersion.id,
	at: noteDatabaseVersion.at,
	device: noteDatabaseVersion.device,
	reason: noteDatabaseVersion.reason,
	name: noteDatabaseVersion.name,
	size: noteDatabaseVersion.size,
};

export function createDbVersions(deps: {
	db: Db;
	clock: () => number;
	settings: () => NotesVersionsSettings;
	timeZone?: string;
}): DbVersions {
	const { db, clock, settings } = deps;
	const timeZone = deps.timeZone ?? hostZone();

	const newest = (databaseId: string) =>
		db
			.select({
				id: noteDatabaseVersion.id,
				sha256: noteDatabaseVersion.sha256,
				name: noteDatabaseVersion.name,
				reason: noteDatabaseVersion.reason,
				keptAt: noteDatabaseVersion.keptAt,
			})
			.from(noteDatabaseVersion)
			.where(eq(noteDatabaseVersion.databaseId, databaseId))
			.orderBy(desc(noteDatabaseVersion.keptAt), desc(sql`rowid`))
			.limit(1)
			.get();

	const one = (databaseId: string, versionId: string) =>
		and(
			eq(noteDatabaseVersion.databaseId, databaseId),
			eq(noteDatabaseVersion.id, versionId),
		);

	const get = (databaseId: string, versionId: string): StoredDbVersion => {
		const found = db
			.select(COLUMNS)
			.from(noteDatabaseVersion)
			.where(one(databaseId, versionId))
			.get();
		if (!found) throw new NeoError("NOT_FOUND", "No such version");
		return found;
	};

	return {
		due(databaseId) {
			const last = newest(databaseId)?.keptAt;
			const now = clock();
			return (
				last === undefined ||
				now < last ||
				now - last >= settings().everyMinutes * 60_000
			);
		},

		save(input) {
			const json = canonicalContent(input.schema);
			const bytes = Buffer.from(json, "utf8");
			const sha256 = createHash("sha256").update(bytes).digest("hex");
			const keptAt = clock();
			const last = newest(input.databaseId);
			if (
				last?.sha256 === sha256 &&
				(input.name === undefined || last.name === null)
			) {
				db.update(noteDatabaseVersion)
					.set({
						keptAt,
						...(last.reason === "edit" ? { reason: input.reason } : {}),
						...(input.name ? { name: input.name } : {}),
					})
					.where(eq(noteDatabaseVersion.id, last.id))
					.run();
				return last.id;
			}
			const id = newId();
			db.insert(noteDatabaseVersion)
				.values({
					id,
					databaseId: input.databaseId,
					at: input.at,
					keptAt,
					device: input.device,
					reason: input.reason,
					name: input.name ?? null,
					content: gzipSync(bytes),
					sha256,
					size: bytes.byteLength,
				})
				.run();
			return id;
		},

		list(databaseId) {
			return db
				.select(COLUMNS)
				.from(noteDatabaseVersion)
				.where(eq(noteDatabaseVersion.databaseId, databaseId))
				.orderBy(desc(noteDatabaseVersion.at), desc(sql`rowid`))
				.all();
		},

		get,

		schema(databaseId, versionId) {
			const found = db
				.select({
					content: noteDatabaseVersion.content,
					sha256: noteDatabaseVersion.sha256,
				})
				.from(noteDatabaseVersion)
				.where(one(databaseId, versionId))
				.get();
			if (!found) throw new NeoError("NOT_FOUND", "No such version");
			try {
				const json = gunzipSync(found.content);
				if (createHash("sha256").update(json).digest("hex") === found.sha256)
					return JSON.parse(json.toString("utf8")) as DbSchema;
			} catch {
				// said below
			}
			throw new NeoError("UNAVAILABLE", "The stored version is damaged");
		},

		setName(databaseId, versionId, name) {
			get(databaseId, versionId);
			db.update(noteDatabaseVersion)
				.set({ name, unnamedAt: name === null ? clock() : null })
				.where(one(databaseId, versionId))
				.run();
		},

		async thin(stopped) {
			const value = db
				.select()
				.from(setting)
				.where(eq(setting.key, THINNED_KEY))
				.get()?.value;
			const kept = db
				.select({
					oldest: sql<number | null>`min(${noteDatabaseVersion.keptAt})`,
					newest: sql<number | null>`max(${noteDatabaseVersion.keptAt})`,
				})
				.from(noteDatabaseVersion)
				.where(gte(noteDatabaseVersion.keptAt, FIRST_VERSIONS))
				.get();
			const now = thinningClock(
				typeof value === "number" ? value : null,
				clock(),
				kept?.oldest,
				kept?.newest,
			);
			db.insert(setting)
				.values({ key: THINNED_KEY, value: now, updatedAt: clock() })
				.onConflictDoUpdate({
					target: setting.key,
					set: { value: now, updatedAt: clock() },
				})
				.run();
			const databases = db
				.selectDistinct({ id: noteDatabaseVersion.databaseId })
				.from(noteDatabaseVersion)
				.all();
			for (const { id } of databases) {
				if (stopped()) return;
				const rows = db
					.select({
						id: noteDatabaseVersion.id,
						at: noteDatabaseVersion.keptAt,
						name: noteDatabaseVersion.name,
						changedAt: noteDatabaseVersion.at,
						reason: noteDatabaseVersion.reason,
						unnamedAt: noteDatabaseVersion.unnamedAt,
					})
					.from(noteDatabaseVersion)
					.where(eq(noteDatabaseVersion.databaseId, id))
					.all();
				const gone = thinned(rows, { settings: settings(), now, timeZone });
				for (let i = 0; i < gone.length; i += 400)
					db.delete(noteDatabaseVersion)
						.where(inArray(noteDatabaseVersion.id, gone.slice(i, i + 400)))
						.run();
				await new Promise((resolve) => setImmediate(resolve));
			}
		},
	};
}
