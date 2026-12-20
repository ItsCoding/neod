// `GET /api/catalog/readme-image/<app key>/<id>`: an image of an app's README that neo fetched and kept (`service.ts`), to a
// signed-in panel page. Only kept files are served, by an id of hex digits; nothing is fetched here. The bytes are untrusted:
// the type is the one neo found in them (png, jpeg, gif or webp, never svg), nothing may run (a sandboxing policy) and
// nothing is sniffed.

import { CatalogKey } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import type { NetworkOfRequest } from "../../access/network.js";
import type { Auth } from "../../auth/sessions.js";
import { IMAGE_PATH, isImageId, type ReadmeService } from "./service.js";

export interface ReadmeImageDeps {
	auth: Auth;
	networkOf: NetworkOfRequest;
	readme: () => ReadmeService | undefined;
}

export function registerReadmeImageRoute(
	app: FastifyInstance,
	deps: ReadmeImageDeps,
): void {
	app.get<{ Params: { key: string; id: string } }>(
		`${IMAGE_PATH}/:key/:id`,
		// `ownCsp`: the app-wide hook keeps this route's policy instead of replacing it with the panel's.
		{ config: { ownCsp: true } },
		async (request, reply) => {
			const cookie = request.headers.cookie;
			const session = cookie
				? deps.auth.validate(cookie, deps.networkOf(request.raw))
				: null;
			if (!session || !deps.auth.isActive(session.id))
				return reply.code(401).send({ error: "Sign in first" });
			const key = CatalogKey.safeParse(request.params.key);
			const service = deps.readme();
			const image =
				service && key.success && isImageId(request.params.id)
					? await service.image(key.data, request.params.id)
					: null;
			if (!image)
				return reply
					.code(404)
					.header("cache-control", "no-store")
					.send({ error: "No image" });
			return reply
				.header("content-type", image.type)
				.header("x-content-type-options", "nosniff")
				.header("content-security-policy", "sandbox; default-src 'none'")
				.header("cross-origin-resource-policy", "same-origin")
				.header("cache-control", "private, max-age=86400")
				.send(image.bytes);
		},
	);
}
