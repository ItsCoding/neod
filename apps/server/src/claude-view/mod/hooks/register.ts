// neod bridge mod. Runs INSIDE Claude Code. Polls neo's inbox over a unix socket (or a local URL) and does
// exactly three things with what comes back, each from an allowlist that lives on THIS side:
//   prompt   -> $.prompt.submit as the owner's own words, only while the session is idle and the prompt box is empty
//   command  -> $.command.run for a command in the local allowlist (default: usage, cost, context, model, compact, clear)
//   stop     -> $.turn.abort for the main loop's running turn
//   anything else, or a command not on the list, or malformed -> dropped and reported, never executed.
// neo sends data, never code and never an argument vector: there is no $.process, $.fs write or settings call that a
// network message can reach. Every callback swallows its own errors; no hook ever refuses or alters Claude Code's work.
// Static-analysis rules of `claude plugin validate`: every `$.x.y` call is written out, event names are literals,
// `$` is only passed to top-level functions.

import { registerMemory } from "./memory/ask.js";

const PROTOCOL = 1;
/** The version of this file, sent in every poll so neo can tell an older mod from the one it ships. */
export const MOD_VERSION = "0.4.0";
const POLL_MS = 1500;
// neo's link to a machine is open only while a chat view of it is open, so between views every poll fails on a missing
// socket; a freshly opened view must see the mod within seconds, and a failed connect to a local socket is cheap
const MAX_BACKOFF_MS = 5_000;
/** The config file is read again this often, and at once after neo answered 401 (a rotated token, a new command list). */
export const CONFIG_REREAD_MS = 60_000;
/** The command list is looked at this often; it is sent on the first poll and whenever it changed. */
export const COMMANDS_CHECK_MS = 30_000;
export const MAX_COMMANDS = 300;
const MAX_DESCRIPTION = 200;
const MAX_TEXT = 65_536;
const MAX_BATCH = 5;
const MAX_SEEN = 200;
const MAX_PER_MINUTE = 20;
const MAX_ACK_TEXT = 8_000;
const SUBMIT_WAIT_MS = 30_000;
const COMMAND_NAME = /^[a-z][a-z0-9:_-]{0,63}$/;
// A command that answers is quick; one that does not is a panel (`/usage`, `/model`) that waits for the owner at the terminal, or a
// `/clear` whose run ends with the session. Waiting for those blocks the polls, so the wait is short, except where the command
// really works for a while (the compaction is a model call).
const COMMAND_WAIT_MS = 15_000;
const SLOW_COMMAND_WAIT_MS = 120_000;
const SLOW_COMMANDS = ["compact"];
export const DEFAULT_COMMANDS = [
	"usage",
	"cost",
	"context",
	"model",
	"compact",
	"clear",
];
// commands that open a panel in the terminal (Claude Code 2.1.353): `command.run` waits for the owner to close it, so they are not run from neo
export const PANEL_COMMANDS = ["usage", "cost"];
// never reachable from neo whatever the local config says
export const NEVER_COMMANDS = [
	"exit",
	"quit",
	"logout",
	"login",
	"config",
	"plugin",
	"reload-plugins",
	// Claude Code 2.1.353's aliases of /config and /plugin: defence in depth, the engine resolves them to the blocked command
	"settings",
	"plugins",
	"marketplace",
];

const MAX_ARGS = 500;
const squash = (name: string) => name.replace(/[:_-]/g, "");
const NEVER_SQUASHED = NEVER_COMMANDS.map(squash);
/** The blocked names however they are spelled with separators, and every command of this mod itself (the terminal user's own controls). */
export function isBlockedName(name: string): boolean {
	return NEVER_SQUASHED.includes(squash(name)) || /^neo(?:[:_-]|$)/.test(name);
}
/** `/usage` and `/cost` always open a panel, `/model` when it has no name to switch to. */
export function opensPanel(name: string, args: string): boolean {
	return (
		PANEL_COMMANDS.includes(name) || (name === "model" && args.trim() === "")
	);
}

