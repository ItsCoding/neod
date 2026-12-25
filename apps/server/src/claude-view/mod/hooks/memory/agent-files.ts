// Writing into neod's shared folder "Agent files" from this computer: the person at the terminal is asked first, each time,
// with the file's name, its size and the change itself, line by line, and that Yes covers exactly the text that was shown.
// The text leaves only after it. Only a folder with a full Yes that is still the same folder writes there.

import { shownChange, visibleText } from "./memory-diff.js";
import { choose } from "./question.js";
import { approvedProject, post, type Runtime } from "./send.js";
import { type Api, loadProjects } from "./state.js";
import { projectOf } from "./summary.js";

const AWAY = "neod cannot be reached just now.";
const NOBODY =
	"Not written: nobody is at the terminal to say yes, so nothing was sent.";
const ONLY_FULL =
	"Writing into Agent files needs a full Yes for this folder; neod does not take its texts.";
const HELD_BACK =
	"neod holds this project back, so nothing was sent. The owner decides in neod: Memory, Computers.";

interface Shown {
	exists: boolean;
	size: number | null;
	/** What it holds now; null where that is no text to compare. */
	text: string | null;
	base: string | null;
	/** neod's name of the project the write would be kept with. */
	project?: string;
}

/** Why this session may not change a file there, or undefined where it may ask. */
export async function mayNotChange(
	$: Api,
	rt: Runtime,
	localId: string,
): Promise<string | undefined> {
	if (!rt.interactive) return NOBODY;
	if ((await loadProjects($))[localId]?.answer !== "yes") return ONLY_FULL;
	// neod would refuse the file: it is not handed over
	if (rt.server.get(localId)?.heldBack) return HELD_BACK;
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

const many = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** How many lines of a change a question holds; the rest is printed on request. */
const IN_QUESTION = 40;
const BREAK = {
	same: "",
	"break-added": " Also, a line break is added at the end.",
	"break-gone": " Also, the line break at the end goes.",
};

/** What stands above the lines of a change, those lines, and how many come and go; `of`: the project it is kept with. */
function writing(
	name: string,
	text: string,
	shown: Shown,
	of: string,
): { head: string; lines: string[]; counts: string } {
	const bytes = many(new TextEncoder().encode(text).length, "byte");
	// where what is there is no text, every line of the new one is new
	const change = shownChange(shown.text ?? "", text);
	const what = `Claude wants to write “${visibleText(name)}” into neod's Agent files, kept with the project ${of}: ${bytes}`;
	const head = !shown.exists
		? `${what}, a new file of ${many(change.added, "line")}.`
		: shown.text === null
			? `${what} (was ${shown.size}). What is there now is not text, or too large to show, and is replaced by these lines.`
			: `${what} (was ${shown.size}), ${many(change.added, "line")} added, ${change.removed} removed.${BREAK[change.end]}`;
	const counts = `${many(change.added, "line")} added, ${change.removed} removed`;
	return { head, lines: change.lines, counts };
}

/**
 * The question of a write, which shows the change itself. Past what a question holds, "Show all" stands before Yes and prints
 * the rest, and Yes says how much was not shown. True for a Yes.
 */
async function askToWrite(
	$: Api,
	name: string,
	text: string,
	shown: Shown,
	of: string,
): Promise<boolean> {
	const { head, lines, counts } = writing(name, text, shown, of);
	const first = lines.slice(0, IN_QUESTION);
	const rest = lines.slice(IN_QUESTION);
	const question = (after: string) =>
		[
			head,
			...(first.length > 0 ? [first.join("\n")] : []),
			// the counts again: of a long question a small screen shows the end
			`${after}It leaves this computer only if you say yes. Write it (${counts})?`,
		].join("\n\n");
	const yes = "Yes, write it";
	if (rest.length === 0)
		return (await choose($, question(""), [yes, "No"])) === 0;
	const picked = await choose(
		$,
		question(
			`${many(rest.length, "more line")} ${rest.length === 1 ? "is" : "are"} not shown. `,
		),
		["Show all", `${yes} (${many(rest.length, "line")} not shown)`, "No"],
	);
	if (picked !== 0) return picked === 1;
	$.ui.log(`The rest of the change to “${visibleText(name)}”:`);
	for (const line of rest) $.ui.log(line);
	const after = `The other ${many(rest.length, "line")} ${rest.length === 1 ? "is" : "are"} printed above this question. `;
	return (await choose($, question(after), [yes, "No"])) === 0;
}

/** `agent_files_write` and `agent_files_delete`, with the arguments already cleaned. What the model reads as the result. */
export async function askThenChange(
	$: Api,
	rt: Runtime,
	localId: string,
	name: "agent_files_write" | "agent_files_delete",
	args: Record<string, unknown>,
): Promise<string> {
	// taken once: what is shown below is what goes, whatever becomes of the call's input meanwhile
	const taken = { ...args };
	const file = taken.name;
	const text = taken.text;
	const writes = name === "agent_files_write";
	if (typeof file !== "string" || (writes && typeof text !== "string"))
		return "The input does not fit this tool.";
	const project = await projectOf($, rt, localId);
	if (!project) return AWAY;
	const found = await call($, rt, name, {
		name: file,
		project,
		preview: true,
	});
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
	const refused = writes
		? "Not written: the person at the terminal did not say yes."
		: "Not deleted: the person at the terminal did not say yes.";
	// neod's name of the project the file is kept with; one it shares with other computers it does not name
	const own = visibleText((await loadProjects($))[localId]?.name ?? "");
	const of =
		shown.project === undefined
			? `“${own}”`
			: shown.project === "shared project"
				? `“${own}” (shared with other computers)`
				: `“${visibleText(shown.project)}”`;
	const said = writes
		? await askToWrite($, file, text as string, shown, of)
		: (await choose(
				$,
				`Claude wants to delete “${visibleText(file)}” from neod's Agent files (${many(shown.size ?? 0, "byte")}), for the project ${of}. It goes to the folder's trash for 30 days. Delete it?`,
				["Yes, delete it", "No"],
			)) === 0;
	if (!said) return refused;
	// while the question stood there, the folder or its answer may have become another one
	if (!(await approvedProject($, rt, localId))) return refused;
	if (await mayNotChange($, rt, localId)) return refused;
	const done = await call($, rt, name, { ...taken, project, base: shown.base });
	return done ?? AWAY;
}
