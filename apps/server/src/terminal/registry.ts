import { randomInt } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	isTmuxMissing,
	type RemoteSession,
	type SessionPresence,
	type TerminalDriver,
} from "@neo/host";
import {
	type Attachment,
	ContainerId,
	DEFAULT_TERMINAL_SETTINGS,
	type DeviceInfo,
	defaultSessionName,
	isServerTarget,
	NeoError,
	type SessionId,
	type SessionTitle,
	sessionTitles,
	TARGET_SLOW_MS,
	type TargetAnswer,
	TERMINAL_GONE,
	type TerminalEvent,
	type TerminalGone,
	type TerminalRole,
	type TerminalSession,
} from "@neo/shared";
import { and, asc, eq, lte } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { terminalAttachment, terminalSession } from "../db/schema.js";
import { ClipboardStore } from "./clipboard.js";

export const CONTROLLER_TIMEOUT_MS = 60_000;
export const RECONCILE_MS = 30_000;
/** The rows the answers of one saved server can make. */
const SERVER_ROWS_MAX = 200;
/** The longest wait before a saved server that did not answer is asked again. */
export const SERVER_RECONCILE_MAX_MS = 10 * 60_000;
/** Saved servers asked at once: sshd drops connections that arrive together (`MaxStartups`), so also at a jump host. */
const SERVERS_AT_ONCE = 5;
const SWEEP_MS = 5_000;
/** How long "Forget" waits for a target to say that the session runs there; then it counts as one that does not answer. */
export const FORGET_WAIT_MS = 3_000;
/** A target that took longer the last time gets that time and this much more, at most `FORGET_WAIT_MAX_MS`. */
export const FORGET_SLACK_MS = 1_000;
export const FORGET_WAIT_MAX_MS = 10_000;
/** How long a start waits for this host's sessions; well under the 10 s Fastify gives an `onReady` hook. */
const START_WAIT_MS = 3_000;
/** At most this many devices attached to one session. */
export const MAX_ATTACHMENTS = 8;
/** How long a session that ended without the owner ending it stays in the list. One the owner ends goes at once. */
export const ENDED_KEEP_MS = 24 * 60 * 60_000;

/** The host is the driver's default target: its calls carry none. */
const forDriver = (target: string): string | undefined =>
	target === "host" ? undefined : target;

const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";

/** 10 chars of `[a-z0-9]` from the system CSPRNG. */
export const newSessionId = (): SessionId =>
	Array.from({ length: 10 }, () => ID_CHARS[randomInt(ID_CHARS.length)]).join(
		"",
	);

/** What kind of failure it was, for the log. */
const kindOf = (error: unknown): string =>
	error instanceof NeoError
		? error.code
		: error instanceof Error
			? error.name
			: "unknown";

export type TerminalErrorCode =
	| "NO_SESSION"
	| "ENDED"
	| "NOT_ATTACHED"
	| "TOO_MANY_ATTACHMENTS"
	/** The machine the session lives on cannot be reached, so it cannot be killed (it can be forgotten). */
	| "UNREACHABLE"
	/** tmux on this host failed to end the session. */
	| "KILL_FAILED"
	/** The session is alive: it has to be killed before its row can go. */
	| "RUNNING";

export class TerminalError extends Error {
	constructor(
		readonly code: TerminalErrorCode,
		message: string,
	) {
		super(message);
		this.name = "TerminalError";
	}
}

export interface Timers {
	setInterval(callback: () => void, ms: number): unknown;
	clearInterval(handle: unknown): void;
}

export interface RegistryOptions {
	db: Db;
	driver: TerminalDriver;
	/** The account sessions run as (`NEO_LOGIN_USER`; "neo" for the mock). */
	user: string;
	/** The account of a machine target (2b.6); the host's `user` for anything it does not know. */
	userFor?: (target: string) => string | undefined;
	/** What the owner named this server (Settings > Boxes), asked each time; undefined: the driver's label. */
	hostName?: () => string | undefined;
	/** UTC epoch ms. */
	clock?: () => number;
	timers?: Timers;
	/** Called when a background reconcile fails; the sessions stay as they were. */
	onError?: (error: unknown) => void;
	/** Scrollback recorded for a new session. */
	scrollbackLines?: () => number;
	newId?: () => SessionId;
	controllerTimeoutMs?: number;
	/** A saved server that nothing may be asked of (its saved password is refused): its sessions stay as they are. */
	serverBlocked?: (target: string) => boolean;
	/** How a session create on a saved server went (no `error`: it worked). */
	noteSession?: (target: string, error?: unknown) => void;
	/** How a listing of a saved server's sessions went (no `error`: it answered). */
	noteListed?: (target: string, error?: unknown) => void;
	/** One line for neod's log when a listing ends a session or shows an ended one again: ids only, no name, command or path. */
	log?: (line: string) => void;
}

export interface RegistryEvents {
	/** Anything in the list changed: yields the full list. */
	change: [sessions: TerminalSession[]];
	/** The controller was taken over: tell `from` that the session moved to `to`. */
	moved: [event: { sessionId: SessionId; from: DeviceInfo; to: DeviceInfo }];
	/** The controller was silent for too long and is now a mirror. */
	demoted: [event: { sessionId: SessionId; device: DeviceInfo }];
	/** A device was detached (by itself, or forced). */
	detached: [event: { sessionId: SessionId; deviceId: string }];
	/** The session was killed or vanished from the host. */
	ended: [event: { sessionId: SessionId }];
	/** The "continue on phone" nudge; emitted by the router, delivered by `terminal.events`. */
	push: [event: TerminalEvent];
}

export interface AttachResult {
	role: TerminalRole;
	session: TerminalSession;
	/** Time since this device last detached from the session, if the registry saw it. */
	gapMs: number | null;
}

type SessionRow = typeof terminalSession.$inferSelect;
type AttachmentRow = typeof terminalAttachment.$inferSelect;

/**
 * A shell of a saved server that neod keeps in its own process: no pane to ask, so no directory, and its program is ssh. Every
 * listing of the server names those that live, so one that is missing has ended.
 */
const isKeptShell = (row: SessionRow): boolean =>
	isServerTarget(row.target) && row.cwd === "" && row.paneCommand === "ssh";

const toAttachment = (row: AttachmentRow): Attachment => ({
	device: { id: row.deviceId, label: row.deviceLabel, kind: row.deviceKind },
	attachedAt: row.attachedAt,
	lastSeenAt: row.lastSeenAt,
});

