import type { IncomingMessage } from "node:http";
import type { Network } from "@neo/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ingressOf } from "../ingress/mark.js";
import { isLoopback, unmapAddress } from "../terminal/transport.js";
import {
	expiredPage,
	PAGE_HEADERS,
	type Page,
	panelSignInPage,
	renderPage,
} from "./pages.js";
import { TOKEN } from "./pending.js";
import { header, isPageView, one } from "./request.js";
import type { AppLoginState } from "./state.js";

/** Whether the request came over the gateway's https. */
const overHttps = (request: FastifyRequest): boolean =>
	header(request.headers, "x-forwarded-proto") === "https" &&
	isLoopback(unmapAddress(request.socket.remoteAddress ?? ""));

/**
 * The panel's side of the hop, the only place where the owner's sign-in is looked at: a live session of the panel on this
 * network answers with a code for the hop the sign-in host started. Where it goes is built from neod's own names, never
 * from the request, and the code is of use only in the browser that holds the hop's cookie.
 */
export function registerPanelHop(
	app: FastifyInstance,
	state: AppLoginState,
	networkOf: (request: IncomingMessage) => Network,
): void {
	app.get("/app-login/confirm", async (request, reply) => {
		reply.headers(PAGE_HEADERS);
		const panel = state.panelHost();
		const login = state.loginHost();
		if (
			!panel ||
			!login ||
			request.headers.host !== panel ||
			ingressOf(request.raw) !== "main" ||
			!overHttps(request)
		)
			return reply.code(404).send("Not found");
		if (!isPageView(request.method, request.headers))
			return reply.code(403).send("Forbidden");
		const send = (page: Page) =>
			reply
				.code(page.status)
				.type("text/html; charset=utf-8")
				.send(renderPage(page, { host: panel, version: state.version }));
		const hop = one(request.query, "hop");
		if (!TOKEN.test(hop) || !state.hops.get(hop))
			return send(expiredPage(null, null));
		const network = networkOf(request.raw);
		const cookie = request.headers.cookie;
		const session = cookie ? state.session(cookie, network) : null;
		if (!session || session.tokenId !== undefined)
			return send(
				panelSignInPage(
					`https://${panel}/`,
					`https://${panel}/app-login/confirm?hop=${hop}`,
					state.anyGuestPasskey()
						? `https://${login}/start?app=${state.hops.get(hop)?.state ?? ""}&choose=1`
						: null,
				),
			);
		const code = state.hopCodes.issue({ hop, sessionId: session.id, network });
		return reply
			.code(303)
			.header("location", `https://${login}/back?hop=${hop}&code=${code}`)
			.send();
	});

	// Free for a provider of a later time: a real 404, never the web app's page.
	app.all("/oidc/*", async (_request, reply) =>
		reply.code(404).send({ error: "Not found" }),
	);
}
