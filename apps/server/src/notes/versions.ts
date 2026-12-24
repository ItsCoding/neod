import { createHash, randomInt } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import {
	NOTES_VERSION_MAX_DEPTH,
	NOTES_VERSIONS_DEFAULTS,
	NotesVersionsSettings,
	type NotesVersionsState,
	type NoteVersionInfo,
	type NoteVersionReason,
	thinningClock,
	thinVersions,
} from "@neo/shared";
import { desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	noteLastEdit,
	noteVersion,
	noteVersionRemoved,
	setting,
} from "../db/schema.js";
import { attachmentIdsOf } from "./backup-format.js";

// The kept versions of pages in the database: each is a full copy of its own (compaction deletes old Yjs updates). Nothing
// here ever touches a page. When a version is taken is in `version-keeper.ts`.

const SETTING_KEY = "notes.versions";
/** The "now" the last thinning went by (see `thinningClock`). */
const THINNED_KEY = "notes.versions.thinnedAt";
/** No version is older than this: an earlier time comes from a clock that was wrong, and thinning does not start there. */
const FIRST_VERSIONS = Date.UTC(2026, 0, 1);
/** How long it is remembered that a version was thinned, for the copy of it in the storage. */
const REMEMBER_REMOVED_MS = 90 * 24 * 3_600_000;
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

const newId = (): string =>
	Array.from(
		{ length: 12 },
		() => ID_ALPHABET[randomInt(ID_ALPHABET.length)],
	).join("");

function sorted(value: unknown, depth = 0): unknown {
	if (depth > NOTES_VERSION_MAX_DEPTH)
		throw new Error("The note is nested too deeply");
	if (Array.isArray(value)) return value.map((v) => sorted(v, depth + 1));
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value).sort()) {
			const v = (value as Record<string, unknown>)[key];
			if (v !== undefined) out[key] = sorted(v, depth + 1);
		}
		return out;
	}
	return value;
}

/** A page's blocks as JSON with sorted keys, the form `content` has in the JSON backup. */
export const canonicalContent = (content: unknown): string =>
	JSON.stringify(sorted(content));

/** Blocks of text: with nothing written in them there is nothing to see. */
const PLAIN = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6"]);

/**
 * Whether a page has no visible content: nothing, or only empty paragraphs and headings (a page nothing was written on is
 * a bare text outside any block). A list item, a divider, a picture or an empty table can be seen.
 */
export function isBlankPage(blocks: readonly unknown[]): boolean {
	const stack = [...blocks];
	while (stack.length > 0) {
		const node = stack.pop() as {
			type?: unknown;
			text?: unknown;
			children?: unknown;
			listStyleType?: unknown;
		};
		if (typeof node?.text === "string") {
			if (node.text.trim() !== "") return false;
		} else if (
			!PLAIN.has(node?.type as string) ||
			node.listStyleType !== undefined ||
			!Array.isArray(node.children)
		)
			return false;
		else stack.push(...node.children);
	}
	return true;
}

export interface VersionInput {
	noteId: string;
	/** When this content was last changed. */
	at: number;
	/** `login_device.id`, "assistant", or "" when it is not known. */
	device: string;
	reason: NoteVersionReason;
	name?: string;
	/** `canonicalContent` of the page's blocks. */
	json: string;
}

/** A version as stored: `device` is the id, not yet the device's name. */
export type StoredVersion = Omit<NoteVersionInfo, "device"> & {
	device: string;
};

export interface NoteVersions {
	clock(): number;
	settings(): NotesVersionsSettings;
	setSettings(settings: NotesVersionsSettings): void;
	state(): NotesVersionsState;
	/** Newest content first. */
	list(noteId: string): StoredVersion[];
	get(id: string): StoredVersion | undefined;
	/** The blocks of a version. Throws when the stored copy is not what was saved. */
	content(id: string): unknown[];
	/**
	 * Keeps a copy and returns its id. When the newest version of the page already has this content, that one stands for it
	 * (and counts as taken now): without a name, or by getting the name if it had none. Throws when it cannot be saved.
	 */
	save(input: VersionInput): string;
	setName(id: string, name: string | null): void;
	count(noteIds: readonly string[]): { count: number; named: number };
	/** When the content of a page was changed last, and by which device; undefined when neod has not seen a change. */
	lastEdit(noteId: string): { at: number; device: string } | undefined;
	setLastEdit(noteId: string, edit: { at: number; device: string }): void;
	/** Removes what the settings no longer keep, one page per turn of the event loop. Returns how many went. */
	thin(): Promise<number>;
}