function toSession(row: SessionRow, rows: AttachmentRow[]): TerminalSession {
	const mine = rows.filter((a) => a.sessionId === row.id);
	const controller = mine.find((a) => a.role === "controller");
	// Part of a row is another computer's words. One value no session can have would fail the output check of the whole list,
	// so each is made to fit on the way out.
	const time = (value: number) =>
		Number.isSafeInteger(value) && value >= 0 ? value : 0;
	return {
		id: row.id,
		name: row.name.slice(0, 200) || "Session",
		target: row.target,
		user: row.user,
		cwd: row.cwd.slice(0, 4096),
		createdAt: time(row.createdAt),
		lastActivityAt: time(row.lastActivityAt),
		paneCommand: row.paneCommand?.slice(0, 128) ?? null,
		...(row.named === null ? {} : { named: row.named }),
		...(row.repo ? { repo: row.repo.slice(0, 128) } : {}),
		...(row.number === null ? {} : { number: row.number }),
		scrollbackLines: row.scrollbackLines,
		state: row.state,
		controller: controller ? toAttachment(controller) : null,
		mirrors: mine.filter((a) => a.role === "mirror").map(toAttachment),
	};
}

/**
 * Who has which terminal session: names, ids, last activity, one controller and any number of mirrors per session
 * (up to 8 devices), kept in the database so a restart loses nothing. It reconciles with the host's sessions
 * (`driver.list()`) when it starts and every 30 s. A session ends only when the driver also says, asked for it by name
 * (`driver.has()`), that it is not there; an ended one that a later listing shows is running again.
 */
export class TerminalRegistry {
	readonly events = new EventEmitter<RegistryEvents>();
	/** What programs in the sessions copied (OSC 52): in memory only, dropped with the session. */
	readonly clipboard: ClipboardStore;
	readonly #db: Db;
	readonly #driver: TerminalDriver;
	readonly #user: string;
	readonly #userFor: (target: string) => string | undefined;
	readonly #hostName: () => string | undefined;
	/** Machine targets whose last listing failed: their sessions stay `running` until a listing says otherwise. */
	readonly #unreachable = new Set<string>();
	/**
	 * Saved servers that answer but have lost tmux: the rows that were in it cannot be asked about. The shells neod keeps there
	 * work, so this is said of those rows only.
	 */
	readonly #unanswered = new Map<string, Set<string>>();
	/** How long the listings of a target take: the one that is still out (`since`) and the last one that is over (`took`). */
	readonly #timing = new Map<string, { since?: number; took: number }>();
	/** What the list last said about how the targets answer: a change of that is a change of the list. */
	#answered = "[]";
	readonly #clock: () => number;
	readonly #timers: Timers;
	readonly #onError: (error: unknown) => void;
	readonly #scrollbackLines: () => number;
	readonly #newId: () => SessionId;
	readonly #controllerTimeoutMs: number;
	readonly #serverBlocked: (target: string) => boolean;
	readonly #noteSession: (target: string, error?: unknown) => void;
	readonly #noteListed: (target: string, error?: unknown) => void;
	/** The saved servers being asked now: none of them is asked twice at once. */
	readonly #asking = new Map<string, Promise<void>>();
	/** The listing of a server that has not started yet: it answers every call that comes before it does. */
	readonly #queued = new Map<string, Promise<void>>();
	/** What the targets are called, as the last round read them: the titles of a push need no question of their own. */
	#labels = new Map<string, string>();
	/** Saved servers whose last listing failed: when to ask again, and how long was waited. */
	readonly #serverWait = new Map<string, { until: number; delay: number }>();
	/** Ids being created: the host has (or will have) the session before the row exists. */
	readonly #creating = new Set<string>();
	/** How often the shells of a target were ended: one opened across that is not kept. */
	readonly #changesOf = new Map<string, number>();
	readonly #lastDetached = new Map<string, number>();
	/** Which sign-in attached a device to a session, by `session:device`. */
	readonly #signIns = new Map<string, string>();
	/** Counts the ends, and which one ended a session: a listing asked before it cannot bring the session back. */
	#ends = 0;
	readonly #endedAt = new Map<string, number>();
	/**
	 * The sessions the owner ended, took off the list or removed since neod started: what an open tab of one is told. One
	 * that the clean-up took after its day is not among them.
	 */
	readonly #gone = new Map<string, TerminalGone>();
	readonly #log: (line: string) => void;
	#handles: unknown[] = [];
	#reconciling: Promise<void> | undefined;
	/** The round of the saved servers, apart from the others: one of them that is slow holds up no other session. */
	#askingServers: Promise<void> | undefined;

	constructor(options: RegistryOptions) {
		this.#db = options.db;
		this.#driver = options.driver;
		this.#user = options.user;
		this.#userFor = options.userFor ?? (() => undefined);
		this.#hostName = options.hostName ?? (() => undefined);
		this.#clock = options.clock ?? Date.now;
		// Nothing is kept for a session that does not exist or has ended.
		this.clipboard = new ClipboardStore(
			this.#clock,
			(id) =>
				this.#db
					.select({ state: terminalSession.state })
					.from(terminalSession)
					.where(eq(terminalSession.id, id))
					.get()?.state === "running",
		);
		this.#timers = options.timers ?? { setInterval, clearInterval };
		this.#onError = options.onError ?? (() => {});
		this.#scrollbackLines =
			options.scrollbackLines ??
			(() => DEFAULT_TERMINAL_SETTINGS.scrollbackLines);
		this.#newId = options.newId ?? newSessionId;
		this.#controllerTimeoutMs =
			options.controllerTimeoutMs ?? CONTROLLER_TIMEOUT_MS;
		this.#serverBlocked = options.serverBlocked ?? (() => false);
		this.#noteSession = options.noteSession ?? (() => {});
		this.#noteListed = options.noteListed ?? (() => {});
		this.#log = options.log ?? (() => {});
	}

	/**
	 * Drops attachments left by the previous process (their sockets are gone), starts a first reconcile, then keeps
	 * reconciling and freeing silent controllers. It waits for this host's own sessions only, and for those no longer
	 * than `START_WAIT_MS`: neod's start fails when this takes 10 s, so nothing that does not answer may be waited for.
	 * The round goes on in the background. A failing first reconcile is reported, not fatal.
	 */
	async start(): Promise<void> {
		this.#db.delete(terminalAttachment).run();
		await new Promise<void>((resolve) => {
			const limit = setTimeout(resolve, START_WAIT_MS);
			const hostListed = () => {
				clearTimeout(limit);
				resolve();
			};
			void this.reconcile({ hostListed })
				.catch(this.#onError)
				.finally(hostListed);
		});
		this.#handles = [
			this.#timers.setInterval(
				() => void this.reconcile().catch(this.#onError),
				RECONCILE_MS,
			),
			this.#timers.setInterval(() => this.sweep(), SWEEP_MS),
		];
	}

