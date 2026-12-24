import { Readable } from "node:stream";
import { NOTES_FILE_LIMITS } from "@neo/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import type { FilesGateDeps, Gate } from "../files/gate.js";
import { contentDisposition } from "../files/routes.js";
import { AttachmentFailure, type Attachments } from "./attachments.js";
import { notesGate } from "./gate.js";
import type { NoteTreeReader } from "./ports.js";
import { decodeNameHeader } from "./sniff.js";

export interface NotesFilesDeps extends FilesGateDeps {
	db: Db;
	clock: () => number;
	/** The `notes` feature is on. */
	enabled: () => boolean;
	tree: NoteTreeReader;
	attachments: Attachments;
	/** Largest body the route reads (defaults to the shared limit). */
	maxFileBytes?: number;
}

const ID = /^[a-z0-9]{12}$/;

function fail(reply: FastifyReply, error: unknown) {
	if (error instanceof AttachmentFailure) {
		if (error.status === 429) reply.header("retry-after", "30");
		return reply.code(error.status).send({ error: error.message });
	}
	throw error;
}

/**
 * `POST /api/notes/:noteId/files` (body: the file as application/octet-stream, `Content-Length` required, the display
 * name percent-encoded in `X-File-Name`) and `GET /api/notes/files/:fileId`. The login, the transport rule and the CSRF
 * token (POST) or the same-origin rule (GET) are checked before any body is read. See
 * docs/superpowers/specs/notes-N2-as-built.md.
 */
export function registerNotesFiles(
	app: FastifyInstance,
	deps: NotesFilesDeps,
): void {
	const maxBytes = deps.maxFileBytes ?? NOTES_FILE_LIMITS.maxFileBytes;
	const decisions = new WeakMap<object, Gate & { ok: true }>();

	// Encapsulated: one body parser (a stream) and nothing else, so an anonymous request is answered in onRequest,
	// before Fastify could buffer anything.
	void app.register(async (scope) => {
		scope.removeAllContentTypeParsers();
		scope.addContentTypeParser(
			"application/octet-stream",
			(_request, payload, done) => done(null, payload),
		);
		scope.addHook("onRequest", async (request, reply) => {
			const decision = notesGate(deps, request, { mutating: true });
			if (!decision.ok) {
				reply.header("connection", "close");
				return reply.code(decision.status).send({ error: decision.error });
			}
			if (!deps.enabled()) {
				reply.header("connection", "close");
				return reply.code(404).send({ error: "Notes are not enabled" });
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
			"/api/notes/:noteId/files",
			{ bodyLimit: maxBytes },
			async (request, reply) => {
				const decision = decisions.get(request);
				if (!decision) {
					reply.header("connection", "close");
					return reply.code(401).send({ error: "Sign in first" });
				}
				const refuse = (status: number, error: string, why?: string) => {
					request.raw.resume();
					reply.header("connection", "close");
					if (why) {
						writeAudit(deps.db, deps.clock(), {
							actor: decision.session.ownerId,
							action: "notes.file.upload.failed",
							target: why,
							ip: decision.ip,
						});
					}
					return reply.code(status).send({ error });
				};
				const noteId = (request.params as { noteId?: string }).noteId ?? "";
				if (!ID.test(noteId)) return refuse(400, "That is not a note");
				const note = deps.tree.get(noteId);
				if (note?.kind !== "page" || note.trashedAt !== null)
					return refuse(404, "No such note");
				const length = request.headers["content-length"];
				if (typeof length !== "string" || !/^\d{1,16}$/.test(length))
					return refuse(411, "A Content-Length is required");
				const size = Number(length);
				if (size > maxBytes)
					return refuse(
						413,
						`That file is larger than ${Math.floor(maxBytes / 1024 / 1024)} MiB`,
						`${noteId} too-large`,
					);
				const abort = new AbortController();
				request.raw.once("close", () => {
					if (!request.raw.complete) abort.abort();
				});
				const stream =
					(request.body as Readable | undefined) ?? Readable.from([]);
				try {
					const info = await deps.attachments.store({
						noteId,
						name: decodeNameHeader(request.headers["x-file-name"]),
						size,
						stream,
						signal: abort.signal,
					});
					writeAudit(deps.db, deps.clock(), {
						actor: decision.session.ownerId,
						action: "notes.file.upload",
						target: `${noteId} ${info.fileId} bytes=${info.size} mime=${info.mime}`,
						ip: decision.ip,
					});
					return reply.code(200).send(info);
				} catch (error) {
					const why =
						error instanceof AttachmentFailure ? String(error.status) : "error";
					writeAudit(deps.db, deps.clock(), {
						actor: decision.session.ownerId,
						action: "notes.file.upload.failed",
						target: `${noteId} ${why}`,
						ip: decision.ip,
					});
					// The rest of the body is not wanted: drop it and close the connection.
					request.raw.resume();
					reply.header("connection", "close");
					return fail(reply, error);
				}
			},
		);
	});

	app.get("/api/notes/files/:fileId", async (request, reply) => {
		const decision = notesGate(deps, request, { mutating: false });
		if (!decision.ok)
			return reply.code(decision.status).send({ error: decision.error });
		if (!deps.enabled())
			return reply.code(404).send({ error: "Notes are not enabled" });
		const fileId = (request.params as { fileId?: string }).fileId ?? "";
		try {
			const file = await deps.attachments.open(fileId);
			reply.raw.once("close", () => file.stream.destroy());
			// Only a plain image is shown by the browser; everything else is a download of opaque bytes. `nosniff` and a
			// sandboxing CSP keep a file that is opened by hand from running anything.
			return reply
				.header(
					"content-type",
					file.inline ? file.mime : "application/octet-stream",
				)
				.header("content-length", String(file.size))
				.header(
					"content-disposition",
					contentDisposition(
						file.downloadName,
						file.inline ? "inline" : "attachment",
					),
				)
				.header("x-content-type-options", "nosniff")
				.header("cache-control", "private, max-age=3600")
				.header("content-security-policy", "default-src 'none'; sandbox")
				.header("cross-origin-resource-policy", "same-origin")
				.send(file.stream);
		} catch (error) {
			return fail(reply, error);
		}
	});
}
