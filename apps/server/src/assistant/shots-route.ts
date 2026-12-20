import type { FastifyInstance } from "fastify";
import type { FilesGateDeps } from "../files/gate.js";
import { notesGate } from "../notes/gate.js";
import type { Shots } from "./shots.js";

// `GET /api/assistant/shots/:id.png`: the screenshot a step took, exactly the PNG the model saw (spec 6: the click of a step is drawn
// on this picture, so the bytes are the stored ones, never re-encoded). Behind the session like every Assistant route. The answer is
// never cached (a deleted chat's shots must not outlive it in a browser) and runs nothing.

const FILE = /^([A-Za-z0-9_-]{1,64})\.png$/;

export interface ShotsRouteDeps extends FilesGateDeps {
	shots: Shots;
	enabled(): boolean;
}

export function registerShotsRoute(
	app: FastifyInstance,
	deps: ShotsRouteDeps,
): void {
	app.get(
		"/api/assistant/shots/:file",
		{ config: { ownCsp: true } },
		async (request, reply) => {
			if (!deps.enabled())
				return reply.code(404).send({ error: "The Assistant is not enabled" });
			const decision = notesGate(deps, request, { mutating: false });
			if (!decision.ok)
				return reply.code(decision.status).send({ error: decision.error });
			const match = FILE.exec((request.params as { file?: string }).file ?? "");
			const id = match?.[1];
			// The row says whose the shot is (a shot of a deleted chat has no row); the bytes are read only for a known id.
			const meta = id ? await deps.shots.meta(id) : undefined;
			const bytes = id && meta ? await deps.shots.read(id) : undefined;
			if (!bytes) return reply.code(404).send({ error: "No such screenshot" });
			return reply
				.header("content-type", "image/png")
				.header("cache-control", "no-store")
				.header("content-security-policy", "default-src 'none'; sandbox")
				.header("x-content-type-options", "nosniff")
				.send(bytes);
		},
	);
}
