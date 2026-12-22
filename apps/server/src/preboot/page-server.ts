import type { IncomingMessage, RequestListener, Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { isLoopback, isWildcard } from "../statelock/addresses.js";
import { CODE_INPUT_MAX, lockPageHtml } from "../statelock/page.js";
import { createRateLimiter } from "../statelock/rate.js";
import { ENCRYPTION_INTERRUPTED } from "./console.js";
import { checkNewPassword, newPasswordProblemText } from "./new-password.js";
import type { OpenResult, OpenState } from "./opener.js";

// The lock page of the unlock environment, `node:https` only (no fastify, no zod: the image has no node_modules). One process serves one
// address. It binds port 443 as root, then drops to uid/gid 65534 (S10); from then on it can only talk to the opener over the socket pair it was
// started with (fd 3, see page-main.ts), and it can never read the TLS key again (it is in memory). The password is in the body of one POST
// and goes straight to the opener: it is not logged, not stored, not echoed.

export const BODY_LIMIT = 2048;
const PASSWORD_MAX = 512;
// A new password is checked against its rules after parsing, so the person is told which rule a short or long one breaks.
const SET_PARSE_MAX = 4096;
const SOURCE = /^[A-Za-z0-9:._%-]{1,64}$/;
/** The one-time code is 16 characters; a few more for dashes or spaces. */
const CODE_MAX = CODE_INPUT_MAX;
const normalized = (code: string): string => code.replace(/[^A-Za-z0-9]/g, "");
const WRONG_CODE =
	"That code is not right. Use the one-time code that  neo-preboot inplace encrypt  showed when it armed this request.";
const NOT_STARTED =
	"The encryption was not started and nothing on the disk changed. The host goes on starting as it was; the reason is in neo-preboot inplace status once it runs.";

export interface PageDeps {
	mode: "unlock" | "set-password";
	/** One request line to the opener (over fd 3); rejects when it cannot be reached. */
	forward(req: {
		op: "open";
		secret: string;
		source: string;
	}): Promise<{ result: OpenResult; retryAfterS?: number }>;
	status(): Promise<OpenState>;
	/**
	 * The in-place encryption with the chosen password (only in the set-password mode). `busy`: a password was chosen already in this start;
	 * `reason`: the opener's own rules refused it.
	 */
	setPassword?(
		password: string,
		source: string,
		code: string,
	): Promise<{
		ok: boolean;
		busy?: boolean;
		reason?: string;
		/** the one-time code was wrong */
		wrong?: boolean;
		/** the encryption was interrupted: the program starts again */
		restart?: boolean;
		/** the opener's own limit is reached: seconds to wait */
		retryAfterS?: number;
	}>;
	now(): number;
	/** One line of diagnostics: never a body, never a password. */
	log(line: string): void;
	/** The peer address of a request (tests replace it). */
	remoteAddress?(req: IncomingMessage): string;
}

const SECURITY_HEADERS = {
	"cache-control": "no-store",
	"content-security-policy":
		"default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
} as const;

/** The address a source line may carry: `::ffff:` stripped, anything that is not a plain address becomes "unknown". */
export function sourceOf(raw: string | undefined): string {
	const ip = (raw ?? "").replace(/^::ffff:/i, "");
	return SOURCE.test(ip) ? ip : "unknown";
}

/** `Sec-Fetch-Site` and `Origin` must say this page's own origin when they are sent: a form on another site cannot post here. */
export function isSameOrigin(headers: IncomingMessage["headers"]): boolean {
	const site = headers["sec-fetch-site"];
	if (site !== undefined && site !== "same-origin") return false;
	const origin = headers.origin;
	if (origin === undefined) return true;
	const host = headers.host;
	return (
		host !== undefined &&
		origin.toLowerCase() === `https://${host}`.toLowerCase()
	);
}

type Res = Parameters<RequestListener>[1];

function send(
	res: Res,
	status: number,
	body: unknown,
	extra: Record<string, string> = {},
): void {
	const text = typeof body === "string" ? body : JSON.stringify(body);
	res.writeHead(status, {
		...SECURITY_HEADERS,
		"content-type":
			typeof body === "string"
				? "text/html; charset=utf-8"
				: "application/json",
		"content-length": Buffer.byteLength(text),
		...extra,
	});
	res.end(text);
}

const plain = (
	res: Res,
	status: number,
	text: string,
	extra: Record<string, string> = {},
) => {
	res.writeHead(status, {
		...SECURITY_HEADERS,
		"content-type": "text/plain; charset=utf-8",
		"content-length": Buffer.byteLength(text),
		...extra,
	});
	res.end(text);
};

/** The body of a request as text, or null when it is longer than the limit (the caller has answered 413 then). */
function readBody(req: IncomingMessage, res: Res): Promise<string | null> {
	return new Promise((resolve) => {
		const declared = Number(req.headers["content-length"] ?? 0);
		const tooLarge = () => {
			plain(res, 413, "too large", { connection: "close" });
			resolve(null);
		};
		if (declared > BODY_LIMIT) return tooLarge();
		const chunks: Buffer[] = [];
		let size = 0;
		let over = false;
		req.on("data", (c: Buffer) => {
			if (over) return;
			size += c.length;
			if (size > BODY_LIMIT) {
				over = true;
				tooLarge();
				return;
			}
			chunks.push(c);
		});
		req.on("end", () => {
			if (!over) resolve(Buffer.concat(chunks).toString("utf8"));
		});
		req.on("error", () => {
			if (!over) resolve(null);
		});
	});
}

function passwordOf(
	body: string,
	max: number,
): { password: string; again: string | null; code: string | null } | null {
	let v: unknown;
	try {
		v = JSON.parse(body);
	} catch {
		return null;
	}
	if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
	const pw = (v as { password?: unknown }).password;
	if (typeof pw !== "string" || pw.length < 1 || pw.length > max) return null;
	const again = (v as { again?: unknown }).again;
	const code = (v as { code?: unknown }).code;
	return {
		password: pw,
		again: typeof again === "string" ? again : null,
		code: typeof code === "string" && code.length <= CODE_MAX ? code : null,
	};
}

const HTTP_OF: Record<OpenResult, number> = {
	opened: 200,
	"already-open": 200,
	wrong: 401,
	busy: 409,
	"rate-limited": 429,
	error: 503,
};

export function createPageHandler(deps: PageDeps): RequestListener {
	const limiter = createRateLimiter(deps.now);
	const variant =
		deps.mode === "unlock" ? "preboot-unlock" : "preboot-set-password";
	const page = lockPageHtml(variant);
	const remote =
		deps.remoteAddress ?? ((req) => req.socket.remoteAddress ?? "");

	return (req, res) => {
		const path = (req.url ?? "/").split("?")[0];
		const method = req.method ?? "GET";
		const handle = async (): Promise<void> => {
			if (method === "GET" && path === "/") return send(res, 200, page);
			if (method === "GET" && path === "/status") {
				let state: OpenState = "locked";
				try {
					state = await deps.status();
				} catch {
					// the opener is not reachable: the page can only say "locked"
				}
				return send(res, 200, { state });
			}
			const isUnlock =
				method === "POST" && path === "/unlock" && deps.mode === "unlock";
			const isSet =
				method === "POST" &&
				path === "/set-password" &&
				deps.mode === "set-password";
			if (!isUnlock && !isSet) {
				if (path === "/" || path === "/status")
					return plain(res, 405, "method not allowed");
				return plain(res, 404, "not found");
			}
			if (
				!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")
			)
				return plain(res, 415, "unsupported media type");
			if (!isSameOrigin(req.headers)) return plain(res, 403, "refused");
			const body = await readBody(req, res);
			if (body === null) return;
			const parsed = passwordOf(body, isSet ? SET_PARSE_MAX : PASSWORD_MAX);
			if (parsed === null) return plain(res, 400, "bad request");
			const password = parsed.password;

			if (isSet) {
				// the same rules as the console and the opener, so that the person is told which one a password breaks; and the second entry must match
				const problem = checkNewPassword(password);
				if (problem)
					return send(res, 400, {
						result: "invalid",
						message: newPasswordProblemText(problem),
					});
				if (parsed.again !== password)
					return send(res, 400, {
						result: "invalid",
						message: "The two passwords differ.",
					});
				// the one-time code of the request is part of it (the page is reachable by anyone on the network): without it, nothing is asked of the opener
				if (parsed.code === null || normalized(parsed.code) === "")
					return send(res, 400, {
						result: "invalid",
						message:
							"Enter the one-time code that neo-preboot inplace encrypt showed.",
					});
				const source = sourceOf(remote(req));
				// wrong codes count like wrong passwords: 5 per address in 15 minutes here, and the opener's global limit
				const gate = limiter.check(source);
				if (!gate.allowed) {
					deps.log(`set-password from ${source}: too many tries`);
					return send(res, 429, {
						result: "rate-limited",
						retryAfterS: gate.retryAfterS,
					});
				}
				try {
					const r: Awaited<ReturnType<NonNullable<PageDeps["setPassword"]>>> =
						await (deps.setPassword?.(password, source, parsed.code) ??
							Promise.resolve({ ok: false }));
					deps.log(
						`set-password from ${source}: ${r.ok ? "accepted" : r.wrong ? "wrong code" : "not accepted"}`,
					);
					if (r.ok) return send(res, 200, { result: "ok" });
					if (r.wrong) {
						limiter.fail(source);
						return send(res, 401, { result: "wrong", message: WRONG_CODE });
					}
					if (r.restart)
						return send(res, 503, {
							result: "error",
							message: ENCRYPTION_INTERRUPTED,
						});
					if (r.retryAfterS !== undefined)
						return send(res, 429, {
							result: "rate-limited",
							retryAfterS: r.retryAfterS,
						});
					if (r.busy)
						return send(res, 409, {
							result: "busy",
							message:
								"A password was chosen already in this start. Restart the host to choose again.",
						});
					return send(res, 503, { result: "error", message: NOT_STARTED });
				} catch {
					return send(res, 503, { result: "error", message: NOT_STARTED });
				}
			}

			const source = sourceOf(remote(req));
			const gate = limiter.check(source);
			if (!gate.allowed) {
				deps.log(`unlock from ${source}: too many tries`);
				return send(res, 429, {
					result: "rate-limited",
					retryAfterS: gate.retryAfterS,
				});
			}
			let answer: { result: OpenResult; retryAfterS?: number };
			try {
				answer = await deps.forward({ op: "open", secret: password, source });
			} catch {
				deps.log(`unlock from ${source}: the opener did not answer`);
				return send(res, 503, { result: "error" });
			}
			if (answer.result === "wrong") limiter.fail(source);
			deps.log(`unlock from ${source}: ${answer.result}`);
			const status = HTTP_OF[answer.result] ?? 503;
			return send(res, status, {
				result: answer.result === "already-open" ? "opened" : answer.result,
				...(answer.result === "rate-limited" && {
					retryAfterS: answer.retryAfterS ?? 60,
				}),
			});
		};
		handle().catch(() => {
			if (!res.headersSent) plain(res, 500, "error");
			else res.destroy();
		});
	};
}

export interface StartPageDeps extends PageDeps {
	/** The one address this process serves. */
	address: string;
	port?: number;
	/** The certificate and key; read before the privilege drop. Needed unless `createServer` is given. */
	tls?: { cert: Buffer; key: Buffer };
	/** Tests. Production builds an https server from `tls`. The server must already have the handler. */
	createServer?: () => Server;
	/** Called once, after the socket listens: setgid/setuid(65534). */
	dropPrivileges(): void;
	/** Whether the address may be listened on. Default: not a wildcard, not loopback, not empty. */
	checkAddress?(address: string): boolean;
	onError?(e: NodeJS.ErrnoException): void;
}

export const isListenable = (address: string): boolean =>
	address !== "" && !isWildcard(address) && !isLoopback(address);

export function startPageServer(deps: StartPageDeps): {
	server: Server;
	close(): Promise<void>;
} {
	const check = deps.checkAddress ?? isListenable;
	if (!check(deps.address))
		throw new Error(
			"refusing to listen on this address: a lock page serves a LAN or Tailscale address only",
		);
	const handler = createPageHandler(deps);
	let server: Server;
	if (deps.createServer) server = deps.createServer();
	else {
		if (!deps.tls) throw new Error("no TLS certificate for the lock page");
		server = createHttpsServer(
			{
				cert: deps.tls.cert,
				key: deps.tls.key,
				minVersion: "TLSv1.2",
				maxHeaderSize: 8192,
			},
			handler,
		) as unknown as Server;
	}
	server.headersTimeout = 10_000;
	server.requestTimeout = 20_000;
	server.keepAliveTimeout = 5_000;
	server.maxConnections = 64;
	server.on("error", (e: NodeJS.ErrnoException) => {
		deps.log(`listener ${deps.address} failed (${e.code ?? "error"})`);
		deps.onError?.(e);
	});
	server.listen({ host: deps.address, port: deps.port ?? 443 }, () => {
		deps.dropPrivileges();
		deps.log(`listening on ${deps.address}`);
	});
	return {
		server,
		close: () => new Promise<void>((r) => server.close(() => r())),
	};
}
