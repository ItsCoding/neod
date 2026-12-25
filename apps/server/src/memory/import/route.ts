import { MEMORY_IMPORT_PATH, NeoError } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { writeAudit } from "../../auth/audit.js";
import type { Db } from "../../db/open.js";
import { type FilesGateDeps, gate } from "../../files/gate.js";
import type { ChatImports } from "./service.js";

const STATUS: Record<string, number> = {
	INVALID: 400,
	CONFLICT: 409,
	UNAVAILABLE: 503,
};

/**
 * `PUT /api/memory/import`: the signed-in browser sends the ZIP of an export as the body. The owner only: a session with its
 * CSRF token, never a token (a computer's, an API token's). The app-wide hooks have checked the Origin and the network's
 * access to Memory. The body is streamed to neod's disk.
 */
export function registerMemoryImport(
	app: FastifyInstance,
	deps: FilesGateDeps & {
		db: Db;
		clock: () => number;
		imports: ChatImports;
	},
): void {
	// Encapsulated: the stream parsers exist for this route only.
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
		scope.put(MEMORY_IMPORT_PATH, async (request, reply) => {
			const refuse = (status: number, error: string) => {
				request.raw.resume();
				return reply.header("connection", "close").code(status).send({ error });
			};
			const decision = gate(deps, request, { mutating: true });
			if (!decision.ok) return refuse(decision.status, decision.error);
			if (decision.session.tokenId !== undefined)
				return refuse(403, "Memory is managed in the panel.");
			const length = request.headers["content-length"];
			if (typeof length !== "string" || !/^\d{1,16}$/.test(length))
				return refuse(400, "A Content-Length is required");
			const body = request.body;
			if (!body || typeof body !== "object" || !("pipe" in body))
				return refuse(400, "Send the ZIP file as the body");
			try {
				const started = await deps.imports.upload(
					body as unknown as AsyncIterable<Buffer>,
					Number(length),
				);
				writeAudit(deps.db, deps.clock(), {
					actor: decision.session.ownerId,
					action: "memory.import.upload",
					ip: decision.ip,
				});
				return reply.send(started);
			} catch (error) {
				if (!(error instanceof NeoError)) throw error;
				return refuse(STATUS[error.code] ?? 500, error.message);
			}
		});
	});
}
