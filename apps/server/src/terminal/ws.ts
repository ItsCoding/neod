import type { IncomingMessage } from "node:http";
import type { PtyAttachment, TerminalDriver } from "@neo/host";
import {
	ClientFrame,
	ContainerId,
	type DeviceInfo,
	isServerTarget,
	type ServerFrame,
	SessionId,
	TERMINAL_CLOSE,
	TerminalConnectQuery,
	type TerminalRole,
	TRANSPORT_REFUSED_MESSAGE,
} from "@neo/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { RawData, WebSocket } from "ws";
import type { FollowSocket } from "../access/follow.js";
import type { NetworkOfRequest } from "../access/network.js";
import { writeAudit } from "../auth/audit.js";
import type { Auth, Session } from "../auth/sessions.js";
import type { Db } from "../db/open.js";
import { ingressOf, tunnelGateOf } from "../ingress/mark.js";
import type { PanelPolicy } from "../panel-policy.js";
import type { ClipboardEvents } from "./clipboard.js";
import {
	type RegistryEvents,
	TerminalError,
	type TerminalRegistry,
} from "./registry.js";
import { createOutputPump, transportAllowed } from "./transport.js";

const REVALIDATE_MS = 10_000;
/** Typing and pings re-check the session (and record activity) at most this often; control frames always do. */
const FRAME_CHECK_MS = 1000;
/** A socket that sent no frame for this long is half open (the client pings every 20 s) and is closed. */
const IDLE_MS = 90_000;
/** Frames waiting for the one in progress; beyond this a client is flooding and its frames are dropped. */
const MAX_PENDING = 256;
/** ssh gives up on a computer that is not there after 10 s (13 s behind a jump host): a client that runs longer may be through. */
const SILENT_ASK_MS = 15_000;
/** At most one `redraw` (a new tmux client, over ssh for a machine) per socket in this time; more are folded into one. */
const REDRAW_MIN_MS = 1000;
/** The bytes of those frames; beyond this the socket is closed with 1009. */
const MAX_PENDING_BYTES = 4 * 1024 * 1024;
const OPEN = 1;
const REFUSAL_THROTTLE_MS = 60_000;

/**
 * Audit entries for refused upgrades: `<prefix>.refused <reason>` (`terminal` unless told otherwise; the console
 * passes `console`) with the peer's address and, once known, the terminal session or machine. A refusal repeated
 * by the same address is written once a minute, so a flood of junk upgrades cannot grow the table.
 */
export function createRefusalAudit(
	db: Db,
	clock: () => number,
	prefix = "terminal",
) {
	const last = new Map<string, number>();
	return (reason: string, ip: string, target?: string, actor?: string) => {
		const now = clock();
		const key = `${ip}|${reason}`;
		const previous = last.get(key);
		if (previous !== undefined && now - previous < REFUSAL_THROTTLE_MS) return;
		if (last.size >= 1000) last.clear();
		last.set(key, now);
		writeAudit(db, now, {
			actor,
			action: `${prefix}.refused ${reason}`,
			target,
			ip,
		});
	};
}
export type RefusalAudit = ReturnType<typeof createRefusalAudit>;

export interface TerminalWsDeps {
	networkOf: NetworkOfRequest;
	/** Holds a socket against the access policy. Absent in tests of the socket alone. */
	follow?: FollowSocket;
	db: Db;
	auth: Auth;
	registry: TerminalRegistry;
	driver: TerminalDriver;
	clock: () => number;
	/** Whether the owner switched the `terminal` feature on. */
	enabled: boolean;
	audit: RefusalAudit;
	policy: PanelPolicy;
	/** The address of the TCP peer. Tests replace it; it is never read from a header. */
	peerAddress?: (request: IncomingMessage) => string | undefined;
	revalidateMs?: number;
	silentAskMs?: number;
	/** The controller typed into a session of this target (called for every chunk: the listener limits itself). */
	typed?: (target: string) => void;
}

const sizeOf = (data: RawData): number =>
	Array.isArray(data)
		? data.reduce((total, part) => total + part.length, 0)
		: data.byteLength;

