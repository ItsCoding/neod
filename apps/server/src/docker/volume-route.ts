import { NeoError, VOLUME_FILES, VolumeFileQuery } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import { type FilesGateDeps, gate } from "../files/gate.js";
import { contentDisposition } from "../files/routes.js";
import type { DockerServices } from "./services.js";

export interface VolumeRouteDeps extends FilesGateDeps {
	db: Db;
	clock: () => number;
	docker: () => DockerServices | undefined;
}

const STATUS: Partial<Record<NeoError["code"], number>> = {
	NOT_FOUND: 404,
	UNAVAILABLE: 503,
	INVALID: 400,
};

/**
 * `GET /api/docker/volume-file?ticket=` streams one file of a volume as an attachment. The ticket comes from
 * `docker.volumes.files.prepareDownload` (which applied the former login rule, and the 5 minute rule for a secret-looking name); it
 * belongs to the session, works once and lasts a minute. The gate runs first, like the file browser's downloads, and the
 * 5 minute rule is looked at again here.
 */
export function registerVolumeFileRoute(
	app: FastifyInstance,
	deps: VolumeRouteDeps,
): void {
	app.get(VOLUME_FILES.DOWNLOAD_PATH, async (request, reply) => {
		const decision = gate(deps, request, { mutating: false });
		if (!decision.ok)
			return reply.code(decision.status).send({ error: decision.error });
		const docker = deps.docker();
		if (!docker)
			return reply.code(404).send({ error: "Docker is not enabled" });
		const query = VolumeFileQuery.safeParse(request.query);
		if (!query.success) return reply.code(400).send({ error: "Bad ticket" });
		const held = docker.volumeTickets.take(
			decision.session.id,
			query.data.ticket,
		);
		if (!held) {
			return reply.code(404).send({
				error: "That download is not ready any more; start it again",
			});
		}
		const shown = `${held.volume}:${held.path}`;
		const audit = (action: string) =>
			writeAudit(deps.db, deps.clock(), {
				actor: decision.session.ownerId,
				action,
				target: shown,
				ip: decision.ip,
			});
		try {
			const download = await docker.volumeFiles.download(
				held.volume,
				held.path,
			);
			audit("volume.files.download");
			reply.raw.once("close", () => download.abort());
			return reply
				.header("content-type", "application/octet-stream")
				.header("content-length", String(download.size))
				.header("content-disposition", contentDisposition(download.name))
				.header("cache-control", "no-store")
				.send(download.body);
		} catch (error) {
			audit("volume.files.download.failed");
			if (error instanceof NeoError)
				return reply
					.code(STATUS[error.code] ?? 500)
					.send({ error: error.message });
			throw error;
		}
	});
}