	/** Stops the timers and resolves once the reconcile in flight (if any) is done, so nothing runs after the caller exits. */
	async stop(): Promise<void> {
		for (const handle of this.#handles) this.#timers.clearInterval(handle);
		this.#handles = [];
		await this.#reconciling?.catch(() => {});
		await this.#askingServers?.catch(() => {});
		await Promise.allSettled(this.#asking.values());
	}

	// Reads

	/** The targets that could not be listed, or asked about a session, the last time. */
	unreachable(): ReadonlySet<string> {
		return this.#unreachable;
	}

	/** How a target answers, when that is not as usual. */
	answering(target: string): TargetAnswer | undefined {
		// a refused saved server is not asked: what is said about its sign-in stands alone
		if (this.#serverBlocked(target)) return;
		if (this.#unreachable.has(target)) return this.#silent(target);
		const timing = this.#timing.get(target);
		if (!timing) return;
		const out = timing.since === undefined ? 0 : this.#clock() - timing.since;
		const slowest = Math.max(out, timing.took);
		if (slowest > TARGET_SLOW_MS)
			return { state: "slow", seconds: Math.round(slowest / 1000) };
	}

	#silent(target: string): TargetAnswer {
		const delay = this.#serverWait.get(target)?.delay ?? RECONCILE_MS;
		return { state: "silent", retrySeconds: delay / 1000 };
	}

	/** `answering` for one running session. */
	#answerOf(row: SessionRow): TargetAnswer | undefined {
		return this.#unanswered.get(row.target)?.has(row.id) &&
			!this.#serverBlocked(row.target)
			? this.#silent(row.target)
			: this.answering(row.target);
	}

	/** The ended sessions whose day is over leave the table. `lastActivityAt` of an ended one is when it ended. */
	#expireEnded(): void {
		const old = this.#db
			.delete(terminalSession)
			.where(
				and(
					eq(terminalSession.state, "ended"),
					lte(terminalSession.lastActivityAt, this.#clock() - ENDED_KEEP_MS),
				),
			)
			.run();
		// no announcement: the pages read the list again on their own, and nothing of these is open
		if (old.changes > 0) this.#log(`${old.changes} ended sessions removed`);
	}

	list(): TerminalSession[] {
		this.#expireEnded();
		const attachments = this.#db.select().from(terminalAttachment).all();
		return this.#db
			.select()
			.from(terminalSession)
			.orderBy(asc(terminalSession.createdAt), asc(terminalSession.id))
			.all()
			.map((row) => {
				const session = toSession(row, attachments);
				const running = row.state === "running";
				const kept =
					running &&
					isServerTarget(row.target) &&
					this.#driver.kept?.(row.id) === true;
				const answering = running ? this.#answerOf(row) : undefined;
				return {
					...session,
					...(kept ? { kept } : {}),
					...(answering ? { answering } : {}),
				};
			});
	}

	get(id: string): TerminalSession | undefined {
		return this.list().find((s) => s.id === id);
	}

	/** What every session is called (`sessionTitles`), by id. */
	titles(): Map<string, SessionTitle> {
		const sessions = this.list();
		const own = this.#hostName();
		return sessionTitles(
			sessions,
			(target) =>
				target === "host"
					? (own ?? this.#labels.get(target) ?? "This host")
					: this.#labels.get(target),
			// a push tells apart what runs: an ended session does not put the machine into a running one's title
			sessions.filter((s) => s.state !== "ended").map((s) => s.id),
		);
	}

	title(id: string): SessionTitle | undefined {
		return this.titles().get(id);
	}

	// Sessions

	async create(input: {
		name?: string;
		named?: boolean;
		target: string;
		cwd?: string;
		command?: string;
	}): Promise<TerminalSession> {
		const id = this.#newId();
		this.#creating.add(id);
		const server = isServerTarget(input.target);
		const changes = this.#changesOf.get(input.target);
		const unchanged = () => {
			if (this.#changesOf.get(input.target) !== changes)
				throw new NeoError(
					"CONFLICT",
					"The server was changed while the session was opened. Try again.",
				);
		};
		try {
			try {
				await this.#driver.ensure({
					id,
					target: input.target,
					cwd: input.cwd,
					command: input.command,
				});
			} catch (error) {
				if (server) this.#noteSession(input.target, error);
				throw error;
			}
			if (server) this.#noteSession(input.target);
			const remote = (await this.#driver.list(forDriver(input.target))).find(
				(s) => s.id === id,
			);
			const named = input.named ?? ((await this.#madeUp(input)) ? false : null);
			unchanged();
			const now = this.#clock();
			this.#db
				.insert(terminalSession)
				.values({
					id,
					name: input.name ?? defaultSessionName(id),
					target: input.target,
					user: this.#userFor(input.target) ?? this.#user,
					cwd: remote?.cwd ?? input.cwd ?? "",
					createdAt: now,
					lastActivityAt: now,
					paneCommand: remote?.paneCommand ?? null,
					named,
					repo: remote?.repo ?? null,
					number: this.#freeNumber(input.target),
					scrollbackLines: this.#scrollbackLines(),
				})
				.run();
		} catch (error) {
			// a session that is not listed keeps no shell in neod
			this.#driver.endKept?.(input.target, id);
			// whatever went wrong across a change of the server: the change is what the owner is told
			unchanged();
			throw error;
		} finally {
			this.#creating.delete(id);
		}
		this.#changed();
		return this.#require(id);
	}

	/**
	 * Whether the name of a create that does not say who chose it is one neod made up: none at all, or the target's label (the
	 * shell of a container, an older web build). Stored as such it follows the label; what else is sent is judged when read.
	 */
	async #madeUp(input: { name?: string; target: string }): Promise<boolean> {
		if (input.name === undefined) return true;
		const targets = await this.#driver.targets?.().catch(() => undefined);
		const label = targets?.find((t) => t.id === input.target)?.label;
		// this server has two: the driver's (an older web build sends it) and the owner's, which the web shows
		const own = input.target === "host" ? this.#hostName() : undefined;
		return [label, own].some((known) => input.name === known?.slice(0, 60));
	}

	/** The numbers the sessions of a target have; `running`: only those of the running ones. */
	#numbers(target: string, running: boolean): Set<number | null> {
		return new Set(
			this.#db
				.select({ number: terminalSession.number })
				.from(terminalSession)
				.where(
					and(
						eq(terminalSession.target, target),
						running ? eq(terminalSession.state, "running") : undefined,
					),
				)
				.all()
				.map((row) => row.number),
		);
	}

	/** The smallest number no running session of the target has (`running: false`: no session at all). */
	#freeNumber(target: string, running = true): number {
		const taken = this.#numbers(target, running);
		let number = 1;
		while (taken.has(number)) number += 1;
		return number;
	}

	/**
	 * Ends the sessions neod keeps itself for a target (a saved server without tmux): their ssh, their key files and their rows.
	 * Sessions in tmux on the target stay. For a server that is removed or reached differently from now on.
	 */
	endKept(target: string): void {
		this.#changesOf.set(target, (this.#changesOf.get(target) ?? 0) + 1);
		const ended = this.#driver.endKept?.(target) ?? [];
		for (const id of ended) {
			this.#end(id, false);
			this.#log(
				`terminal session ${id} on ${target} ended: neod closed its shell, the server was changed or removed`,
			);
		}
		if (ended.length > 0) this.#changed();
	}