const rawToBuffer = (data: RawData): Buffer =>
	Array.isArray(data)
		? Buffer.concat(data)
		: data instanceof ArrayBuffer
			? Buffer.from(data)
			: data;

interface Connection {
	/** Another socket of the same device took this device's place: leave without detaching it. */
	supersede(): void;
	demote(to?: DeviceInfo): void;
	close(code: number, reason: string): void;
	/** The session is over: say how this socket's program ended, if it did, and close. */
	ended(): void;
	/** A frame from outside this socket's own flow (clipboard news); held back until the hello is out. */
	notify(frame: ServerFrame): void;
}

/**
 * `/ws/terminal/:sessionId`: a browser attaches to a terminal session as its controller or as a read-only mirror.
 * See the WebSocket section of the phase 1 plan for the protocol. A shell is on the other end, so every
 * refusal closes before anything is attached, and nothing that is typed or printed is ever logged or audited.
 */
export function registerTerminalWs(
	app: FastifyInstance,
	deps: TerminalWsDeps,
): void {
	const { registry, auth } = deps;
	const peerOf =
		deps.peerAddress ??
		((request: IncomingMessage) => request.socket.remoteAddress);
	const live = new Map<string, Connection>();
	const keyOf = (sessionId: string, deviceId: string) =>
		`${sessionId}:${deviceId}`;

	app.get<{ Params: { sessionId: string } }>(
		"/ws/terminal/:sessionId",
		{ websocket: true },
		(socket, request) => serve(socket, request),
	);

	// One listener per event for all sockets; each is routed to the socket it concerns.
	const onMoved = (e: RegistryEvents["moved"][0]) =>
		live.get(keyOf(e.sessionId, e.from.id))?.demote(e.to);
	const onDemoted = (e: RegistryEvents["demoted"][0]) =>
		live.get(keyOf(e.sessionId, e.device.id))?.demote();
	const onDetached = (e: RegistryEvents["detached"][0]) =>
		live
			.get(keyOf(e.sessionId, e.deviceId))
			?.close(TERMINAL_CLOSE.DETACHED, "detached");
	const onEnded = (e: RegistryEvents["ended"][0]) => {
		for (const [key, conn] of [...live]) {
			if (key.startsWith(`${e.sessionId}:`)) conn.ended();
		}
	};
	// Clipboard news goes to every socket of the session: the controller and the mirrors.
	const tell = (sessionId: string, frame: ServerFrame) => {
		for (const [key, conn] of live) {
			if (key.startsWith(`${sessionId}:`)) conn.notify(frame);
		}
	};
	const onEntry = (e: ClipboardEvents["entry"][0]) =>
		tell(e.sessionId, { t: "clipboard", entry: e.entry });
	const onCleared = (e: ClipboardEvents["cleared"][0]) =>
		tell(e.sessionId, { t: "clipboard-cleared" });
	registry.events.on("moved", onMoved);
	registry.events.on("demoted", onDemoted);
	registry.events.on("detached", onDetached);
	registry.events.on("ended", onEnded);
	registry.clipboard.events.on("entry", onEntry);
	registry.clipboard.events.on("cleared", onCleared);
	app.addHook("onClose", async () => {
		registry.clipboard.events.off("entry", onEntry);
		registry.clipboard.events.off("cleared", onCleared);
		registry.events.off("moved", onMoved);
		registry.events.off("demoted", onDemoted);
		registry.events.off("detached", onDetached);
		registry.events.off("ended", onEnded);
		for (const conn of [...live.values()]) conn.close(1001, "server stopping");
	});

	function serve(socket: WebSocket, request: FastifyRequest): void {
		const ip = deps.policy.clientIp(request, peerOf(request.raw));
		// A session only counts on the network it was made on: the one the socket came in on, also for every re-check.
		const network = deps.networkOf(request.raw);
		const cookie = request.headers.cookie;
		let session: Session | undefined;
		let id = "";
		let device: DeviceInfo | undefined;
		let role: TerminalRole = "mirror";
		let cols = 80;
		let rows = 24;
		let attached = false;
		let superseded = false;
		let closed = false;
		let tornDown = false;
		let helloSent = false;
		let generation = 0;
		let pty: PtyAttachment | undefined;
		/** Fires when this socket is over: an attach that still waits for a sign-in leaves. */
		const gone = new AbortController();
		let pump: ReturnType<typeof createOutputPump> | undefined;
		let timer: ReturnType<typeof setInterval> | undefined;
		/** Set while a client runs on a saved server that neod has as silent: if it goes on running, the server is asked. */
		let silentTimer: ReturnType<typeof setTimeout> | undefined;
		let key = "";
		let pending = 0;
		let pendingBytes = 0;
		let lastFrameAt = deps.clock();
		let checkedAt = Number.NEGATIVE_INFINITY;
		let seenAt = Number.NEGATIVE_INFINITY;
		let seenInput = false;
		/** When the last `redraw` ran, and the timer of the one that waits for its turn. */
		let lastRedrawAt = Number.NEGATIVE_INFINITY;
		let redrawTimer: ReturnType<typeof setTimeout> | undefined;
		/** How this socket's own program ended, once it did: sent as the `exit` frame if the session ended with it. */
		let exited: { code: number | null } | undefined;
		let unfollow: (() => void) | undefined;

		const send = (frame: ServerFrame) => {
			if (socket.readyState === OPEN) socket.send(JSON.stringify(frame));
		};

		const teardown = () => {
			if (tornDown) return;
			tornDown = true;
			unfollow?.();
			gone.abort();
			clearInterval(timer);
			clearTimeout(redrawTimer);
			clearTimeout(silentTimer);
			generation += 1;
			pump?.stop();
			pty?.close();
			pty = undefined;
			if (key && live.get(key) === connection) live.delete(key);
			if (attached && !superseded && device) {
				try {
					registry.detach(id, device.id);
				} catch (error) {
					app.log.error(
						{ name: error instanceof Error ? error.name : "unknown" },
						"terminal detach failed",
					);
				}
			}
		};

		/** Ends this socket: the PTY and the registry entry are released now, not when the peer answers the close. `last` is sent first. */
		const finish = (code: number, reason: string, last?: ServerFrame) => {
			if (closed) return;
			closed = true;
			if (last) send(last);
			teardown();
			if (socket.readyState === OPEN) socket.close(code, reason);
		};

		const refuse = (
			code: number,
			errorCode: string,
			message: string,
			audit?: string,
			reason?: string,
		) => {
			if (audit) {
				try {
					deps.audit(audit, ip, id || undefined, session?.ownerId);
				} catch (error) {
					app.log.error(
						{ name: error instanceof Error ? error.name : "unknown" },
						"terminal audit failed",
					);
				}
			}
			finish(code, reason ?? errorCode.toLowerCase(), {
				t: "error",
				code: errorCode,
				message,
			});
		};

		/**
		 * The session again. The upgrade looks the cookie up (that counts as activity); every later check only asks whether the
		 * session is still live, so an open socket alone does not keep a session open past its network's idle limit.
		 */
		const checkSession = (): "ok" | "unauthenticated" => {
			if (session === undefined) {
				const fresh = cookie ? auth.validate(cookie, network) : null;
				if (!fresh) return "unauthenticated";
				session = fresh;
				return "ok";
			}
			return auth.isActive(session.id) ? "ok" : "unauthenticated";
		};

		/** False means the socket is closed. `audit`: write the refusal (the upgrade; later checks are not audited). */
		const stillValid = (audit = false): boolean => {
			checkedAt = deps.clock();
			let state: ReturnType<typeof checkSession>;
			try {
				state = checkSession();
			} catch (error) {
				app.log.error(
					{ name: error instanceof Error ? error.name : "unknown" },
					"terminal session check failed",
				);
				refuse(1011, "INTERNAL", "Internal error");
				return false;
			}
			if (state === "unauthenticated") {
				refuse(
					TERMINAL_CLOSE.UNAUTHENTICATED,
					"UNAUTHENTICATED",
					"Sign in first",
					audit ? "unauthenticated" : undefined,
				);
			}
			return state === "ok";
		};

		const attachPty = (replay: boolean): Promise<PtyAttachment> =>
			deps.driver.attach(id, {
				target: registry.get(id)?.target,
				mode: role === "controller" ? "control" : "mirror",
				cols,
				rows,
				replay,
				signal: gone.signal,
				waiting: (on) => send({ t: "waiting", on }),
			});

		/** Connects the PTY to the socket. Output that came in before this call is held back by the driver. */
		const wire = (next: PtyAttachment) => {
			const mine = generation;
			pty = next;
			const out = createOutputPump(socket, next);
			pump = out;
			// Looks for OSC 52 copies; the bytes go on to the browser unchanged.
			const copies = registry.clipboard.tap(id);
			next.onData((chunk) => {
				if (mine !== generation) return;
				try {
					copies(chunk);
				} catch (error) {
					app.log.error(
						{ name: error instanceof Error ? error.name : "unknown" },
						"terminal clipboard failed",
					);
				}
				out.push(chunk);
			});
			next.onExit((code) => {
				if (mine === generation) void ptyExited(code);
			});
			// a saved server that was silent is asked less and less often: a client that gets through says to ask now
			clearTimeout(silentTimer);
			const current = registry.get(id);
			if (
				current?.answering?.state === "silent" &&
				isServerTarget(current.target)
			) {
				silentTimer = setTimeout(() => {
					if (mine !== generation) return;
					registry.askAgain(current.target);
					void registry.look(current.target).catch(() => {});
				}, deps.silentAskMs ?? SILENT_ASK_MS);
			}
		};

		/** A new tmux client under the same socket: control and mirror are different clients. */
		const switchPty = async (replay = false, announce?: ServerFrame) => {
			generation += 1;
			pump?.stop();
			pty?.close();
			pty = undefined;
			const next = await attachPty(replay);
			if (closed) return next.close();
			// Before the first byte of the new client: the browser clears its screen on it.
			if (announce) send(announce);
			wire(next);
		};

		// The program behind the PTY ended. That is the end of the session only if the host says so (a fresh look: a
		// reconcile already in flight may predate the exit); a tmux detach or a dropped ssh leaves it alive.
		const ptyExited = async (code: number | null) => {
			exited = { code };
			// Only the computer this session is on is asked: a slow one holds up no other tab.
			const target = registry.get(id)?.target ?? "";
			const servers = isServerTarget(target) ? target : false;
			clearTimeout(silentTimer);
			// 255 is ssh's own status: the line to the computer. Said before the look below, which waits for that computer.
			if (
				code === 255 &&
				target !== "host" &&
				!ContainerId.safeParse(target).success
			)
				send({ t: "lost" });
			// any other status came from the computer itself: no reason to wait out what its silence set
			else if (code !== null && servers) registry.askAgain(servers);
			if (target) await registry.look(target).catch(() => {});
			if (closed) return;
			const current = registry.get(id);
			if (!current || current.state === "ended") {
				connection.ended();
			} else {
				// The client reconnects: no `exit` frame, that one is final.
				// (the overlay may show these words: "ended" is for a session that is over)
				finish(1011, "terminal connection lost");
			}
		};

		const changeRole = async (next: TerminalRole, moved?: DeviceInfo) => {
			if (closed) return;
			role = next;
			const current = registry.get(id);
			if (!current) return;
			send({ t: "role", role, session: current });
			if (moved) send({ t: "moved", to: moved });
			await switchPty();
		};

		// Everything this socket does runs one step at a time, in order, starting with the attach.
		let chain: Promise<void> = Promise.resolve();
		const enqueue = (task: () => Promise<void> | void) => {
			chain = chain.then(task).catch((error: unknown) => {
				// an attach that left because the socket is over has failed nothing
				if (gone.signal.aborted) return;
				app.log.error(
					{ name: error instanceof Error ? error.name : "unknown" },
					"terminal socket failed",
				);
				finish(1011, "internal error", {
					t: "error",
					code: "INTERNAL",
					message: "Internal error",
				});
			});
		};

		const connection: Connection = {
			supersede() {
				superseded = true;
				finish(TERMINAL_CLOSE.REPLACED, "replaced by a newer connection");
			},
			demote(to) {
				enqueue(() => changeRole("mirror", to));
			},
			close(code, reason) {
				finish(code, reason);
			},
			ended() {
				finish(
					TERMINAL_CLOSE.ENDED,
					registry.goneBy(id) ?? "session ended",
					exited && { t: "exit", code: exited.code },
				);
			},
			notify(frame) {
				if (helloSent && !closed) send(frame);
			},
		};

		const start = async () => {
			const peer = peerOf(request.raw);
			if (
				!transportAllowed({
					peer,
					forwardedProto: request.headers["x-forwarded-proto"],
					listener: request.headers["x-neo-listener"],
					ingress: ingressOf(request.raw),
					gatePassed: tunnelGateOf(request.raw) !== null,
					mode: deps.policy.transportMode(),
				})
			) {
				return refuse(
					TERMINAL_CLOSE.FORBIDDEN,
					"TRANSPORT",
					TRANSPORT_REFUSED_MESSAGE,
					"transport",
				);
			}
			if (!stillValid(true)) return;
			// The view of the session ends with the level; the session itself goes on.
			unfollow = deps.follow?.(request.raw, (refusal) =>
				refuse(
					refusal.code === "UNAUTHENTICATED"
						? TERMINAL_CLOSE.UNAUTHENTICATED
						: TERMINAL_CLOSE.FORBIDDEN,
					refusal.code,
					refusal.message,
				),
			);
			if (!deps.enabled) {
				return refuse(
					TERMINAL_CLOSE.FORBIDDEN,
					"DISABLED",
					"The terminal is not enabled on this server",
					"disabled",
				);
			}
			const sessionId = SessionId.safeParse(
				(request.params as { sessionId?: string }).sessionId,
			);
			const query = TerminalConnectQuery.safeParse(request.query);
			if (!sessionId.success || !query.success) {
				return refuse(1008, "BAD_REQUEST", "Bad session or query");
			}
			id = sessionId.data;
			({ cols, rows } = query.data);
			device = {
				id: query.data.device,
				label: query.data.label,
				kind: query.data.kind,
			};
			key = keyOf(id, device.id);

			// The same device again (a reconnect while the old socket is half open) takes over its own place.
			live.get(key)?.supersede();
			let result: ReturnType<TerminalRegistry["attach"]>;
			try {
				result = registry.attach(id, device, query.data.mode, session?.id);
			} catch (error) {
				if (!(error instanceof TerminalError)) throw error;
				const code =
					error.code === "NO_SESSION"
						? TERMINAL_CLOSE.NO_SESSION
						: error.code === "ENDED"
							? TERMINAL_CLOSE.ENDED
							: TERMINAL_CLOSE.TOO_MANY_ATTACHMENTS;
				return refuse(
					code,
					error.code,
					error.message,
					code === TERMINAL_CLOSE.TOO_MANY_ATTACHMENTS
						? "attachments"
						: undefined,
					registry.goneBy(id),
				);
			}
			attached = true;
			role = result.role;
			live.set(key, connection);

			let first: PtyAttachment;
			try {
				first = await attachPty(true);
			} catch (error) {
				if (closed) return;
				app.log.error(
					{ name: error instanceof Error ? error.name : "unknown" },
					"terminal attach failed",
				);
				return finish(1011, "attach failed", {
					t: "error",
					code: "ATTACH_FAILED",
					message: "Could not attach to the session",
				});
			}
			if (closed) return first.close();
			send({
				t: "hello",
				sessionId: id,
				role,
				session: result.session,
				replay: { gapMs: result.gapMs },
			});
			// Right behind the hello, in the same step: whatever is copied from here on arrives as `clipboard`.
			send({
				t: "clipboard-history",
				history: registry.clipboard.history(id),
			});
			helloSent = true;
			wire(first);
			timer = setInterval(() => {
				if (!stillValid()) return;
				if (deps.clock() - lastFrameAt > IDLE_MS) {
					finish(1001, "idle");
				}
			}, deps.revalidateMs ?? REVALIDATE_MS);
			timer.unref();
		};

		/** The session check for a frame: keystrokes and pings at most once a second, `force` (a control frame) always. */
		const frameValid = (force: boolean): boolean =>
			(!force && deps.clock() - checkedAt < FRAME_CHECK_MS) || stillValid();

		/** Records that the device is alive, and typing as activity, at most once a second. */
		const touch = (input: boolean, force = false) => {
			if (!device) return;
			seenInput ||= input;
			const now = deps.clock();
			if (!force && now - seenAt < FRAME_CHECK_MS) return;
			seenAt = now;
			registry.seen(id, device.id, seenInput);
			seenInput = false;
		};

		const onFrame = (data: RawData, isBinary: boolean) => {
			if (closed || !device) return;
			if (isBinary) {
				if (!frameValid(false)) return;
				// Only the controller types; a mirror's bytes are dropped.
				if (role !== "controller" || !pty) return;
				touch(true);
				pty.write(rawToBuffer(data));
				const target = registry.get(id)?.target;
				if (target && isServerTarget(target)) deps.typed?.(target);
				return;
			}
			let frame: ClientFrame;
			try {
				frame = ClientFrame.parse(
					JSON.parse(rawToBuffer(data).toString("utf8")),
				);
			} catch {
				if (!frameValid(false)) return;
				return send({
					t: "error",
					code: "BAD_FRAME",
					message: "Unrecognised frame",
				});
			}
			const control =
				frame.t === "detach" || frame.t === "mirror" || frame.t === "takeover";
			if (!frameValid(control)) return;
			touch(false, control);
			switch (frame.t) {
				case "ping":
					return send({ t: "pong" });
				case "resize":
					if (role !== "controller") return;
					cols = frame.cols;
					rows = frame.rows;
					return pty?.resize(cols, rows);
				case "redraw": {
					// The same socket, the same role: a new tmux client repaints the whole screen (the mock replays its output).
					// Every one is answered with `redrawn`, but a burst costs one attach: while one waits for its turn, more join it.
					if (redrawTimer) return;
					const wait = lastRedrawAt + REDRAW_MIN_MS - deps.clock();
					const run = () => {
						lastRedrawAt = deps.clock();
						return switchPty(true, { t: "redrawn" });
					};
					if (wait <= 0) return run();
					redrawTimer = setTimeout(() => {
						redrawTimer = undefined;
						if (!closed) enqueue(run);
					}, wait);
					return;
				}
				case "detach":
					registry.detach(id, device.id);
					return finish(TERMINAL_CLOSE.DETACHED, "detached");
				case "mirror":
					if (role !== "controller") return;
					registry.stepDown(id, device.id);
					return changeRole("mirror");
				case "takeover": {
					if (role === "controller") return;
					registry.takeover(id, device.id);
					if (session) {
						writeAudit(deps.db, deps.clock(), {
							actor: session.ownerId,
							action: "terminal.takeover",
							target: id,
							ip,
						});
					}
					return changeRole("controller");
				}
			}
		};

		// Registered at once: frames that arrive while the attach is still running wait their turn.
		socket.on("message", (data, isBinary) => {
			lastFrameAt = deps.clock();
			if (pending >= MAX_PENDING) return;
			const size = sizeOf(data);
			if (pendingBytes + size > MAX_PENDING_BYTES) {
				return finish(1009, "too much data waiting", {
					t: "error",
					code: "TOO_BIG",
					message: "Too much data was sent at once",
				});
			}
			pending += 1;
			pendingBytes += size;
			enqueue(async () => {
				try {
					await onFrame(data, isBinary);
				} finally {
					pending -= 1;
					pendingBytes -= size;
				}
			});
		});
		socket.on("close", () => {
			closed = true;
			teardown();
		});
		socket.on("error", () => socket.terminate());
		enqueue(start);
	}
}
