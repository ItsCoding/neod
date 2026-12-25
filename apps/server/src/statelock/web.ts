import { readFile } from "node:fs/promises";
import { createServer as createHttpsServer, type Server } from "node:https";

import Fastify, { type FastifyInstance, LogController } from "fastify";
import { z } from "zod";
import { isLoopback, isWildcard } from "./addresses.js";
import {
	parseCheckingNote,
	parseStartFailure,
	UNLOCK_TLS_DIR,
} from "./config.js";
import type { OpenRequest, OpenResponse } from "./open.js";
import { LOCK_PAGE_HTML } from "./page.js";
import { createRateLimiter } from "./rate.js";

// The limiter and the address rules moved to rate.ts and addresses.ts (the unlock environment uses them too); web.ts keeps the names.
export {
	defaultRouteInterface,
	resolveListenAddresses,
} from "./addresses.js";
export {
	BACKOFF_AFTER,
	BACKOFF_MAX_S,
	createRateLimiter,
	RATE_MAX_PER_IP,
	RATE_WINDOW_MS,
	type RateDecision,
} from "./rate.js";

// neo-unlock-web: the lock page (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 3). An unprivileged process
// with no key material beyond its TLS key. It serves one page, forwards the password to the root socket and reports the
// progress of the start. It listens only on the LAN and Tailscale addresses, never on a wildcard and never on loopback.

export const UNLOCK_BODY_LIMIT = 1024;

/** start-failed: the volume is open and the wait is over, but the state is not bound into place (neo and Caddy cannot start: ssh in). */
export type LockState =
	"locked" | "opening" | "starting" | "start-failed" | "ready";

// ----------------------------------------------------------------- the app

export interface LockDeps {
	/** Sends one request line to the root socket and returns its answer (rejects when the socket is unreachable). */
	forward: (req: OpenRequest) => Promise<OpenResponse>;
	/** Whether /dev/mapper/neo-state exists. */
	deviceOpen: () => Promise<boolean>;
	/** Whether neo's own panel answers its health path. */
	panelHealthy: () => Promise<boolean>;
	/** Whether the state volume is mounted and every bind of binds.list is in place. Absent: assumed (the page then always ends). */
	bindsUp?: () => Promise<boolean>;
	/** The text of /run/neo-unlock/binds-failed (why binds.sh stopped), or null. Only the exact shape of parseStartFailure is shown. */
	startFailure?: () => Promise<string | null>;
	/** The text of /run/neo-unlock/checking (binds.sh mount writes it while e2fsck runs), or null. Only the exact shape counts. */
	checkingNote?: () => Promise<string | null>;
	now?: () => number;
	/** One log line. Never the secret, never a request body. */
	log: (line: string) => void;
	/** Called once, `readyExitMs` after the panel answered (or `giveUpMs` after the volume opened without it): the process ends. */
	onReady: () => void;
	readyExitMs?: number;
	giveUpMs?: number;
	schedule?: (fn: () => void, ms: number) => void;
}

const UnlockBody = z.object({ secret: z.string().min(1).max(512) });

const clientIp = (raw: string): string => raw.replace(/^::ffff:/, "");

/** `Sec-Fetch-Site` and `Origin` must say this page's own origin: a form on another site cannot post here. */
export function isSameOrigin(headers: {
	origin?: string | undefined;
	host?: string | undefined;
	"sec-fetch-site"?: string | undefined;
}): boolean {
	const site = headers["sec-fetch-site"];
	if (site !== undefined && site !== "same-origin") return false;
	const { origin, host } = headers;
	if (!origin || !host) return false;
	return origin.toLowerCase() === `https://${host.toLowerCase()}`;
}

