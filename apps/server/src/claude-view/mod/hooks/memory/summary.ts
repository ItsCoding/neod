// What a session is told at its start: the notes neod built of this project, handed to the model beside the first prompt. It
// is content of the conversation, never part of the system prompt, and it is not sent back to neod.

import { post, type Runtime } from "./send.js";
import type { Api } from "./state.js";
import { approvedFolder } from "./tools.js";

/** How long the first prompt waits for it. */
const WAIT_MS = 2_000;
const SUMMARY_MAX = 4_000;

/** Asks neod for the folder's summary; also says which project of neod the folder is. */
async function ask($: Api, rt: Runtime, localId: string): Promise<string> {
	const reply = await post($, rt, "summary", { v: 1, localId });
	if (reply.why !== "ok") return "";
	const { text, project } = reply.data;
	if (typeof project === "string") rt.project = { localId, id: project };
	return typeof text === "string" &&
		text.startsWith("<neod-memory ") &&
		text.length <= SUMMARY_MAX
		? text
		: "";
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
	const text = await Promise.race([
		ask($, rt, localId).catch(() => ""),
		new Promise<string>((resolve) => {
			timer = $.clock.after(WAIT_MS, () => resolve(""));
		}),
	]);
	timer?.cancel();
	return text;
}
