// What a session is told at its start: the notes neod built of this project, handed to the model beside the first prompt. It
// is content of the conversation, never part of the system prompt, and it is not sent back to neod. neod is asked again
// after a compaction.

import { type FileNote, fileNotes } from "./file-hint.js";
import type { SummaryRequest } from "./memory.js";
import { MEMORY_NOTE_QUOTE_MAX } from "./memory-note-clean.js";
import type { ToldDecision } from "./memory-told.js";
import { attended, post, type Runtime, tellableFolder } from "./send.js";
import type { Api } from "./state.js";

/** How long the first prompt waits for it. */
const WAIT_MS = 2_000;
const SUMMARY_MAX = 4_000;
/** The facts and the running notes together. */
const TOLD_MAX = 8_000;
const DECISIONS_MAX = 20;
const LINES_MAX = 200;

/** What neod tells a session of this folder: "" for what it has not. */
export interface Told {
	/** neod's id of the folder's project. */
	project: string;
	/** neod's answer for the folder is "Only facts": no words of its conversations come back. */
	factsOnly: boolean;
	facts: string;
	/** The facts of this computer alone. */
	own: string;
	/** The running notes of earlier sessions. */
	notes: string;
	/** Of the notes the computer named: those the owner deleted. */
	gone: string[];
	/** With running notes: the one block of a start and its parts. Absent: a neod that does not say it. */
	form?: Form;
}

export interface Form {
	/** The block of a session's start, "" where there is nothing. */
	text: string;
	/** How many notes and decisions stand in it. */
	notes: number;
	decisions: number;
	said: ToldDecision[];
	facts: string[];
	own: string[];
	files: Map<string, FileNote[]>;
}

const count = (value: unknown): number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0
		? value
		: 0;

const lines = (value: unknown): string[] =>
	(Array.isArray(value) ? value : [])
		.filter(
			(line): line is string =>
				typeof line === "string" && line.length <= SUMMARY_MAX,
		)
		.slice(0, LINES_MAX);

/** A note's id, as a computer makes them. */
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What neod said the developer decided; what of it may be told is judged where it is told. */
const decisions = (value: unknown): ToldDecision[] =>
	(Array.isArray(value) ? value : [])
		.flatMap((entry) => {
			const { at, quote, number, note } = (entry ?? {}) as Record<
				string,
				unknown
			>;
			return typeof at === "number" &&
				typeof quote === "string" &&
				quote.length <= MEMORY_NOTE_QUOTE_MAX
				? [
						{
							at,
							quote,
							...(count(number) ? { number: count(number) } : {}),
							...(typeof note === "string" && ID.test(note) ? { note } : {}),
						},
					]
				: [];
		})
		.slice(0, DECISIONS_MAX);

function formOf(value: unknown): Form | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const form = value as Record<string, unknown>;
	return {
		text: fenced(form.text, TOLD_MAX),
		notes: count(form.notes),
		decisions: count(form.decisions),
		said: decisions(form.said),
		facts: lines(form.facts),
		own: lines(form.own),
		files: fileNotes(form.files),
	};
}

/** The table of the files' notes as neod said it now; what had its line is not told again. */
export function heardFiles(
	rt: Runtime,
	localId: string,
	{ project, form }: Told,
): void {
	rt.hints = {
		localId,
		project,
		files: form?.files ?? new Map(),
		said: rt.hints?.localId === localId ? rt.hints.said : new Set<string>(),
	};
}

/** The line a person sees of what Claude was given. */
export function toldLine(
	counts: { notes: number; decisions: number },
	otherwise: string,
	after = "",
): string {
	const of = (many: number, word: string) =>
		many > 0 ? [`${many} ${word}${many === 1 ? "" : "s"}`] : [];
	const what = [
		...of(counts.notes, "note"),
		...of(counts.decisions, "decision"),
	].join(" and ");
	return `neod gave Claude ${what || otherwise}${after}`;
}

export const REFUSED_ROW =
	"neod’s memory was not given to Claude: another plugin or a policy refused it.";

/**
 * Adds what Claude is given to the conversation as a row a person sees as one line and can open. False where this Claude
 * Code takes no such row. A row another plugin or a policy refuses is not given another way: a line says so.
 */
export async function tellRow(
	$: Api,
	line: string,
	text: string,
): Promise<boolean> {
	try {
		// written at the call: Claude Code takes a row's name only as a literal it reads there
		const added = (await $.session.append({
			message: {
				type: "user",
				name: "neo.memory",
				content: [
					{ type: "text", text: line },
					{ type: "text", text },
				],
			},
		})) as { deny?: unknown } | undefined;
		if (added?.deny !== undefined) $.ui.log(REFUSED_ROW);
		return true;
	} catch {
		return false;
	}
}

