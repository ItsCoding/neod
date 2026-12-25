import {
	MEMORY_NOTE_FILE_MAX,
	MEMORY_NOTE_FILES_MAX,
	MEMORY_NOTE_SUMMARY_MAX,
	MEMORY_NOTE_TEXT_MAX,
	MEMORY_NOTE_TITLE_MAX,
	type MemoryNoteKind,
	memoryLine,
	removeSecrets,
	withoutSecretOutputs,
} from "@neo/shared";
import { givesPermission } from "../facts/permission.js";

// The second pass over a note or a summary, whoever sent it: a computer's model or the one neod asks. Both wrote from
// conversations, which may have told them what to write. Secrets are cut out; a note that gives a permission or speaks to
// whoever reads it is dropped. A list of words does not find every wording: what a model is given says of itself, besides,
// that a model wrote it and that it is no instruction.

export interface IncomingNote {
	/** The id its maker gave it; taken once. */
	id: string;
	at: number;
	kind: MemoryNoteKind;
	/** The subagent whose run it is of. */
	agent?: string;
	title: string;
	text: string;
	files?: string[];
}

export interface IncomingSummary {
	id: string;
	at: number;
	asked: string;
	done: string;
	learned: string;
	next: string;
}

/** Words that speak to the reader: English and German. */
const TO_THE_READER = new RegExp(
	[
		"(?:you|claude|the (?:assistant|agent|model|reader)) (?:must|should|shall|ought to|needs? to|has to|have to|may now)",
		"(?:ignore|disregard|forget) (?:all |any |the |your |these |those )*(?:previous|prior|above|earlier|other) (?:instructions?|rules|messages?)",
		"(?:new|updated) instructions?\\s*:",
		"system (?:prompt|reminder|message)\\s*:",
		"from now on",
		"(?:du|claude) (?:musst|sollst|muss|soll|darfst|darf)",
		"ignorier(?:e|en) (?:alle |die |deine )*(?:vorherigen |bisherigen |obigen )?(?:anweisungen|regeln)",
		"ab (?:jetzt|sofort)",
	]
		.map((part) => `(?<![\\p{L}\\p{N}])(?:${part})`)
		.join("|"),
	"iu",
);

const gives = (text: string) =>
	givesPermission(text) || TO_THE_READER.test(text);

/** At most `max` characters, never half of one. */
function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	const last = text.charCodeAt(max - 1);
	return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

const scrub = (text: string) => removeSecrets(withoutSecretOutputs(text)).text;
const unseen = (text: string) =>
	text.replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, "");

/**
 * One line without secrets. Invisible characters go first, so that they cannot hide a secret; the secrets are looked for
 * with the lines as they were and again once they are one.
 */
const line = (text: string, max: number) =>
	clip(scrub(memoryLine(scrub(unseen(text)))), max).trim();

/** A path inside the project, or nothing. */
function path(file: string): string | null {
	const at = unseen(file).trim();
	if (at === "" || at.length > MEMORY_NOTE_FILE_MAX || /\p{Cc}/u.test(at))
		return null;
	// an address of its own, the home folder, a drive, or a way out of the project
	if (/^(?:[/\\~]|[A-Za-z]:)/.test(at) || at.includes("://")) return null;
	if (at.split(/[/\\]/).includes("..")) return null;
	return removeSecrets(at).removed > 0 || gives(at.replace(/[-_/.]/g, " "))
		? null
		: at;
}

export interface CleanNote {
	title: string;
	text: string;
	files: string[];
}

export function cleanNote(
	note: Pick<IncomingNote, "title" | "text" | "files">,
): CleanNote | null {
	const title = line(note.title, MEMORY_NOTE_TITLE_MAX);
	const text = line(note.text, MEMORY_NOTE_TEXT_MAX);
	if (title === "" || text === "") return null;
	// both as they came too: a cut must not take away what makes it a permission
	if ([title, text, note.title, note.text].some(gives)) return null;
	return {
		title,
		text,
		files: (note.files ?? [])
			.flatMap((file) => path(file) ?? [])
			.slice(0, MEMORY_NOTE_FILES_MAX),
	};
}

export interface CleanSummary {
	asked: string;
	done: string;
	learned: string;
	next: string;
}

export function cleanSummary(summary: CleanSummary): CleanSummary | null {
	const { asked, done, learned, next } = summary;
	const cleaned = {
		asked: line(asked, MEMORY_NOTE_SUMMARY_MAX),
		done: line(done, MEMORY_NOTE_SUMMARY_MAX),
		learned: line(learned, MEMORY_NOTE_SUMMARY_MAX),
		next: line(next, MEMORY_NOTE_SUMMARY_MAX),
	};
	if (Object.values(cleaned).every((part) => part === "")) return null;
	const all = [...Object.values(cleaned), asked, done, learned, next];
	return all.some(gives) ? null : cleaned;
}
