import { DESKTOP_ICON } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import type { NetworkOfRequest } from "../access/network.js";
import type { Auth } from "../auth/sessions.js";
import type { DesktopIcons } from "./icons.js";

export interface IconRouteDeps {
	auth: Auth;
	networkOf: NetworkOfRequest;
	/** The icons of the desktop's service apps; undefined while the feature is off. */
	icons: () => DesktopIcons | undefined;
}

const ROUTE_ID = /^[a-z0-9]{12}$/;

/**
 * `GET /api/desktop/icon/<routeId>`: the app's own icon, to a signed-in panel page. Everything about the answer is the
 * server's: the type is read from the bytes (`icon-image.ts`), no header of the app is passed on, the answer can only be
 * an image (`nosniff`, and a policy that lets nothing run if one is opened as a document anyway), and a route that is
 * not in the gateway has no icon (404, nothing is dialled).
 *
 * SVG policy: an SVG is served (apps use them) after `inspectIcon` refused every script, event handler, link out and
 * animation in it, AND with `default-src 'none'; sandbox`, AND only to a request the browser marks as an image load
 * (`Sec-Fetch-Dest: image`): an `<img>` never runs a script of its SVG, whatever the file says.
 */
export function registerIconRoute(
	app: FastifyInstance,
	deps: IconRouteDeps,
): void {
	app.get<{ Params: { routeId: string } }>(
		`${DESKTOP_ICON.PATH}/:routeId`,
		// `ownCsp`: the app-wide hook keeps this route's policy instead of replacing it with the panel's.
		{ config: { ownCsp: true } },
		async (request, reply) => {
			const cookie = request.headers.cookie;
			const session = cookie
				? deps.auth.validate(cookie, deps.networkOf(request.raw))
				: null;
			if (!session || !deps.auth.isActive(session.id))
				return reply.code(401).send({ error: "Sign in first" });
			// Only the panel's own pages, loading an image. A sibling app of the same site is refused (`same-site`), and so is a
			// document navigation (`none` / `document`): the icon is not a page. A request without the headers is not a browser
			// of this decade, and has the session cookie anyway.
			const site = request.headers["sec-fetch-site"];
			const dest = request.headers["sec-fetch-dest"];
			if (
				(site !== undefined && site !== "same-origin") ||
				(dest !== undefined && dest !== "image")
			)
				return reply.code(403).send({ error: "Forbidden" });
			const icons = deps.icons();
			const { routeId } = request.params;
			const icon =
				icons && ROUTE_ID.test(routeId) ? await icons.get(routeId) : null;
			if (!icon)
				return reply
					.code(404)
					.header("cache-control", "no-store")
					.send({ error: "No icon" });
			const etag = `"${icon.etag}"`;
			reply
				.header(
					"content-type",
					icon.kind === "svg" ? `${icon.mime}; charset=utf-8` : icon.mime,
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
