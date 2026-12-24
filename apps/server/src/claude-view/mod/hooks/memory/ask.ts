// The memory part of the mod: its hooks, and the question whether neod remembers a project. Without an address and a token it
// registers nothing. No hook here waits for neod or for the owner: Claude Code's work goes on behind all of it.

import type { MemoryAnswer } from "./memory.js";
import { logFiles } from "./rows.js";
import {
	later,
	newRuntime,
	REFUSED,
	type Runtime,
	send,
	sync,
} from "./send.js";
import {
	type Api,
	forgetCursors,
	HOLD_MS,
	identify,
	isHeld,
	loadProjects,
	mayLeave,
	memoryConfig,
	newEnough,
	normalPath,
	type Project,
	parentOf,
	randomId,
	stopped,
	updateProjects,
} from "./state.js";
import { startContext } from "./summary.js";
import { callTool, offerTools, rememberCommand } from "./tools.js";

const HEADER = "neod memory";
/** An answer that comes faster than anyone reads the question was a key meant for the prompt. */
const READING_MS = 1_000;
const SEND_AFTER_TURN_MS = 2_000;

const ANSWERS = [
	{
		answer: "yes",
		label: "Yes",
		hint: "Messages, answers, commands and file changes. Files only read: the name. Known secrets are removed here first; this finds much, not everything. With “Draw facts” on in neod, they also go to Anthropic.",
	},
	{
		answer: "facts",
		label: "Only facts, no full conversation",
		hint: "neod draws short facts from each session with your Assistant key, then deletes the conversation. Nothing is sent before “Draw facts” is on in neod.",
	},
	{
		answer: "no",
		label: "No",
		hint: "No conversation from this project is sent.",
	},
	{ answer: "later", label: "Ask later", hint: "Asked again next time." },
] as const;

const question = (
	title: string,
	body: string[],
	options: readonly { label: string; hint: string }[],
) =>
	[title, ...body, "", ...options.map((o) => `${o.label}: ${o.hint}`)].join(
		"\n",
	);

const CHANGE = "Change it any time in neod: Memory, Projects.";
/** While this shows, an answer just chosen is not in effect. */
const QUIET =
	"neod will remember this project from now on. /neo-memory to undo.";
/** While a question is still open there is no minute to count yet. */
const OPEN = Number.MAX_SAFE_INTEGER;

const rank = (answer: MemoryAnswer | null) =>
	answer === "yes" ? 2 : answer === "facts" ? 1 : 0;

/** Keeps what stood before an answer that lets more leave, so that it can be undone. */
function hold(project: Project): void {
	const { answer, older, since, pending, described } = project;
	project.held = {
		until: OPEN,
		before: project.held?.before ?? {
			answer,
			older,
			since,
			pending,
			described,
		},
	};
}

/** The number of the picked option, "esc", or null for no answer. */
async function choose(
	$: Api,
	text: string,
	options: string[],
): Promise<number | "esc" | null> {
	const shown = await $.clock.now();
	let picked: string;
	try {
		picked = await $.ui.ask(text, { header: HEADER, options });
	} catch (error) {
		return String(error).includes("no answer") ? "esc" : null;
	}
	if ((await $.clock.now()) - shown < READING_MS) return null;
	const index = options.indexOf(picked);
	if (index >= 0) return index;
	// typed into the dialog instead of the prompt: put it back
	if (picked.trim() !== "")
		await $.prompt.fill({ text: picked, mode: "insert" });
	return null;
}

const MONTHS =
	"January February March April May June July August September October November December".split(
		" ",
	);

function span(from: number, to: number): string {
	const a = new Date(from);
	const b = new Date(to);
	const day = (d: Date, year: boolean) =>
		`${d.getDate()} ${MONTHS[d.getMonth()]}${year ? ` ${d.getFullYear()}` : ""}`;
	if (day(a, true) === day(b, true)) return day(b, true);
	return `${day(a, a.getFullYear() !== b.getFullYear())} to ${day(b, true)}`;
}