export interface BridgeConfig {
	socket?: string;
	url?: string;
	token: string;
	commands: string[];
	pollMs: number;
}
type Ack = { id: string; outcome: string; text?: string };
type ReportedCommand = {
	name: string;
	description: string;
	source: string;
	plugin?: string;
};
type Incoming = {
	id: string;
	kind: string;
	text?: string;
	command?: string;
	args?: string;
};

/** Everything the hooks share: the module is loaded once, so these are plain module variables. */
const bridge = {
	config: undefined as BridgeConfig | undefined,
	paused: false,
	failures: 0,
	timer: undefined as { cancel: () => void } | undefined,
	seen: [] as string[],
	acks: [] as Ack[],
	sentAt: [] as number[],
	lastOk: 0,
	lastError: "",
	polling: false,
	// the main loop's running turn (from turn.start / turn.complete), what a stop aborts
	mainTurn: undefined as string | undefined,
	configReadAt: 0,
	rereadNow: false,
	// the key of the command list neo has, when it was last looked at
	commandsSent: "",
	commandsCheckedAt: 0,
	// set while a `/clear` of neo's runs: the end of the session by `/clear` is its answer
	onCleared: undefined as (() => void) | undefined,
	// what `$.command.list()` said last: a name outside the safe built-ins runs only when it is in here and is not a built-in
	listed: undefined as ReportedCommand[] | undefined,
};

export function resetBridge(): void {
	bridge.timer?.cancel();
	Object.assign(bridge, {
		config: undefined,
		paused: false,
		failures: 0,
		timer: undefined,
		seen: [],
		acks: [],
		sentAt: [],
		lastOk: 0,
		lastError: "",
		polling: false,
		mainTurn: undefined,
		configReadAt: 0,
		rereadNow: false,
		commandsSent: "",
		commandsCheckedAt: 0,
		onCleared: undefined,
		listed: undefined,
	});
}
export const bridgeState = bridge;

/** Strip C0/C1 controls except TAB and LF (CR becomes LF), cap the length: text goes to the model as typed input. */
export function sanitizeText(text: string): string | undefined {
	let out = "";
	for (const ch of text) {
		const c = ch.codePointAt(0) ?? 0;
		if (c === 13) out += "\n";
		else if (
			c === 9 ||
			c === 10 ||
			(c >= 32 && c !== 127 && !(c >= 128 && c <= 159))
		)
			out += ch;
	}
	out = out.trim();
	return out.length > 0 && out.length <= MAX_TEXT ? out : undefined;
}

/** One line of text from the engine (a command description): no escape sequences, no controls, cut to `max`. */
export function cleanLine(text: string, max: number): string {
	let out = "";
	for (const ch of text
		// biome-ignore lint/suspicious/noControlCharactersInRegex: this is what removes terminal escape sequences
		.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")) {
		const c = ch.codePointAt(0) ?? 0;
		if (c >= 32 && c !== 127 && !(c >= 128 && c <= 159)) out += ch;
		else if (c === 9 || c === 10 || c === 13) out += " ";
	}
	return out.trim().slice(0, max);
}

export function parseConfig(raw: unknown): BridgeConfig | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const c = raw as Record<string, unknown>;
	if (c.v !== PROTOCOL) return undefined;
	if (
		typeof c.token !== "string" ||
		c.token.length < 16 ||
		c.token.length > 200
	)
		return undefined;
	// an absolute path, or `~/...`: neo does not know the machine's home folder when it writes the file
	const socket =
		typeof c.socket === "string" &&
		(c.socket.startsWith("/") || c.socket.startsWith("~/"))
			? c.socket
			: undefined;
	const url =
		typeof c.url === "string" && /^https?:\/\//.test(c.url)
			? c.url.replace(/\/+$/, "")
			: undefined;
	if (!socket && !url) return undefined;
	// the safe built-ins are always on; `commands` in the file ADDS the plugin commands the owner lists in neo's settings
	const extra = Array.isArray(c.commands) ? c.commands : [];
	const commands = [...new Set([...DEFAULT_COMMANDS, ...extra])].filter(
		(x): x is string =>
			typeof x === "string" &&
			/^[a-z][a-z0-9:_-]{0,63}$/.test(x) &&
			!isBlockedName(x),
	);
	const pollMs =
		typeof c.pollMs === "number" && c.pollMs >= 500 && c.pollMs <= 30_000
			? c.pollMs
			: POLL_MS;
	return { socket, url, token: c.token, commands, pollMs };
}

