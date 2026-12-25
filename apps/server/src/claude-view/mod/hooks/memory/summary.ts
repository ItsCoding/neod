// What a session is told at its start: the notes neod built of this project, handed to the model beside the first prompt. It
// is content of the conversation, never part of the system prompt, and it is not sent back to neod.

import { approvedFolder, post, type Runtime } from "./send.js";
import type { Api } from "./state.js";

/** How long the first prompt waits for it. */
const WAIT_MS = 2_000;
const SUMMARY_MAX = 4_000;
/** The facts and the running notes together. */
const TOLD_MAX = 8_000;

/** What neod tells a session of this folder: the facts, and the running notes of it; "" for what it has not. */
interface Told {
	facts: string;
	notes: string;
}
const NOTHING: Told = { facts: "", notes: "" };

const fenced = (text: unknown, max: number): string =>
	typeof text === "string" &&
	text.startsWith("<neod-memory ") &&
	text.length <= max
		? text
		: "";

/** Asks neod for the folder's summary; also says which project of neod the folder is. */
async function ask($: Api, rt: Runtime, localId: string): Promise<Told> {
	const reply = await post($, rt, "summary", { v: 1, localId });
	if (reply.why !== "ok") return NOTHING;
	const { text, notes, project } = reply.data;
	if (typeof project === "string") rt.project = { localId, id: project };
	const facts = fenced(text, SUMMARY_MAX);
	return {
		facts,
		notes: fenced(notes, TOLD_MAX - (facts ? facts.length + 1 : 0)),
	};
}

/** The id neod gave the folder's project; undefined while neod cannot be asked. */
export async function projectOf(
	$: Api,
	rt: Runtime,
	localId: string,
): Promise<string | undefined> {
	if (rt.project?.localId !== localId) await ask($, rt, localId);
	return rt.project?.localId === localId ? rt.project.id : undefined;
}

/** The context of the session's first prompt, once; "" when there is none or neod does not answer in time. */
export async function startContext($: Api, rt: Runtime): Promise<string> {
	if (rt.told) return "";
	const localId = await approvedFolder($, rt);
	if (!localId) return "";
	rt.told = true;
	let timer: { cancel: () => void } | undefined;
	const told = await Promise.race([
		ask($, rt, localId).catch(() => NOTHING),
		new Promise<Told>((resolve) => {
			timer = $.clock.after(WAIT_MS, () => resolve(NOTHING));
		}),
	]);
	timer?.cancel();
	// told again after a compaction of this session
	if (told.facts)
		rt.noting.facts = {
			session: await $.session.id(),
			localId,
			text: told.facts,
		};
	return [told.facts, told.notes].filter(Boolean).join("\n");
}
