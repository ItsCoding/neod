import { finished } from "node:stream/promises";
import type {
	ClaudeReadOptions,
	ClaudeReadResult,
	RunScriptOptions,
	RunScriptResult,
	ServerHold,
	TerminalDriver,
	Tunnel,
} from "@neo/host";
import {
	type ClaudeProbe,
	isServerTarget,
	NeoError,
	type SshServerClaude,
	type SshServerClaudeCheck,
	serverFailureKind,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";
import { isMarked, type ServerConnections } from "../ssh-servers/connect.js";
import type { SshServerRow, SshServerStore } from "../ssh-servers/store.js";
import { wayOf } from "../ssh-servers/way.js";
import type { ApprovalConnection } from "./approval/inbox.js";
import type { ApprovalService } from "./approval/service.js";
import { EventHub, type EventLimits } from "./events.js";
import {
	InstallFailure,
	installPlugin,
	judgePlugin,
	parsePluginStatus,
	removePlugin,
	STATUS_SCRIPT,
} from "./install.js";
import { BUNDLE } from "./plugin/bundle.gen.js";
import { combineStatus } from "./plugin/spool.js";
import { HOME_OF, HOME_USABLE } from "./remote-paths.js";
import { Roster, resolveRoster } from "./roster.js";
import {
	followListener,
	LISTENER_LIMITS,
	LISTENER_SCRIPT,
	type ListenerLimits,
	listenerArgs,
} from "./server-listener.js";
import type { Timers } from "./service.js";

// Claude Code on saved ssh servers: the owner's switch per server ("Claude Code" in its details), neod's plugin there, and
// while a session runs on a switched-on server one shared ssh connection (held here) with a listener (server-listener.ts) on
// it that feeds a hub of the same kind as the machines' one. State, push and the chat view come of it (no bridge: a message
// is typed into the pane). Its listener also brings the requests of the decision hook to the approvals (`approval/`), which
// arm sessions there through `run`. The chat view's scripts and reads go over the held connection only, never a sign-in of
// their own, and only while the switch is on: without `savedServer` the driver refuses a saved server to everything else.
// Everything a server says is untrusted: nothing of its error output is shown or logged, and it can speak only for the neod
// sessions that run on it.

const KEY = "claude.servers";
/**
 * `left`: off, and neod's plugin may still be on the server. `shared`: on, and the plugin was there before the switch: the
 * account is also this host's, a machine's or another neod's. `kept`: off again, and that plugin stays there.
 */
const Switches = z.record(z.string(), z.enum(["on", "shared", "left", "kept"]));
type Switch = z.infer<typeof Switches>[string];
const onState = (state: Switch | undefined) =>
	state === "on" || state === "shared";

/** Fewer questions than a machine gets, and longer waits: a saved server may sleep, and each question is an ssh login. */
export const SERVER_EVENT_LIMITS: Partial<EventLimits> = {
	spoolMs: 60_000,
	spoolSocketMs: 60_000,
	spoolBackgroundMs: 60_000,
	recheckMs: 120_000,
	verifyMs: 5 * 60_000,
	reconnectMs: [
		2_000, 5_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000,
	],
};
/** How long one look at what runs on a server answers the next ones: each look is an ssh login. A look after an event is fresh. */
export const SERVER_ROSTER_TTL_MS = 60_000;
/** How often the switches, the sessions and the servers are compared. */
export const RECONCILE_MS = 5_000;
/** A call of an open chat after this long without one is the owner opening it: the page asks every 15 s while it stands. */
export const OPENED_AFTER_MS = 30_000;
/** What the owner does there asks for a try of its own at most this often. */
export const PRESS_EVERY_MS = 15_000;
/** Of a script's output this much is taken; more ends the call. */
const OUTPUT_MAX = 1024 * 1024;

export const CHECK_SERVER_SCRIPT = `# neo-server:check
if command -v tmux >/dev/null 2>&1; then echo 'tmux yes'; else echo 'tmux no'; fi
${STATUS_SCRIPT}`;

/** In front of the plugin's removal: neod's state folder on the server goes too. */
export const REMOVE_STATE_SCRIPT = `${HOME_OF}
${HOME_USABLE} && rm -rf -- "$h/.local/state/neo/claude"`;

export interface ClaudeServersDeps {
	db: Db;
	clock: () => number;
	store: Pick<SshServerStore, "get">;
	/** Refuses, without any ssh, a server that nothing may be started on. */
	connections: Pick<ServerConnections, "endpoint">;
	driver: () => Pick<
		TerminalDriver,
		| "spawnServerScript"
		| "holdServer"
		| "resetServer"
		| "runScript"
		| "readClaudeTranscript"
	>;
	/** Answering Claude's dialogs from neod: gets the requests the listeners bring, only of a switched-on server. */
	approvals?: Pick<ApprovalService, "take" | "follow" | "endTarget">;
	/** The terminal registry's sessions. */
	sessions: () => ReadonlyArray<{
		id: string;
		target: string;
		state: string;
		kept?: boolean;
		answering?: { state: string };
	}>;
	/** A server that was silent has let neod in: the session list may ask it again now. */
	answered?: (target: string) => void;
	timers?: Timers;
	limits?: Partial<EventLimits>;
	listener?: Partial<ListenerLimits>;
}

export interface Who {
	actor: string;
	ip: string;
}

const realTimers: Timers = {
	setTimeout(fn, ms) {
		const handle = globalThis.setTimeout(fn, ms);
		handle.unref?.();
		return handle;
	},
	clearTimeout(handle) {
		globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
	},
};

const messageOf = (error: unknown) =>
	error instanceof NeoError ? error.message : "The server did not answer";

export class ClaudeServers {
	/** The hook events of the switched-on servers: its own hub, so that no server shares a link with a machine. */
	readonly hub: EventHub;
	readonly roster: Roster;
	readonly #deps: ClaudeServersDeps;
	readonly #timers: Timers;
	readonly #listeners = new Map<string, Tunnel>();
	/** This service's own hold of a server's link and connection. */
	readonly #holds = new Map<
		string,
		{ release: () => void; link?: ServerHold }
	>();
	/**
	 * The way to each server as neod last saw it, kept apart from the hold: a server may be blocked, asleep or switched off
	 * while it changes.
	 */
	readonly #ways = new Map<string, string>();
	/** The last reason a server was not listened to, in neod's words. */
	readonly #why = new Map<string, string>();
	/** Held servers that the session list had as silent: they are connected to again as soon as they answer. */
	readonly #away = new Set<string>();
	/** When the chat of a server was last asked for, and when the owner last made neod try it. */
	readonly #looked = new Map<string, number>();
	readonly #pressed = new Map<string, number>();
	/** The next try of these may sign in although the session list has them as silent: the owner asked. */
	readonly #mayTry = new Set<string>();
	/** How a server was reached, and when, as it last showed a changed host key: nothing is tried again that way. */
	readonly #changed = new Map<string, { way: string; at: number }>();
	readonly #checks = new Map<string, SshServerClaudeCheck>();
	/** One change of a server at a time. */
	readonly #turns = new Map<string, Promise<unknown>>();
	#timer: unknown;
	#stopped = false;

	constructor(deps: ClaudeServersDeps) {
		this.#deps = deps;
		this.#timers = deps.timers ?? realTimers;
		const heard = (options: RunScriptOptions) => this.#heard(options);
		this.hub = new EventHub({
			driver: () => ({ runScript: heard }),
			listen: (target, onLine) => this.#listen(target, onLine),
			verify: async (target) =>
				(await this.#check(this.#require(target), heard)).plugin ===
				"installed",
			timers: this.#timers,
			limits: { ...SERVER_EVENT_LIMITS, ...deps.limits },
			now: deps.clock,
		});
		this.roster = new Roster({
			run: () => heard,
			clock: deps.clock,
			ttlMs: SERVER_ROSTER_TTL_MS,
		});
	}

	start(): void {
		if (this.#stopped) return;
		this.#timer = this.#timers.setTimeout(() => {
			try {
				this.reconcile();
			} finally {
				this.start();
			}
		}, RECONCILE_MS);
	}

	async stop(): Promise<void> {
		this.#stopped = true;
		if (this.#timer !== undefined) this.#timers.clearTimeout(this.#timer);
		for (const id of new Set([
			...this.#holds.keys(),
			...this.#listeners.keys(),
		]))
			this.drop(id);
		await this.hub.stop();
	}

	// ---- what others ask ------------------------------------------------------------------------------------------------

	/** For the push loop: `away` is skipped and keeps what is known, `off` is forgotten; undefined: not a saved server. */
	status(target: string): "on" | "away" | "off" | undefined {
		if (!isServerTarget(target)) return undefined;
		if (!this.#isOn(target)) return "off";
		return this.#listeners.has(target) ? "on" : "away";
	}

	/** Whether any server is switched on. */
	anyOn(): boolean {
		return Object.values(this.#read()).some(onState);
	}

	/** What the owner calls the server. */
	nameOf(target: string): string | undefined {
		return isServerTarget(target)
			? this.#deps.store.get(target)?.name
			: undefined;
	}

	/** What Claude does in a session of a server; "none" when neod does not hear from it. */
	async state(
		target: string,
		terminalId: string,
	): Promise<"busy" | "idle" | "waiting" | "none"> {
		if (this.status(target) !== "on" || this.#silent(target)) return "none";
		if (this.hub.pluginTrusted(target) === false) return "none";
		try {
			const found = resolveRoster(await this.roster.get(target), terminalId);
			if (!found.ok) return "none";
			const { status } = combineStatus({
				registry: found.session,
				hook: this.hub.hookState(target, found.session.sessionId),
				nowSeconds: this.#deps.clock() / 1000,
			});
			return status === "busy" || status === "idle" || status === "waiting"
				? status
				: "none";
		} catch {
			return "none";
		}
	}

	/**
	 * The section of the server's details. Looks at the server once when it is on and nothing is known of it yet; a silent one
	 * is not looked at, so that the answer, and with it the switch, comes at once. `look: false`: only what neod knows (the
	 * removal question wants the switch, and must not sign in to say it).
	 */
	async view(
		id: string,
		{ look = true }: { look?: boolean } = {},
	): Promise<SshServerClaude> {
		const row = this.#require(id);
		const state = this.#read()[id];
		const on = onState(state);
		const listening = on && this.#listeners.has(id);
		let check = on ? (this.#checks.get(id) ?? null) : null;
		let failed: string | undefined;
		if (look && on && !check && !this.#blocked(row) && !this.#silent(id))
			try {
				check = await this.#check(row, (o) => this.#script(o));
			} catch (error) {
				failed = messageOf(error);
			}
		return {
			on,
			left: state === "left",
			check,
			listening,
			note:
				state === "kept"
					? `neod's plugin was on ${row.name} already when Claude Code was switched on, so it stays there with its state folder: this computer, a machine or another neod may use the same account.`
					: on && !listening
						? this.#note(row, check, failed)
						: null,
		};
	}

	#note(
		row: SshServerRow,
		check: SshServerClaudeCheck | null,
		failed: string | undefined,
	): string {
		if (this.#blocked(row))
			return `neod asks nothing of ${row.name} until its sign-in is settled.`;
		if (row.keep === "neod")
			return `neod keeps the sessions of ${row.name} itself. Claude is seen only in sessions kept in tmux.`;
		if (this.#silent(row.id))
			return `${row.name} does not answer. neod looks again when it does.`;
		if (check && !check.tmux)
			return `tmux is missing on ${row.name}: neod cannot tell which session Claude runs in.`;
		if (!this.#hasSession(row.id))
			return (
				failed ?? `neod listens while a session in tmux runs on ${row.name}.`
			);
		const why = this.#why.get(row.id) ?? failed;
		return why
			? `Not listening: ${why.replace(/\.?$/, ".")} neod tries again.`
			: `neod is connecting to ${row.name}.`;
	}

	// ---- the owner is there -----------------------------------------------------------------------------------------------

	/**
	 * The owner is at this server: `look`, its chat is asked for; `press`, something was done there (sent, answered, typed in
	 * its terminal). A server that is not listened to is then tried now instead of at the end of its pause, by the rules of
	 * every sign-in: never one that nothing may be started on. A `look` counts only as the first after a while (the open
	 * page asks by itself), a `press` at most every `PRESS_EVERY_MS`. The pauses stay as long as they were.
	 */
	wake(target: string, kind: "look" | "press"): void {
		const now = this.#deps.clock();
		if (kind === "look") {
			const before = this.#looked.get(target);
			this.#looked.set(target, now);
			if (before !== undefined && now - before < OPENED_AFTER_MS) return;
		}
		if (this.#listeners.has(target)) return;
		const row = this.#deps.store.get(target);
		if (!row || !this.#wanted(row)) return;
		const pressed = this.#pressed.get(target);
		if (pressed !== undefined && now - pressed < PRESS_EVERY_MS) return;
		this.#mayTry.add(target);
		// false: a try is on its way already, or the hold is not taken yet (`reconcile` tries at once then)
		if (this.hub.retry(target, { keepPauses: true }))
			this.#pressed.set(target, now);
		else this.#mayTry.delete(target);
	}

	// ---- the chat view ----------------------------------------------------------------------------------------------------

	/** Whether the chat view of this server is offered: the owner's switch. */
	chatOn(target: string): boolean {
		return this.#isOn(target);
	}

	/**
	 * Whether Claude Code runs in a session of a server, and in what state. A session kept in neod has none. A server that is
	 * not heard from now is "unreachable": what the panel last knew stands there, so an open chat stays.
	 */
	async probe(target: string, terminalId: string): Promise<ClaudeProbe> {
		const none = { present: false, state: "none" as const };
		const away = { present: false, state: "unreachable" as const };
		const session = this.#deps
			.sessions()
			.find((s) => s.id === terminalId && s.target === target);
		if (!this.#isOn(target) || !session || session.kept) return none;
		if (this.status(target) !== "on" || this.#silent(target)) return away;
		try {
			const roster = await this.roster.get(target);
			if (!resolveRoster(roster, terminalId).ok) return none;
		} catch {
			return away;
		}
		const state = await this.state(target, terminalId);
		return { present: true, state: state === "none" ? "unknown" : state };
	}

	/** A script of the chat view on a server: over the held connection, only while the switch is on. */
	async runScript(options: RunScriptOptions): Promise<RunScriptResult> {
		const row = this.#chatRow(options.target);
		const driver = this.#deps.driver();
		if (!driver.runScript)
			throw new NeoError("UNAVAILABLE", "Not available on this host");
		try {
			return await driver.runScript({ ...options, savedServer: true });
		} catch (error) {
			this.#noteFailure(row, error);
			throw error;
		}
	}

	/** The chat view's read of a transcript on a server, by the same rules as `runScript`. */
	async readTranscript(
		options: ClaudeReadOptions,
	): Promise<ClaudeReadResult | null> {
		const row = this.#chatRow(options.target);
		const driver = this.#deps.driver();
		if (!driver.readClaudeTranscript)
			throw new NeoError("UNAVAILABLE", "Not available on this host");
		try {
			return await driver.readClaudeTranscript({
				...options,
				savedServer: true,
			});
		} catch (error) {
			this.#noteFailure(row, error);
			throw error;
		}
	}

	/**
	 * The server of a call of the chat view. It must be switched on and held (a session in tmux runs there and nothing
	 * blocks it): the driver then uses the shared connection or fails, so this never signs in by itself.
	 */
	#chatRow(target: string | undefined): SshServerRow {
		const row = this.#require(target ?? "");
		if (!this.#isOn(row.id))
			throw new NeoError("FORBIDDEN", `Claude Code is off for ${row.name}`);
		if (!this.#holds.has(row.id) || this.#blocked(row))
			throw new NeoError("UNAVAILABLE", `${row.name} does not answer`);
		return row;
	}

	// ---- the switch -----------------------------------------------------------------------------------------------------

	enable(id: string, who: Who): Promise<SshServerClaude> {
		return this.#turn(id, async () => {
			const row = this.#require(id);
			if (row.keep === "neod")
				throw new NeoError(
					"CONFLICT",
					`neod keeps the sessions of ${row.name} itself (Sessions). Claude is seen only in sessions kept in tmux.`,
				);
			const check = await this.#check(row, (o) => this.#script(o));
			const missing = [
				check.claude ? null : "Claude Code (no claude command found)",
				check.perl ? null : "perl",
				check.tmux ? null : "tmux",
			].filter((word) => word !== null);
			if (missing.length > 0)
				throw new NeoError(
					"CONFLICT",
					`Not switched on. Missing on ${row.name} for the user “${row.user}”: ${missing.join(", ")}.`,
				);
			// a plugin that neod neither has on for this server nor left there is somebody else's as well
			const before = this.#read()[id];
			const shared =
				check.plugin !== "not-installed" &&
				before !== "on" &&
				before !== "left";
			await this.#install(row, who, shared);
			this.#write(id, shared ? "shared" : "on");
			this.#why.delete(id);
			this.reconcile();
			return this.view(id);
		});
	}

	/** The plugin of this neod again, on the owner's click only. */
	update(id: string, who: Who): Promise<SshServerClaude> {
		return this.#turn(id, async () => {
			const row = this.#require(id);
			if (!this.#isOn(id))
				throw new NeoError("CONFLICT", `Claude Code is off for ${row.name}`);
			await this.#install(row, who);
			return this.view(id);
		});
	}

	/** Off in neod at once; then the plugin and neod's state folder leave the server, when it answers. */
	disable(id: string, who: Who): Promise<SshServerClaude> {
		return this.#turn(id, async () => {
			const row = this.#require(id);
			const state = this.#read()[id];
			if (!state || state === "kept") return this.view(id);
			this.#write(id, state === "shared" ? "kept" : "left");
			this.drop(id);
			if (state === "shared") {
				// only neod's listener ends: the plugin and the state folder are in use by another
				this.#audit(who, "claude.plugin.remove", row, { outcome: "kept" });
				return this.view(id);
			}
			let outcome = "removed";
			try {
				await removePlugin(
					(o) =>
						this.#script({
							...o,
							script: `${REMOVE_STATE_SCRIPT}\n${o.script}`,
						}),
					id,
				);
				this.#write(id, undefined);
			} catch {
				outcome = "failed";
			}
			this.#audit(who, "claude.plugin.remove", row, { outcome });
			return this.view(id);
		});
	}

	async #install(row: SshServerRow, who: Who, shared = false): Promise<void> {
		const version = BUNDLE.version;
		try {
			await installPlugin((o) => this.#script(o), row.id, row.name);
		} catch (error) {
			const step = error instanceof InstallFailure ? error.step : undefined;
			// the script ran and may have left files behind
			if (step && step !== "no-cli" && !shared && !this.#isOn(row.id))
				this.#write(row.id, "left");
			this.#audit(who, "claude.plugin.install", row, {
				version,
				outcome: "failed",
				...(step ? { step } : {}),
			});
			throw error;
		}
		this.#audit(who, "claude.plugin.install", row, {
			version,
			outcome: "installed",
		});
		this.#checks.delete(row.id);
		this.hub.invalidate(row.id);
	}

	/** Ends what neod has open to a server now (its settings changed, it is removed, or it was switched off). */
	drop(id: string): void {
		this.#holds.get(id)?.release();
		this.#holds.delete(id);
		this.#closeListener(id);
		// what was armed was armed for this way there and with the switch on (at neod's own stop the approvals end themselves)
		if (!this.#stopped) this.#deps.approvals?.endTarget(id);
		this.#checks.delete(id);
		this.#why.delete(id);
		this.#away.delete(id);
		this.#mayTry.delete(id);
		this.#looked.delete(id);
		this.#pressed.delete(id);
	}

	/** A listener runs exactly while its server is on, has a session in tmux and may be asked. */
	reconcile(): void {
		if (this.#stopped) return;
		const switches = this.#read();
		for (const id of Object.keys(switches))
			if (!this.#deps.store.get(id)) {
				// the server was removed: its switch goes with it
				this.#write(id, undefined);
				this.#changed.delete(id);
				this.#ways.delete(id);
				this.drop(id);
				this.#deps.driver().resetServer?.(id);
			}
		for (const id of new Set([
			...Object.keys(switches),
			...this.#holds.keys(),
		])) {
			const row = this.#deps.store.get(id);
			const moved = row !== undefined && this.#leaveOldWay(row);
			if (!row || !this.#wanted(row)) {
				this.#holds.get(id)?.release();
				this.#holds.delete(id);
				this.#away.delete(id);
				this.#closeListener(id);
				if (moved) this.hub.forget(id);
				continue;
			}
			if (this.#holds.has(id)) {
				if (this.#silent(id)) this.#away.add(id);
				else if (this.#away.delete(id)) this.hub.retry(id);
				continue;
			}
			// before the hub asks for a link: the listener connects over this hold
			const link = this.#deps.driver().holdServer?.(id);
			const hold = { release: () => {}, ...(link ? { link } : {}) };
			this.#holds.set(id, hold);
			// here: a link that something else holds starts again at once, and connects over this hold
			if (moved) this.hub.forget(id);
			const release = this.hub.acquire(id, { background: true });
			// a Claude that started or ended there is not in the kept look (the push loop, when it runs, looks by itself)
			const unsubscribe = this.hub.subscribe(id, ({ event }) => {
				if (event === "SessionStart" || event === "SessionEnd")
					this.roster.forget(id);
			});
			hold.release = () => {
				unsubscribe();
				release();
				link?.release();
			};
			this.hub.retry(id);
		}
	}

	/**
	 * Whether the server is reached another way than before; then everything that was open or allowed for the old one ends:
	 * the connection, the listener, every armed session, and what its hooks had said.
	 */
	#leaveOldWay(row: SshServerRow): boolean {
		const way = this.#way(row);
		const before = this.#ways.get(row.id);
		this.#ways.set(row.id, way);
		if (before === undefined || before === way) return false;
		this.drop(row.id);
		this.#deps.driver().resetServer?.(row.id);
		this.roster.forget(row.id);
		return true;
	}

	// ---- the server -----------------------------------------------------------------------------------------------------

	async #listen(
		target: string,
		onLine: (line: string) => boolean,
	): Promise<Tunnel> {
		const row = this.#require(target);
		const way = this.#way(row);
		const asked = this.#mayTry.delete(target);
		if (!this.#wanted(row))
			throw new NeoError("UNAVAILABLE", `${row.name} is not listened to`);
		try {
			// the session list asks a silent server by itself; a sign-in to one that sleeps or wakes can cost its saved password
			if (this.#silent(target) && !asked) {
				this.#away.add(target);
				throw new NeoError("UNAVAILABLE", `${row.name} does not answer`);
			}
			// the one sign-in of a held server; the listener is a channel of it, as is everything the chat view asks
			this.#mayAsk(row);
			await this.#holds.get(target)?.link?.connect();
			const child = await this.#spawn(
				row,
				LISTENER_SCRIPT,
				listenerArgs({ ...LISTENER_LIMITS, ...this.#deps.listener }),
			);
			const { approvals } = this.#deps;
			const tunnel = await followListener(child, {
				onLine,
				...(approvals
					? {
							onRequest: (line: string, connection: ApprovalConnection) =>
								this.#asked(target, line, connection),
						}
					: {}),
				limits: this.#deps.listener,
				timers: this.#timers,
				now: this.#deps.clock,
			});
			// switched off, the last session ended, or the way there changed while it was starting
			const now = this.#deps.store.get(target);
			if (!now || !this.#wanted(now) || this.#way(now) !== way) {
				tunnel.close();
				throw new NeoError("UNAVAILABLE", `${row.name} is not listened to`);
			}
			this.#listeners.set(target, tunnel);
			this.#why.delete(target);
			approvals?.follow(target);
			if (this.#silent(target)) this.#deps.answered?.(target);
			tunnel.onExit(() => {
				if (this.#listeners.get(target) === tunnel)
					this.#listeners.delete(target);
			});
			return tunnel;
		} catch (error) {
			this.#noteFailure(row, error);
			this.#why.set(target, messageOf(error));
			throw error;
		}
	}

	/** A hook of this server waits for an answer: for this server only, whatever the line says, and only while it may be. */
	#asked(target: string, line: string, connection: ApprovalConnection): void {
		const row = this.#deps.store.get(target);
		if (row && this.#wanted(row))
			this.#deps.approvals?.take(target, line, connection);
		else connection.close();
	}

	/**
	 * A script of the approvals on a switched-on server (the look at a pane, the arm files): only while it is listened to, so
	 * that a sleeping one is asked nothing more and nothing is tried where no sign-in may be.
	 */
	async run(options: RunScriptOptions): Promise<RunScriptResult> {
		const row = this.#require(options.target ?? "");
		const driver = this.#deps.driver();
		if (!this.#listeners.has(row.id) || !this.#wanted(row) || !driver.runScript)
			throw new NeoError(
				"UNAVAILABLE",
				`neod is not connected to ${row.name} right now.`,
			);
		this.#deps.connections.endpoint(row);
		try {
			return await driver.runScript({ ...options, savedServer: true });
		} catch (error) {
			this.#noteFailure(row, error);
			throw error;
		}
	}

	#closeListener(id: string): void {
		const tunnel = this.#listeners.get(id);
		this.#listeners.delete(id);
		tunnel?.close();
	}

	/** Refuses, without any ssh, a server that nothing may be started on. */
	#mayAsk(row: SshServerRow): void {
		if (this.#blocked(row))
			throw new NeoError(
				"CONFLICT",
				`neod asks nothing of ${row.name} until its sign-in is settled (Servers › ${row.name}).`,
			);
		this.#deps.connections.endpoint(row);
	}

	/** The one way a script of this service reaches a saved server: refused before any ssh when nothing may be started on it. */
	async #spawn(row: SshServerRow, script: string, args?: string[]) {
		this.#mayAsk(row);
		const driver = this.#deps.driver();
		if (!driver.spawnServerScript)
			throw new NeoError("UNAVAILABLE", "Not available on this host");
		return driver.spawnServerScript({
			target: row.id,
			script,
			...(args ? { args } : {}),
		});
	}

	/** A fixed script to its end, with a time limit that counts from the login. */
	async #script(options: RunScriptOptions): Promise<RunScriptResult> {
		const row = this.#require(options.target ?? "");
		try {
			const child = await this.#spawn(row, options.script, options.args);
			let stdout = "";
			let late = false;
			let over = false;
			let timer: unknown;
			child.stdout.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				if (stdout.length + chunk.length > OUTPUT_MAX) child.kill();
				else stdout += chunk;
			});
			const drained = finished(child.stdout).catch(() => {});
			child.stdin.end(options.stdin ?? "");
			const limit = () => {
				if (!over)
					timer = this.#timers.setTimeout(() => {
						late = true;
						child.kill();
					}, options.timeoutMs ?? 30_000);
			};
			if (child.signedIn) void child.signedIn.then(limit);
			else limit();
			const exit = await child.exited;
			over = true;
			if (timer !== undefined) this.#timers.clearTimeout(timer);
			await drained;
			if (late)
				throw new NeoError("UNAVAILABLE", `${row.name} did not answer in time`);
			if (exit.failure) throw exit.failure;
			return { code: exit.code ?? -1, stdout, stderr: "" };
		} catch (error) {
			this.#noteFailure(row, error);
			throw error;
		}
	}

	/** What the hub and the roster run: only while the server is heard from, so that a sleeping one is asked nothing more. */
	async #heard(options: RunScriptOptions): Promise<RunScriptResult> {
		if (!this.#listeners.has(options.target ?? ""))
			throw new NeoError("UNAVAILABLE", "The server is not listened to");
		return this.#script(options);
	}

	async #check(
		row: SshServerRow,
		run: (options: RunScriptOptions) => Promise<RunScriptResult>,
	): Promise<SshServerClaudeCheck> {
		const way = this.#way(row);
		const { stdout } = await run({
			target: row.id,
			script: CHECK_SERVER_SCRIPT,
			timeoutMs: 20_000,
		});
		const facts = parsePluginStatus(stdout);
		if (!facts.complete)
			throw new NeoError("UNAVAILABLE", `${row.name} did not answer in full`);
		const check = {
			claude: facts.cli,
			jq: facts.jq,
			perl: facts.perl,
			tmux: stdout.split("\n").includes("tmux yes"),
			plugin: judgePlugin(facts, BUNDLE, new Set()).state,
		};
		// what an old way there answered is not kept for the new one
		const now = this.#deps.store.get(row.id);
		if (now && this.#way(now) === way) this.#checks.set(row.id, check);
		return check;
	}

	// ---- the rules ------------------------------------------------------------------------------------------------------

	#hops(row: SshServerRow): SshServerRow[] {
		const jump = row.jumpId ? this.#deps.store.get(row.jumpId) : undefined;
		return jump ? [jump, row] : [row];
	}

	/** The states in which neod starts nothing on a server until the owner acts. */
	#blocked(row: SshServerRow): boolean {
		const hops = this.#hops(row);
		if (hops.some((hop) => !hop.hostKey || isMarked(hop))) return true;
		if (
			row.lastOk === false &&
			serverFailureKind(row.lastText ?? "") === "host-key-changed"
		)
			return true;
		const noted = this.#changed.get(row.id);
		if (!noted) return false;
		// a login that worked since then (the session list, Test) says that the server is itself again
		if (row.lastOk === true && (row.lastAt ?? 0) > noted.at) {
			this.#changed.delete(row.id);
			return false;
		}
		return noted.way === this.#way(row);
	}

	#way(row: SshServerRow): string {
		return wayOf(row, (id) => this.#deps.store.get(id));
	}

	#noteFailure(row: SshServerRow, error: unknown): void {
		if (
			error instanceof NeoError &&
			serverFailureKind(error.message) === "host-key-changed"
		)
			this.#changed.set(row.id, {
				way: this.#way(row),
				at: this.#deps.clock(),
			});
	}

	#hasSession(id: string): boolean {
		return this.#deps
			.sessions()
			.some((s) => s.target === id && s.state === "running" && !s.kept);
	}

	/** Whether the session list gets no answer from the server. */
	#silent(id: string): boolean {
		return this.#deps
			.sessions()
			.some((s) => s.target === id && s.answering?.state === "silent");
	}

	#wanted(row: SshServerRow): boolean {
		return (
			!this.#stopped &&
			this.#isOn(row.id) &&
			row.keep !== "neod" &&
			this.#hasSession(row.id) &&
			!this.#blocked(row)
		);
	}

	#require(id: string): SshServerRow {
		const row = this.#deps.store.get(id);
		if (!row) throw new NeoError("NOT_FOUND", "There is no such server");
		return row;
	}

	#turn<T>(id: string, fn: () => Promise<T>): Promise<T> {
		const before = this.#turns.get(id) ?? Promise.resolve();
		const run = before.then(fn, fn);
		const tail = run.catch(() => undefined);
		this.#turns.set(id, tail);
		void tail.then(() => {
			if (this.#turns.get(id) === tail) this.#turns.delete(id);
		});
		return run;
	}

	// ---- the setting ----------------------------------------------------------------------------------------------------

	#read(): Record<string, Switch> {
		const row = this.#deps.db
			.select()
			.from(setting)
			.where(eq(setting.key, KEY))
			.get();
		const stored = Switches.safeParse(row?.value);
		return stored.success ? stored.data : {};
	}

	#isOn(id: string): boolean {
		return onState(this.#read()[id]) && this.#deps.store.get(id) !== undefined;
	}

	#write(id: string, state: Switch | undefined): void {
		const next = this.#read();
		if (state) next[id] = state;
		else delete next[id];
		const updatedAt = this.#deps.clock();
		this.#deps.db
			.insert(setting)
			.values({ key: KEY, value: next, updatedAt })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value: next, updatedAt },
			})
			.run();
	}

	#audit(
		who: Who,
		action: string,
		row: SshServerRow,
		detail: Record<string, unknown>,
	): void {
		writeAudit(this.#deps.db, this.#deps.clock(), {
			actor: who.actor,
			ip: who.ip,
			action,
			target: row.name,
			detail: { server: row.id, ...detail },
		});
	}
}
