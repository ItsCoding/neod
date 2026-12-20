import { z } from "zod";

// The backup copy of one page: a JSON file that holds the Plate/Slate node tree exactly as the editor has it, plus what the
// tree around it says about the page. Nothing in the content is interpreted, filtered or converted here, so whatever the
// editor can produce (colours, highlight, callouts, columns, equations, ...) survives, and a new editor feature never needs a
// change in this layer. The reader below is for restoring and for the backup writer's own checks of files it finds on the share:
// it treats the file as hostile (size, depth and node count are capped, only plain JSON data is accepted).

export const BACKUP_FORMAT = "neo-notes-page";
export const BACKUP_VERSION = 1;

/** A file larger than this is never read. */
export const MAX_BACKUP_BYTES = 64 * 1024 * 1024;
const MAX_DEPTH = 128;
const MAX_NODES = 2_000_000;
const MAX_FILES = 20_000;
/** Objects and arrays together; the content check below counts only objects, this bound is for the file as a whole. */
const MAX_CONTAINERS = 2 * MAX_NODES;
const MAX_TEXT = 1000;

const Id = z.string().regex(/^[a-z0-9]{12}$/);
const Epoch = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const BackupFileRef = z.object({
	id: Id,
	name: z.string().max(MAX_TEXT),
	storedName: z.string().max(MAX_TEXT),
	mime: z.string().max(200).optional(),
});
export type BackupFileRef = z.infer<typeof BackupFileRef>;

export const BackupAncestor = z.object({
	id: Id,
	title: z.string().max(MAX_TEXT),
});

/** The shape of the file. `content` is checked separately (`checkContent`): it is the editor's own tree. */
export const BackupFile = z.object({
	format: z.literal(BACKUP_FORMAT),
	/** A file of a newer format is refused, never half understood. */
	version: z.literal(BACKUP_VERSION),
	id: Id,
	title: z.string().max(MAX_TEXT),
	parentId: Id.nullable(),
	/** The folders above the page, outermost first: what a restore needs to rebuild the tree. */
	ancestors: z.array(BackupAncestor).max(64),
	tags: z.array(z.string().max(100)).max(100),
	createdAt: Epoch.nullable(),
	updatedAt: Epoch.nullable(),
	trashedAt: Epoch.nullable(),
	content: z.array(z.unknown()),
	files: z.array(BackupFileRef).max(MAX_FILES),
});
export type BackupFile = z.infer<typeof BackupFile>;

/** What a backup is made from. */
export interface BackupInput {
	id: string;
	title: string;
	parentId: string | null;
	ancestors: { id: string; title: string }[];
	tags: string[];
	createdAt: number | null;
	updatedAt: number | null;
	trashedAt: number | null;
	content: unknown[];
	files: BackupFileRef[];
}

/** JSON with the keys of every object in sorted order, so that the same content always gives the same bytes (and hash). */
function canonical(value: unknown, depth = 0): unknown {
	if (depth > MAX_DEPTH) throw new Error("The note is nested too deeply");
	if (Array.isArray(value)) return value.map((v) => canonical(v, depth + 1));
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value).sort()) {
			const v = (value as Record<string, unknown>)[key];
			if (v !== undefined) out[key] = canonical(v, depth + 1);
		}
		return out;
	}
	return value;
}

/** The text of a backup file. Ends with a newline. */
export function serializeBackup(input: BackupInput): string {
	const file: BackupFile = {
		format: BACKUP_FORMAT,
		version: BACKUP_VERSION,
		id: input.id,
		title: input.title,
		parentId: input.parentId,
		ancestors: input.ancestors,
		tags: input.tags,
		createdAt: input.createdAt,
		updatedAt: input.updatedAt,
		trashedAt: input.trashedAt,
		content: input.content,
		files: input.files,
	};
	return `${JSON.stringify(canonical(file))}\n`;
}

/**
 * The editor's node tree is accepted as it is, with limits: an array of objects, nested at most MAX_DEPTH deep, at most
 * MAX_NODES nodes, and nothing that JSON cannot carry. Throws on anything else.
 */
