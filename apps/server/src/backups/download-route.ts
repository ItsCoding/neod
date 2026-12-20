import { DownloadToken, NeoError } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import { type FilesGateDeps, gate } from "../files/gate.js";
import { contentDisposition } from "../files/routes.js";
import type { BrowseApi } from "./items/service.js";

// `GET /api/backups/download/<token>`: one file of a backup as itself, or a folder or a selection as a zip, as an attachment. The token
// comes from `backups.items.downloadLink`; it lasts a minute, works once and belongs to the session that asked (`DownloadTokens`). The
// gate runs first, like the file browser's downloads: a signed-in session (the cookie, not a token), the transport rule and an
// allow-listed Origin or Referer. The data is streamed from restic as it is read and nothing is kept on this host; closing the request
// stops restic and removes its container.

export interface DownloadRouteDeps extends FilesGateDeps {
	db: Db;
	clock: () => number;
	browse: () => Pick<BrowseApi, "openDownload"> | undefined;
}

const STATUS: Partial<Record<NeoError["code"], number>> = {
	NOT_FOUND: 404,
	UNAVAILABLE: 503,
	INVALID: 400,
	CONFLICT: 409,
};

export const DOWNLOAD_ROUTE = "/api/backups/download/:token";

export function registerBackupDownloadRoute(
	app: FastifyInstance,
	deps: DownloadRouteDeps,
): void {
	// Fastify gives every GET a HEAD twin that runs the same handler. That would spend the one-time token and start restic for a
	// request whose body is thrown away (a download manager or a link preview sends one first): HEAD is answered without either.
	app.head(DOWNLOAD_ROUTE, async (_request, reply) =>
		reply.code(405).header("allow", "GET").send(),
	);
	app.get<{ Params: { token: string } }>(
		DOWNLOAD_ROUTE,
		{ exposeHeadRoute: false },
		async (request, reply) => {
			const decision = gate(deps, request, { mutating: false });
			if (!decision.ok)
				return reply.code(decision.status).send({ error: decision.error });
			const browse = deps.browse();
			if (!browse)
				return reply.code(404).send({ error: "Backups are not enabled" });
			const token = DownloadToken.safeParse(request.params.token);
			if (!token.success)
				return reply.code(404).send({
					error: "That download is not ready any more; start it again",
				});
			const audit = (action: string, target: string) =>
				writeAudit(deps.db, deps.clock(), {
					actor: decision.session.ownerId,
					action,
					target,
					ip: decision.ip,
				});
			const aborted = new AbortController();
			reply.raw.once("close", () => aborted.abort());
			try {
				const opened = await browse.openDownload(
					decision.session.id,
					token.data,
					aborted.signal,
				);
				audit("backup.item.download", opened.itemId);
				reply.raw.once("close", () => opened.abort());
				if (aborted.signal.aborted) opened.abort();
				reply
					.header("content-type", opened.contentType)
					.header("content-disposition", contentDisposition(opened.name))
					.header("cache-control", "no-store")
					.header("x-content-type-options", "nosniff");
				if (opened.size !== null)
					reply.header("content-length", String(opened.size));
				return reply.send(opened.body);
			} catch (error) {
				if (error instanceof NeoError) {
					audit("backup.item.download.failed", "-");
					return reply
						.code(STATUS[error.code] ?? 500)
						.send({ error: error.message });
				}
				throw error;
			}
		},
	);
}