/** What a poll answer may contain; anything else in it is ignored. */
export function parseIncoming(raw: unknown): Incoming[] {
	if (typeof raw !== "object" || raw === null) return [];
	const r = raw as { v?: unknown; messages?: unknown };
	if (r.v !== PROTOCOL || !Array.isArray(r.messages)) return [];
	const out: Incoming[] = [];
	for (const m of r.messages.slice(0, MAX_BATCH)) {
		if (typeof m !== "object" || m === null) continue;
		const x = m as Record<string, unknown>;
		if (typeof x.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(x.id))
			continue;
		out.push({
			id: x.id,
			kind: typeof x.kind === "string" ? x.kind : "",
			text: typeof x.text === "string" ? x.text : undefined,
			command: typeof x.command === "string" ? x.command : undefined,
			args: typeof x.args === "string" ? x.args : undefined,
		});
	}
	return out;
}

function rememberSeen(id: string): boolean {
	if (bridge.seen.includes(id)) return false;
	bridge.seen.push(id);
	if (bridge.seen.length > MAX_SEEN) bridge.seen.shift();
	return true;
}

function underRate(now: number): boolean {
	bridge.sentAt = bridge.sentAt.filter((t) => now - t < 60_000);
	return bridge.sentAt.length < MAX_PER_MINUTE;
}

async function readConfig($: Api): Promise<BridgeConfig | undefined> {
	try {
		const explicit = await $.env.get("NEO_BRIDGE_CONFIG");
		const home = await $.env.get("HOME");
		const path =
			explicit || (home ? `${home}/.config/neo/claude-bridge.json` : "");
		if (!path) return undefined;
		const config = parseConfig(JSON.parse(await $.fs.read(path)));
		if (config?.socket?.startsWith("~/")) {
			if (!home?.startsWith("/")) return undefined;
			config.socket = `${home.replace(/\/+$/, "")}/${config.socket.slice(2)}`;
		}
		bridge.configReadAt = await $.clock.now();
		bridge.rereadNow = false;
		return config;
	} catch {
		return undefined;
	}
}

/** A rotated token or a new command list reaches a running mod without /reload-plugins; an unreadable file keeps the old config. */
async function refreshConfig($: Api): Promise<void> {
	const now = await $.clock.now();
	if (!bridge.rereadNow && now - bridge.configReadAt < CONFIG_REREAD_MS) return;
	const fresh = await readConfig($);
	bridge.rereadNow = false;
	bridge.configReadAt = now;
	if (fresh) bridge.config = fresh;
}

/** The commands the session lists, as neo may see them: names on the pattern only, short clean descriptions, at most MAX_COMMANDS. */
async function reportCommands(
	$: Api,
	now: number,
): Promise<{ list: ReportedCommand[]; key: string } | undefined> {
	if (
		bridge.commandsCheckedAt > 0 &&
		now - bridge.commandsCheckedAt < COMMANDS_CHECK_MS
	)
		return undefined;
	bridge.commandsCheckedAt = now;
	try {
		const all = await $.command.list();
		const list: ReportedCommand[] = [];
		for (const c of Array.isArray(all) ? all : []) {
			if (list.length >= MAX_COMMANDS) break;
			if (typeof c?.name !== "string" || !COMMAND_NAME.test(c.name)) continue;
			const item: ReportedCommand = {
				name: c.name,
				description: cleanLine(String(c.description ?? ""), MAX_DESCRIPTION),
				source: cleanLine(String(c.source ?? ""), 20),
			};
			if (typeof c.plugin === "string" && c.plugin !== "")
				item.plugin = cleanLine(c.plugin, 64);
			list.push(item);
		}
		bridge.listed = list;
		const key = JSON.stringify(list);
		return key === bridge.commandsSent ? undefined : { list, key };
	} catch {
		return undefined;
	}
}

