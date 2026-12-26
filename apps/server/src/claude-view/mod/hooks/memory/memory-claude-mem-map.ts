import {
	MEMORY_NOTE_FILE_MAX,
	MEMORY_NOTE_FILES_MAX,
	type MEMORY_NOTE_KINDS,
	MEMORY_NOTE_SUMMARY_MAX,
	MEMORY_NOTE_TEXT_MAX,
	MEMORY_NOTE_TITLE_MAX,
} from "./memory-note-clean.js";

// How what claude-mem holds becomes running notes and session summaries. Without a package, as the plugin does this on the
// computer and keeps a copy of this file. What claude-mem holds is content that a model wrote: it goes through the same
// gate and the same second pass as any note, and is never the owner's word.

/** A list value as claude-mem keeps it: JSON in a text, or a list already. */
type Listed = string | unknown[] | null;

/** One note as claude-mem's service answers it: the fields that are read. */
export interface ClaudeMemObservation {
	id: number;
	memory_session_id: string;
	project: string | null;
	type: string;
	title: string | null;
	subtitle: string | null;
	narrative: string | null;
	text: string | null;
	facts: Listed;
	files_read: Listed;
	files_modified: Listed;
	content_hash: string;
	created_at_epoch: number;
}

/** One session summary as claude-mem's service answers it: the fields that are read. */
export interface ClaudeMemSummary {
	id: number;
	/** Claude Code's id of the session. */
	session_id: string;
	project: string | null;
	request: string | null;
	completed: string | null;
	learned: string | null;
	next_steps: string | null;
	created_at_epoch: number;
}

const object = (value: unknown): Record<string, unknown> | null =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;

const words = (value: unknown) => value === null || typeof value === "string";
const listed = (value: unknown) => words(value) || Array.isArray(value);
const whole = (value: unknown) => Number.isSafeInteger(value);
const epoch = (value: unknown) =>
	typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Every field that is read is there and of its kind; more may come. */
export function isObservation(value: unknown): value is ClaudeMemObservation {
	const o = object(value);
	return (
		o !== null &&
		whole(o.id) &&
		typeof o.memory_session_id === "string" &&
		typeof o.type === "string" &&
		typeof o.content_hash === "string" &&
		o.content_hash !== "" &&
		epoch(o.created_at_epoch) &&
		[o.project, o.title, o.subtitle, o.narrative, o.text].every(words) &&
		[o.facts, o.files_read, o.files_modified].every(listed)
	);
}

export function isSummary(value: unknown): value is ClaudeMemSummary {
	const s = object(value);
	return (
		s !== null &&
		whole(s.id) &&
		typeof s.session_id === "string" &&
		epoch(s.created_at_epoch) &&
		[s.project, s.request, s.completed, s.learned, s.next_steps].every(words)
	);
}

export type ClaudeMemNoteKind = (typeof MEMORY_NOTE_KINDS)[number];

export interface ClaudeMemMappedNote {
	kind: ClaudeMemNoteKind;
	title: string;
	text: string;
	files: string[];
	at: number;
}

export interface ClaudeMemMappedSummary {
	asked: string;
	done: string;
	learned: string;
	next: string;
	at: number;
}

/** Why something is not imported: a note about how the person works, or nothing in it. */
export type MemoryImportLeft = "kind" | "empty";

const KINDS: Record<string, ClaudeMemNoteKind> = {
	change: "change",
	feature: "change",
	refactor: "change",
	discovery: "found",
	insight: "found",
	pattern_recognition: "found",
	investigation: "found",
	decision: "decision",
	commitment: "decision",
	bugfix: "problem",
	fix: "problem",
	security_note: "problem",
	security_alert: "problem",
};

/** Epochs below this are seconds: claude-mem has rows of both units. */
const MILLIS_FLOOR = 100_000_000_000;

export const claudeMemMillis = (at: number) =>
	Math.trunc(at < MILLIS_FLOOR ? at * 1000 : at);

const oneLine = (text: string | null) =>
	(text ?? "").replace(/[\p{Cc}\s]+/gu, " ").trim();