	/**
	 * Lets go of every device on the running sessions of a target (their sockets close with the "detached" code, and with them the
	 * ssh programs). The sessions stay in the list: they live in the target's tmux and come back when the target is opened again.
	 * A box whose terminal is switched off is closed this way.
	 */
	closeTarget(target: string): void {
		// what changed about a server may be why it did not answer: it is asked again at the next round
		this.#serverWait.delete(target);
		const rows = this.#db
			.select({
				sessionId: terminalAttachment.sessionId,
				deviceId: terminalAttachment.deviceId,
			})
			.from(terminalAttachment)
			.innerJoin(
				terminalSession,
				eq(terminalSession.id, terminalAttachment.sessionId),
			)
			.where(eq(terminalSession.target, target))
			.all();
		for (const row of rows) this.detach(row.sessionId, row.deviceId);
	}

	/** A target that did not answer is asked at the next round, not after its wait. */
	askAgain(target: string): void {
		this.#serverWait.delete(target);
	}

	/** Drops the running sessions of a target from the list without touching the target (its enrolment was removed). */
	endTarget(target: string): void {
		this.endKept(target);
		for (const row of this.#db
			.select()
			.from(terminalSession)
			.where(
				and(
					eq(terminalSession.target, target),
					eq(terminalSession.state, "running"),
				),
			)
			.all()) {
			this.#end(row.id, false);
			this.#log(
				`terminal session ${row.id} on ${target} ended: the target was removed`,
			);
		}
		this.#forgetAnswers(target);
		this.#serverWait.delete(target);
		this.#changed();
	}

	rename(id: string, name: string): TerminalSession {
		this.#require(id);
		this.#db
			.update(terminalSession)
			.set({ name, named: true })
			.where(eq(terminalSession.id, id))
			.run();
		this.#changed();
		return this.#require(id);
	}

	/** Why the session `id` is not listed, where the owner saw to it; else undefined. */
	goneBy(id: string): TerminalGone | undefined {
		return this.#gone.get(id);
	}

	/**
	 * The owner ends a session: it is killed and leaves the list at once, with no row left to remove. One that could not be
	 * killed stays and the error says why: a session that may still run is never taken off here.
	 */
	async kill(id: string): Promise<void> {
		// asked twice (a second window, a second device): it is gone already
		if (!this.#row(id) && this.#endedAt.has(id)) return;
		const session = this.#require(id);
		if (session.state === "ended") {
			this.#removedByOwner([id]);
			return;
		}
		// said before the call: the shell can exit, and its sockets close, while the call still runs
		this.#gone.set(id, TERMINAL_GONE.killed);
		try {
			await this.#driver.kill(id, forDriver(session.target));
		} catch (error) {
			this.#gone.delete(id);
			// The real driver already treats "no tmux server / no such session" as killed; what is left is a machine that
			// is off or does not answer. The session may well be alive there: keep the row, and say what can be done.
			this.#onError(error);
			if (session.target === "host") {
				throw new TerminalError(
					"KILL_FAILED",
					"tmux on this host did not end the session; it may still be running (the details are in the neod log)",
				);
			}
			const machine =
				(await this.#driver.targets?.().catch(() => []))?.find(
					(t) => t.id === session.target,
				)?.label ?? session.target;
			// such a server does answer; one with a refused password was not asked
			const why = isTmuxMissing(error)
				? `tmux was not found on ${machine}`
				: this.#serverBlocked(session.target)
					? `neod does not sign in to ${machine} while its saved password is refused`
					: undefined;
			// What neod says of a saved server it could not sign in to is a sentence of its own, and on a password sign-in it
			// holds no word of the server's. "did not answer" would be false for a changed host key or a key that is gone.
			if (!why && isServerTarget(session.target) && error instanceof NeoError)
				throw new TerminalError(
					"UNREACHABLE",
					`${error.message}${error.message.endsWith(".") ? "" : "."} The session could not be killed; it may still be running there`,
				);
			throw new TerminalError(
				"UNREACHABLE",
				`${why ?? `${machine} did not answer`}, so the session could not be killed; it may still be running there`,
			);
		}
		// who is attached is told that it ended, then the row goes
		this.#end(id, false);
		this.#drop([id]);
	}

	/**
	 * Takes the row of a session out of the list (its attachments go with it). An ended session just goes. A running
	 * one needs `forget` and a machine that cannot be asked (stopped, or not answering): the remote session is left
	 * alone and may still exist. A running session on a machine that answers must be killed first. A target neod knows
	 * as silent, or does not sign in to, is not asked; any other has `FORGET_WAIT_MS` to say that the session runs, and a
	 * slow one a little more than it took the last time.
	 */
	async remove(id: string, options?: { forget?: boolean }): Promise<void> {
		const session = this.#require(id);
		if (session.state === "running") {
			// a shell in this process: a listing that fails (a refused or silent server) says nothing about it, and kill works
			if (this.#driver.kept?.(id))
				throw new TerminalError(
					"RUNNING",
					"neod holds this shell; kill it instead",
				);
			if (!options?.forget || (await this.#answers(session, id))) {
				throw new TerminalError(
					"RUNNING",
					options?.forget
						? "the machine answers and the session is still running there; kill it instead of forgetting it"
						: "the session is still running; kill it first",
				);
			}
			this.#gone.set(id, TERMINAL_GONE.forgotten);
			this.#end(id, false);
			this.#log(
				`terminal session ${id} on ${session.target} ended: forgotten by the owner`,
			);
			this.#drop([id]);
			return;
		}
		this.#removedByOwner([id]);
	}

	/** Ended rows the owner takes away: a tab that still shows one closes. */
	#removedByOwner(ids: string[]): void {
		for (const id of ids) this.#gone.set(id, TERMINAL_GONE.removed);
		this.#drop(ids);
	}

	/** Removes every ended session (of one target, or of all). Returns how many. */
	clearEnded(target?: string): number {
		const ids = this.#db
			.select({ id: terminalSession.id })
			.from(terminalSession)
			.where(
				target === undefined
					? eq(terminalSession.state, "ended")
					: and(
							eq(terminalSession.state, "ended"),
							eq(terminalSession.target, target),
						),
			)
			.all()
			.map((row) => row.id);
		this.#removedByOwner(ids);
		return ids.length;
	}

	/**
	 * Whether the session is alive and its machine says so right now. A machine that is stopped or does not answer
	 * does not; one that answers without the session proves it gone.
	 */
	async #answers(session: TerminalSession, id: string): Promise<boolean> {
		if (
			session.answering?.state === "silent" ||
			this.#serverBlocked(session.target)
		)
			return false;
		const ask = async () => {
			if (session.target !== "host") {
				const targets = (await this.#driver.targets?.().catch(() => [])) ?? [];
				const machine = targets.find((t) => t.id === session.target);
				if (!machine || machine.state === "stopped") return false;
			}
			const remote = await this.#driver.list(forDriver(session.target));
			return remote.some((r) => r.id === id);
		};
		// a slow computer could else never answer in time, and its running session be taken off the list
		const took = this.#timing.get(session.target)?.took ?? 0;
		const wait = Math.min(
			Math.max(FORGET_WAIT_MS, took + FORGET_SLACK_MS),
			FORGET_WAIT_MAX_MS,
		);
		let limit: ReturnType<typeof setTimeout> | undefined;
		const tooLong = new Promise<boolean>((resolve) => {
			limit = setTimeout(resolve, wait, false);
		});
		try {
			return await Promise.race([ask().catch(() => false), tooLong]);
		} finally {
			clearTimeout(limit);
		}
	}

	#drop(ids: string[]): void {
		if (ids.length === 0) return;
		this.#db.transaction((tx) => {
			for (const id of ids)
				tx.delete(terminalSession).where(eq(terminalSession.id, id)).run();
		});
		for (const id of ids) this.clipboard.drop(id);
		this.#changed();
	}

	// Attachments

	/** The neod session that attached this device to the session; undefined when none is recorded. */
	signInOf(id: string, deviceId: string): string | undefined {
		return this.#signIns.get(`${id}:${deviceId}`);
	}

	attach(
		id: string,
		device: DeviceInfo,
		mode: TerminalRole,
		signIn?: string,
	): AttachResult {
		this.#expireController(id);
		const session = this.#running(id);
		const others = [session.controller, ...session.mirrors].filter(
			(a): a is Attachment => a !== null && a.device.id !== device.id,
		);
		if (others.length >= MAX_ATTACHMENTS) {
			throw new TerminalError(
				"TOO_MANY_ATTACHMENTS",
				`at most ${MAX_ATTACHMENTS} devices can attach to one session`,
			);
		}
		const role: TerminalRole =
			mode === "controller" &&
			(session.controller === null ||
				session.controller.device.id === device.id)
				? "controller"
				: "mirror";
		const now = this.#clock();
		const detachedAt = this.#lastDetached.get(`${id}:${device.id}`);
		if (signIn !== undefined) this.#signIns.set(`${id}:${device.id}`, signIn);
		this.#db.transaction((tx) => {
			tx.delete(terminalAttachment)
				.where(
					and(
						eq(terminalAttachment.sessionId, id),
						eq(terminalAttachment.deviceId, device.id),
					),
				)
				.run();
			tx.insert(terminalAttachment)
				.values({
					sessionId: id,
					deviceId: device.id,
					deviceLabel: device.label,
					deviceKind: device.kind,
					role,
					attachedAt: now,
					lastSeenAt: now,
				})
				.run();
			tx.update(terminalSession)
				.set({ lastActivityAt: now })
				.where(eq(terminalSession.id, id))
				.run();
		});
		this.#changed();
		return {
			role,
			session: this.#require(id),
			gapMs: detachedAt === undefined ? null : now - detachedAt,
		};
	}

	detach(id: string, deviceId: string): void {
		const result = this.#db
			.delete(terminalAttachment)
			.where(
				and(
					eq(terminalAttachment.sessionId, id),
					eq(terminalAttachment.deviceId, deviceId),
				),
			)
			.run();
		if (result.changes === 0) return;
		this.#lastDetached.set(`${id}:${deviceId}`, this.#clock());
		this.#signIns.delete(`${id}:${deviceId}`);
		this.events.emit("detached", { sessionId: id, deviceId });
		this.#changed();
	}

	/** A mirror takes control; the previous controller becomes a mirror and is told it moved. */
	takeover(id: string, deviceId: string): TerminalSession {
		this.#running(id);
		const mine = this.#attachment(id, deviceId);
		const previous = this.#controllerRow(id);
		if (previous?.deviceId === deviceId) return this.#require(id);
		this.#db.transaction((tx) => {
			if (previous) this.#setRole(tx, id, previous.deviceId, "mirror");
			this.#setRole(tx, id, mine.deviceId, "controller");
		});
		const session = this.#require(id);
		if (previous) {
			this.events.emit("moved", {
				sessionId: id,
				from: toAttachment(previous).device,
				to: toAttachment(mine).device,
			});
		}
		this.#changed();
		return session;
	}

	/** The controller becomes a mirror, so another device can take over. */
	stepDown(id: string, deviceId: string): TerminalSession {
		this.#running(id);
		const mine = this.#attachment(id, deviceId);
		if (mine.role === "controller") {
			this.#setRole(this.#db, id, deviceId, "mirror");
			this.#changed();
		}
		return this.#require(id);
	}

	/**
	 * The device is still there (ping, or input when `input` is set). Not announced: it changes no one's view
	 * beyond a timestamp.
	 */
	seen(id: string, deviceId: string, input = false): void {
		const now = this.#clock();
		this.#db
			.update(terminalAttachment)
			.set({ lastSeenAt: now })
			.where(
				and(
					eq(terminalAttachment.sessionId, id),
					eq(terminalAttachment.deviceId, deviceId),
				),
			)
			.run();
		if (input) {
			this.#db
				.update(terminalSession)
				.set({ lastActivityAt: now })
				.where(eq(terminalSession.id, id))
				.run();
		}
	}

	/** Controllers silent for the timeout become mirrors, so the session can be taken over. */
	sweep(): void {
		const cutoff = this.#clock() - this.#controllerTimeoutMs;
		for (const row of this.#db
			.select()
			.from(terminalAttachment)
			.where(eq(terminalAttachment.role, "controller"))
			.all()) {
			if (row.lastSeenAt <= cutoff) this.#demote(row);
		}
		// a listing that is still out grows slow while nothing else happens
		this.#announceAnswers();
	}

	/**
	 * Asks the one computer a session is on, now: for a PTY that just ended there. A round that hangs on another computer
	 * does not hold this up. A machine that is switched off is not asked.
	 */
	async look(target: string): Promise<void> {
		if (isServerTarget(target)) return this.#askServer(target);
		if (target !== "host") {
			const targets = await this.#driver.targets?.().catch(() => undefined);
			if (targets?.find((t) => t.id === target)?.state === "stopped") return;
		}
		const startedAt = this.#clock();
		const known = this.#known();
		// a container's shells live in neod: there is nothing to say about how it answers
		const { changed } = await (ContainerId.safeParse(target).success
			? this.#reconcileTarget(target, startedAt, known)
			: this.#ask(target, startedAt, known));
		if (changed) this.#changed();
	}

	/**
	 * Brings the sessions in line with the host's: vanished ones end, unknown ones are adopted. Calls share the one in
	 * flight; `fresh` is for a caller that knows something changed on the host just now (a PTY exited): the in-flight
	 * list may predate that, so it waits for it and lists again.
	 */
	async reconcile(options?: {
		fresh?: boolean;
		/** false: the saved servers are neither asked nor waited for. An id: only that server, nothing else is asked or waited for. */
		servers?: boolean | string;
		/** Called once this host's own sessions are in line; the other targets may still be asked then. */
		hostListed?: () => void;
	}): Promise<void> {
		const servers = options?.servers ?? true;
		// always a listing from after this call; a machine that is silent holds up nobody who asks about a server
		if (typeof servers === "string") return this.#askServer(servers);
		const all = servers === true;
		if (options?.fresh) {
			await this.#reconciling?.catch(() => {});
			if (all) await this.#askingServers?.catch(() => {});
		}
		this.#reconciling ??= this.#reconcile(options?.hostListed).finally(() => {
			this.#reconciling = undefined;
		});
		if (all)
			this.#askingServers ??= this.#reconcileServers().finally(() => {
				this.#askingServers = undefined;
			});
		await this.#reconciling;
		if (all) await this.#askingServers;
	}

	// Internals

	async #reconcile(hostListed?: () => void): Promise<void> {
		const startedAt = this.#clock();
		const known = this.#known();
		// A failing host listing is an error for the caller, as before.
		const host = await this.#ask("host", startedAt, known);
		if (host.failure) this.#onError(host.failure.error);
		// said at once: a machine further down that is silent does not hold this back
		if (host.changed) this.#changed();
		let changed = false;
		hostListed?.();
		// A machine that is stopped or cannot be listed keeps its sessions `running`: they may well be alive in it.
		const listed = await this.#driver.targets?.().catch(() => undefined);
		const targets = listed ?? [];
		if (listed)
			this.#labels = new Map(listed.map((t) => [t.id, t.label] as const));
		const machinesUp = targets.filter(
			(t) => (t.kind === "vm" || t.kind === "box") && t.state !== "stopped",
		);
		// a machine that is off, or gone, is not asked: nothing is said about how it answers
		if (listed) {
			for (const id of new Set([
				...this.#timing.keys(),
				...this.#unreachable,
			])) {
				if (id === "host" || isServerTarget(id)) continue;
				if (!machinesUp.some((t) => t.id === id)) this.#forgetAnswers(id);
			}
			this.#announceAnswers();
		}
		// side by side: one that does not answer does not delay what is asked of the next
		await Promise.all(
			machinesUp.map(async (target) => {
				try {
					const round = await this.#ask(target.id, startedAt, known);
					if (round.changed) this.#changed();
				} catch {
					// it counts as not reached
				}
			}),
		);
		// A shell in a container lives in this process, in no tmux: it is gone with the container (which is then no target) or when
		// its process exits. So the containers asked are those the running sessions are in, not the targets.
		const machines = new Set(
			targets
				.filter((t) => t.kind === "vm" || t.kind === "box")
				.map((t) => t.id),
		);
		const inContainers = new Set(
			[...known.values()]
				.filter(
					(row) =>
						row.state === "running" &&
						ContainerId.safeParse(row.target).success &&
						!machines.has(row.target),
				)
				.map((row) => row.target),
		);
		for (const target of inContainers) {
			try {
				const round = await this.#reconcileTarget(target, startedAt, known);
				changed ||= round.changed;
			} catch {
				// Listing a container's shells does not fail while Docker is up; keep the sessions until it answers.
			}
		}
		if (changed) this.#changed();
	}

	/**
	 * Saved servers are asked only while they have running sessions in the list: each question is a login on somebody else's
	 * computer. One that does not answer keeps its sessions and is asked again later and later.
	 */
	async #reconcileServers(): Promise<void> {
		const servers = new Set(
			[...this.#known().values()]
				.filter((row) => row.state === "running" && isServerTarget(row.target))
				.map((row) => row.target),
		);
		for (const target of this.#serverWait.keys())
			if (!servers.has(target)) this.#serverWait.delete(target);
		for (const target of [...this.#timing.keys(), ...this.#unreachable])
			if (isServerTarget(target) && !servers.has(target))
				this.#forgetAnswers(target);
		const left = [...servers];
		const askNext = async () => {
			for (let next = left.shift(); next; next = left.shift())
				await this.#askServer(next);
		};
		await Promise.all(Array.from({ length: SERVERS_AT_ONCE }, askNext));
	}

	/**
	 * Asks one saved server, after whoever is asking it now: the answer is from after this call. Calls that come while the
	 * next listing still waits for its turn share it.
	 */
	#askServer(target: string): Promise<void> {
		const waiting = this.#queued.get(target);
		if (waiting) return waiting;
		const next: Promise<void> = (this.#asking.get(target) ?? Promise.resolve())
			.catch(() => {})
			.then(() => {
				this.#queued.delete(target);
				return this.#listServer(target);
			})
			.finally(() => {
				if (this.#asking.get(target) === next) this.#asking.delete(target);
			});
		this.#asking.set(target, next);
		this.#queued.set(target, next);
		return next;
	}

	async #listServer(target: string): Promise<void> {
		if (this.#serverBlocked(target)) {
			this.#unreachable.add(target);
			return;
		}
		const startedAt = this.#clock();
		const wait = this.#serverWait.get(target);
		if (wait && startedAt < wait.until) return;
		let changed = false;
		let failure: { error: unknown } | undefined;
		try {
			({ changed, failure } = await this.#ask(
				target,
				startedAt,
				this.#known(),
			));
		} catch (error) {
			failure = { error };
		}
		if (failure) {
			const delay = Math.min(
				wait ? wait.delay * 2 : RECONCILE_MS,
				SERVER_RECONCILE_MAX_MS,
			);
			// from the end of the try: one that takes as long as the wait would else be asked again at once
			this.#serverWait.set(target, { delay, until: this.#clock() + delay });
			this.#noteListed(target, failure.error);
		} else {
			this.#serverWait.delete(target);
			this.#noteListed(target);
		}
		if (changed) this.#changed();
		// after the wait is set: it says when the server is asked next
		this.#announceAnswers();
	}

	/** `#reconcileTarget`, noting how the target answered: how long it took, and whether it did. */
	async #ask(
		target: string,
		startedAt: number,
		known: Map<string, SessionRow>,
	): Promise<{ changed: boolean; failure?: { error: unknown } }> {
		const since = this.#clock();
		const took = this.#timing.get(target)?.took ?? 0;
		this.#timing.set(target, { since, took });
		let answered = false;
		let failure: unknown;
		let unanswered: Set<string> | undefined;
		try {
			const round = await this.#reconcileTarget(target, startedAt, known);
			answered = !round.failure;
			failure = round.failure?.error;
			unanswered = round.unanswered;
			return round;
		} catch (error) {
			failure = error;
			throw error;
		} finally {
			this.#timing.set(target, { took: this.#clock() - since });
			// one line for the change, not for every round; never the message, which may hold what the computer said
			if (unanswered) {
				if (!this.#unanswered.has(target))
					this.#log(
						`terminal target ${target} has no tmux: the sessions that were in it cannot be asked about`,
					);
				this.#unanswered.set(target, unanswered);
				this.#unreachable.delete(target);
			} else if (answered) {
				const all = this.#unreachable.delete(target);
				if (this.#unanswered.delete(target) || all)
					this.#log(`terminal target ${target} answers again`);
			} else {
				this.#unanswered.delete(target);
				if (!this.#unreachable.has(target)) {
					this.#unreachable.add(target);
					this.#log(
						`terminal target ${target} does not answer (${kindOf(failure)})`,
					);
				}
			}
			// when a saved server is asked next is decided after this: it is announced then
			if (!isServerTarget(target)) this.#announceAnswers();
		}
	}

	#forgetAnswers(target: string): void {
		this.#timing.delete(target);
		this.#unreachable.delete(target);
		this.#unanswered.delete(target);
	}

	/** Tells the watchers when what is said about a target changed. */
	#announceAnswers(): void {
		const answers = JSON.stringify(
			[...new Set([...this.#timing.keys(), ...this.#unreachable])]
				.sort()
				.flatMap((target) => {
					const answer = this.answering(target);
					const rows = this.#unanswered.get(target);
					if (rows) return [[target, answer, [...rows], this.#silent(target)]];
					return answer ? [[target, answer]] : [];
				}),
		);
		if (answers === this.#answered) return;
		this.#answered = answers;
		this.#changed();
	}

	#row(id: string): SessionRow | undefined {
		return this.#db
			.select()
			.from(terminalSession)
			.where(eq(terminalSession.id, id))
			.get();
	}

	/** The rows as they are now, by id. */
	#known(): Map<string, SessionRow> {
		return new Map(
			this.#db
				.select()
				.from(terminalSession)
				.all()
				.map((row) => [row.id, row]),
		);
	}

	/**
	 * Brings the sessions of one target in line with what it lists. A session the listing misses is asked for by name before it
	 * ends: a listing from a stalled computer can come back short. `failure`: that question got no certain answer; the session
	 * stays, and the target counts as not reached. `unanswered`: the target answers but has no tmux (a saved server); these are
	 * the sessions that cannot be asked about.
	 */
	async #reconcileTarget(
		target: string,
		startedAt: number,
		known: Map<string, SessionRow>,
	): Promise<{
		changed: boolean;
		failure?: { error: unknown };
		unanswered?: Set<string>;
	}> {
		const asked = this.#ends;
		const remote = await this.#driver.list(forDriver(target));
		let changed = false;
		const present = new Set<string>();
		// oldest first: the sessions that get their number now are numbered in the order they were made
		const age = (r: RemoteSession) =>
			(r.id === null ? undefined : known.get(r.id)?.createdAt) ?? r.createdAt;
		for (const r of [...remote].sort((a, b) => age(a) - age(b))) {
			if (r.id !== null) present.add(r.id);
			changed = (await this.#reconcileOne(r, known, target, asked)) || changed;
		}
		const stillRunning = (id: string) => this.#row(id)?.state === "running";
		let noServer = false;
		let failure: { error: unknown } | undefined;
		let unanswered: Set<string> | undefined;
		for (const row of known.values()) {
			// A session created after the target was asked is not missing.
			if (
				row.target !== target ||
				row.state !== "running" ||
				present.has(row.id) ||
				row.createdAt >= startedAt ||
				this.#creating.has(row.id) ||
				!stillRunning(row.id)
			)
				continue;
			if (isKeptShell(row)) {
				this.#end(row.id, false);
				this.#log(
					`terminal session ${row.id} on ${target} ended: the shell neod kept for it is gone`,
				);
				changed = true;
				continue;
			}
			// after a question without an answer nothing more is asked
			if (failure) {
				unanswered?.add(row.id);
				continue;
			}
			let answer: SessionPresence = "no-server";
			// "no server" is the answer for every session of the target: it is not asked again
			if (!noServer) {
				try {
					answer = await this.#driver.has(row.id, forDriver(target));
				} catch (error) {
					failure = { error };
					if (isTmuxMissing(error)) unanswered = new Set([row.id]);
					continue;
				}
			}
			if (answer === "running") continue;
			noServer = answer === "no-server";
			// killed while tmux was asked
			if (!stillRunning(row.id)) continue;
			this.#end(row.id, false);
			this.#log(
				`terminal session ${row.id} on ${target} ended: asked again, ${noServer ? "no tmux server runs" : "no such session"}`,
			);
			changed = true;
		}
		return { changed, failure, unanswered };
	}

	/** Returns whether the list changed. `asked`: how many ends there were when the target was asked. */
	async #reconcileOne(
		r: RemoteSession,
		known: Map<string, SessionRow>,
		target: string,
		asked: number,
	): Promise<boolean> {
		const now = this.#clock();
		let id = r.id;
		// being opened; or ended here after the target was asked, so this answer is older than that
		if (
			id !== null &&
			(this.#creating.has(id) || (this.#endedAt.get(id) ?? 0) > asked)
		)
			return false;
		const row = id === null ? undefined : this.#row(id);
		if (row) {
			// a row belongs to its target: what another computer lists says nothing about it
			if (row.target !== target) return false;
			const back = row.state === "ended";
			// a listing that could not look at the folder leaves what was seen there
			const repo =
				r.repo !== undefined ? r.repo : row.cwd === r.cwd ? row.repo : null;
			// a session from before the numbers gets one now; one that comes back gives up a number a running one has taken.
			// A running session's number never changes.
			const number =
				row.number === null ||
				(back && this.#numbers(target, true).has(row.number))
					? this.#freeNumber(target)
					: row.number;
			if (
				!back &&
				row.number !== null &&
				row.cwd === r.cwd &&
				row.paneCommand === r.paneCommand &&
				row.repo === repo
			)
				return false;
			this.#db
				.update(terminalSession)
				.set({
					cwd: r.cwd,
					paneCommand: r.paneCommand,
					repo,
					number,
					state: "running",
				})
				.where(eq(terminalSession.id, row.id))
				.run();
			if (back)
				this.#log(
					`terminal session ${row.id} on ${target} is running again: a listing shows it`,
				);
			return true;
		}
		// removed while the target was asked: the next listing says whether it is still there
		if (id !== null && known.has(id)) return false;
		// a saved server is somebody else's computer: it cannot fill the list by naming ever new sessions
		if (
			isServerTarget(target) &&
			this.#db
				.select({ id: terminalSession.id })
				.from(terminalSession)
				.where(eq(terminalSession.target, target))
				.all().length >= SERVER_ROWS_MAX
		)
			return false;
		if (id === null) {
			// Not started by neo: give it an id by renaming it on the host, and show it under the name it had.
			id = this.#newId();
			try {
				await this.#driver.adopt(r.name, id, forDriver(target));
			} catch (error) {
				this.#onError(error);
				return false;
			}
		}
		// one that was forgotten and is found again is listed: nothing to say of it any more
		this.#gone.delete(id);
		this.#db
			.insert(terminalSession)
			.values({
				id,
				// `neo-<id>` is no name to show: a session whose row is gone comes back under the name of a new one
				name: r.id === null ? r.name : defaultSessionName(r.id),
				// a name its owner gave it in tmux
				named: r.id === null,
				repo: r.repo ?? null,
				number: this.#freeNumber(target),
				target,
				user: this.#userFor(target) ?? this.#user,
				cwd: r.cwd,
				createdAt: r.createdAt,
				lastActivityAt: now,
				paneCommand: r.paneCommand,
				scrollbackLines: this.#scrollbackLines(),
			})
			.run();
		return true;
	}

	#changed(): void {
		this.events.emit("change", this.list());
	}

	#require(id: string): TerminalSession {
		const session = this.get(id);
		if (!session)
			throw new TerminalError("NO_SESSION", `no such session: ${id}`);
		return session;
	}

	#running(id: string): TerminalSession {
		const session = this.#require(id);
		if (session.state === "ended") {
			throw new TerminalError("ENDED", `session ${id} has ended`);
		}
		return session;
	}

	#attachment(id: string, deviceId: string): AttachmentRow {
		const row = this.#db
			.select()
			.from(terminalAttachment)
			.where(
				and(
					eq(terminalAttachment.sessionId, id),
					eq(terminalAttachment.deviceId, deviceId),
				),
			)
			.get();
		if (!row) {
			throw new TerminalError(
				"NOT_ATTACHED",
				`device ${deviceId} is not attached to ${id}`,
			);
		}
		return row;
	}

	#controllerRow(id: string): AttachmentRow | undefined {
		return this.#db
			.select()
			.from(terminalAttachment)
			.where(
				and(
					eq(terminalAttachment.sessionId, id),
					eq(terminalAttachment.role, "controller"),
				),
			)
			.get();
	}

	#setRole(
		db: Pick<Db, "update">,
		id: string,
		deviceId: string,
		role: TerminalRole,
	): void {
		db.update(terminalAttachment)
			.set({ role })
			.where(
				and(
					eq(terminalAttachment.sessionId, id),
					eq(terminalAttachment.deviceId, deviceId),
				),
			)
			.run();
	}

	#demote(row: AttachmentRow): void {
		this.#setRole(this.#db, row.sessionId, row.deviceId, "mirror");
		this.events.emit("demoted", {
			sessionId: row.sessionId,
			device: toAttachment(row).device,
		});
		this.#changed();
	}

	/** Frees the session's controller if it has been silent for too long, before someone attaches. */
	#expireController(id: string): void {
		const row = this.#controllerRow(id);
		if (row && row.lastSeenAt <= this.#clock() - this.#controllerTimeoutMs) {
			this.#demote(row);
		}
	}

	#end(id: string, announce = true): void {
		this.#endedAt.set(id, ++this.#ends);
		const row = this.#row(id);
		// from before the numbers and gone before it was ever listed: one no session of its target has
		const number =
			row && row.number === null
				? { number: this.#freeNumber(row.target, false) }
				: {};
		this.#db.transaction((tx) => {
			tx.delete(terminalAttachment)
				.where(eq(terminalAttachment.sessionId, id))
				.run();
			tx.update(terminalSession)
				// from here on the time of its end: the day it stays in the list counts from it
				.set({ state: "ended", lastActivityAt: this.#clock(), ...number })
				.where(eq(terminalSession.id, id))
				.run();
		});
		// The clipboard history lives in RAM for as long as the session does.
		this.clipboard.drop(id);
		this.events.emit("ended", { sessionId: id });
		if (announce) this.#changed();
	}
}