export function createLockApp(deps: LockDeps): {
	app: FastifyInstance;
	state: () => Promise<LockState>;
} {
	const now = deps.now ?? Date.now;
	const schedule =
		deps.schedule ??
		((fn: () => void, ms: number) => void setTimeout(fn, ms).unref());
	const readyExitMs = deps.readyExitMs ?? 3000;
	const giveUpMs = deps.giveUpMs ?? 120_000;
	const limiter = createRateLimiter(now);
	let opening = false;
	let exitScheduled = false;
	let startingSince: number | null = null;
	let startFailedLogged = false;
	let failureDetail: string | null = null;
	let checking = false;

	const app = Fastify({
		logger: false,
		bodyLimit: UNLOCK_BODY_LIMIT,
		exposeHeadRoutes: false,
		// The address is the socket's: no proxy sits in front of this page, so a forwarded header is never believed.
		trustProxy: false,
		// The default handler may log the error object; a body could be inside. Through the log controller: the top-level `disableRequestLogging` is
		// deprecated (FSTDEP023) and goes in fastify@6, where it would silently stop having an effect (final review M9).
		logController: new LogController({ disableRequestLogging: true }),
	});

	app.addHook("onSend", async (_req, reply, payload) => {
		reply.header("Cache-Control", "no-store");
		reply.header("X-Frame-Options", "DENY");
		reply.header("Referrer-Policy", "no-referrer");
		reply.header("X-Content-Type-Options", "nosniff");
		reply.header(
			"Content-Security-Policy",
			"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
		);
		return payload;
	});

	const scheduleExit = () => {
		if (exitScheduled) return;
		exitScheduled = true;
		deps.log(
			"state ready: the lock page ends so that the gateway can use port 443",
		);
		schedule(deps.onReady, readyExitMs);
	};

	const state = async (): Promise<LockState> => {
		if (opening) return "opening";
		if (!(await deps.deviceOpen())) {
			startingSince = null;
			return "locked";
		}
		if (await deps.panelHealthy()) {
			scheduleExit();
			return "ready";
		}
		// binds.sh says why it stopped (a source the volume lost): shown at once, no need to wait for the give-up time.
		failureDetail = parseStartFailure(
			(await deps.startFailure?.().catch(() => null)) ?? "",
		);
		if (failureDetail !== null) {
			if (!startFailedLogged) {
				startFailedLogged = true;
				deps.log(
					"the volume is open but the state could not be bound into place: the lock page stays up",
				);
			}
			return "start-failed";
		}
		// A file system check can take hours (the mount has no timeout, review I2): that is not a failure and not a reason to end the
		// page. The wait for the binds starts when the check is over, so an owner who sees "starting" does not restart the check.
		checking = parseCheckingNote(
			(await deps.checkingNote?.().catch(() => null)) ?? "",
			now(),
		);
		if (checking) {
			startingSince = now();
			return "starting";
		}
		startingSince ??= now();
		if (now() - startingSince >= giveUpMs) {
			if (deps.bindsUp && !(await deps.bindsUp())) {
				// The mount or the binds failed: neo and Caddy cannot start either, so ending would leave the owner with a dead
				// address. Stay up and say so; SSH is the way in. If it comes right later the panel answers and the page ends.
				if (!startFailedLogged) {
					startFailedLogged = true;
					deps.log(
						"the volume is open but the state is not bound into place: the lock page stays up",
					);
				}
				return "start-failed";
			}
			// The panel did not answer in time: end anyway. The gateway then takes 443 and the page's own poll finds the panel
			// when it is up. Waiting forever here would keep 443 away from it.
			deps.log(
				"the volume is open but the panel did not answer in time: the lock page ends",
			);
			scheduleExit();
		}
		return "starting";
	};

	app.get("/", async (_req, reply) => {
		reply.header("Content-Type", "text/html; charset=utf-8");
		return LOCK_PAGE_HTML;
	});

	app.get("/status", async () => {
		checking = false;
		const s = await state();
		if (s === "start-failed" && failureDetail !== null)
			return { state: s, detail: failureDetail };
		return s === "starting" && checking
			? { state: s, checking: true }
			: { state: s };
	});

	app.post("/unlock", async (req, reply) => {
		if (
			!isSameOrigin({
				origin: req.headers.origin,
				host: req.headers.host,
				"sec-fetch-site": req.headers["sec-fetch-site"] as string | undefined,
			})
		) {
			return reply.code(403).send({ result: "error", message: "refused" });
		}
		if (
			!String(req.headers["content-type"] ?? "").startsWith("application/json")
		) {
			return reply.code(415).send({ result: "error", message: "refused" });
		}
		const parsed = UnlockBody.safeParse(req.body);
		if (!parsed.success)
			return reply.code(400).send({ result: "error", message: "bad request" });
		const ip = clientIp(req.ip);
		const decision = limiter.check(ip);
		if (!decision.allowed) {
			deps.log(`unlock refused (rate limit) source=${ip}`);
			reply.header("Retry-After", String(decision.retryAfterS));
			return reply
				.code(429)
				.send({ result: "rate-limited", retryAfter: decision.retryAfterS });
		}
		opening = true;
		let answer: OpenResponse;
		try {
			answer = await deps.forward({
				op: "open",
				secret: parsed.data.secret,
				source: ip,
			});
		} catch {
			answer = {
				result: "error",
				message: "the unlock service is not reachable",
			};
		} finally {
			opening = false;
		}
		deps.log(`unlock source=${ip} result=${answer.result}`);
		switch (answer.result) {
			case "opened":
			case "already-open":
				return { result: answer.result };
			case "wrong": {
				limiter.fail(ip);
				return reply.code(401).send({ result: "wrong" });
			}
			case "busy":
				return reply.code(409).send({ result: "busy" });
			default:
				return reply.code(503).send({
					result: "error",
					message: answer.message ?? "unlock failed",
				});
		}
	});

	app.setNotFoundHandler((_req, reply) =>
		reply.code(404).type("text/plain").send("not found"),
	);
	// Fastify's default handler can echo parser messages; say as little as possible.
	app.setErrorHandler((err, _req, reply) => {
		const code = (err as { statusCode?: number }).statusCode;
		const status =
			typeof code === "number" && code >= 400 && code < 500 ? code : 500;
		return reply.code(status).send({
			result: "error",
			message: status === 413 ? "too large" : "refused",
		});
	});

	return { app, state };
}

