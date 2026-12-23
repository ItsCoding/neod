import type { Duplex } from "node:stream";
import {
	AGENT_DEFAULT_TIMEOUT_MS,
	AGENT_MAX_LINE_BYTES,
	AGENT_MAX_OPEN_REQUESTS,
	AGENT_OPS,
	type AgentArgsOf,
	AgentCallOut,
	AgentControlOut,
	AgentHello,
	type AgentMode,
	type AgentOpDef,
	type AgentOpen,
	type AgentOpTable,
	type AgentResultOf,
	AgentStreamOut,
	NeoError,
	parseWireLine,
} from "@neo/shared";
import { classifySshFailure } from "../remote/ssh.js";
import { LineError, LineReader } from "./lines.js";
import type { BoxSession, BoxTransport } from "./transport.js";

// Box 1's side of the link to a box: one control session that stays open (requests, events, a ping), and further sessions, one each
// for a long call or a byte stream. Everything the box sends is checked against the schemas and limits of `@neo/shared/boxes`,
// and a box that breaks them is dropped with a reason that never repeats what it sent.

export type BoxLink =
	| "connecting"
	| "online"
	| "offline"
	/** The box runs another release: only the core operations work. */
	| "mismatch"
	/** Wrong host key or rejected key. Not retried; the owner decides. */
	| "refused";

export interface BoxState {
	link: BoxLink;
	/** When the link last changed (epoch ms). */
	since: number;
	/** The release the box said it runs, the last one seen. */
	release: string | null;
	/** Why it is offline or refused: a short sentence for the owner, never anything the box sent. */
	reason: string | null;
}

export interface BoxConnectionTiming {
	/** Waits between attempts to connect; the last one repeats. */
	reconnectMs: readonly number[];
	pingIntervalMs: number;
	/** A control session with no answer to `box.ping` for this long is closed. */
	pingDeadMs: number;
	/** How long a new session gets to say hello. */
	helloTimeoutMs: number;
	/** Added to an operation's timeout here, so that the agent's own timeout answer arrives first. */
	timeoutSlackMs: number;
	/** A session that stayed up this long counts as a good one: the next attempt after it starts the schedule again. */
	stableMs: number;
}

export const DEFAULT_RECONNECT_MS: readonly number[] = [
	1000, 2000, 5000, 10_000, 30_000,
];

export const DEFAULT_TIMING: BoxConnectionTiming = {
	reconnectMs: DEFAULT_RECONNECT_MS,
	pingIntervalMs: 15_000,
	pingDeadMs: 45_000,
	helloTimeoutMs: 15_000,
	timeoutSlackMs: 2000,
	stableMs: 10_000,
};

/** The wait before attempt number `attempt` (0 is the first retry): 1, 2, 5, 10 seconds, then 30. */
export function reconnectDelayMs(
	attempt: number,
	schedule: readonly number[] = DEFAULT_RECONNECT_MS,
): number {
	return schedule[Math.min(attempt, schedule.length - 1)] ?? 30_000;
}

/** A session that did not get as far as a hello. */
class SessionFailure extends Error {
	constructor(
		readonly kind: "refused" | "offline",
		message: string,
	) {
		super(message);
		this.name = "SessionFailure";
	}
}

interface Opened {
	session: BoxSession;
	reader: LineReader;
	hello: AgentHello;
}

interface Pending {
	resolve(value: unknown): void;
	reject(error: unknown): void;
	def: AgentOpDef;
	timer: ReturnType<typeof setTimeout>;
	ping: boolean;
}

interface Control {
	opened: Opened;
	pending: Map<number, Pending>;
	nextId: number;
	deadTimer?: ReturnType<typeof setTimeout>;
	pingTimer?: ReturnType<typeof setInterval>;
	pingOpen: boolean;
	closeReason?: string;
	closed: boolean;
}

/** Printable ASCII only, cut short: a box's words are data, not terminal output. */
const plain = (text: string, max = 200): string =>
	text.replace(/[^\x20-\x7e]/g, "?").slice(0, max);

