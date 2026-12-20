import type { IncomingHttpHeaders } from "node:http";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import {
	type GatewayRoute,
	isUnixUpstream,
	type ServiceProbeResult,
} from "@neo/shared";

// 5.7 / FA: does this app answer, and where? One GET of `/` straight to the upstream (never through the gateway), looking
// only at the status. Whether the panel may frame it is not the app's decision: the gateway removes the app's own
// `X-Frame-Options` and `frame-ancestors` on every internal route and adds neo's (`gateway/caddy-config.ts`, milestone FA),
// so a route that answers is `ok`. The probe never follows a redirect, never sends a cookie or any credential, reads no
// body and sends nothing the owner typed except the route's own upstream (which the gateway's upstream policy has already
// accepted; the caller checks it again right before the dial).

export interface ProbeDeps {
	clock: () => number;
	/** Replaces the dial (tests). Resolves with the response headers and status, or rejects. */
	get?: (
		target: ProbeTarget,
	) => Promise<{ status: number; headers: IncomingHttpHeaders }>;
	timeoutMs?: number;
}

/** Where the probe dials: an address and port, or (the VS Code route) a unix socket of this host. */
export type ProbeTarget =
	| {
			host: string;
			port: number;
			scheme: "http" | "https";
			tlsInsecure: boolean;
	  }
	| { socketPath: string };

function dialGet(
	target: ProbeTarget,
	timeoutMs: number,
): Promise<{ status: number; headers: IncomingHttpHeaders }> {
	return new Promise((resolve, reject) => {
		const make =
			"host" in target && target.scheme === "https"
				? httpsRequest
				: httpRequest;
		const req = make(
			{
				...("socketPath" in target
					? { socketPath: target.socketPath }
					: { host: target.host, port: target.port }),
				method: "GET",
				path: "/",
				// Only what a browser would send to the app's front door; no cookie, no credential, no neo header.
				headers: {
					host:
						"socketPath" in target
							? "localhost"
							: `${target.host}:${target.port}`,
					accept: "text/html",
				},
				timeout: timeoutMs,
				...("host" in target && target.scheme === "https"
					? { rejectUnauthorized: !target.tlsInsecure }
					: {}),
			},
			(res) => {
				// Headers only: the body is never read.
				res.destroy();
				resolve({ status: res.statusCode ?? 0, headers: res.headers });
			},
		);
		req.once("timeout", () => req.destroy(new Error("timeout")));
		req.once("error", reject);
		req.end();
	});
}

/** Probes one route. The caller refuses a route whose upstream the policy would refuse now, before calling this. */
export async function probeRoute(
	route: GatewayRoute,
	deps: ProbeDeps,
): Promise<ServiceProbeResult> {
	const checkedAt = deps.clock();
	const { upstream } = route;
	const target: ProbeTarget = isUnixUpstream(upstream)
		? { socketPath: upstream.path }
		: {
				host: upstream.host,
				port: upstream.port,
				scheme: upstream.scheme,
				tlsInsecure: upstream.tlsInsecure,
			};
	try {
		const answer = await (
			deps.get ?? ((t) => dialGet(t, deps.timeoutMs ?? 4000))
		)(target);
		// A redirect is not followed: the page that matters is somewhere else, and the gateway only guarantees the framing of
		// pages of neo's own names (a redirect to another site, such as a sign-in at an identity provider, may refuse it).
		if (answer.status >= 300 && answer.status < 400)
			return {
				frame: "unknown",
				checkedAt,
				detail:
					"The app redirects; where it leads decides whether it can be framed",
			};
		return {
			frame: "ok",
			checkedAt,
			detail: "neod's gateway lets the panel frame this app",
		};
	} catch {
		return {
			frame: "unknown",
			checkedAt,
			detail: "The app did not answer",
		};
	}
}