/** The second question, after a Yes: the sessions that were there before. Returns how many of them are to be sent. */
async function askOlder($: Api, rt: Runtime, localId: string): Promise<number> {
	const project = (await loadProjects($))[localId];
	// neod may have answered in the meantime (a project blocked for all computers)
	if (project?.answer !== "yes") return 0;
	const current = await $.session.id();
	const files = [];
	for (const dir of project.dirs)
		for (const file of await logFiles($, dir, current))
			if (!file.lane && !file.current && file.size > 0) files.push(file);

	let older = false;
	if (files.length > 0) {
		const count = files.length;
		const times = files.map((f) => f.mtimeMs);
		const size = files.reduce((sum, f) => sum + f.size, 0);
		const options = [
			{
				label: `Yes, send ${count === 1 ? "this session" : `these ${count} sessions`}`,
				hint: "In the background. Secrets are removed the same way.",
			},
			{
				label: "No, only from now on",
				hint: "They stay on this computer.",
			},
		];
		const picked = await choose(
			$,
			question(
				"Send the older sessions too?",
				[
					`There ${count === 1 ? "is 1 older session" : `are ${count} older sessions`} of this project on this computer.`,
					`${span(Math.min(...times), Math.max(...times))} · ${size < 1_000_000 ? "less than 1" : Math.round(size / 1_000_000)} MB`,
				],
				options,
			),
			options.map((o) => o.label),
		);
		if (picked === null) return 0;
		// Esc is no
		older = picked === 0;
	}
	await updateProjects($, (all) => {
		const mine = all[localId];
		if (mine?.answer !== "yes") return;
		if (older && mine.older !== true) hold(mine);
		mine.older = older;
		if (older) mine.since = 0;
		mine.pending = true;
	});
	if (older) await forgetCursors($, localId);
	await sync($, rt);
	const mine = (await loadProjects($))[localId];
	const waits = !!mine && isHeld(mine, await $.clock.now());
	if (!waits) $.ui.log("✓ neod remembers this project from now on.");
	if (files.length > 0 && !older)
		$.ui.log("✓ Older sessions stay on this computer.");
	const count = older ? files.length : 0;
	if (!waits) {
		logOlder($, count);
		$.ui.log(CHANGE);
	}
	return count;
}

function logOlder($: Api, count: number): void {
	if (count > 0)
		$.ui.log(
			`✓ Sending ${count} older ${count === 1 ? "session" : "sessions"} in the background.`,
		);
}

/** The minute is over: what was chosen is in effect, unless it was undone or chosen again meanwhile. */
async function release(
	$: Api,
	rt: Runtime,
	localId: string,
	until: number,
	older: number,
): Promise<void> {
	try {
		const project = (await loadProjects($))[localId];
		if (project?.held?.until !== until) return;
		await updateProjects($, (all) => {
			const mine = all[localId];
			if (mine?.held?.until === until) delete mine.held;
		});
		if (project.answer === "yes" && (await mayLeave($))) {
			$.ui.log("✓ neod remembers this project from now on.");
			logOlder($, older);
			$.ui.log(CHANGE);
		}
		await send($, rt);
	} catch {
		// never anything Claude Code would notice
	}
}

/** After the last question: an answer that lets more leave waits a minute, in which `/neo-memory` undoes it. */
async function settle(
	$: Api,
	rt: Runtime,
	localId: string,
	older: number,
): Promise<void> {
	const until = (await $.clock.now()) + HOLD_MS;
	let waits = false;
	await updateProjects($, (all) => {
		const mine = all[localId];
		waits = mine?.held !== undefined;
		if (mine?.held) mine.held.until = until;
	});
	if (!waits) return;
	$.ui.log(QUIET);
	$.clock.after(HOLD_MS, () => {
		void release($, rt, localId, until, older);
	});
}

/** Takes back an answer still waiting; true where there was one. */
async function undo($: Api, localId: string): Promise<boolean> {
	const now = await $.clock.now();
	let undone = false;
	await updateProjects($, (all) => {
		const mine = all[localId];
		undone = false;
		if (!mine?.held || !isHeld(mine, now)) return;
		const { before } = mine.held;
		// nothing before it: neod learns "Ask later", and nothing else of the answer
		Object.assign(mine, before, {
			answer: before.answer ?? "later",
			pending: before.answer === null || before.pending,
		});
		delete mine.held;
		undone = true;
	});
	return undone;
}

/** The first question. `again`: asked for with /neo-memory, where Esc leaves the answer as it is. */
async function askProject(
	$: Api,
	rt: Runtime,
	localId: string,
	again: boolean,
): Promise<number> {
	const project = (await loadProjects($))[localId];
	if (!project) return 0;
	const picked = await choose(
		$,
		question(
			"Remember this project in neod?",
			[
				await shownAs($, project),
				"neod is your own server. It would keep this project’s conversations so that you can search them later.",
				"Until you answer, neod only knows the folder’s name.",
				"Work projects may have rules against storing them privately.",
			],
			ANSWERS,
		),
		ANSWERS.map((a) => a.label),
	);
	if (picked === null || (picked === "esc" && again)) return 0;
	const answer = picked === "esc" ? "later" : ANSWERS[picked]?.answer;
	if (!answer) return 0;
	const now = await $.clock.now();
	await updateProjects($, (all) => {
		const mine = all[localId];
		if (!mine) return;
		const before = mine.answer;
		if (rank(answer) > rank(before)) hold(mine);
		// what lets no more leave works at once
		else delete mine.held;
		// "Only facts" starts anew: from when neod next takes it
		if (answer !== before) delete mine.taking;
		if (answer === "yes" && before !== "yes") {
			// what was written under another answer stays here
			mine.since = before === null || before === "later" ? rt.started : now;
			mine.older = null;
		}
		mine.answer = answer;
		mine.pending = true;
		mine.described = false;
	});
	await sync($, rt);
	if (answer === "yes") {
		if ((await loadProjects($))[localId]?.older === true) return 0;
		return askOlder($, rt, localId);
	}
	if (answer === "facts") {
		$.ui.log("✓ Saved: only facts.");
		$.ui.log(
			"Sessions are sent from when “Draw facts” is on in neod. It draws short facts with your Assistant key and deletes the conversation.",
		);
		$.ui.log(CHANGE);
	} else if (answer === "no") {
		$.ui.log("✓ Saved: no. No conversation from this project is sent.");
		$.ui.log(CHANGE);
	} else {
		$.ui.log(
			"Until you answer, neod only knows the folder’s name. You are asked again next time you start Claude Code here.",
		);
		$.ui.log("You can also answer in neod: Memory, Projects.");
	}
	return 0;
}

