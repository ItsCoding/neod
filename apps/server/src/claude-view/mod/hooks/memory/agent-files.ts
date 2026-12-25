// Writing into neod's shared folder "Agent files" from this computer: the person at the terminal is asked first, each time,
// with the file's name, its size and how many lines change, and that Yes covers exactly the text that was shown. The text
// leaves only after it. Only a folder with a full Yes that is still the same folder writes there.

import { choose } from "./question.js";
import { approvedFolder, post, type Runtime } from "./send.js";
import { type Api, loadProjects } from "./state.js";
import { projectOf } from "./summary.js";

const AWAY = "neod cannot be reached just now.";
const NOBODY =
	"Not written: nobody is at the terminal to say yes, so nothing was sent.";
const ONLY_FULL =
	"Writing into Agent files needs a full Yes for this folder; neod does not take its texts.";

interface Shown {
	exists: boolean;
	size: number | null;
	/** What it holds now; null where that is no text to compare. */
	text: string | null;
	base: string | null;
}

/** Why this session may not change a file there, or undefined where it may ask. */
export async function mayNotChange(
	$: Api,
	rt: Runtime,
	localId: string,
): Promise<string | undefined> {
	if (!rt.interactive) return NOBODY;
	if ((await loadProjects($))[localId]?.answer !== "yes") return ONLY_FULL;
	return;
}

/** What a tool call of neod's answered, as a text. */
export function toolText(data: unknown): string | undefined {
	const content = (data as { result?: { content?: unknown } } | undefined)
		?.result?.content;
	const text = Array.isArray(content)
		? (content[0] as { text?: unknown } | undefined)?.text
		: undefined;
	return typeof text === "string" ? text : undefined;
}

async function call(
	$: Api,
	rt: Runtime,
	name: string,
	args: Record<string, unknown>,
): Promise<string | undefined> {
	const reply = await post($, rt, "mcp", {
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name, arguments: args },
	});
	return reply.why === "ok" ? toolText(reply.data) : undefined;
}

const lines = (text: string) =>
	text === "" ? [] : text.replace(/\n$/, "").split("\n");

/** How many lines only one of two texts has. */
function changed(was: string, is: string): [added: number, removed: number] {
	const [a, b] = [lines(was), lines(is)];
	const left = new Map<string, number>();
	for (const line of a) left.set(line, (left.get(line) ?? 0) + 1);
	let added = 0;
	for (const line of b) {
		const have = left.get(line) ?? 0;
		if (have > 0) left.set(line, have - 1);
		else added++;
	}
	return [added, a.length - b.length + added];
}

const many = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

function writing(name: string, text: string, shown: Shown): string {
	const bytes = many(new TextEncoder().encode(text).length, "byte");
	if (!shown.exists)
		return `Claude wants to write “${name}” into neod's Agent files: ${bytes}, a new file of ${many(lines(text).length, "line")}.`;
	const [added, removed] = changed(shown.text ?? "", text);
	const how =
		shown.text === null
			? "what is there now is not text and is replaced"
			: `${many(added, "line")} added, ${removed} removed`;
	return `Claude wants to write “${name}” into neod's Agent files: ${bytes} (was ${shown.size}), ${how}.`;
}

/** `agent_files_write` and `agent_files_delete`, with the arguments already cleaned. What the model reads as the result. */
export async function askThenChange(
	$: Api,
	rt: Runtime,
	localId: string,
	name: "agent_files_write" | "agent_files_delete",
	args: Record<string, unknown>,
): Promise<string> {
	const file = args.name;
	const text = args.text;
	const writes = name === "agent_files_write";
	if (typeof file !== "string" || (writes && typeof text !== "string"))
		return "The input does not fit this tool.";
	const project = await projectOf($, rt, localId);
	if (!project) return AWAY;
	const found = await call($, rt, name, { name: file, preview: true });
	if (found === undefined) return AWAY;
	let shown: Shown;
	try {
		shown = JSON.parse(found) as Shown;
		if (typeof shown.exists !== "boolean") return found;
	} catch {
		// neod's own words of refusal
		return found;
	}
	if (writes && shown.exists && args.overwrite !== true)
		return "That name is taken already. Pass overwrite to write over it.";
	if (!writes && !shown.exists) return "There is no such file.";
	const yes = writes ? "Yes, write it" : "Yes, delete it";
	const question = writes
		? `${writing(file, text as string, shown)} It leaves this computer only if you say yes.`
		: `Claude wants to delete “${file}” from neod's Agent files (${many(shown.size ?? 0, "byte")}). It goes to the folder's trash for 30 days.`;
	const refused = writes
		? "Not written: the person at the terminal did not say yes."
		: "Not deleted: the person at the terminal did not say yes.";
	if ((await choose($, question, [yes, "No"])) !== 0) return refused;
	// while the question stood there, the folder or its answer may have become another one
	if ((await approvedFolder($, rt)) !== localId) return refused;
	if (await mayNotChange($, rt, localId)) return refused;
	const done = await call($, rt, name, { ...args, project, base: shown.base });
	return done ?? AWAY;
}
