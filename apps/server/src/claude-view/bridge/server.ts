import { lstatSync, unlinkSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { SOCKET_PATH, SOCKET_PATH_MAX } from "@neo/host";
import fastify, { type FastifyInstance } from "fastify";
import type { BridgeInbox } from "./inbox.js";
import { BRIDGE_PROTOCOL, POLL_BODY_BYTES, parsePoll } from "./protocol.js";

// neo's end of the mod's poll: one Fastify instance per machine on a private unix socket (mode 0600, in a folder of mode 0700),
// reached only through the second reverse forward of that machine's link (events.ts). It is not on the panel's port and has no TCP
// listener: the token that may type into Claude Code opens nothing a network can reach. It answers exactly one request,
// `POST /claude-bridge/poll`, and never echoes or logs a body or a header.

/** `host` or a machine's name. */
const TARGET_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;

export function bridgeSocketPath(dir: string, target: string): string {
	if (!TARGET_NAME.test(target))
		throw new Error("The bridge socket path is not usable");
	const path = `${dir}/b-${target}.sock`;
	if (!SOCKET_PATH.test(path) || path.length > SOCKET_PATH_MAX)
		throw new Error("The bridge socket path is not usable");
	return path;
}

interface Listening {
	app: FastifyInstance;
	path: string;
}

const TOKEN_MAX = 200;

function bearer(header: unknown): string | undefined {
	if (typeof header !== "string") return undefined;
	const match = /^Bearer ([^\s]{1,200})$/.exec(header);
	return match?.[1];
}

export class BridgeServer {
	readonly #inbox: BridgeInbox;
	readonly #verify: (target: string, token: string) => boolean;
	readonly #given: string | undefined;
	#dir: Promise<string> | undefined;
	#made = false;
	readonly #listening = new Map<string, Promise<Listening>>();
	#stopped = false;

	/** `dir` default: made on the first listen with mkdtemp("/tmp/cv-b-"), mode 0700. */
	constructor(deps: {
		inbox: BridgeInbox;
		verify: (target: string, token: string) => boolean;
		dir?: string;
	}) {
		this.#inbox = deps.inbox;
		this.#verify = deps.verify;
		this.#given = deps.dir;
	}

	#ensureDir(): Promise<string> {
		if (!this.#dir) {
			this.#made = this.#given === undefined;
			this.#dir =
				this.#given !== undefined
					? mkdir(this.#given, { recursive: true, mode: 0o700 }).then(() =>
							chmod(this.#given as string, 0o700).then(
								() => this.#given as string,
							),
						)
					: mkdtemp("/tmp/cv-b-");
			this.#dir.catch(() => {
				this.#dir = undefined;
			});
		}
		return this.#dir;
	}

	#build(target: string): FastifyInstance {
		const app = fastify({
			logger: false,
			bodyLimit: POLL_BODY_BYTES,
			exposeHeadRoutes: false,
			requestTimeout: 15_000,
			keepAliveTimeout: 5_000,
		});
		// whatever goes wrong answers `{}`: nothing the client sent comes back
		app.setErrorHandler((error, _request, reply) => {
			const status = (error as { statusCode?: number }).statusCode;
			void reply
				.code(
					typeof status === "number" && status >= 400 && status < 500
						? status
						: 400,
				)
				.send({});
		});
		app.setNotFoundHandler((_request, reply) => {
			void reply.code(404).send({});
		});
		app.post(
			"/claude-bridge/poll",
			{
				// before the body is read: a wrong token costs no parsing
				onRequest: async (request, reply) => {
					const token = bearer(request.headers.authorization);
					if (
						token === undefined ||
						token.length > TOKEN_MAX ||
						!this.#verify(target, token)
					)
						return reply.code(401).send({});
				},
			},
			async (request, reply) => {
				const poll = parsePoll(request.body);
				if (!poll) return reply.code(400).send({});
				return { v: BRIDGE_PROTOCOL, messages: this.#inbox.poll(target, poll) };
			},
		);
		return app;
	}

	/** Idempotent per target; the socket is 0600. Resolves the local socket path. */
	listen(target: string): Promise<string> {
		if (this.#stopped)
			return Promise.reject(new Error("The bridge server is stopped"));
		let pending = this.#listening.get(target);
		if (!pending) {
			pending = (async () => {
				const dir = await this.#ensureDir();
				const path = bridgeSocketPath(dir, target);
				// a socket a crashed neo left is replaced; anything else at the path stops the listen
				try {
					if (!lstatSync(path).isSocket())
						throw new Error(`${path} exists and is not a socket`);
					unlinkSync(path);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
				const app = this.#build(target);
				try {
					await app.listen({ path });
					await chmod(path, 0o600);
				} catch (error) {
					await app.close().catch(() => {});
					throw error;
				}
				return { app, path };
			})();
			this.#listening.set(target, pending);
			// a failed listen is not remembered: the next call tries again
			pending.catch(() => {
				if (this.#listening.get(target) === pending)
					this.#listening.delete(target);
			});
		}
		return pending.then((listening) => listening.path);
	}

	async unlisten(target: string): Promise<void> {
		const pending = this.#listening.get(target);
		this.#listening.delete(target);
		const listening = await pending?.catch(() => undefined);
		if (!listening) return;
		await listening.app.close().catch(() => {});
		await rm(listening.path, { force: true });
	}

	async stop(): Promise<void> {
		this.#stopped = true;
		for (const target of [...this.#listening.keys()])
			await this.unlisten(target);
		const made = this.#made ? this.#dir : undefined;
		this.#dir = undefined;
		const dir = await made?.catch(() => undefined);
		if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}