// -------------------------------------------------------------- listeners

export interface TlsFiles {
	cert: Buffer;
	key: Buffer;
}

export interface ListenerDeps {
	addresses: () => string[];
	tls: () => Promise<TlsFiles | null>;
	handler: (req: never, res: never) => void;
	port: number;
	log: (line: string) => void;
	createServer?: (tls: TlsFiles) => Server;
}

/**
 * Keeps one HTTPS listener per address: bound as soon as the address exists (tailscale0 may come up a minute after boot), closed
 * when it goes away. Without readable TLS files nothing is bound: plain HTTP is never a fallback.
 */
export function createListeners(deps: ListenerDeps) {
	const servers = new Map<string, Server>();
	const failed = new Set<string>();
	let warnedTls = false;
	const factory =
		deps.createServer ??
		((tls: TlsFiles) =>
			createHttpsServer({
				cert: tls.cert,
				key: tls.key,
				minVersion: "TLSv1.2",
			}));

	const tick = async (): Promise<void> => {
		const want = deps
			.addresses()
			.filter((a) => !isWildcard(a) && !isLoopback(a));
		for (const [address, server] of servers) {
			if (!want.includes(address)) {
				server.close();
				servers.delete(address);
				deps.log(`stopped listening on ${address}`);
			}
		}
		const missing = want.filter((a) => !servers.has(a) && !failed.has(a));
		if (missing.length === 0) return;
		const tls = await deps.tls();
		if (!tls) {
			if (!warnedTls)
				deps.log(
					`no readable TLS files in ${UNLOCK_TLS_DIR}: the lock page stays down (use sudo neo-unlock over SSH)`,
				);
			warnedTls = true;
			return;
		}
		warnedTls = false;
		for (const address of missing) {
			const server = factory(tls);
			server.on("request", deps.handler as never);
			server.on("error", (e: NodeJS.ErrnoException) => {
				deps.log(
					`listener ${address}:${deps.port} failed (${e.code ?? "error"})`,
				);
				servers.delete(address);
				// Tried again at the next tick, once.
				failed.add(address);
				setTimeout(() => failed.delete(address), 5000).unref();
			});
			server.listen({ host: address, port: deps.port }, () =>
				deps.log(`listening on ${address}:${deps.port}`),
			);
			servers.set(address, server);
		}
	};

	return {
		tick,
		addresses: () => [...servers.keys()],
		close: async () => {
			await Promise.all(
				[...servers.values()].map(
					(s) => new Promise<void>((r) => s.close(() => r())),
				),
			);
			servers.clear();
		},
	};
}

// ------------------------------------------------------------- production

export async function readTlsFiles(
	dir: string = UNLOCK_TLS_DIR,
): Promise<TlsFiles | null> {
	try {
		const [cert, key] = await Promise.all([
			readFile(`${dir}/cert.pem`),
			readFile(`${dir}/key.pem`),
		]);
		if (cert.length === 0 || key.length === 0) return null;
		return { cert, key };
	} catch {
		return null;
	}
}