export class BoxConnection<T extends AgentOpTable = typeof AGENT_OPS> {
	private readonly name: string;
	private readonly release: string;
	private readonly mismatchMessage: (() => string) | undefined;
	private readonly transport: BoxTransport;
	private readonly ops: T;
	private readonly timing: BoxConnectionTiming;
	private readonly now: () => number;
	private current: BoxState;
	private readonly stateListeners = new Set<(state: BoxState) => void>();
	private readonly eventListeners = new Set<
		(event: { topic: string; data: unknown }) => void
	>();
	private control: Control | null = null;
	private readonly sessions = new Set<BoxSession>();
	private stopped = true;
	private everOnline = false;
	private seenMachineId: string | null = null;
	private attempt = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private running: Promise<void> = Promise.resolve();
	private halt = new AbortController();

	constructor(o: {
		/** What the owner calls the box; the text "<name> is offline" is made from it. */
		name: string;
		/** The release box 1 itself runs. */
		release: string;
		transport: BoxTransport;
		ops?: T;
		timing?: Partial<BoxConnectionTiming>;
		now?: () => number;
		/** The refusal of an action while the box runs another release (default "<name> is being updated"). */
		mismatchMessage?: () => string;
	}) {
		this.mismatchMessage = o.mismatchMessage;
		this.name = o.name;
		this.release = o.release;
		this.transport = o.transport;
		this.ops = o.ops ?? (AGENT_OPS as unknown as T);
		this.timing = { ...DEFAULT_TIMING, ...o.timing };
		this.now = o.now ?? Date.now;
		this.current = {
			link: "offline",
			since: this.now(),
			release: null,
			reason: null,
		};
	}

	get state(): Readonly<BoxState> {
		return this.current;
	}

	/** The machine id hash the box said in its last hello (null before the first). It is no secret, but the agent never sends the id itself. */
	get machineId(): string | null {
		return this.seenMachineId;
	}

	onState(callback: (state: BoxState) => void): () => void {
		this.stateListeners.add(callback);
		return () => this.stateListeners.delete(callback);
	}

	onEvent(
		callback: (event: { topic: string; data: unknown }) => void,
	): () => void {
		this.eventListeners.add(callback);
		return () => this.eventListeners.delete(callback);
	}

	/** Starts connecting, and keeps doing so (see `reconnectDelayMs`) until `stop()`. */
	start(): void {
		if (!this.stopped) return;
		this.stopped = false;
		this.halt = new AbortController();
		this.attempt = 0;
		this.running = this.connect();
	}

	/** Ends every session and stops reconnecting. Resolves when the processes are gone. */
	async stop(): Promise<void> {
		this.stopped = true;
		this.halt.abort();
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		const control = this.control;
		if (control) this.closeControl(control, `${this.name} is offline`);
		const sessions = [...this.sessions];
		for (const session of sessions) session.kill();
		await this.running;
		await Promise.all(sessions.map((s) => s.done));
		this.setState("offline", null);
	}

