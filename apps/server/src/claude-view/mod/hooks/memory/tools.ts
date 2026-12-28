// Memory inside a session: the four tools and `/neo-remember`. They are there only while the session's folder is answered Yes
// or Only facts; everything that leaves through them is cleaned of secrets first. A call acts for the project of the folder
// the session works in at that moment, under that folder's answer. What counts as said by the owner is decided by where it
// came from: the words the owner typed at this terminal, never what a model or a message claims.

import { askThenChange, mayNotChange, toolText } from "./agent-files.js";
import { visibleText } from "./memory-diff.js";
import { type Said, saidSentence } from "./memory-quote.js";
import { tildePath } from "./memory-rows.js";
import { MEMORY_TOOLS, type MemoryToolName } from "./memory-tools.js";
import {
	approvedProject,
	attended,
	passTexts,
	post,
	type Runtime,
	seeApp,
	sync,
	tellableFolder,
	workedIn,
} from "./send.js";
import { type Api, homesOf, stopped } from "./state.js";
import { projectOf } from "./summary.js";

/** The longest text `/neo-remember` and `memory_remember` keep. */
const TEXT_MAX = 500;
const NOT_REMEMBERED = "neod does not remember this project.";
const AWAY = "neod cannot be reached right now, so memory is not available.";
const SECRET = "Not stored: it looks like a key or password.";

// these and the agent files are not for a session that neither a person nor an app is at
function rememberTool($: Api) {
	return $.tool.register({
		name: "memory_remember",
		description: MEMORY_TOOLS.memory_remember.description,
		inputSchema: MEMORY_TOOLS.memory_remember.inputSchema,
	});
}

function agentFileTools($: Api) {
	return [
		$.tool.register({
			name: "agent_files_list",
			description: MEMORY_TOOLS.agent_files_list.description,
			inputSchema: MEMORY_TOOLS.agent_files_list.inputSchema,
		}),
		$.tool.register({
			name: "agent_files_read",
			description: MEMORY_TOOLS.agent_files_read.description,
			inputSchema: MEMORY_TOOLS.agent_files_read.inputSchema,
		}),
		$.tool.register({
			name: "agent_files_write",
			description: MEMORY_TOOLS.agent_files_write.description,
			inputSchema: MEMORY_TOOLS.agent_files_write.inputSchema,
		}),
		$.tool.register({
			name: "agent_files_delete",
			description: MEMORY_TOOLS.agent_files_delete.description,
			inputSchema: MEMORY_TOOLS.agent_files_delete.inputSchema,
		}),
	];
}

/**
 * Puts the tools on the session's list, or takes them off, as the folder's answer says now. Where nobody is at the prompt
 * and no app draws the session, only those that read a project's memory are there.
 */
export async function offerTools($: Api, rt: Runtime): Promise<void> {
	await seeApp($, rt);
	const wanted = (await tellableFolder($, rt)) !== undefined;
	if (!wanted) {
		const offered = rt.tools ?? [];
		rt.tools = undefined;
		rt.allTools = false;
		for (const tool of await Promise.all(offered)) await tool.dispose();
		return;
	}
	const all = attended(rt);
	if (rt.tools) {
		// an app that joined since: the rest of them
		if (all && !rt.allTools) {
			rt.allTools = true;
			rt.tools.push(rememberTool($), ...agentFileTools($));
		}
		return;
	}
	// kept as promises, so that a second look while they are being made does not make them again
	rt.allTools = all;
	rt.tools = [
		$.tool.register({
			name: "memory_search",
			description: MEMORY_TOOLS.memory_search.description,
			inputSchema: MEMORY_TOOLS.memory_search.inputSchema,
		}),
		$.tool.register({
			name: "memory_read",
			description: MEMORY_TOOLS.memory_read.description,
			inputSchema: MEMORY_TOOLS.memory_read.inputSchema,
		}),
		...(all ? [rememberTool($)] : []),
		$.tool.register({
			name: "memory_project",
			description: MEMORY_TOOLS.memory_project.description,
			inputSchema: MEMORY_TOOLS.memory_project.inputSchema,
		}),
		$.tool.register({
			name: "memory_timeline",
			description: MEMORY_TOOLS.memory_timeline.description,
			inputSchema: MEMORY_TOOLS.memory_timeline.inputSchema,
		}),
		...(all ? agentFileTools($) : []),
	];
	await Promise.all(rt.tools);
}

/** The project a tool or `/neo-remember` acts for. */
interface Acts {
	localId: string;
	name: string;
	/** It is not the one the session was opened in: its name is said. */
	elsewhere: boolean;
}

/**
 * The project of the folder the session works in now, under that folder's own answer; a text where nothing of that folder
 * may go.
 */
async function actsFor($: Api, rt: Runtime): Promise<Acts | string> {
	const { localId, cwd } = await workedIn($, rt);
	if (localId !== undefined) {
		if (localId !== rt.open) {
			rt.worked = localId;
			// neod has not been asked what stands for it
			if (!rt.server.has(localId) && (await sync($, rt)) !== "ok") return AWAY;
		}
		const project = await approvedProject($, rt, localId);
		// where nobody is at the prompt and no app draws the session, only a Yes gives Claude anything to read
		if (project && (attended(rt) || project.answer === "yes"))
			return {
				localId,
				name: visibleText(project.name),
				elsewhere: localId !== rt.open,
			};
	}
	return localId === rt.open
		? NOT_REMEMBERED
		: `neod does not remember ${tildePath(cwd, await homesOf($))}, the folder you work in now, so nothing was sent.`;
}

