// `GET /api/catalog/icon/<key>`: the icon of a catalog app, to a signed-in panel page. It is read from the cache of the
// checkouts on this box (never fetched on demand), by the hash of its bytes (64 hex characters; a manifest that names
// anything else, such as an SVG path of a v1 manifest, has none, and the page shows the app's first letter).
// The file is untrusted. Only raster images (PNG, JPEG, GIF, WebP) are ever cached or served: the type comes from the bytes
// (`sniffImage`), not from a name, SVG is not served at all, and the answer carries `nosniff` and a sandboxing policy so that
// nothing in it can run.

import { CatalogKey } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import type { NetworkOfRequest } from "../access/network.js";
import type { Auth } from "../auth/sessions.js";
import { sniffImage } from "./readme/fetch.js";
import type { CatalogService } from "./service.js";

export const CATALOG_ICON_PATH = "/api/catalog/icon";

export interface CatalogIconDeps {
	auth: Auth;
	networkOf: NetworkOfRequest;
	catalog: () => CatalogService | undefined;
}

export function registerCatalogIconRoute(
	app: FastifyInstance,
	deps: CatalogIconDeps,
): void {
	app.get<{ Params: { key: string } }>(
		`${CATALOG_ICON_PATH}/:key`,
		// `ownCsp`: the app-wide hook keeps this route's policy instead of replacing it with the panel's.
		{ config: { ownCsp: true } },
		async (request, reply) => {
			const cookie = request.headers.cookie;
			const session = cookie
				? deps.auth.validate(cookie, deps.networkOf(request.raw))
				: null;
			if (!session || !deps.auth.isActive(session.id))
				return reply.code(401).send({ error: "Sign in first" });
			const catalog = deps.catalog();
			const key = CatalogKey.safeParse(request.params.key);
			let path: string | null = null;
			if (catalog && key.success)
				try {
					path = catalog.get(key.data).icon;
				} catch {
					path = null;
				}
			const bytes = path && catalog ? await catalog.icon(path) : null;
			const type = bytes && sniffImage(bytes)?.type;
			if (!path || !bytes || !type)
				return reply
					.code(404)
					.header("cache-control", "no-store")
					.send({ error: "No icon" });
			return reply
				.header("content-type", type)
				.header("x-content-type-options", "nosniff")
				.header("content-security-policy", "sandbox; default-src 'none'")
				.header("cross-origin-resource-policy", "same-origin")
				.header("cache-control", "private, max-age=86400")
				.send(bytes);
		},
	);
}
