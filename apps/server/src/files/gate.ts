import type { IncomingMessage } from "node:http";
import { TRANSPORT_REFUSED_MESSAGE } from "@neo/shared";
import type { FastifyRequest } from "fastify";
import type { NetworkOfRequest } from "../access/network.js";
import type { Auth, Session } from "../auth/sessions.js";
import type { Csrf } from "../csrf.js";
import { ingressOf, tunnelGateOf } from "../ingress/mark.js";
import type { PanelPolicy } from "../panel-policy.js";
import { transportAllowed } from "../terminal/transport.js";
import type { RefusalAudit } from "../terminal/ws.js";

export interface FilesGateDeps {
	networkOf: NetworkOfRequest;
	auth: Auth;
	csrf: Csrf;
	policy: PanelPolicy;
	refusal: RefusalAudit;
	/** The TCP peer of a request (tests replace it); never read from a header. */
	peerAddress?: (request: IncomingMessage) => string | undefined;
}

export type Gate =
	| { ok: true; session: Session; ip: string }
	| { ok: false; status: number; error: string };

function refererOrigin(referer: string | string[] | undefined): string | null {
	if (typeof referer !== "string") return null;
	try {
		return new URL(referer).origin;
	} catch {
		return null;
	}
}

/**
 * The gate of the plain HTTP routes of the file browser: the same rules as creating a terminal session (`terminalShellProcedure`).
 * A signed-in session; the transport rule (judged on the TCP peer); and
 * for a change the session's CSRF token (the app-wide hook has checked the Origin of every non-GET request already),
 * for a download an allow-listed Origin or, for a plain link click that sends none, Referer.
 */
export function gate(
	deps: FilesGateDeps,
	request: FastifyRequest,
	options: { mutating: boolean },
): Gate {
	const raw = request.raw;
	const peer = deps.peerAddress?.(raw) ?? raw.socket.remoteAddress;
	const ip = deps.policy.clientIp(request, peer);
	const cookie = request.headers.cookie;
	const session = cookie
		? deps.auth.validate(cookie, deps.networkOf(raw))
		: null;
	if (!session || !deps.auth.isActive(session.id)) {
		return { ok: false, status: 401, error: "Sign in first" };
	}
	if (
		!transportAllowed({
			peer,
			forwardedProto: request.headers["x-forwarded-proto"],
			listener: request.headers["x-neo-listener"],
			ingress: ingressOf(raw),
			gatePassed: tunnelGateOf(raw) !== null,
			mode: deps.policy.transportMode(),
		})
	) {
		deps.refusal("transport", ip, undefined, session.ownerId);
		return { ok: false, status: 403, error: TRANSPORT_REFUSED_MESSAGE };
	}
	if (options.mutating) {
		const token = request.headers["x-neo-csrf"];
		if (
			!deps.csrf.valid(
				session.id,
				typeof token === "string" ? token : undefined,
			)
		) {
			return { ok: false, status: 403, error: "CSRF token missing or wrong" };
		}
	} else {
		const origins = deps.policy.allowedOrigins();
		const origin = request.headers.origin;
		const fromPage =
			origin !== undefined
				? typeof origin === "string" && origins.includes(origin)
				: (() => {
						const ref = refererOrigin(request.headers.referer);
						return ref !== null && origins.includes(ref);
					})();
		if (!fromPage || request.headers["sec-fetch-site"] === "cross-site") {
			return { ok: false, status: 403, error: "Forbidden" };
		}
	}
	return { ok: true, session, ip };
}
