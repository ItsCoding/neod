// A file Claude opens that has notes: their numbers and titles stand beside what it reads, once for each file in a loop,
// only in a project answered Yes. From what the session holds already, neod's table of its start and this session's own
// notes: nothing is asked of neod while a tool waits.

import { type HintNote, hintText } from "./memory-told.js";
import { noteKey, readNotes, replacedIds, standing } from "./note-store.js";
import { type Runtime, tellableFolder, workedIn } from "./send.js";
import { type Api, inside, loadProjects, randomId } from "./state.js";

/** A note neod names for a file. */
export interface FileNote {
	/** Its short number in the project. */
	n: number;
	kind: HintNote["kind"];
	title: string;
}

export interface Hints {
	localId: string;
	/** neod's id of the project. */
	project: string;
	/** By the file's path within the project, newest note first. */
	files: Map<string, FileNote[]>;
	/** Loop and file that had theirs. */
	said: Set<string>;
}

/** How many file lines one loop gets, and all loops of a session together: each stays in the conversation. */
const LINES_LOOP = 20;
const LINES_SESSION = 40;
const KINDS = ["change", "found", "decision", "problem", "how-it-works"];
const FILES_MAX = 100;
const TITLE_MAX = 120;

/** neod's table as it came; what is not of its shape is not taken. */
export function fileNotes(value: unknown): Map<string, FileNote[]> {
	const files = new Map<string, FileNote[]>();
	for (const entry of Array.isArray(value) ? value.slice(0, FILES_MAX) : []) {
		const { file, notes } = (entry ?? {}) as {
			file?: unknown;
			notes?: unknown;
		};
		if (typeof file !== "string" || !Array.isArray(notes)) continue;
		files.set(
			file,
			notes.filter((note): note is FileNote => {
				const { n, kind, title } = (note ?? {}) as Partial<FileNote>;
				return (
					typeof n === "number" &&
					Number.isInteger(n) &&
					n > 0 &&
					KINDS.includes(kind as string) &&
					typeof title === "string" &&
					title.length <= TITLE_MAX
				);
			}),
		);
	}
	return files;
}

/** `path` within the project that has these folders, with `/`; undefined where it lies in none. */
function within(roots: readonly string[], path: string): string | undefined {
	const full = path.replaceAll("\\", "/");
	const root = roots.find((r) => inside(full, r));
	if (!root) return;
	return full.slice(root.replaceAll("\\", "/").replace(/\/+$/, "").length + 1);
}

/** This session's own notes of a file, newest first, and the numbers of those its notes took the place of. */
async function own($: Api, hints: Hints, file: string) {
	const entry = await readNotes(
		$,
		noteKey(hints.localId, await $.session.id()),
	);
	if (!entry) return { notes: [], replaced: new Set<number>() };
	const notes = standing(entry)
		.filter((note) => note.files?.includes(file))
		.flatMap(({ kind, title, number }) =>
			title && number ? [{ kind, title, n: number }] : [],
		)
		.reverse();
	const gone = replacedIds(entry);
	const replaced = new Set(
		entry.notes.flatMap((note) =>
			gone.has(note.id) && note.number ? [note.number] : [],
		),
	);
	return { notes, replaced };
}

/** What goes beside the result of reading `path`; "" for nothing. */
export async function hintFor(
	$: Api,
	rt: Runtime,
	path: string,
	agentId: string | undefined,
): Promise<string> {
	const hints = rt.hints;
	if (!hints || !rt.noting.on) return "";
	const project = (await loadProjects($))[hints.localId];
	const file = project && within(project.roots, path);
	if (!file) return "";
	const agent = agentId ?? "";
	const loop = `${agent}\n${file}`;
	const given = rt.fileLines.get(agent) ?? 0;
	const inAll = [...rt.fileLines.values()].reduce((sum, n) => sum + n, 0);
	if (hints.said.has(loop) || given >= LINES_LOOP || inAll >= LINES_SESSION)
		return "";
	// marked before anything more is waited for: two reads of a file side by side give one line
	hints.said.add(loop);
	rt.fileLines.set(agent, given + 1);
	let line = "";
	try {
		line = await lineFor($, rt, hints, file);
	} finally {
		if (!line) {
			hints.said.delete(loop);
			rt.fileLines.set(agent, (rt.fileLines.get(agent) ?? 1) - 1);
		}
	}
	return line;
}

async function lineFor(
	$: Api,
	rt: Runtime,
	hints: Hints,
	file: string,
): Promise<string> {
	const { notes, replaced } = await own($, hints, file);
	const known = new Set(notes.map((note) => note.n));
	const all = [
		...notes,
		...(hints.files.get(file) ?? []).filter(
			(note) => !known.has(note.n) && !replaced.has(note.n),
		),
	];
	if (all.length === 0) return "";
	// the answer as it is now, not as it was at the start
	if ((await tellableFolder($, rt)) !== hints.localId) return "";
	if ((await loadProjects($))[hints.localId]?.answer !== "yes") return "";
	const working = (await workedIn($, rt)).localId;
	return hintText(
		randomId().slice(0, 8),
		[hints.project],
		all.map(({ kind, title, n }) => ({ kind, title, number: n })),
		working === hints.localId ? undefined : hints.project,
	);
}
