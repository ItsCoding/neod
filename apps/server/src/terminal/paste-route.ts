import { Readable } from "node:stream";
import { NeoError, PASTE, PasteParams, PasteQuery } from "@neo/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import { type FilesGateDeps, type Gate, gate } from "../files/gate.js";
import { PasteFailure, type PasteService } from "./paste.js";

export interface PasteRoutesDeps extends FilesGateDeps {
	db: Db;
	clock: () => number;
	service: () => PasteService;
	/** The `terminal` feature is on. */
	enabled: () => boolean;
}

function sendFailure(reply: FastifyReply, error: unknown) {
	if (error instanceof PasteFailure) {
		return reply.code(error.status).send({ error: error.message });
	}
	if (error instanceof NeoError) {
		const status =
			error.code === "UNAVAILABLE"
				? 503
				: error.code === "FORBIDDEN"
					? 403
					: error.code === "CONFLICT"
						? 409
						: error.code === "NOT_FOUND"
							? 404
							: 400;
		return reply.code(status).send({ error: error.message });
	}
	throw error;
}

/**
 * `POST /api/terminal/:sessionId/paste?device=<uuid>&name=<original name>`: the body is one file (application/octet-stream,
 * streamed; `Content-Length` required). The answer is the absolute path of the stored file on the machine the session
 * runs on. The session, the transport rule and the CSRF token are checked first (the same `gate` as the
 * file browser), before any of the body is read. See docs/superpowers/specs/terminal-paste-files-as-built.md.
 */
export function registerTerminalPaste(
	app: FastifyInstance,
	deps: PasteRoutesDeps,
): void {
	// Encapsulated for the same reason as the file upload: one body parser (a stream) and nothing else, so an anonymous
	// request is answered in onRequest, before Fastify could buffer anything.
	const decisions = new WeakMap<object, Gate & { ok: true }>();
	void app.register(async (scope) => {
		scope.removeAllContentTypeParsers();
		scope.addContentTypeParser(
			"application/octet-stream",
			(_request, payload, done) => done(null, payload),
		);
		scope.addHook("onRequest", async (request, reply) => {
			const decision = gate(deps, request, { mutating: true });
			if (!decision.ok) {
				reply.header("connection", "close");
				return reply.code(decision.status).send({ error: decision.error });
			}
			if (!deps.enabled()) {
				reply.header("connection", "close");
				return reply.code(404).send({ error: "The terminal is not enabled" });
			}
			const hasBody =
				(request.headers["content-length"] ?? "0") !== "0" ||
				request.headers["transfer-encoding"] !== undefined;
			if (
				hasBody &&
				!String(request.headers["content-type"] ?? "").startsWith(
					"application/octet-stream",
				)
			) {
				reply.header("connection", "close");
				return reply
					.code(415)
					.send({ error: "The file must be sent as application/octet-stream" });
			}
			decisions.set(request, decision);
		});

		scope.post(
			"/api/terminal/:sessionId/paste",
			{ bodyLimit: PASTE.MAX_FILE_BYTES },
			async (request, reply) => {
				const decision = decisions.get(request);
				if (!decision) {
					reply.header("connection", "close");
					return reply.code(401).send({ error: "Sign in first" });
				}
				const refuse = (status: number, error: string, audit?: string) => {
					request.raw.resume();
					reply.header("connection", "close");
					if (audit) {
						writeAudit(deps.db, deps.clock(), {
							actor: decision.session.ownerId,
							action: "terminal.paste.failed",
							target: audit,
							ip: decision.ip,
						});
					}
					return reply.code(status).send({ error });
				};
				const params = PasteParams.safeParse(request.params);
				const query = PasteQuery.safeParse(request.query);
				if (!params.success || !query.success) {
					return refuse(400, "Bad session or query");
				}
				const { sessionId } = params.data;
				const length = request.headers["content-length"];
				if (typeof length !== "string" || !/^\d{1,16}$/.test(length)) {
					return refuse(411, "A Content-Length is required");
				}
				const size = Number(length);
				if (size > PASTE.MAX_FILE_BYTES) {
					return refuse(
						413,
						`That file is larger than ${PASTE.MAX_FILE_BYTES / 1024 / 1024} MiB`,
						`${sessionId} too-large`,
					);
				}
				const abort = new AbortController();
				request.raw.once("close", () => {
					if (!request.raw.complete) abort.abort();
				});
				const stream =
					(request.body as Readable | undefined) ?? Readable.from([]);
				try {
					const stored = await deps.service().store({
						sessionId,
						device: query.data.device,
						size,
						name: query.data.name,
						stream,
						signal: abort.signal,
					});
					writeAudit(deps.db, deps.clock(), {
						actor: decision.session.ownerId,
						action: "terminal.paste",
						target: `${sessionId} files=1 bytes=${stored.size} ext=${stored.extension}`,
						ip: decision.ip,
					});
					return reply.code(200).send({
						ok: true,
						path: stored.path,
						size: stored.size,
						name: stored.name,
					});
				} catch (error) {
					const why =
						error instanceof PasteFailure
							? String(error.status)
							: error instanceof NeoError
								? error.code
								: "error";
					writeAudit(deps.db, deps.clock(), {
						actor: decision.session.ownerId,
						action: "terminal.paste.failed",
						target: `${sessionId} ${why}`,
						ip: decision.ip,
					});
					// The rest of the body is not wanted: drop it and close the connection.
					request.raw.resume();
					reply.header("connection", "close");
					return sendFailure(reply, error);
				}
			},
		);
	});
}