/** Asks neod to keep `text` as said by the owner; the line to show. */
async function keep(
	$: Api,
	rt: Runtime,
	{ localId, name, elsewhere }: Acts,
	text: string,
	kind: string | undefined,
	/** What the owner typed, when this is the model's call; without it, the owner typed the command. */
	typed?: Said,
): Promise<string> {
	const reply = await post($, rt, "remember", {
		v: 1,
		localId,
		session: await $.session.id(),
		text,
		...(kind ? { kind } : {}),
		...(typed === undefined
			? { by: "command" }
			: {
					by: "claude",
					quote: typed.sentence,
					around: typed.told,
					typedAgo: Math.max(0, (await $.clock.now()) - (rt.typedAt ?? 0)),
				}),
	});
	if (reply.why !== "ok") return "neod cannot be reached, nothing was stored.";
	const { stop, outcome } = reply.data;
	if (stop) return NOT_REMEMBERED;
	if (outcome === "secret") return SECRET;
	if (outcome === "deleted")
		return "Not stored: you deleted this. /neo-remember writes it again.";
	if (outcome === "known") return "neod already knew that.";
	const where = elsewhere ? ` for “${name}”` : "";
	return typed === undefined
		? `✓ neod remembers${where}: ${text}`
		: `✓ neod remembers your words${where}: "${typed.sentence}" (not confirmed until you say it is true)`;
}

/** `/neo-remember <text>`: only what a person typed at this terminal. */
export async function rememberCommand(
	$: Api,
	rt: Runtime,
	command: { args?: string; origin?: { kind?: string } },
): Promise<string> {
	try {
		if (command.origin?.kind !== "composer")
			return "neod memory: /neo-remember works only when you type it here.";
		const text = (command.args ?? "").trim();
		if (!text) return "neod memory: /neo-remember <what to remember>";
		const reason = await stopped($);
		if (reason) return reason;
		const acts = await actsFor($, rt);
		if (typeof acts === "string") return acts;
		const passed = await passTexts($, rt, [text], acts.localId);
		if (!passed) return NOT_REMEMBERED;
		if (passed[0] !== text) return SECRET;
		if ([...text].length > TEXT_MAX)
			return `Not stored: it is longer than ${TEXT_MAX} characters.`;
		return await keep($, rt, acts, text, undefined);
	} catch {
		return "neod cannot be reached, nothing was stored.";
	}
}

/** One call of the model's to a memory tool; what it reads as the result. */
export async function callTool(
	$: Api,
	rt: Runtime,
	name: MemoryToolName,
	call: Record<string, unknown>,
): Promise<string> {
	try {
		const acts = await actsFor($, rt);
		if (typeof acts === "string") return acts;
		const { localId, name: projectName } = acts;
		const changes =
			name === "agent_files_write" || name === "agent_files_delete";
		if (changes) {
			const why = await mayNotChange($, rt, localId);
			if (why) return why;
		}
		// the tool's own arguments and nothing else of the call, each text cleaned
		const args: Record<string, unknown> = {};
		const texts: [string, string][] = [];
		for (const key of Object.keys(MEMORY_TOOLS[name].inputSchema.properties)) {
			const value = call[key];
			if (typeof value === "string") texts.push([key, value]);
			else if (typeof value === "number" || typeof value === "boolean")
				args[key] = value;
		}
		const passed = await passTexts(
			$,
			rt,
			texts.map(([, value]) => value),
			localId,
		);
		if (!passed) return NOT_REMEMBERED;
		let secret = false;
		for (const [at, [key, value]] of texts.entries()) {
			args[key] = passed[at];
			secret ||= passed[at] !== value;
			// a file is named as it was asked for or not at all
			if (key === "name" && passed[at] !== value) return SECRET;
		}
		if (changes) return await askThenChange($, rt, localId, name, args);
		// the days a person here means are those of this computer's clock
		if (name === "memory_timeline")
			args.zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
		// a short number counts within a project: this folder's, unless another is named
		if (
			name === "memory_read" &&
			args.project === undefined &&
			String(args.address).startsWith("#")
		) {
			const own = await projectOf($, rt, localId);
			if (own) args.project = own;
		}
		if (name === "memory_remember") {
			if (secret) return SECRET;
			const { text, quote, replaces, kind } = args as Record<
				string,
				string | undefined
			>;
			delete args.quote;
			// said by the owner: the main conversation, and a sentence the owner typed last carries the whole text. That
			// sentence is what neod keeps as theirs; the text is only its title
			const typed =
				text && !call.agentId && !replaces && !args.project
					? saidSentence({
							fact: text,
							quote: quote ?? null,
							source: rt.typed ?? "",
							byOwner: rt.typed !== undefined,
						})
					: null;
			if (text && typed !== null) {
				const own = [typed.sentence, typed.told];
				const cleaned = await passTexts($, rt, own, localId);
				if (!cleaned) return NOT_REMEMBERED;
				if (cleaned.some((value, at) => value !== own[at])) return SECRET;
				return await keep($, rt, acts, text, kind, typed);
			}
			// what is learned in a folder stays with its project
			const own = await projectOf($, rt, localId);
			if (!own) return AWAY;
			if (args.project !== undefined && args.project !== own)
				return `neod keeps what is learned in a folder with that folder's project (“${projectName}”). Nothing was stored: leave \`project\` out.`;
			args.project = own;
		}
		// the project this session is in: one that is kept to itself is seen from inside it only
		// never the model's word for it: it would open a project that is kept to itself
		delete args.from_project;
		const here = await projectOf($, rt, localId);
		if (here) args.from_project = here;
		const reply = await post($, rt, "mcp", {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name, arguments: args },
		});
		if (reply.why !== "ok") return AWAY;
		return toolText(reply.data) ?? AWAY;
	} catch {
		return AWAY;
	}
}