/** At most `max` characters: cut at a word where one ends late enough, with "…". Never half a character. */
function cut(text: string, max: number): string {
	if (text.length <= max) return text;
	let kept = text.slice(0, max - 1);
	const last = kept.charCodeAt(kept.length - 1);
	if (last >= 0xd800 && last <= 0xdbff) kept = kept.slice(0, -1);
	if (!/\s/.test(text.charAt(kept.length))) {
		const space = /\s+\S*$/.exec(kept);
		if (space && space.index > max / 2) kept = kept.slice(0, space.index);
	}
	return `${kept.trimEnd()}…`;
}

/** The texts of a list; anything that is not a list of them is nothing. */
export function claudeMemTexts(value: Listed): string[] {
	let list: unknown = value;
	if (typeof value === "string")
		try {
			list = JSON.parse(value);
		} catch {
			return [];
		}
	return Array.isArray(list)
		? list.filter((entry): entry is string => typeof entry === "string")
		: [];
}

const slashed = (path: string) => path.replaceAll("\\", "/");
const DRIVE = /^[A-Za-z]:/;

/** The path of `file` below the folder `root`, or null when it is not inside it. A relative path is taken as below it. */
function inside(file: string, root: string): string | null {
	if (/\p{Cc}/u.test(file) || file.includes("://")) return null;
	let path = slashed(file.trim());
	if (path.startsWith("~")) return null;
	if (path.startsWith("/") || DRIVE.test(path)) {
		const folder = slashed(root).replace(/\/+$/, "");
		if (folder === "") return null;
		// Windows does not tell capitals apart
		const fold = DRIVE.test(folder)
			? (text: string) => text.toLowerCase()
			: (text: string) => text;
		if (!fold(path).startsWith(`${fold(folder)}/`)) return null;
		path = path.slice(folder.length + 1);
	}
	const parts = path.split("/").filter((part) => part !== "" && part !== ".");
	if (parts.includes("..")) return null;
	const relative = parts.join("/");
	return relative === "" || relative.length > MEMORY_NOTE_FILE_MAX
		? null
		: relative;
}

/**
 * One note of claude-mem as a note of neod. `root`: the folder of its project on that computer, for the files; "" when it is
 * not known, and only relative paths stay.
 */
export function mapObservation(
	observation: ClaudeMemObservation,
	root: string,
): ClaudeMemMappedNote | { left: MemoryImportLeft } {
	const kind = Object.hasOwn(KINDS, observation.type)
		? KINDS[observation.type]
		: undefined;
	if (!kind) return { left: "kind" };
	const title = cut(
		[oneLine(observation.title), oneLine(observation.subtitle)]
			.filter((part) => part !== "")
			.join(": "),
		MEMORY_NOTE_TITLE_MAX,
	);
	const body = observation.narrative?.trim() || observation.text?.trim() || "";
	const facts = claudeMemTexts(observation.facts).flatMap((fact) => {
		const line = oneLine(fact);
		return line === "" ? [] : [`- ${line}`];
	});
	const text = cut(
		[body, ...facts].filter((part) => part !== "").join("\n"),
		MEMORY_NOTE_TEXT_MAX,
	);
	if (title === "" || text === "") return { left: "empty" };
	const files = [
		...claudeMemTexts(observation.files_modified),
		...claudeMemTexts(observation.files_read),
	].flatMap((file) => inside(file, root) ?? []);
	return {
		kind,
		title,
		text,
		files: [...new Set(files)].slice(0, MEMORY_NOTE_FILES_MAX),
		at: claudeMemMillis(observation.created_at_epoch),
	};
}

export function mapSummary(
	summary: ClaudeMemSummary,
): ClaudeMemMappedSummary | { left: MemoryImportLeft } {
	const part = (text: string | null) =>
		cut(oneLine(text), MEMORY_NOTE_SUMMARY_MAX);
	const parts = {
		asked: part(summary.request),
		done: part(summary.completed),
		learned: part(summary.learned),
		next: part(summary.next_steps),
	};
	if (Object.values(parts).every((value) => value === ""))
		return { left: "empty" };
	return { ...parts, at: claudeMemMillis(summary.created_at_epoch) };
}