/**
 * The line that says which folder is meant. Where this session's dialogs are passed on to neod (approvals switched on for it on
 * a machine neod looks after), the name only: a path is not told before a Yes.
 */
async function shownAs($: Api, project: Project): Promise<string> {
	const home = (await $.env.get("HOME")) ?? "";
	const armed = await $.fs
		.exists(
			`${home}/.local/state/neo/claude/approve/arm/${await $.session.id()}`,
		)
		.catch(() => false);
	return armed ? project.name : project.label;
}

/** Waits for a dialog's turn, then asks what is still open about a project. */
async function ask(
	$: Api,
	rt: Runtime,
	localId: string,
	again: boolean,
	tries = 0,
): Promise<void> {
	try {
		if (rt.asking) return;
		// a dialog over a half typed message would take its keys
		if (!again && (await $.prompt.read()).text !== "") {
			if (tries < 300)
				$.clock.after(2_000, () => {
					void ask($, rt, localId, again, tries + 1);
				});
			return;
		}
		if (!(await mayLeave($))) return;
		const project = (await loadProjects($))[localId];
		if (!project) return;
		rt.asking = true;
		try {
			const first =
				again || project.answer === null || project.answer === "later";
			if (first || (project.answer === "yes" && project.older === null)) {
				const older = first
					? await askProject($, rt, localId, again)
					: await askOlder($, rt, localId);
				await settle($, rt, localId, older);
			}
		} finally {
			rt.asking = false;
		}
		await send($, rt);
	} catch {
		// never anything Claude Code would notice
	}
}

/**
 * The record of the session's project, made where `create` allows it. A folder belongs to one project at a time, so that one
 * that became a repository is not judged by its old answer.
 */
async function record(
	$: Api,
	rt: Runtime,
	create: boolean,
): Promise<string | undefined> {
	const identity = await identify($);
	const dir = parentOf((await $.session.info()).transcriptPath);
	const now = await $.clock.now();
	let localId: string | undefined;
	await updateProjects($, (all) => {
		let mine = Object.values(all).find((p) => p.key === identity.key);
		// a folder belongs to one project at a time, also when its new one is not asked about here
		const here = new Set(identity.roots.map(normalPath));
		for (const other of Object.values(all))
			if (other !== mine)
				other.roots = other.roots.filter((r) => !here.has(normalPath(r)));
		if (!mine) {
			if (!create) return;
			mine = {
				...identity,
				localId: randomId(),
				dirs: [],
				answer: null,
				older: null,
				revision: 0,
				pending: false,
				described: false,
				since: rt.started,
				used: now,
			};
			all[mine.localId] = mine;
		}
		Object.assign(mine, {
			name: identity.name,
			label: identity.label,
			repository: identity.repository,
			folder: identity.folder,
			roots: [...new Set([...mine.roots, ...identity.roots])],
			dirs: [...new Set([...mine.dirs, ...(dir.length > 1 ? [dir] : [])])],
			used: now,
		});
		localId = mine.localId;
	});
	rt.open = localId;
	return localId;
}

/** Lets `work` run on after `ms`. */
async function atMost($: Api, work: Promise<unknown>, ms: number) {
	let timer: { cancel: () => void } | undefined;
	await Promise.race([
		work.catch(() => {}),
		new Promise<void>((resolve) => {
			timer = $.clock.after(ms, resolve);
		}),
	]);
	timer?.cancel();
}

