// Memory inside a session: the four tools and `/neo-remember`. They are there only while the session's folder is answered Yes
// or Only facts; everything that leaves through them is cleaned of secrets first. What counts as said by the owner is decided
// by where it came from: the words the owner typed at this terminal, never what a model or a message claims.

import { askThenChange, mayNotChange, toolText } from "./agent-files.js";
import { type Said, saidSentence } from "./memory-quote.js";
import { MEMORY_TOOLS, type MemoryToolName } from "./memory-tools.js";
import { approvedFolder, passTexts, post, type Runtime } from "./send.js";
import { type Api, stopped } from "./state.js";
import { projectOf } from "./summary.js";

/** The longest text `/neo-remember` and `memory_remember` keep. */
const TEXT_MAX = 500;
const NOT_REMEMBERED = "neod does not remember this project.";
const AWAY = "neod cannot be reached right now, so memory is not available.";
const SECRET = "Not stored: it looks like a key or password.";

/** Puts the tools on the session's list, or takes them off, as the folder's answer says now. */
export async function offerTools($: Api, rt: Runtime): Promise<void> {
	const wanted = (await approvedFolder($, rt)) !== undefined;
	if (wanted === (rt.tools !== undefined)) return;
	if (!wanted) {
		const offered = rt.tools ?? [];
		rt.tools = undefined;
		for (const tool of await Promise.all(offered)) await tool.dispose();
		return;
	}
	// kept as promises, so that a second look while they are being made does not make them again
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
		$.tool.register({
			name: "memory_remember",
			description: MEMORY_TOOLS.memory_remember.description,
			inputSchema: MEMORY_TOOLS.memory_remember.inputSchema,
		}),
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
	await Promise.all(rt.tools);
}

/** Asks neod to keep `text` as said by the owner; the line to show. */
async function keep(
	$: Api,
	rt: Runtime,
	localId: string,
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
	return typed === undefined
		? `✓ neod remembers: ${text}`
		: `✓ neod remembers your words: "${typed.sentence}" (not confirmed until you say it is true)`;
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
		const localId = await approvedFolder($, rt);
		if (!localId) return NOT_REMEMBERED;
		const passed = await passTexts($, rt, [text]);
		if (!passed) return NOT_REMEMBERED;
		if (passed[0] !== text) return SECRET;
		if ([...text].length > TEXT_MAX)
			return `Not stored: it is longer than ${TEXT_MAX} characters.`;
		return await keep($, rt, localId, text, undefined);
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
		const localId = await approvedFolder($, rt);
		if (!localId) return NOT_REMEMBERED;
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
				const cleaned = await passTexts($, rt, own);
				if (!cleaned) return NOT_REMEMBERED;
				if (cleaned.some((value, at) => value !== own[at])) return SECRET;
				return await keep($, rt, localId, text, kind, typed);
			}
			args.project ??= await projectOf($, rt, localId);
		}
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
