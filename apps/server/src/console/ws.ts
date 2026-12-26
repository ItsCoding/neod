import type { IncomingMessage } from "node:http";
import { connect, type Socket as NetSocket } from "node:net";
import type { VmDriver } from "@neo/host";
import {
	CONSOLE_CLOSE,
	DomainName,
	NeoError,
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
import type { MachineService } from "../machines/service.js";
import type { PanelPolicy } from "../panel-policy.js";
import {
	createOutputPump,
	type OutputSocket,
	type Pausable,
	transportAllowed,
} from "../terminal/transport.js";
import type { RefusalAudit } from "../terminal/ws.js";
import type { ConsoleTickets } from "./tickets.js";

const OPEN = 1;
const REVALIDATE_MS = 10_000;
const PING_MS = 20_000;
const PONG_TIMEOUT_MS = 60_000;
/** At most this many consoles of one machine at a time. */
export const MAX_CONSOLES_PER_MACHINE = 4;
/** Bytes a viewer may have queued for the VM before its socket is closed (it types, it does not stream). */
const MAX_TO_VM = 1024 * 1024;
/** Bytes that may arrive while the unix socket is still connecting. */
const MAX_BEFORE_CONNECT = 64 * 1024;
const TICKET_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export interface ConsoleWsDeps {
	networkOf: NetworkOfRequest;
	/** Holds a socket against the access policy. Absent in tests of the socket alone. */
	follow?: FollowSocket;
	db: Db;
	auth: Auth;
	tickets: ConsoleTickets;
	/** Absent when `machines` is not in the features list. */
	machines: MachineService | undefined;
	driver: Pick<VmDriver, "consoleSocket">;
	clock: () => number;
	audit: RefusalAudit;
	policy: PanelPolicy;
	/** Whether the owner switched the `machines` feature on. */
	enabled: boolean;
	/** The address of the TCP peer. Tests replace it; it is never read from a header. */
	peerAddress?: (request: IncomingMessage) => string | undefined;
	revalidateMs?: number;
	pingMs?: number;
	pongTimeoutMs?: number;
}

/** Couples a unix socket to a WebSocket's output with the terminal's backpressure (pause above 1 MiB, resume at 256 KiB). */
export function pumpToSocket(
	socket: OutputSocket,
	source: Pausable & {
		on(event: "data", cb: (chunk: Buffer) => void): unknown;
	},
) {
	const pump = createOutputPump(socket, source);
	source.on("data", (chunk) => pump.push(chunk));
	return pump;
}

const rawToBuffer = (data: RawData): Buffer =>
	Array.isArray(data)
		? Buffer.concat(data)
		: data instanceof ArrayBuffer
			? Buffer.from(data)
			: data;

/** A close reason is at most 123 bytes of UTF-8. */
const reasonOf = (message: string): string => {
	let out = message;
	while (Buffer.byteLength(out) > 120) out = out.slice(0, -1);
	return out;
};

/**
 * `/ws/console/:name?ticket=...`: the bytes of a VM's VNC unix socket, unchanged, as binary frames (noVNC speaks RFB
 * over them). A keyboard into a machine is on the other end, so every refusal closes before anything connects:
 * Origin (the app hook), transport rule, session cookie, a live session, a one-time ticket for this session and
 * machine, a running machine, at most four consoles per machine. The socket path comes from `driver.consoleSocket`
 * (`virsh domdisplay`) and from nowhere else. Nothing that is typed or shown is ever logged or audited.
 */
export function registerConsoleWs(
	app: FastifyInstance,
	deps: ConsoleWsDeps,
): void {
	const peerOf =
		deps.peerAddress ??
		((request: IncomingMessage) => request.socket.remoteAddress);
	const live = new Map<
		string,
		Set<{ close(code: number, reason: string): void }>
	>();

	app.get<{ Params: { name: string } }>(
		"/ws/console/:name",
		{ websocket: true },
		(socket, request) => serve(socket, request),
	);
	app.addHook("onClose", async () => {
		for (const set of live.values())
			for (const conn of [...set]) conn.close(1001, "server stopping");
	});

	function serve(socket: WebSocket, request: FastifyRequest): void {
		const ip = deps.policy.clientIp(request, peerOf(request.raw));
		// A session only counts on the network it was made on: the one the socket came in on, also for every re-check.
		const network = deps.networkOf(request.raw);
		const cookie = request.headers.cookie;
		let session: Session | undefined;
		let machine = "";
		let unix: NetSocket | undefined;
		let pump: ReturnType<typeof createOutputPump> | undefined;
		let closed = false;
		let opened = false;
		let counted = false;
		let revalidate: ReturnType<typeof setInterval> | undefined;
		let heartbeat: ReturnType<typeof setInterval> | undefined;
		let lastPong = Date.now();
		let queued: Buffer[] = [];
		let queuedBytes = 0;
		let connected = false;

		const connection = {
			close(code: number, reason: string) {
				finish(code, reason);
			},
		};

		let unfollow: (() => void) | undefined;
		const teardown = () => {
			unfollow?.();
			clearInterval(revalidate);
			clearInterval(heartbeat);
			pump?.stop();
			unix?.destroy();
			unix = undefined;
			queued = [];
			if (counted) {
				const set = live.get(machine);
				set?.delete(connection);
				if (set?.size === 0) live.delete(machine);
				counted = false;
			}
			if (opened) {
				opened = false;
				try {
					writeAudit(deps.db, deps.clock(), {
						actor: session?.ownerId,
						action: "console.close",
						target: machine,
						ip,
					});
				} catch (error) {
					app.log.error(
						{ name: error instanceof Error ? error.name : "unknown" },
						"console audit failed",
					);
				}
			}
		};

		/** Ends this socket now: the unix socket is released at once, not when the peer answers the close. */
		const finish = (code: number, reason: string) => {
			if (closed) return;
			closed = true;
			teardown();
			if (socket.readyState === OPEN) socket.close(code, reasonOf(reason));
		};

		const refuse = (code: number, message: string, why?: string) => {
			if (why) {
				try {
					deps.audit(why, ip, machine || undefined, session?.ownerId);
				} catch (error) {
					app.log.error(
						{ name: error instanceof Error ? error.name : "unknown" },
						"console audit failed",
					);
				}
			}
			finish(code, message);
		};

		/**
		 * The session again. The upgrade looks the cookie up (that counts as activity); every later check only asks whether the
		 * session is still live, so an open console alone does not keep a session open past its network's idle limit.
		 */
		const checkSession = (): "ok" | "unauthenticated" => {
			if (session === undefined) {
				const fresh = cookie ? deps.auth.validate(cookie, network) : null;
				if (!fresh) return "unauthenticated";
				session = fresh;
				return "ok";
			}
			return deps.auth.isActive(session.id) ? "ok" : "unauthenticated";
		};

		/** False means the socket is closed. `audit`: write the refusal (the upgrade; later checks are not audited). */
		const stillValid = (audit = false): boolean => {
			let state: ReturnType<typeof checkSession>;
			try {
				state = checkSession();
			} catch (error) {
				app.log.error(
					{ name: error instanceof Error ? error.name : "unknown" },
					"console session check failed",
				);
				finish(1011, "Internal error");
				return false;
			}
			if (state === "unauthenticated")
				refuse(
					CONSOLE_CLOSE.UNAUTHENTICATED,
					"Sign in first",
					audit ? "unauthenticated" : undefined,
				);
			return state === "ok";
		};

		// Frames from the viewer go to the VM unchanged. Until the unix socket is connected they wait (bounded).
		socket.on("message", (data, isBinary) => {
			if (closed) return;
			// RFB over a WebSocket is binary only; text is not part of the protocol.
			if (!isBinary) return finish(1003, "binary frames only");
			const chunk = rawToBuffer(data);
			if (!connected || !unix) {
				queuedBytes += chunk.length;
				if (queuedBytes > MAX_BEFORE_CONNECT)
					return finish(1009, "too much data before the console was ready");
				queued.push(chunk);
				return;
			}
			unix.write(chunk);
			// A viewer types; if the VM does not read at all, stop instead of piling it up here.
			if (unix.writableLength > MAX_TO_VM)
				finish(1013, "the machine is not reading the console");
		});
		socket.on("pong", () => {
			lastPong = Date.now();
		});
		socket.on("close", () => {
			closed = true;
			teardown();
		});
		socket.on("error", () => socket.terminate());

		const start = async () => {
			// What an unauthenticated peer put in the path is never stored: `machine` is the name once it is valid.
			const name = DomainName.safeParse(
				(request.params as { name?: string }).name ?? "",
			);
			if (name.success) machine = name.data;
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
			)
				return refuse(
					CONSOLE_CLOSE.FORBIDDEN,
					TRANSPORT_REFUSED_MESSAGE,
					"transport",
				);
			if (!stillValid(true)) return;
			unfollow = deps.follow?.(request.raw, (refusal) =>
				refuse(
					refusal.code === "UNAUTHENTICATED"
						? CONSOLE_CLOSE.UNAUTHENTICATED
						: CONSOLE_CLOSE.FORBIDDEN,
					refusal.message,
				),
			);
			if (!name.success) return refuse(1008, "Bad machine name");
			const machines = deps.machines;
			if (!deps.enabled || !machines)
				return refuse(
					CONSOLE_CLOSE.FORBIDDEN,
					"Machines are not enabled on this server",
					"disabled",
				);
			const ticket = (request.query as { ticket?: unknown } | undefined)
				?.ticket;
			if (
				typeof ticket !== "string" ||
				!TICKET_SHAPE.test(ticket) ||
				!session ||
				!deps.tickets.consume(ticket, session.id, machine)
			)
				return refuse(
					CONSOLE_CLOSE.FORBIDDEN,
					"This console link has expired; open the console again",
					"ticket",
				);
			const found = await machines.listed(machine);
			if (closed) return;
			if (!found)
				return refuse(
					CONSOLE_CLOSE.NO_MACHINE,
					`The machine ${machine} does not exist`,
				);
			if (found.state !== "running")
				return refuse(CONSOLE_CLOSE.NOT_RUNNING, `${machine} is not running`);
			const set = live.get(machine) ?? new Set();
			if (set.size >= MAX_CONSOLES_PER_MACHINE)
				return refuse(
					CONSOLE_CLOSE.BUSY,
					`${machine} already has ${MAX_CONSOLES_PER_MACHINE} consoles open`,
					"too-many",
				);
			// Counted from here on, before the awaits below, so four racing upgrades cannot all pass.
			set.add(connection);
			live.set(machine, set);
			counted = true;

			let path: string;
			try {
				path = await deps.driver.consoleSocket(machine);
			} catch (error) {
				if (error instanceof NeoError && error.code === "CONFLICT")
					return refuse(CONSOLE_CLOSE.NOT_RUNNING, `${machine} is not running`);
				if (error instanceof NeoError && error.code === "NOT_FOUND")
					return refuse(
						CONSOLE_CLOSE.NO_MACHINE,
						`The machine ${machine} does not exist`,
					);
				app.log.error(
					{ name: error instanceof Error ? error.name : "unknown" },
					"console socket lookup failed",
				);
				return finish(1011, "The console is not available");
			}
			if (closed) return;
			const conn = connect(path);
			unix = conn;
			conn.on("connect", () => {
				if (closed) return conn.destroy();
				connected = true;
				opened = true;
				try {
					writeAudit(deps.db, deps.clock(), {
						actor: session?.ownerId,
						action: "console.open",
						target: machine,
						ip,
					});
				} catch (error) {
					app.log.error(
						{ name: error instanceof Error ? error.name : "unknown" },
						"console audit failed",
					);
				}
				pump = pumpToSocket(socket, conn);
				for (const chunk of queued) conn.write(chunk);
				queued = [];
			});
			// The VM stopped (or QEMU went away): the socket ends.
			conn.on("close", () =>
				finish(
					connected ? CONSOLE_CLOSE.ENDED : 1011,
					connected ? `${machine} stopped` : "The console is not available",
				),
			);
			conn.on("error", () => {
				// 'close' follows and ends the socket.
			});

			revalidate = setInterval(
				() => void stillValid(),
				deps.revalidateMs ?? REVALIDATE_MS,
			);
			revalidate.unref();
			// A viewer that went away without a close (a phone in a lift) is noticed by the missing pong.
			const pongTimeout = deps.pongTimeoutMs ?? PONG_TIMEOUT_MS;
			lastPong = Date.now();
			heartbeat = setInterval(() => {
				if (Date.now() - lastPong > pongTimeout) return finish(1001, "idle");
				if (socket.readyState === OPEN) socket.ping();
			}, deps.pingMs ?? PING_MS);
			heartbeat.unref();
		};

		start().catch((error: unknown) => {
			app.log.error(
				{ name: error instanceof Error ? error.name : "unknown" },
				"console socket failed",
			);
			finish(1011, "Internal error");
		});
	}
}
