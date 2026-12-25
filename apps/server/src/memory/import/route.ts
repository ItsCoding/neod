import {
	MEMORY_IMPORT_OFFSET_HEADER,
	MEMORY_IMPORT_PATH,
	MEMORY_IMPORT_TOTAL_HEADER,
	NeoError,
} from "@neo/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { writeAudit } from "../../auth/audit.js";
import type { Db } from "../../db/open.js";
import { type FilesGateDeps, gate } from "../../files/gate.js";
import { type ChatImports, WrongOffset } from "./service.js";

const STATUS: Record<string, number> = {
	INVALID: 400,
	CONFLICT: 409,
	NOT_FOUND: 404,
	UNAVAILABLE: 503,
};

/** A whole number of a header, or undefined. */
const number = (value: unknown) =>
	typeof value === "string" && /^\d{1,16}$/.test(value)
		? Number(value)
		: undefined;

/**
 * `PUT /api/memory/import` and `PUT /api/memory/import/<id>`: the signed-in browser sends the ZIP of an export as the body,
 * whole or in parts (`MEMORY_IMPORT_PATH` says how). The owner only: a session with its CSRF token, never a token (a
 * computer's, an API token's). The app-wide hooks have checked the Origin and the network's access to Memory. The body is
 * streamed to neod's disk.
 */
export function registerMemoryImport(
	app: FastifyInstance,
	deps: FilesGateDeps & {
		db: Db;
		clock: () => number;
		imports: ChatImports;
	},
): void {
	/** `id`: the upload a further part is of; without it, the start of one. */
	async function take(
		request: FastifyRequest,
		reply: FastifyReply,
		id?: string,
	) {
		const refuse = (status: number, error: string, more: object = {}) => {
			request.raw.resume();
			return reply
				.header("connection", "close")
				.code(status)
				.send({ error, ...more });
		};
		const decision = gate(deps, request, { mutating: true });
		if (!decision.ok) return refuse(decision.status, decision.error);
		if (decision.session.tokenId !== undefined)
			return refuse(403, "Memory is managed in the panel.");
		const length = number(request.headers["content-length"]);
		if (length === undefined)
			return refuse(400, "A Content-Length is required");
		const body = request.body;
		if (!body || typeof body !== "object" || !("pipe" in body))
			return refuse(400, "Send the ZIP file as the body");
		const stream = body as unknown as AsyncIterable<Buffer>;
		try {
			if (id !== undefined) {
				const offset = number(request.headers[MEMORY_IMPORT_OFFSET_HEADER]);
				if (offset === undefined) return refuse(400, "A part needs its offset");
				return reply.send(
					await deps.imports.append(id, offset, stream, length),
				);
			}
			const said = request.headers[MEMORY_IMPORT_TOTAL_HEADER];
			const total = said === undefined ? length : number(said);
			if (total === undefined) return refuse(400, "The size is not a number");
			const received = await deps.imports.upload(stream, length, total);
			writeAudit(deps.db, deps.clock(), {
				actor: decision.session.ownerId,
				action: "memory.import.upload",
				ip: decision.ip,
			});
			return reply.send(received);
		} catch (error) {
			if (error instanceof WrongOffset)
				return refuse(409, error.message, { received: error.received });
			if (!(error instanceof NeoError)) throw error;
			return refuse(STATUS[error.code] ?? 500, error.message);
		}
	}

	// Encapsulated: the stream parsers exist for these routes only.
	void app.register(async (scope) => {
		// browsers on Windows name a ZIP the third way
		for (const type of [
			"application/zip",
			"application/octet-stream",
			"application/x-zip-compressed",
		])
			scope.addContentTypeParser(type, (_request, payload, done) =>
				done(null, payload),
			);
		scope.put(MEMORY_IMPORT_PATH, (request, reply) => take(request, reply));
		scope.put<{ Params: { id: string } }>(
			`${MEMORY_IMPORT_PATH}/:id`,
			(request, reply) => take(request, reply, request.params.id),
		);
	});
}