async function post(
	$: Api,
	config: BridgeConfig,
	path: string,
	body: unknown,
): Promise<unknown> {
	const url = config.socket
		? `http://neo.local${path}`
		: `${config.url}${path}`;
	const res = await $.http.fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${config.token}`,
		},
		body: JSON.stringify(body),
		socketPath: config.socket,
		timeoutMs: 10_000,
		redirect: "manual",
	});
	if (!res.ok) throw new Error(`neod answered ${res.status}`);
	return JSON.parse(res.text);
}

/** One message: decide, act, return the acknowledgement. Never throws. */
export async function handleMessage(
	$: Api,
	config: BridgeConfig,
	m: Incoming,
): Promise<Ack> {
	try {
		if (!rememberSeen(m.id)) return { id: m.id, outcome: "duplicate" };
		if (bridge.paused) return undoSeen({ id: m.id, outcome: "held:paused" });

		// a stop is decided before the idle check and the rate: it is for a session that works, and it is never held back
		if (m.kind === "stop") {
			const turnId = bridge.mainTurn;
			if (turnId === undefined)
				return { id: m.id, outcome: "refused:not-busy" };
			await $.turn.abort({ turnId });
			return { id: m.id, outcome: "stopped" };
		}

		const now = await $.clock.now();
		if (!underRate(now)) return undoSeen({ id: m.id, outcome: "held:rate" });

		if (m.kind !== "prompt" && m.kind !== "command")
			return { id: m.id, outcome: "refused:kind" };

		// refusals are final whatever the session is doing: decide them before looking at its state
		const name = (m.command ?? "").replace(/^\//, "");
		if (m.kind === "command" && !config.commands.includes(name))
			return { id: m.id, outcome: "refused:command" };
		if (m.kind === "command" && isBlockedName(name))
			return { id: m.id, outcome: "refused:command" };
		// the owner's list holds plugin commands: a built-in (or an alias, which the engine resolves to one) is not one
		if (m.kind === "command" && !DEFAULT_COMMANDS.includes(name)) {
			const entry = bridge.listed?.find((c) => c.name === name);
			if (!entry || entry.source === "builtin")
				return { id: m.id, outcome: "refused:command" };
		}
		const cleanArgs = sanitizeText(m.args ?? "");
		const args = cleanArgs ?? "";
		if (
			m.kind === "command" &&
			((m.args ?? "").trim() !== "" && cleanArgs === undefined
				? true
				: args.length > MAX_ARGS || args.includes("\n"))
		)
			return { id: m.id, outcome: "refused:text" };
		if (m.kind === "command" && opensPanel(name, args))
			return { id: m.id, outcome: "refused:panel" };
		const text = sanitizeText(m.text ?? "");
		// no `/` or `!`: they would be a command or shell mode typed, whatever `$.prompt.submit` does with them
		if (m.kind === "prompt" && (!text || /^[/!]/.test(text)))
			return { id: m.id, outcome: "refused:text" };

		// idle and an empty prompt box, read from the engine, not from a screen
		const info = await $.session.info();
		const status = info.state?.status;
		if (status !== "idle")
			return undoSeen({ id: m.id, outcome: `held:${status ?? "unknown"}` });
		const draft = await $.prompt.read();
		if (draft.text.trim() !== "")
			return undoSeen({ id: m.id, outcome: "held:draft" });

		if (m.kind === "prompt" && text) {
			bridge.sentAt.push(now);
			const sent = await withDeadline(
				$,
				$.prompt.submit({ text, asUser: true }),
				SUBMIT_WAIT_MS,
			);
			if (sent.timedOut) return { id: m.id, outcome: "unconfirmed" };
			// a hook's refusal or a standing Stop: the prompt did not enter
			const drop = (sent.value as { drop?: unknown } | undefined)?.drop;
			if (drop !== undefined && drop !== null && drop !== false)
				return { id: m.id, outcome: "refused:dropped" };
			return { id: m.id, outcome: "submitted" };
		}

		bridge.sentAt.push(now);
		// `/clear` ends this session: the engine may never answer the run, the session's end is the answer
		const cleared =
			name === "clear"
				? new Promise<{ timedOut: false; value: { text?: string } }>(
						(resolve) => {
							bridge.onCleared = () =>
								resolve({ timedOut: false, value: { text: "" } });
						},
					)
				: undefined;
		const ran = await withDeadline(
			$,
			$.command.run({ command: name, args }),
			SLOW_COMMANDS.includes(name) ? SLOW_COMMAND_WAIT_MS : COMMAND_WAIT_MS,
			cleared,
		);
		bridge.onCleared = undefined;
		if (ran.timedOut) return { id: m.id, outcome: "unconfirmed" };
		const output =
			typeof ran.value?.text === "string"
				? ran.value.text.slice(0, MAX_ACK_TEXT)
				: "";
		return { id: m.id, outcome: "ran", text: output };
	} catch (error) {
		return {
			id: m.id,
			outcome: `error:${String((error as Error)?.message ?? error).slice(0, 120)}`,
		};
	}
}

/** A message held for a reason that passes (busy, draft) is offered again: forget it was seen. */
function undoSeen(ack: Ack): Ack {
	bridge.seen = bridge.seen.filter((id) => id !== ack.id);
	return ack;
}

async function withDeadline<T>(
	$: Api,
	call: Promise<T>,
	ms: number,
	also?: Promise<{ timedOut: boolean; value?: T }>,
): Promise<{ timedOut: boolean; value?: T }> {
	let timer: { cancel: () => void } | undefined;
	const deadline = new Promise<{ timedOut: boolean }>((resolve) => {
		timer = $.clock.after(ms, () => resolve({ timedOut: true }));
	});
	try {
		return await Promise.race([
			call.then((value) => ({ timedOut: false, value })),
			deadline,
			...(also ? [also] : []),
		]);
	} finally {
		timer?.cancel();
	}
}

/** One poll, then the next one is scheduled whatever happened (backoff when neo is unreachable). */
export async function pollOnce($: Api): Promise<void> {
	if (!bridge.config || bridge.polling) return;
	bridge.polling = true;
	try {
		await refreshConfig($);
		const config = bridge.config;
		if (!config) return;
		const info = await $.session.info().catch(() => undefined);
		// the session id is the transcript file's name and the registry's sessionId: how neo maps a poll to a pane
		const session = await $.session.id().catch(() => undefined);
		const acks = bridge.acks.slice(0, 20);
		const reported = await reportCommands($, await $.clock.now());
		const answer = await post($, config, "/claude-bridge/poll", {
			v: PROTOCOL,
			session,
			state: info?.state?.status ?? "unknown",
			waitingFor: info?.state?.waitingFor,
			paused: bridge.paused,
			turn: bridge.mainTurn !== undefined,
			mod: MOD_VERSION,
			commands: reported?.list,
			acks,
		});
		// acknowledgements leave the queue only once neo has them; a failed poll sends them again
		bridge.acks.splice(0, acks.length);
		if (reported) bridge.commandsSent = reported.key;
		bridge.failures = 0;
		bridge.lastOk = await $.clock.now();
		bridge.lastError = "";
		for (const m of parseIncoming(answer))
			bridge.acks.push(await handleMessage($, config, m));
	} catch (error) {
		bridge.failures += 1;
		bridge.lastError = String((error as Error)?.message ?? error).slice(0, 120);
		// neo may have restarted or the link may have been closed: it will want the command list again
		bridge.commandsSent = "";
		bridge.commandsCheckedAt = 0;
		if (bridge.lastError === "neod answered 401") {
			// a rotated token: read the file again right now
			bridge.rereadNow = true;
			try {
				await refreshConfig($);
			} catch {
				// the next poll tries again
			}
		}
	} finally {
		bridge.polling = false;
		schedule($);
	}
}

function schedule($: Api): void {
	const config = bridge.config;
	if (!config) return;
	const delay = Math.min(
		MAX_BACKOFF_MS,
		config.pollMs * 2 ** Math.min(bridge.failures, 6),
	);
	bridge.timer?.cancel();
	bridge.timer = $.clock.after(delay, () => {
		void pollOnce($);
	});
}

function statusLine(): string {
	const c = bridge.config;
	if (!c) return "neod bridge: not configured";
	const via = c.socket ? `socket ${c.socket}` : (c.url ?? "");
	const ok =
		bridge.failures === 0 && bridge.lastOk > 0
			? "connected"
			: `not connected (${bridge.lastError || "no answer yet"})`;
	return `neod bridge: ${bridge.paused ? "paused, " : ""}${ok} via ${via}; commands neod may run: ${c.commands.join(", ") || "none"}`;
}

export function register(on: On, options?: unknown): void {
	registerMemory(on as never, options);
	on("session.start", async ($: Api, e: unknown, next: Next) => {
		try {
			bridge.timer?.cancel();
			bridge.config = await readConfig($);
			bridge.failures = 0;
			bridge.commandsSent = "";
			bridge.commandsCheckedAt = 0;
			if (bridge.config) schedule($);
			// registered last: a taken name makes the hook throw, and the try/catch keeps the rest of it
			await $.command.register({
				name: "neo-status",
				description: "Show the neod bridge state",
				immediate: true,
			});
			await $.command.register({
				name: "neo-pause",
				description: "Stop neod from sending into this session",
				immediate: true,
			});
			await $.command.register({
				name: "neo-resume",
				description: "Let neod send into this session again",
				immediate: true,
			});
		} catch {
			// a bridge that cannot start must never keep the session from starting
		}
		return next(e);
	});

	on("command.run", { command: "neo-status" }, async () => ({
		text: statusLine(),
	}));
	on("command.run", { command: "neo-pause" }, async () => {
		bridge.paused = true;
		return { text: "neod bridge paused" };
	});
	on("command.run", { command: "neo-resume" }, async () => {
		bridge.paused = false;
		return { text: "neod bridge resumed" };
	});

	// the main loop's running turn is what a stop aborts; a subagent's turn (agentId set) is not
	on("turn.start", async (_$: Api, e: unknown, next: Next) => {
		const turn = e as { turnId?: unknown; agentId?: unknown } | undefined;
		if (turn?.agentId === undefined && typeof turn?.turnId === "string")
			bridge.mainTurn = turn.turnId;
		return next(e);
	});
	on("turn.complete", async (_$: Api, e: unknown, next: Next) => {
		const turn = e as { agentId?: unknown } | undefined;
		if (turn?.agentId === undefined) bridge.mainTurn = undefined;
		return next(e);
	});

	on("session.end", async (_$: Api, e: unknown, next: Next) => {
		// /clear ends the session but the process, this module and its timer go on, and NO session.start follows: keep polling
		const reason = (e as { reason?: string } | undefined)?.reason;
		if (reason === "clear") bridge.onCleared?.();
		if (reason === "clear" || reason === "resume") return next(e);
		bridge.timer?.cancel();
		bridge.timer = undefined;
		bridge.config = undefined;
		bridge.mainTurn = undefined;
		return next(e);
	});
}

// ---- the slice of the mods API this file uses (the real types come with Claude Code; kept local so the file stands alone)
type Timer = { cancel: () => void };
export interface Api {
	env: { get: (name: string) => Promise<string | undefined> };
	fs: { read: (path: string) => Promise<string> };
	http: {
		fetch: (
			url: string,
			init: Record<string, unknown>,
		) => Promise<{ status: number; ok: boolean; text: string }>;
	};
	clock: {
		now: () => Promise<number>;
		after: (ms: number, fn: () => void) => Timer;
	};
	session: {
		info: () => Promise<{ state?: { status: string; waitingFor?: string } }>;
		id: () => Promise<string>;
	};
	turn: { abort: (input: { turnId: string }) => Promise<void> };
	prompt: {
		read: () => Promise<{ text: string }>;
		submit: (args: { text: string; asUser?: boolean }) => Promise<unknown>;
	};
	command: {
		list: () => Promise<
			{
				name: string;
				description: string;
				source: string;
				plugin?: string;
			}[]
		>;
		register: (spec: Record<string, unknown>) => Promise<unknown>;
		run: (args: {
			command: string;
			args: string;
		}) => Promise<{ text?: string } | undefined>;
	};
}
type Next = (e: unknown) => unknown;
type Handler = ($: Api, e: unknown, next: Next) => unknown;
export type On = {
	(event: string, handler: Handler): unknown;
	(event: string, matcher: Record<string, unknown>, handler: Handler): unknown;
};