async function boot(
	$: Api,
	rt: Runtime,
	interactive: boolean,
	tries = 0,
): Promise<void> {
	try {
		// Claude Code may not know yet which data rules apply
		if (!(await mayLeave($))) {
			// often a moment at first; where it never says so, a quiet look once a minute
			$.clock.after(tries < 12 ? 5_000 : 60_000, () => {
				void boot($, rt, interactive, tries + 1);
			});
			return;
		}
		// where nobody can answer no folder is newly recorded, and nothing is asked
		const localId = await record($, rt, interactive);
		rt.booted = true;
		if (!localId || !interactive) return await send($, rt);
		// the app may have the answer already
		await atMost($, sync($, rt), 3_000);
		const project = (await loadProjects($))[localId];
		// other approved projects do not wait for this one's answer
		void send($, rt);
		if (!project) return;
		await offerTools($, rt);
		await ask($, rt, localId, false);
		await offerTools($, rt);
	} catch {
		// never anything Claude Code would notice
	}
}

async function askAgain($: Api, rt: Runtime): Promise<string> {
	try {
		const reason = await stopped($);
		const localId = await record($, rt, reason === null);
		// taking back comes first, and also where nothing can be sent
		const undone = !!localId && (await undo($, localId));
		const took = "neod memory: undone, nothing of that answer was sent.";
		if (reason) return undone ? `${took} ${reason}` : reason;
		if (rt.refused) return undone ? `${took} ${REFUSED}` : REFUSED;
		rt.booted = true;
		if (!localId) return "neod memory: nothing to ask here.";
		if (undone) void send($, rt);
		if (rt.asking)
			return undone ? took : "neod memory: the question is already open.";
		void ask($, rt, localId, true);
		return undone
			? `${took} Asking again.`
			: "neod memory: asking about this project.";
	} catch {
		return "neod memory: that did not work. Try again.";
	}
}

type Next = (e: unknown) => unknown;
export type On = (
	event: string,
	matcher: Record<string, unknown>,
	handler: ($: Api, e: never, next: Next) => unknown,
) => unknown;

// Every event here has a hook of the bridge (register.ts) already: a second one needs a matcher, and these match everything.
export function registerMemory(on: On, options: unknown): void {
	const config = memoryConfig(options);
	if (!config) return;
	const rt = newRuntime(config);

	on(
		"session.start",
		{ isInteractive: [true, false] },
		async ($, e: { isInteractive?: boolean; surface?: unknown }, next) => {
			try {
				if (await newEnough($)) {
					rt.started = await $.clock.now();
					await $.command.register({
						name: "neo-memory",
						description: "Ask again whether neod remembers this project",
						immediate: true,
					});
					await $.command.register({
						name: "neo-remember",
						description: "Keep one thing in neod’s memory for this project",
						argumentHint: "<what to remember>",
						immediate: true,
					});
					void boot($, rt, e.isInteractive === true && e.surface !== null);
				}
			} catch {
				// an engine without one of these: no memory, no error
			}
			return next(e);
		},
	);

	// the transcript has grown; while neod is away the growing pauses decide, not the turns
	on("turn.complete", { turnId: /(?:)/ }, async ($, e, next) => {
		if (rt.booted && rt.failures === 0)
			await later($, rt, SEND_AFTER_TURN_MS).catch(() => {});
		// the answer may have changed, here or in the app
		if (rt.booted) await offerTools($, rt).catch(() => {});
		return next(e);
	});

	on(
		"prompt.submit",
		{ text: /(?:)/ },
		async (
			$,
			e: {
				text: string;
				origin?: { kind?: string };
				command?: unknown;
				isMeta?: true;
				context?: readonly string[];
			},
			next,
		) => {
			let prompt = e;
			try {
				if (e.origin?.kind === "composer" && !e.isMeta && !e.command)
					rt.typed = e.text;
				await offerTools($, rt);
				const context = e.command ? "" : await startContext($, rt);
				if (context)
					prompt = { ...e, context: [...(e.context ?? []), context] };
			} catch {
				// the prompt goes through as it is
			}
			return next(prompt);
		},
	);

	on("tool.call", { tool: "mcp__neo__memory_search" }, async ($, e) => ({
		result: await callTool($, rt, "memory_search", e),
	}));
	on("tool.call", { tool: "mcp__neo__memory_read" }, async ($, e) => ({
		result: await callTool($, rt, "memory_read", e),
	}));
	on("tool.call", { tool: "mcp__neo__memory_remember" }, async ($, e) => ({
		result: await callTool($, rt, "memory_remember", e),
	}));
	on("tool.call", { tool: "mcp__neo__memory_project" }, async ($, e) => ({
		result: await callTool($, rt, "memory_project", e),
	}));

	on("command.run", { command: "neo-memory" }, async ($) => ({
		text: await askAgain($, rt),
	}));

	on(
		"command.run",
		{ command: "neo-remember" },
		async ($, e: { args?: string; origin?: { kind?: string } }) => ({
			text: await rememberCommand($, rt, e),
		}),
	);
}
