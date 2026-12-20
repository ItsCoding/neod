import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { FilesGateDeps } from "../../files/gate.js";
// The plain HTTP gate of the notes' routes: session, Origin, and the CSRF token for a change. The Assistant's file and picture routes
// need the same and not the shell's transport rule (the chat itself is not a shell; the tools that are one apply it themselves).
import { notesGate } from "../../notes/gate.js";
import { ATTACH, AttachRefused, isPicture, MEDIA, NO_CHAT } from "./kinds.js";
import type { Attachments } from "./store.js";

// The three routes of an attachment: the upload into a chat, the download and the delete of
// a waiting file. All are behind the session; the upload and the delete are changes, so the app's hook refuses them from another site
// and the CSRF token is checked here too. Nothing takes a blob's name from a client: a route only ever names a file by its id.

/** The policy of a served file: nothing it holds can load anything, and it runs nowhere. */
export const ATTACHMENT_POLICY = "default-src 'none'; sandbox";
/** The file never changes under its id. */
export const ATTACHMENT_CACHE = "private, max-age=3600";

const ID = /^[0-9a-fA-F-]{36}$/;
const MISSING = "There is no such attachment.";
const FAILED = "The file could not be kept just now.";

export interface AttachmentRoutesDeps extends FilesGateDeps {
	attachments: Attachments;
	/** Whether the chat exists. */
	chatExists(chatId: string): boolean;
	/** Whether the feature is on. */
	enabled(): boolean;
}

/** The name the owner's browser sent: percent-encoded, at most 400 characters as sent, decoded here. Undefined when it is no name. */
function nameOf(raw: unknown): string | undefined {
	if (typeof raw !== "string" || raw.length === 0 || raw.length > 400)
		return undefined;
	try {
		return decodeURIComponent(raw);
	} catch {
		return undefined;
	}
}

const attachmentHeader = (name: string): string => {
	const encoded = encodeURIComponent(name).replace(
		/['()*]/g,
		(char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
	);
	return `attachment; filename="${name.replace(/[^A-Za-z0-9._-]/g, "_")}"; filename*=UTF-8''${encoded}`;
};

export function registerAttachmentRoutes(
	app: FastifyInstance,
	deps: AttachmentRoutesDeps,
): void {
	const { attachments } = deps;

	const gated =
		(mutating: boolean) =>
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!deps.enabled())
				return reply.code(404).send({ error: "The Assistant is not enabled" });
			const decision = notesGate(deps, request, { mutating });
			if (!decision.ok) {
				// A refused upload is not read: the connection ends with the answer.
				if (mutating) reply.header("connection", "close");
				return reply.code(decision.status).send({ error: decision.error });
			}
		};

	// Encapsulated: the parser for application/octet-stream and its body limit exist nowhere else. Every check that does not need the
	// body runs in onRequest, so a stranger, a missing chat or a request with no name cannot make the server hold an upload of 10 MB.
	void app.register(async (scope) => {
		scope.removeAllContentTypeParsers();
		scope.addContentTypeParser(
			"application/octet-stream",
			{ parseAs: "buffer", bodyLimit: ATTACH.fileBytes },
			(_request, body, done) => done(null, body),
		);

		const chatOpen = async (request: FastifyRequest, reply: FastifyReply) => {
			const id = (request.params as { id?: string }).id ?? "";
			if (!ID.test(id) || !deps.chatExists(id)) {
				reply.header("connection", "close");
				return reply.code(404).send({ error: NO_CHAT });
			}
			if (nameOf(request.headers["x-file-name"]) === undefined) {
				reply.header("connection", "close");
				return reply.code(400).send({ error: "The file needs a name." });
			}
			if (
				!String(request.headers["content-type"] ?? "")
					.toLowerCase()
					.startsWith("application/octet-stream")
			) {
				reply.header("connection", "close");
				return reply
					.code(415)
					.send({ error: "Send the file as application/octet-stream." });
			}
		};

		scope.post(
			"/api/assistant/chats/:id/attachments",
			{
				bodyLimit: ATTACH.fileBytes,
				onRequest: [gated(true), chatOpen],
			},
			async (request, reply) => {
				const id = (request.params as { id?: string }).id ?? "";
				const name = nameOf(request.headers["x-file-name"]);
				if (name === undefined)
					return reply.code(400).send({ error: "The file needs a name." });
				if (!Buffer.isBuffer(request.body))
					return reply.code(400).send({ error: "No file was sent." });
				try {
					const added = await attachments.add(id, request.body, name);
					return reply.code(201).send({
						id: added.id,
						name: added.name,
						kind: added.kind,
						bytes: added.bytes,
					});
				} catch (error) {
					if (error instanceof AttachRefused)
						return reply
							.code(error.message === NO_CHAT ? 404 : 400)
							.send({ error: error.message });
					// The cause goes to the log by name only: a file's name or bytes are never logged.
					request.log.error(
						{ reason: error instanceof Error ? error.name : typeof error },
						"an assistant file could not be kept",
					);
					return reply.code(503).send({ error: FAILED });
				}
			},
		);
	});

	// A file is answered with the type of its kind, never with the type the upload claimed.
	app.get(
		"/api/assistant/attachments/:id",
		{ onRequest: [gated(false)], config: { ownCsp: true } },
		async (request, reply) => {
			const id = (request.params as { id?: string }).id ?? "";
			const found = ID.test(id) ? attachments.get(id) : undefined;
			const bytes = found ? await attachments.bytesOf(found) : undefined;
			if (!found || !bytes) return reply.code(404).send({ error: MISSING });
			return reply
				.header("content-type", MEDIA[found.kind])
				.header(
					"content-disposition",
					isPicture(found.kind) ? "inline" : attachmentHeader(found.name),
				)
				.header("content-security-policy", ATTACHMENT_POLICY)
				.header("x-content-type-options", "nosniff")
				.header("cache-control", ATTACHMENT_CACHE)
				.send(bytes);
		},
	);

	app.delete(
		"/api/assistant/attachments/:id",
		{ onRequest: [gated(true)] },
		async (request, reply) => {
			const id = (request.params as { id?: string }).id ?? "";
			const found = ID.test(id) ? attachments.get(id) : undefined;
			if (!found || !(await attachments.removePending(found.id, found.chatId)))
				return reply.code(404).send({ error: MISSING });
			return { ok: true };
		},
	);
}
