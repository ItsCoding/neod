import { STACK_ICON, StackIconRef, StackId } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import type { NetworkOfRequest } from "../access/network.js";
import type { Auth } from "../auth/sessions.js";
import type { StackIcons } from "./stack-icons.js";

export interface StackIconRouteDeps {
	auth: Auth;
	networkOf: NetworkOfRequest;
	/** Undefined while Docker is off. */
	icons: () => StackIcons | undefined;
	stackExists: (stackId: string) => boolean;
}

/**
 * `GET /api/docker/stack-icon/<stackId>/<own|store|web>`: a stack's picture, to a signed-in panel page. The same rules
 * as the desktop's icon route (`desktop/icon-route.ts`): the type is the server's, the answer can only be an image
 * (`nosniff`, and a policy that lets nothing run if one is opened as a document anyway), and an SVG of a web page is
 * served only to a request the browser marks as an image load.
 */
export function registerStackIconRoute(
	app: FastifyInstance,
	deps: StackIconRouteDeps,
): void {
	app.get<{ Params: { stackId: string; kind: string } }>(
		`${STACK_ICON.PATH}/:stackId/:kind`,
		// `ownCsp`: the app-wide hook keeps this route's policy instead of replacing it with the panel's.
		{ config: { ownCsp: true } },
		async (request, reply) => {
			const cookie = request.headers.cookie;
			const session = cookie
				? deps.auth.validate(cookie, deps.networkOf(request.raw))
				: null;
			if (!session || !deps.auth.isActive(session.id))
				return reply.code(401).send({ error: "Sign in first" });
			const site = request.headers["sec-fetch-site"];
			const dest = request.headers["sec-fetch-dest"];
			if (
				(site !== undefined && site !== "same-origin") ||
				(dest !== undefined && dest !== "image")
			)
				return reply.code(403).send({ error: "Forbidden" });
			const icons = deps.icons();
			const id = StackId.safeParse(request.params.stackId);
			const kind = StackIconRef.shape.kind.safeParse(request.params.kind);
			const icon =
				icons && id.success && kind.success && deps.stackExists(id.data)
					? await icons.load(id.data, kind.data)
					: null;
			if (!icon)
				return reply
					.code(404)
					.header("cache-control", "no-store")
					.send({ error: "No icon" });
			const etag = `"${icon.etag}"`;
			reply
				.header(
					"content-type",
					icon.mime === "image/svg+xml"
						? `${icon.mime}; charset=utf-8`
						: icon.mime,
				)
				.header("x-content-type-options", "nosniff")
				.header(
					"content-security-policy",
					"default-src 'none'; sandbox; frame-ancestors 'none'",
				)
				.header("cross-origin-resource-policy", "same-origin")
				.header("cache-control", "private, max-age=86400")
				.header("etag", etag);
			if (request.headers["if-none-match"] === etag)
				return reply.code(304).send();
			return reply.code(200).send(icon.bytes);
		},
	);
}