const COLUMNS = {
	id: noteVersion.id,
	noteId: noteVersion.noteId,
	at: noteVersion.at,
	device: noteVersion.device,
	reason: noteVersion.reason,
	name: noteVersion.name,
	size: noteVersion.size,
};

export function createNoteVersions(deps: {
	db: Db;
	clock: () => number;
	timeZone?: string;
}): NoteVersions {
	const { db, clock } = deps;
	const timeZone =
		deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
	let cached: NotesVersionsSettings | undefined;
	let thinning: Promise<number> | null = null;

	const readSetting = (key: string): unknown =>
		db.select().from(setting).where(eq(setting.key, key)).get()?.value;
	const writeSetting = (key: string, value: unknown) => {
		const updatedAt = clock();
		db.insert(setting)
			.values({ key, value, updatedAt })
			.onConflictDoUpdate({ target: setting.key, set: { value, updatedAt } })
			.run();
	};

	const settings = (): NotesVersionsSettings => {
		if (cached) return cached;
		const parsed = NotesVersionsSettings.safeParse(readSetting(SETTING_KEY));
		cached = parsed.success ? parsed.data : NOTES_VERSIONS_DEFAULTS;
		return cached;
	};

	const thinNow = async (): Promise<number> => {
		const previous = readSetting(THINNED_KEY);
		const kept = db
			.select({
				oldest: sql<number | null>`min(${noteVersion.keptAt})`,
				newest: sql<number | null>`max(${noteVersion.keptAt})`,
			})
			.from(noteVersion)
			.where(gte(noteVersion.keptAt, FIRST_VERSIONS))
			.get();
		const now = thinningClock(
			typeof previous === "number" ? previous : null,
			clock(),
			kept?.oldest,
			kept?.newest,
		);
		writeSetting(THINNED_KEY, now);
		db.delete(noteVersionRemoved)
			.where(lt(noteVersionRemoved.removedAt, now - REMEMBER_REMOVED_MS))
			.run();
		const pages = db
			.selectDistinct({ noteId: noteVersion.noteId })
			.from(noteVersion)
			.all();
		let removed = 0;
		for (const { noteId } of pages) {
			const rows = db
				.select({
					id: noteVersion.id,
					at: noteVersion.keptAt,
					name: noteVersion.name,
					changedAt: noteVersion.at,
					reason: noteVersion.reason,
					unnamedAt: noteVersion.unnamedAt,
				})
				.from(noteVersion)
				.where(eq(noteVersion.noteId, noteId))
				.all();
			const gone = thinVersions(rows, {
				settings: settings(),
				now,
				timeZone,
			});
			for (let i = 0; i < gone.length; i += 400) {
				const part = gone.slice(i, i + 400);
				removed += db.transaction((tx) => {
					// Recorded together with the delete: the storage copy goes only for an id in there.
					tx.insert(noteVersionRemoved)
						.values(part.map((id) => ({ id, removedAt: clock() })))
						.onConflictDoNothing()
						.run();
					return tx
						.delete(noteVersion)
						.where(inArray(noteVersion.id, part))
						.run().changes;
				});
			}
			await new Promise((resolve) => setImmediate(resolve));
		}
		return removed;
	};

	return {
		clock,
		settings,

		setSettings(next) {
			const value = NotesVersionsSettings.parse(next);
			writeSetting(SETTING_KEY, value);
			cached = value;
		},

		state() {
			const sums = db
				.select({
					bytes: sql<number>`coalesce(sum(length(${noteVersion.content})), 0)`,
					versions: sql<number>`count(*)`,
					pages: sql<number>`count(distinct ${noteVersion.noteId})`,
					named: sql<number>`count(${noteVersion.name})`,
				})
				.from(noteVersion)
				.get();
			return {
				settings: settings(),
				bytes: sums?.bytes ?? 0,
				versions: sums?.versions ?? 0,
				pages: sums?.pages ?? 0,
				named: sums?.named ?? 0,
			};
		},

		list(noteId) {
			return db
				.select(COLUMNS)
				.from(noteVersion)
				.where(eq(noteVersion.noteId, noteId))
				.orderBy(desc(noteVersion.at), desc(sql`rowid`))
				.all();
		},

		get(id) {
			return db
				.select(COLUMNS)
				.from(noteVersion)
				.where(eq(noteVersion.id, id))
				.get();
		},

		content(id) {
			const row = db
				.select({ content: noteVersion.content, sha256: noteVersion.sha256 })
				.from(noteVersion)
				.where(eq(noteVersion.id, id))
				.get();
			if (!row) throw new Error("no such version");
			const json = gunzipSync(row.content);
			if (createHash("sha256").update(json).digest("hex") !== row.sha256)
				throw new Error("the stored version is damaged");
			return JSON.parse(json.toString("utf8")) as unknown[];
		},

		save(input) {
			const bytes = Buffer.from(input.json, "utf8");
			const sha256 = createHash("sha256").update(bytes).digest("hex");
			const keptAt = clock();
			const newest = db
				.select({
					id: noteVersion.id,
					sha256: noteVersion.sha256,
					name: noteVersion.name,
					reason: noteVersion.reason,
				})
				.from(noteVersion)
				.where(eq(noteVersion.noteId, input.noteId))
				.orderBy(desc(noteVersion.keptAt), desc(sql`rowid`))
				.limit(1)
				.get();
			if (
				newest?.sha256 === sha256 &&
				(input.name === undefined || newest.name === null)
			) {
				db.update(noteVersion)
					.set({
						keptAt,
						// The one that stands for it is kept as long as the copy asked for now would be.
						...(newest.reason === "edit" ? { reason: input.reason } : {}),
						...(input.name ? { name: input.name } : {}),
					})
					.where(eq(noteVersion.id, newest.id))
					.run();
				return newest.id;
			}
			const id = newId();
			db.insert(noteVersion)
				.values({
					id,
					noteId: input.noteId,
					at: input.at,
					keptAt,
					device: input.device,
					reason: input.reason,
					name: input.name ?? null,
					content: gzipSync(bytes),
					sha256,
					size: bytes.byteLength,
					fileIds: attachmentIdsOf(JSON.parse(input.json)),
				})
				.run();
			return id;
		},

		setName(id, name) {
			db.update(noteVersion)
				// Its place in time stays; thinning leaves one that just lost its name for a while.
				.set({ name, unnamedAt: name === null ? clock() : null })
				.where(eq(noteVersion.id, id))
				.run();
		},

		count(noteIds) {
			const total = { count: 0, named: 0 };
			for (let i = 0; i < noteIds.length; i += 400) {
				const part = db
					.select({
						count: sql<number>`count(*)`,
						named: sql<number>`count(${noteVersion.name})`,
					})
					.from(noteVersion)
					.where(inArray(noteVersion.noteId, noteIds.slice(i, i + 400)))
					.get();
				total.count += part?.count ?? 0;
				total.named += part?.named ?? 0;
			}
			return total;
		},

		lastEdit(noteId) {
			return db
				.select({ at: noteLastEdit.at, device: noteLastEdit.device })
				.from(noteLastEdit)
				.where(eq(noteLastEdit.noteId, noteId))
				.get();
		},

		setLastEdit(noteId, edit) {
			db.insert(noteLastEdit)
				.values({ noteId, ...edit })
				.onConflictDoUpdate({ target: noteLastEdit.noteId, set: edit })
				.run();
		},

		thin() {
			thinning ??= thinNow().finally(() => {
				thinning = null;
			});
			return thinning;
		},
	};
}