export function checkContent(content: unknown[]): void {
	let nodes = 0;
	const walk = (value: unknown, depth: number) => {
		if (depth > MAX_DEPTH) throw new Error("The note is nested too deeply");
		// slate-yjs stores an attribute that was set to undefined; JSON has no such value and the serializer drops it
		if (value === null || value === undefined) return;
		if (Array.isArray(value)) {
			for (const v of value) walk(v, depth + 1);
			return;
		}
		if (typeof value === "object") {
			if (++nodes > MAX_NODES) throw new Error("The note has too many nodes");
			for (const v of Object.values(value)) walk(v, depth + 1);
			return;
		}
		if (
			typeof value !== "string" &&
			typeof value !== "number" &&
			typeof value !== "boolean"
		)
			throw new Error("The note holds data that JSON cannot carry");
	};
	for (const top of content) {
		if (top === null || typeof top !== "object" || Array.isArray(top))
			throw new Error("A top-level node is not an object");
		walk(top, 1);
	}
}

/**
 * A cheap look at the text before it is parsed: counts objects and arrays and follows the nesting, so that a file made to
 * blow up memory (millions of `{}`) is refused without building it. Strings and escapes are skipped.
 */
function prescan(text: string): string | null {
	let depth = 0;
	let containers = 0;
	let inString = false;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (inString) {
			if (c === 92)
				i++; // backslash: the next character is part of the string
			else if (c === 34) inString = false;
		} else if (c === 34) inString = true;
		else if (c === 123 || c === 91) {
			if (++containers > MAX_CONTAINERS) return "The note has too many nodes";
			if (++depth > MAX_DEPTH + 4) return "The note is nested too deeply";
		} else if (c === 125 || c === 93) depth--;
	}
	return null;
}

/**
 * Whether the reader would accept the limits of a text the writer has just made (the container count, the nesting and the
 * number of attachments). The writer refuses a page that fails this, so it never leaves a file its own reader would refuse.
 */
export function checkReadable(text: string, files: number): void {
	if (files > MAX_FILES)
		throw new Error("The note links to too many attachments");
	const reason = prescan(text);
	if (reason !== null) throw new Error(reason);
}

export type ParsedBackup =
	{ ok: true; file: BackupFile } | { ok: false; reason: string };

/**
 * Reads a backup file from its bytes. Never throws: a file that is too large, not JSON, of another format or version, or whose
 * content is not a plain node tree is `{ ok: false }` with a reason. The content is returned exactly as it was written.
 */
export function parseBackup(bytes: Uint8Array | string): ParsedBackup {
	// the size is decided before anything is decoded or parsed (a string is measured in bytes, not in UTF-16 units)
	const length =
		typeof bytes === "string" ? Buffer.byteLength(bytes) : bytes.byteLength;
	if (length > MAX_BACKUP_BYTES)
		return { ok: false, reason: "The file is too large" };
	const text =
		typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes);
	const tooBig = prescan(text);
	if (tooBig !== null) return { ok: false, reason: tooBig };
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return { ok: false, reason: "The file is not JSON" };
	}
	const parsed = BackupFile.safeParse(raw);
	if (!parsed.success) {
		const version = (raw as { version?: unknown } | null)?.version;
		return {
			ok: false,
			reason:
				typeof version === "number" && version > BACKUP_VERSION
					? "The file is of a newer format"
					: "The file is not a Notes backup",
		};
	}
	try {
		checkContent(parsed.data.content);
	} catch (error) {
		return {
			ok: false,
			reason: error instanceof Error ? error.message : "Bad content",
		};
	}
	return { ok: true, file: parsed.data };
}

const FILE_URL_IN_TEXT = /\/api\/notes\/files\/([a-z0-9]{12})(?![a-z0-9])/g;

/** The ids of the attachments the content links to (any string that holds the attachment address), sorted, without repeats. */
export function attachmentIdsOf(content: unknown): string[] {
	const found = new Set<string>();
	const walk = (value: unknown, depth: number) => {
		if (depth > MAX_DEPTH) return;
		if (typeof value === "string") {
			for (const match of value.matchAll(FILE_URL_IN_TEXT))
				found.add(match[1] as string);
		} else if (Array.isArray(value)) {
			for (const v of value) walk(v, depth + 1);
		} else if (value !== null && typeof value === "object") {
			for (const v of Object.values(value)) walk(v, depth + 1);
		}
	};
	walk(content, 0);
	return [...found].sort();
}
