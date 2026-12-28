import { Agent, type IncomingMessage, request } from "node:http";
import type { Readable } from "node:stream";
import {
	ConfigReply,
	GRANT_HEADER,
	IP_HEADER,
	type LinkView,
	LinkViewSchema,
	type ResolveBody,
	ResolveReply,
} from "../internal-protocol.js";

// neo-drop-public's side of the internal socket. This file (like the rest of drop/public) imports no database, no storage and no
// file system: all it can do is ask neo, over one unix socket, and pass on what neo answers.

/** What a lookup of a token came to: a grant and the link, a password to ask for, or nothing (every failure is the same). */
export type ResolveOutcome =
	| { kind: "ok"; grant: string; view: LinkView }
	| { kind: "password"; wrong: boolean }
	| { kind: "none" };

export interface ForwardOptions {
	method: "GET" | "POST" | "PUT";
	/** A path of the internal API (built by the caller from validated parts). */
	path: string;
	grant: string;
	ip: string;
	headers?: Record<string, string>;
	body?: Readable | Buffer;
	/** How long neo may be silent before the call is given up (short calls only: an upload or download may take as long as it needs). */
	timeoutMs?: number;
	/** A call that stays open (a room's event stream): it has its own connections, so streams cannot use up those of the short calls. */
	stream?: boolean;
	/** The bytes of a file, either way: open as long as the guest's line needs, so it has its own connections too. */
	transfer?: boolean;
}

/** What the public server needs of neo; tests give it a fake. */
export interface DropApi {
	config(): Promise<{ hostname: string | null } | undefined>;
	resolve(body: ResolveBody, ip: string): Promise<ResolveOutcome>;
	/** The view of the link a grant is for; nothing when the grant does not count any more. */
	linkView(grant: string, ip: string): Promise<LinkView | undefined>;
	forward(options: ForwardOptions): Promise<IncomingMessage>;
}

const MAX_JSON_BYTES = 2 * 1024 * 1024;
/** How long neo may be silent in a short call (the lookup of a token, the config). */
const SHORT_CALL_MS = 15_000;

async function readBody(res: IncomingMessage): Promise<Buffer | undefined> {
	const parts: Buffer[] = [];
	let size = 0;
	for await (const piece of res) {
		size += (piece as Buffer).length;
		if (size > MAX_JSON_BYTES) {
			res.destroy();
			return undefined;
		}
		parts.push(piece as Buffer);
	}
	return Buffer.concat(parts);
}

export class SocketApi implements DropApi {
	private readonly agent = new Agent({ keepAlive: true, maxSockets: 64 });
	/** More than neod lets guests hold open (`internal-api.ts`), so what waits here is only ever another transfer. */
	private readonly transferAgent = new Agent({
		keepAlive: true,
		maxSockets: 256,
	});
	/** One connection per open room page (at most 50 members per room); none is kept for another call. */
	private readonly streamAgent = new Agent({
		keepAlive: false,
		maxSockets: 1024,
	});

	/**
	 * `streamStartMs`: how long a room stream may wait for a connection and neo's first answer (default 10 s; tests shorten it).
	 */
	constructor(
		private readonly socketPath: string,
		private readonly streamStartMs = 10_000,
	) {}

	close(): void {
		this.agent.destroy();
		this.transferAgent.destroy();
		this.streamAgent.destroy();
	}

	async config(): Promise<{ hostname: string | null } | undefined> {
		try {
			const res = await this.forward({
				method: "GET",
				path: "/config",
				timeoutMs: SHORT_CALL_MS,
				ip: "127.0.0.1",
				grant: "",
			});
			const body = await readBody(res);
			if (res.statusCode !== 200 || !body) return undefined;
			const parsed = ConfigReply.safeParse(JSON.parse(body.toString("utf8")));
			return parsed.success ? parsed.data : undefined;
		} catch {
			return undefined;
		}
	}

	async resolve(body: ResolveBody, ip: string): Promise<ResolveOutcome> {
		try {
			const res = await this.forward({
				method: "POST",
				path: "/resolve",
				timeoutMs: SHORT_CALL_MS,
				ip,
				grant: "",
				headers: { "content-type": "application/json" },
				body: Buffer.from(JSON.stringify(body)),
			});
			const text = await readBody(res);
			if (res.statusCode !== 200 || !text) return { kind: "none" };
			const parsed = ResolveReply.safeParse(JSON.parse(text.toString("utf8")));
			if (!parsed.success) return { kind: "none" };
			return parsed.data.state === "ok"
				? { kind: "ok", grant: parsed.data.grant, view: parsed.data.view }
				: { kind: "password", wrong: parsed.data.wrong };
		} catch {
			// neo not answering (down, locked) is as unavailable as an unknown link.
			return { kind: "none" };
		}
	}

	async linkView(grant: string, ip: string): Promise<LinkView | undefined> {
		try {
			const res = await this.forward({
				method: "GET",
				path: "/link",
				timeoutMs: SHORT_CALL_MS,
				ip,
				grant,
				headers: {},
			});
			const text = await readBody(res);
			if (res.statusCode !== 200 || !text) return undefined;
			const parsed = LinkViewSchema.safeParse(
				JSON.parse(text.toString("utf8")),
			);
			return parsed.success ? parsed.data : undefined;
		} catch {
			return undefined;
		}
	}

	forward(options: ForwardOptions): Promise<IncomingMessage> {
		return new Promise((resolve, reject) => {
			// A stream that waits for a connection (the pool is full) or for neo's first answer gives up: a full pool fails fast
			// for the next page, not after hours. Once the answer's headers are in, the stream may stay as long as it likes.
			let starting: NodeJS.Timeout | undefined;
			const started = (res: IncomingMessage) => {
				if (starting) clearTimeout(starting);
				resolve(res);
			};
			const headers: Record<string, string> = {
				...options.headers,
				[IP_HEADER]: options.ip,
			};
			if (options.grant !== "") headers[GRANT_HEADER] = options.grant;
			if (Buffer.isBuffer(options.body)) {
				headers["content-length"] = String(options.body.length);
			}
			const req = request(
				{
					socketPath: this.socketPath,
					method: options.method,
					path: options.path,
					headers,
					agent: options.stream
						? this.streamAgent
						: options.transfer
							? this.transferAgent
							: this.agent,
				},
				started,
			);
			if (options.timeoutMs !== undefined) {
				req.setTimeout(options.timeoutMs, () =>
					req.destroy(new Error("neod did not answer")),
				);
			}
			// (a request's own timeout only starts once it has a connection)
			const startMs = options.stream ? this.streamStartMs : options.timeoutMs;
			if (startMs !== undefined) {
				starting = setTimeout(() => {
					const late = new Error("neod did not answer");
					req.destroy(late);
					// a request that still waits for a connection says nothing about its end until it gets one
					reject(late);
				}, startMs);
			}
			req.on("error", (error) => {
				if (starting) clearTimeout(starting);
				reject(error);
			});
			if (options.body === undefined) req.end();
			else if (Buffer.isBuffer(options.body)) req.end(options.body);
			else {
				options.body.on("error", () => req.destroy());
				options.body.pipe(req);
			}
		});
	}
}