	/**
	 * Ends the control session and connects again at once. After an update the open session still runs the old agent and says the old
	 * release; a new one says the release the box runs now.
	 */
	reconnect(): void {
		if (this.stopped) return;
		this.attempt = 0;
		const control = this.control;
		if (control) {
			this.closeControl(control, `${this.name} is reconnecting`, true);
			return;
		}
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
			this.running = this.connect();
		}
	}

	/** One operation on the control session. */
	async request<O extends keyof T & string>(
		op: O,
		args: AgentArgsOf<T[O]>,
		opts: { signal?: AbortSignal } = {},
	): Promise<AgentResultOf<T[O]>> {
		const { def, parsed } = this.checkOp(op, "request", args);
		const control = this.usableControl(def);
		if (control.pending.size >= AGENT_MAX_OPEN_REQUESTS - 1)
			throw new NeoError("UNAVAILABLE", `${this.name} is busy`);
		opts.signal?.throwIfAborted();
		return (await this.send(
			control,
			op,
			parsed,
			def,
			false,
			opts.signal,
		)) as AgentResultOf<T[O]>;
	}

	/** One long operation on a session of its own, with progress. Aborting ends the session, which stops the operation on the box. */
	async call<O extends keyof T & string>(
		op: O,
		args: AgentArgsOf<T[O]>,
		opts: { onProgress?(progress: unknown): void; signal?: AbortSignal } = {},
	): Promise<AgentResultOf<T[O]>> {
		const { def, parsed } = this.checkOp(op, "call", args);
		this.usableControl(def);
		opts.signal?.throwIfAborted();
		const opened = await this.openChecked(
			{ kind: "call", op, args: parsed },
			def,
			opts.signal,
		);
		const { session, reader } = opened;
		return await new Promise<AgentResultOf<T[O]>>((resolve, reject) => {
			let settled = false;
			const finish = (fn: () => void): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				opts.signal?.removeEventListener("abort", onAbort);
				this.sessions.delete(session);
				session.kill();
				fn();
			};
			const onAbort = (): void =>
				finish(() => reject(opts.signal?.reason ?? new Error("aborted")));
			opts.signal?.addEventListener("abort", onAbort);
			const timer = setTimeout(
				() =>
					finish(() =>
						reject(
							new NeoError(
								"UNAVAILABLE",
								`${this.name} did not answer in time`,
							),
						),
					),
				(def.timeoutMs ?? AGENT_DEFAULT_TIMEOUT_MS) +
					this.timing.timeoutSlackMs,
			);
			void (async () => {
				for (;;) {
					const line = await reader.readLine();
					if (line === null)
						return finish(() =>
							reject(
								new NeoError(
									"UNAVAILABLE",
									`${this.name} closed the connection`,
								),
							),
						);
					const parsedLine = parseWireLine(line, AgentCallOut);
					if (!parsedLine.ok)
						return finish(() => reject(this.unexpected(parsedLine.reason)));
					const out = parsedLine.value;
					if ("progress" in out) {
						const progress = def.progress?.safeParse(out.progress);
						if (!progress?.success)
							return finish(() =>
								reject(this.unexpected("unexpected progress")),
							);
						try {
							opts.onProgress?.(progress.data);
						} catch {
							// a listener's bug does not end the operation
						}
						continue;
					}
					if ("fatal" in out)
						return finish(() =>
							reject(new NeoError(out.fatal.code, plain(out.fatal.message))),
						);
					if (!out.ok)
						return finish(() =>
							reject(new NeoError(out.error.code, plain(out.error.message))),
						);
					const result = def.result.safeParse(out.result);
					return finish(() =>
						result.success
							? resolve(result.data as AgentResultOf<T[O]>)
							: reject(this.badAnswer()),
					);
				}
			})().catch((error: unknown) =>
				finish(() =>
					reject(
						error instanceof LineError
							? this.unexpected(error.message)
							: new NeoError("UNAVAILABLE", `${this.name} is offline`),
					),
				),
			);
		});
	}

	/** A byte stream on a session of its own: the box answers with one JSON line, then the bytes of the operation run both ways. */
	async stream<O extends keyof T & string>(
		op: O,
		args: AgentArgsOf<T[O]>,
		opts: { signal?: AbortSignal } = {},
	): Promise<Duplex> {
		return (await this.streamWithResult(op, args, opts)).stream;
	}

	/** `stream`, and the result the box put in its first line (checked against the operation's schema). */
	async streamWithResult<O extends keyof T & string>(
		op: O,
		args: AgentArgsOf<T[O]>,
		opts: { signal?: AbortSignal } = {},
	): Promise<{ stream: Duplex; result: AgentResultOf<T[O]> }> {
		const { def, parsed } = this.checkOp(op, "stream", args);
		this.usableControl(def);
		opts.signal?.throwIfAborted();
		const opened = await this.openChecked(
			{ kind: "stream", op, args: parsed },
			def,
			opts.signal,
		);
		const { session, reader } = opened;
		const abort = (): void => {
			session.stream.destroy();
		};
		const timer = setTimeout(
			abort,
			(def.timeoutMs ?? AGENT_DEFAULT_TIMEOUT_MS) + this.timing.timeoutSlackMs,
		);
		opts.signal?.addEventListener("abort", abort);
		session.stream.once("close", () => {
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", abort);
			this.sessions.delete(session);
		});
		try {
			const line = await reader.readLine();
			if (line === null)
				throw new NeoError("UNAVAILABLE", `${this.name} closed the connection`);
			const first = parseWireLine(line, AgentStreamOut);
			if (!first.ok) throw this.unexpected(first.reason);
			const out = first.value;
			if ("fatal" in out)
				throw new NeoError(out.fatal.code, plain(out.fatal.message));
			if (!out.ok) throw new NeoError(out.error.code, plain(out.error.message));
			const result = def.result.safeParse(out.result);
			if (!result.success) throw this.badAnswer();
			clearTimeout(timer);
			if (opts.signal?.aborted)
				throw opts.signal.reason ?? new Error("aborted");
			reader.takeover();
			return {
				stream: session.stream,
				result: result.data as AgentResultOf<T[O]>,
			};
		} catch (error) {
			session.stream.destroy();
			if (error instanceof LineError) throw this.unexpected(error.message);
			throw error;
		}
	}

	// --- the control session ---

	private setState(
		link: BoxLink,
		reason: string | null,
		release: string | null = this.current.release,
	): void {
		const before = this.current;
		if (
			before.link === link &&
			before.reason === reason &&
			before.release === release
		)
			return;
		this.current = {
			link,
			since: before.link === link ? before.since : this.now(),
			release,
			reason,
		};
		for (const listener of [...this.stateListeners]) {
			try {
				listener(this.current);
			} catch {
				// a listener's bug does not end the link
			}
		}
	}

	private emit(event: { topic: string; data: unknown }): void {
		for (const listener of [...this.eventListeners]) {
			try {
				listener(event);
			} catch {
				// a listener's bug does not end the link
			}
		}
	}

	private offline(): NeoError {
		return new NeoError("UNAVAILABLE", `${this.name} is offline`);
	}

	private unexpected(why: string): NeoError {
		return new NeoError(
			"INTERNAL",
			`${this.name} sent an unexpected message: ${why}`,
		);
	}

	/** What an action that is not a core operation is told while the box runs another release. */
	private mismatchRefusal(): string {
		return this.mismatchMessage?.() ?? `${this.name} is being updated`;
	}

	private badAnswer(): NeoError {
		return new NeoError(
			"INTERNAL",
			`${this.name} sent an answer neod does not understand`,
		);
	}

	private checkOp(
		op: string,
		mode: AgentMode,
		args: unknown,
	): { def: AgentOpDef; parsed: unknown } {
		const def = this.ops[op];
		if (!def || (def.mode ?? "request") !== mode)
			throw new NeoError("INVALID", "Unknown operation");
		const parsed = def.args.safeParse(args);
		if (!parsed.success)
			throw new NeoError("INVALID", `Invalid arguments for ${op}`);
		return { def, parsed: parsed.data };
	}

	/** The control session, if the box is there and may be asked this (a box of another release only gets core operations). */
	private usableControl(def: AgentOpDef): Control {
		const control = this.control;
		const link = this.current.link;
		if (
			!control ||
			control.closed ||
			(link !== "online" && link !== "mismatch")
		)
			throw this.offline();
		if (link === "mismatch" && !def.core)
			throw new NeoError("UNAVAILABLE", this.mismatchRefusal());
		return control;
	}

	private send(
		control: Control,
		op: string,
		args: unknown,
		def: AgentOpDef,
		ping: boolean,
		signal?: AbortSignal,
	): Promise<unknown> {
		const id = control.nextId;
		control.nextId += 1;
		const line = `${JSON.stringify({ id, op, args })}\n`;
		if (Buffer.byteLength(line) > AGENT_MAX_LINE_BYTES + 1)
			return Promise.reject(
				new NeoError("INVALID", "The request is too large"),
			);
		return new Promise<unknown>((resolve, reject) => {
			const remove = (): void => {
				const own = control.pending.get(id);
				if (own) clearTimeout(own.timer);
				control.pending.delete(id);
				signal?.removeEventListener("abort", onAbort);
			};
			const onAbort = (): void => {
				remove();
				reject(signal?.reason ?? new Error("aborted"));
			};
			const timer = setTimeout(
				() => {
					remove();
					reject(
						new NeoError("UNAVAILABLE", `${this.name} did not answer in time`),
					);
				},
				(def.timeoutMs ?? AGENT_DEFAULT_TIMEOUT_MS) +
					this.timing.timeoutSlackMs,
			);
			signal?.addEventListener("abort", onAbort);
			control.pending.set(id, {
				def,
				ping,
				timer,
				resolve: (value) => {
					remove();
					resolve(value);
				},
				reject: (error) => {
					remove();
					reject(error);
				},
			});
			control.opened.session.stream.write(line);
		});
	}

	private async connect(): Promise<void> {
		if (this.stopped) return;
		this.setState("connecting", null);
		let opened: Opened;
		try {
			opened = await this.openSession({ kind: "control" }, this.halt.signal);
		} catch (error) {
			if (this.stopped) return;
			if (!(error instanceof SessionFailure)) throw error;
			if (error.kind === "refused") {
				this.setState("refused", error.message);
				return;
			}
			this.setState("offline", error.message);
			this.scheduleReconnect();
			return;
		}
		if (this.stopped) {
			opened.session.kill();
			await opened.session.done;
			return;
		}
		const first = !this.everOnline;
		this.seenMachineId = opened.hello.machineId;
		this.everOnline = true;
		const control: Control = {
			opened,
			pending: new Map(),
			nextId: 0,
			pingOpen: false,
			closed: false,
		};
		this.control = control;
		this.setState(
			opened.hello.release === this.release ? "online" : "mismatch",
			null,
			opened.hello.release,
		);
		if (!first) this.emit({ topic: "resync", data: null });
		this.armDeadTimer(control);
		control.pingTimer = setInterval(
			() => this.ping(control),
			this.timing.pingIntervalMs,
		);
		control.pingTimer.unref();
		const upSince = this.now();
		const reason = await this.readControl(control);
		this.closeControl(control, reason);
		opened.session.kill();
		await opened.session.done;
		if (this.stopped) return;
		this.attempt =
			this.now() - upSince >= this.timing.stableMs ? 0 : this.attempt;
		this.setState("offline", control.closeReason ?? reason);
		this.scheduleReconnect();
	}

	private scheduleReconnect(): void {
		if (this.stopped) return;
		const wait = reconnectDelayMs(this.attempt, this.timing.reconnectMs);
		this.attempt += 1;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.running = this.connect();
		}, wait);
		this.timer.unref();
	}

	private armDeadTimer(control: Control): void {
		if (control.deadTimer) clearTimeout(control.deadTimer);
		control.deadTimer = setTimeout(
			() =>
				this.closeControl(
					control,
					`${this.name} did not answer box.ping`,
					true,
				),
			this.timing.pingDeadMs,
		);
		control.deadTimer.unref();
	}

	private ping(control: Control): void {
		const def = this.ops["box.ping"];
		if (!def || control.pingOpen || control.closed) return;
		control.pingOpen = true;
		this.send(control, "box.ping", {}, def, true).then(
			() => {
				control.pingOpen = false;
				if (!control.closed) this.armDeadTimer(control);
			},
			() => {
				control.pingOpen = false;
			},
		);
	}

	/** Ends the control session (once): every open request fails as offline, and the process is stopped. */
	private closeControl(control: Control, reason: string, kill = false): void {
		if (control.closed) return;
		control.closed = true;
		control.closeReason ??= reason;
		if (control.deadTimer) clearTimeout(control.deadTimer);
		if (control.pingTimer) clearInterval(control.pingTimer);
		if (this.control === control) this.control = null;
		for (const pending of [...control.pending.values()])
			pending.reject(this.offline());
		if (kill || this.stopped) control.opened.session.kill();
		if (kill) this.setState("offline", reason);
	}

	/** Reads the control session until it ends. Returns why it ended. */
	private async readControl(control: Control): Promise<string> {
		const { reader } = control.opened;
		for (;;) {
			let line: string | null;
			try {
				line = await reader.readLine();
			} catch (error) {
				return this.unexpected(
					error instanceof LineError ? error.message : "unreadable",
				).message;
			}
			if (line === null)
				return control.closeReason ?? `${this.name} closed the connection`;
			if (control.closed)
				return control.closeReason ?? `${this.name} is offline`;
			const parsed = parseWireLine(line, AgentControlOut);
			if (!parsed.ok) return this.unexpected(parsed.reason).message;
			const out = parsed.value;
			if ("fatal" in out)
				return `${this.name} ended the session: ${plain(out.fatal.message)}`;
			if ("event" in out) {
				this.emit({ topic: out.event.topic, data: out.event.data });
				continue;
			}
			const pending = control.pending.get(out.id);
			if (!pending) {
				// a late answer to a request that already ended is fine; an id never sent is not
				if (out.id >= control.nextId)
					return this.unexpected("answer to a request never sent").message;
				continue;
			}
			if (!out.ok) {
				pending.reject(new NeoError(out.error.code, plain(out.error.message)));
				continue;
			}
			const result = pending.def.result.safeParse(out.result);
			if (result.success) pending.resolve(result.data);
			else pending.reject(this.badAnswer());
		}
	}

	// --- opening sessions ---

	/** A session of its own for a call or stream; a box of another release only gets a core operation. */
	private async openChecked(
		open: AgentOpen,
		def: AgentOpDef,
		signal?: AbortSignal,
	): Promise<Opened> {
		let opened: Opened;
		try {
			// stop() ends a session that is still waiting for its hello, too
			opened = await this.openSession(
				open,
				signal ? AbortSignal.any([this.halt.signal, signal]) : this.halt.signal,
			);
		} catch (error) {
			if (error instanceof SessionFailure)
				throw new NeoError("UNAVAILABLE", error.message);
			throw error;
		}
		this.sessions.add(opened.session);
		void opened.session.done.then(() => this.sessions.delete(opened.session));
		if (opened.hello.release !== this.release && !def.core) {
			opened.session.kill();
			throw new NeoError("UNAVAILABLE", this.mismatchRefusal());
		}
		if (this.stopped) {
			opened.session.kill();
			throw this.offline();
		}
		return opened;
	}

	/** Starts a process, waits for its hello and sends the first line. Throws `SessionFailure` for anything that stops it. */
	private async openSession(
		open: AgentOpen,
		signal?: AbortSignal,
	): Promise<Opened> {
		let session: BoxSession;
		try {
			session = this.transport.open();
		} catch (error) {
			throw new SessionFailure(
				"offline",
				error instanceof NeoError
					? error.message
					: `${this.name} cannot be reached`,
			);
		}
		let stderr = "";
		session.stderr.on("data", (chunk: Buffer) => {
			if (stderr.length < 4096) stderr += chunk.toString("utf8");
		});
		session.stream.on("error", () => {});
		const reader = new LineReader(session.stream, AGENT_MAX_LINE_BYTES);
		const stop = (): void => session.kill();
		if (signal?.aborted) stop();
		signal?.addEventListener("abort", stop);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const timeout = new Promise<"timeout">((resolve) => {
				timer = setTimeout(
					() => resolve("timeout"),
					this.timing.helloTimeoutMs,
				);
			});
			let line: string | null | "timeout";
			try {
				line = await Promise.race([reader.readLine(), timeout]);
			} catch (error) {
				session.kill();
				throw new SessionFailure(
					"offline",
					this.unexpected(
						error instanceof LineError ? error.message : "unreadable",
					).message,
				);
			}
			if (line === "timeout") {
				session.kill();
				throw new SessionFailure("offline", `${this.name} did not answer`);
			}
			if (line === null) throw await this.endedBeforeHello(session, stderr);
			const hello = parseWireLine(line, AgentHello);
			if (!hello.ok) {
				session.kill();
				throw new SessionFailure(
					"offline",
					this.unexpected(hello.reason).message,
				);
			}
			const text = `${JSON.stringify(open)}\n`;
			if (Buffer.byteLength(text) > AGENT_MAX_LINE_BYTES + 1) {
				session.kill();
				throw new SessionFailure("offline", "The request is too large");
			}
			session.stream.write(text);
			return { session, reader, hello: hello.value };
		} finally {
			if (timer) clearTimeout(timer);
			signal?.removeEventListener("abort", stop);
		}
	}

	/** What a process that ended before its hello means: ssh's own refusals are told apart from a box that is just not there. */
	private async endedBeforeHello(
		session: BoxSession,
		stderr: string,
	): Promise<SessionFailure> {
		const { code } = await Promise.race([
			session.done,
			new Promise<{ code: null }>((resolve) =>
				setTimeout(() => resolve({ code: null }), 2000).unref(),
			),
		]);
		if (code === 255) {
			const failure = classifySshFailure(stderr);
			if (failure.kind === "host-key-changed")
				return new SessionFailure("refused", `${this.name}'s host key changed`);
			if (failure.kind === "auth")
				return new SessionFailure(
					"refused",
					`${this.name} rejected neod's key`,
				);
			return new SessionFailure(
				"offline",
				`${this.name} cannot be reached: ${plain(failure.message)}`,
			);
		}
		session.kill();
		return new SessionFailure(
			"offline",
			`${this.name} stopped before it answered`,
		);
	}
}
