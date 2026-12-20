import { NEO_UPDATE } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import type { NetworkOfRequest } from "../access/network.js";
import type { Auth } from "../auth/sessions.js";
import type { Csrf } from "../csrf.js";
import { UpdateUploadError, type UpdateUploadStore } from "./upload.js";

const UPLOAD_ID = /^[a-f0-9]{32}$/;

/**
 * `PUT /upload/neo-update/<uploadId>`: one chunk of a release upload (the wire protocol of NEO_UPDATE, the same as the ISO
 * upload's). The Origin allow-list is the app-wide `onRequest` hook; this handler checks the session cookie (401), the CSRF
 * token (403) and the chunk (404 unknown upload, 409 wrong offset with `{ receivedBytes }`, 413 too big). The body is streamed
 * to disk. The upload id comes from `neoUpdate.upload.begin`, which needs a signed-in session.
 */
export function registerNeoUpdateUpload(
	app: FastifyInstance,
	deps: {
		store: () => UpdateUploadStore | undefined;
		auth: Auth;
		networkOf: NetworkOfRequest;
		csrf: Csrf;
	},
): void {
	// Encapsulated: the stream parser for application/octet-stream exists for this route only.
	void app.register(async (scope) => {
		scope.addContentTypeParser(
			"application/octet-stream",
			(_request, payload, done) => done(null, payload),
		);
		scope.put<{ Params: { uploadId: string } }>(
			`${NEO_UPDATE.PATH}:uploadId`,
			{ bodyLimit: NEO_UPDATE.CHUNK_BYTES + 1024 },
			async (request, reply) => {
				const cookie = request.headers.cookie;
				const session = cookie
					? deps.auth.validate(cookie, deps.networkOf(request.raw))
					: null;
				if (!session || !deps.auth.isActive(session.id)) {
					request.raw.resume();
					return reply.code(401).send({ error: "Sign in first" });
				}
				const csrf = request.headers["x-neo-csrf"];
				if (
					!deps.csrf.valid(
						session.id,
						typeof csrf === "string" ? csrf : undefined,
					)
				) {
					request.raw.resume();
					return reply.code(403).send({ error: "CSRF token missing or wrong" });
				}
				const store = deps.store();
				const { uploadId } = request.params;
				if (!store || !UPLOAD_ID.test(uploadId)) {
					request.raw.resume();
					return reply.code(404).send({ error: "No such upload" });
				}
				const offsetHeader = request.headers[NEO_UPDATE.OFFSET_HEADER];
				const offset =
					typeof offsetHeader === "string" && /^\d{1,16}$/.test(offsetHeader)
						? Number(offsetHeader)
						: Number.NaN;
				const lengthHeader = request.headers["content-length"];
				const length =
					typeof lengthHeader === "string" && /^\d{1,16}$/.test(lengthHeader)
						? Number(lengthHeader)
						: Number.NaN;
				if (Number.isNaN(offset) || Number.isNaN(length)) {
					request.raw.resume();
					return reply.code(400).send({
						error: "An offset header and a Content-Length are required",
					});
				}
				try {
					const received = await store.write(
						uploadId,
						offset,
						request.body as NodeJS.ReadableStream,
						length,
					);
					return reply
						.code(204)
						.header("x-neo-received", String(received))
						.send();
				} catch (error) {
					if (!(error instanceof UpdateUploadError)) throw error;
					request.raw.resume();
					reply.header("connection", "close");
					if (error.status === 409)
						return reply.code(409).send({ receivedBytes: error.receivedBytes });
					return reply
						.code(error.status)
						.send({ error: error.message, receivedBytes: error.receivedBytes });
				}
			},
		);
	});
}
