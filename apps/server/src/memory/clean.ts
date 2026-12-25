import { setImmediate as breathe } from "node:timers/promises";
import {
	blankAssignments,
	isSecretFile,
	MEMORY_FILE_MAX,
	MEMORY_FOLDER_MAX,
	MEMORY_NAME_MAX,
	MEMORY_TEXT_MAX,
	MEMORY_TITLE_MAX,
	type MemoryRow,
	printsEnvironment,
	programName,
	removeSecrets,
	touchesSecretFile,
	withoutSecretOutputs,
} from "@neo/shared";

// The second pass over everything a computer sends (the first ran there). Only what comes out of here is stored; what went
// in is not kept and not logged.

const SECRET_FILE = "[secret removed: secret file]";
/** After this much text, others get a turn: cleaning 2 MB takes about a second. */
const BREATH = 128 * 1024;
const LANE_MAX = 100;

/** At most `max` characters, never half of one. */
function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	const last = text.charCodeAt(max - 1);
	return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** What a secret file holds, shown by whatever brought it, then the secrets known by shape and name. */
const scrub = (text: string) => removeSecrets(withoutSecretOutputs(text)).text;

/** Names, folders and file paths hold no file's content: shapes and labels only. */
const clean = (text: string, max: number) =>
	clip(removeSecrets(text).text, max);

export const cleanTitle = (title: string) =>
	clip(scrub(title), MEMORY_TITLE_MAX);
export const cleanName = (name: string) => clean(name, MEMORY_NAME_MAX);
export const cleanFolder = (folder: string) => clean(folder, MEMORY_FOLDER_MAX);

/** The second pass over one row. Also run right before a row goes to a model. */
export function cleanRow(row: MemoryRow, now: number): MemoryRow {
	const { uuid, at, kind, file, lane } = row;
	let { text, output } = row;
	const secretFile = file !== undefined && isSecretFile(file);
	// a read is a name and a target, never a content; of a search in a secret file the names only
	if (kind === "read")
		text =
			secretFile || (/\s/.test(text) && touchesSecretFile(text))
				? ""
				: clip(text, MEMORY_FILE_MAX);
	if (kind === "change" && secretFile) {
		text = SECRET_FILE;
		output = undefined;
	}
	// decided here, not by the computer: it may not have dropped the output, or not said that it did
	const named = kind === "command" && touchesSecretFile(text);
	const leftOut =
		kind === "command" &&
		(row.outputLeftOut === true ||
			secretFile ||
			named ||
			printsEnvironment(text));
	if (leftOut) output = undefined;
	// a command that does more with a secret file than read it (a pure read comes as a read): its program's name only
	if (named) text = programName(text);
	const cleaned = kind === "read" ? removeSecrets(text).text : scrub(text);
	// the net for values that no file on the computer holds any more
	const cleanedOutput =
		output === undefined ? undefined : blankAssignments(scrub(output));
	const cut =
		row.cut === true ||
		cleaned.length > MEMORY_TEXT_MAX ||
		(cleanedOutput?.length ?? 0) > MEMORY_TEXT_MAX;
	return {
		uuid,
		at: Math.min(at, now),
		kind,
		text: clip(cleaned, MEMORY_TEXT_MAX),
		...(cleanedOutput === undefined
			? {}
			: { output: clip(cleanedOutput, MEMORY_TEXT_MAX) }),
		...(leftOut ? { outputLeftOut: true as const } : {}),
		...(file === undefined ? {} : { file: clean(file, MEMORY_FILE_MAX) }),
		...(cut ? { cut: true as const } : {}),
		...(lane === undefined ? {} : { lane: clean(lane, LANE_MAX) }),
		...(row.typed ? { typed: true as const } : {}),
	};
}

// The first line of a block of `fencedMemory`.
const OWN_BLOCK =
	/^\s*<neod-memory tag="[A-Za-z0-9_-]*" projects="[A-Za-z0-9_ -]*">\r?\n/;
const BLOCK_END = "</neod-memory>";

/**
 * A row without the blocks of neod's own notes it begins with, or null when nothing else is in it. neod puts them into a
 * conversation (at its start, and again after a compaction); they are never stored as what was said in it, so no fact and no
 * note is made of them a second time. A block the person wrote something before stays: it is theirs to quote.
 */
export function withoutOwnNotes(row: MemoryRow): MemoryRow | null {
	if (row.kind !== "message" && row.kind !== "answer") return row;
	let text = row.text;
	while (OWN_BLOCK.test(text)) {
		// no line inside a block can close it (`fencedMemory`); one that was cut off has no end and goes whole
		const end = text.indexOf(`\n${BLOCK_END}`);
		text =
			end < 0 ? "" : text.slice(end + BLOCK_END.length + 1).replace(/^\s+/, "");
	}
	if (text === row.text) return row;
	return text === "" ? null : { ...row, text };
}

export async function cleanRows(
	rows: MemoryRow[],
	now: number,
): Promise<MemoryRow[]> {
	const cleaned: MemoryRow[] = [];
	let since = 0;
	for (const row of rows) {
		const said = withoutOwnNotes(row);
		if (said) cleaned.push(cleanRow(said, now));
		since += row.text.length + (row.output?.length ?? 0);
		if (since >= BREATH) {
			since = 0;
			await breathe();
		}
	}
	return cleaned;
}
