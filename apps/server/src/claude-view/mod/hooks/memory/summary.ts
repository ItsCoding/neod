// What a session is told at its start: the notes neod built of this project, handed to the model beside the first prompt. It
// is content of the conversation, never part of the system prompt, and it is not sent back to neod. neod is asked again
// after a compaction.

import type { SummaryRequest } from "./memory.js";
import { approvedFolder, post, type Runtime } from "./send.js";
import type { Api } from "./state.js";

/** How long the first prompt waits for it. */
const WAIT_MS = 2_000;
const SUMMARY_MAX = 4_000;
/** The facts and the running notes together. */
const TOLD_MAX = 8_000;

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
): Promise<Told | "nothing" | undefined> {
	const request: SummaryRequest = { v: 1, localId, ...(had ? { had } : {}) };
	const reply = await post($, rt, "summary", { ...request });
	if (reply.why === "refused" || reply.why === "blocked") return "nothing";
	if (reply.why !== "ok") return;
	const { text, own, notes, gone, project } = reply.data;
	if (typeof project !== "string") return "nothing";
	if (localId === rt.open) rt.project = { localId, id: project };
	const facts = fenced(text, SUMMARY_MAX);
	return {
		project,
		factsOnly: reply.data.answer === "facts",
		facts,
		own: fenced(own, SUMMARY_MAX),
		notes: fenced(notes, TOLD_MAX - (facts ? facts.length + 1 : 0)),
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

/** The context of the session's first prompt, once; "" when there is none or neod does not answer in time. */
export async function startContext($: Api, rt: Runtime): Promise<string> {
	if (rt.told) return "";
	const localId = await approvedFolder($, rt);
	if (!localId) return "";
	rt.told = true;
	let timer: { cancel: () => void } | undefined;
	const told = await Promise.race([
		askNow($, rt, localId).catch(() => undefined),
		new Promise<undefined>((resolve) => {
			timer = $.clock.after(WAIT_MS, () => resolve(undefined));
		}),
	]);
	timer?.cancel();
	if (!told || told === "nothing") return "";
	// given again after a compaction of this session, should neod not answer then
	if (told.own)
		rt.noting.facts = {
			session: await $.session.id(),
			localId,
			own: told.own,
		};
	return [told.facts, told.notes].filter(Boolean).join("\n");
}