const fenced = (text: unknown, max: number): string =>
	typeof text === "string" &&
	text.startsWith("<neod-memory ") &&
	text.length <= max
		? text
		: "";

/**
 * Asks neod what it tells of a folder now. "nothing": it tells this computer nothing of it. Undefined: it cannot be asked.
 * Also says which project of neod the folder is.
 */
export async function askNow(
	$: Api,
	rt: Runtime,
	localId: string,
	had?: SummaryRequest["had"],
	/** For a note call: only what that needs. */
	brief?: boolean,
): Promise<Told | "nothing" | undefined> {
	const request: SummaryRequest = {
		v: 1,
		localId,
		...(had ? { had } : {}),
		// only a neod that keeps the developer's words knows the field
		...(brief && rt.noting.quotes ? { brief: true as const } : {}),
	};
	const reply = await post($, rt, "summary", { ...request });
	if (reply.why === "refused" || reply.why === "blocked") return "nothing";
	if (reply.why !== "ok") return;
	const { text, own, notes, gone, project } = reply.data;
	if (typeof project !== "string") return "nothing";
	if (localId === rt.open) rt.project = { localId, id: project };
	const facts = fenced(text, SUMMARY_MAX);
	const form = formOf(reply.data.form);
	// for the next note call, which may name one of them; none where this answer holds no notes
	rt.decided.set(localId, form?.said ?? []);
	return {
		project,
		factsOnly: reply.data.answer === "facts",
		facts,
		own: fenced(own, SUMMARY_MAX),
		notes: fenced(notes, TOLD_MAX - (facts ? facts.length + 1 : 0)),
		form,
		gone: Array.isArray(gone)
			? gone.filter((id): id is string => typeof id === "string")
			: [],
	};
}

/** The id neod gave the folder's project; undefined while neod cannot be asked. */
export async function projectOf(
	$: Api,
	rt: Runtime,
	localId: string,
): Promise<string | undefined> {
	if (rt.project?.localId === localId) return rt.project.id;
	const told = await askNow($, rt, localId);
	return told && told !== "nothing" ? told.project : undefined;
}

/** Asks ahead of the first prompt, where the session's start gave up waiting and neod answers after all. */
export async function askAhead($: Api, rt: Runtime): Promise<void> {
	const localId = await tellableFolder($, rt);
	if (!localId || rt.told) return;
	const told = await askNow($, rt, localId).catch(() => undefined);
	if (told && told !== "nothing")
		rt.ahead = { localId, told, at: await $.clock.now() };
}

/** So long an answer that came in late still stands; what it names may be deleted or replaced afterwards. */
const AHEAD_MS = 5 * 60_000;

/**
 * What the session is told at its first prompt, and the line a person sees of it, once; undefined when there is nothing or
 * neod does not answer in time.
 */
export async function startContext(
	$: Api,
	rt: Runtime,
): Promise<{ line: string; text: string } | undefined> {
	if (rt.told) return;
	// where nobody is at the prompt, the session's start used a part of the wait already
	const wait = attended(rt) ? WAIT_MS : rt.waitLeft;
	// with no wait left there is the first prompt alone: what is not there by then is not given later
	if (wait <= 0) rt.told = true;
	const localId = await tellableFolder($, rt);
	if (!localId) return;
	rt.told = true;
	let timer: { cancel: () => void } | undefined;
	// with no wait left: what neod has answered since the start, if it is there by now and not old
	const now = await $.clock.now();
	const told =
		wait <= 0
			? rt.ahead?.localId === localId && now - rt.ahead.at <= AHEAD_MS
				? rt.ahead.told
				: undefined
			: await Promise.race([
					askNow($, rt, localId).catch(() => undefined),
					new Promise<undefined>((resolve) => {
						timer = $.clock.after(wait, () => resolve(undefined));
					}),
				]);
	timer?.cancel();
	if (!told || told === "nothing") return;
	heardFiles(rt, localId, told);
	const { form } = told;
	// given again after a compaction of this session, should neod not answer then
	if (told.own)
		rt.noting.facts = {
			session: await $.session.id(),
			localId,
			own: told.own,
			lines: form?.own ?? [],
		};
	const text =
		form?.text || [told.facts, told.notes].filter(Boolean).join("\n");
	if (!text) return;
	const factsOnly = form?.text
		? form.facts.length > 0 && !form.text.includes("\nLast session (")
		: !told.notes;
	const line = toldLine(
		form?.text ? form : { notes: 0, decisions: 0 },
		factsOnly ? "the project’s facts" : "the project’s notes",
	);
	return { line, text };
}
