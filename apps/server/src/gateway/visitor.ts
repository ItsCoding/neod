import { request as httpsRequest } from "node:https";
import type { VisitorCheck } from "@neo/shared";

// What a visitor who is not signed in gets for an address: a page view through the gateway, without a cookie. Asked from
// this server's own address, so rules that go by where a visitor is answer for that one place, and the messages say so.

export interface VisitorReply {
	status: number;
	location: string | null;
}

/** As a browser asks for a page; nothing is followed and the body is not read. */
export function visitorRequest(
	address: string,
	host: string,
): Promise<VisitorReply | null> {
	return new Promise((resolve) => {
		const req = httpsRequest(
			{
				host: address,
				port: 443,
				servername: host,
				path: "/",
				method: "GET",
				headers: {
					host,
					accept: "text/html",
					"sec-fetch-mode": "navigate",
					"sec-fetch-dest": "document",
					"sec-fetch-site": "none",
				},
				// the certificate is judged by the route's other check, not here
				rejectUnauthorized: false,
				timeout: 5_000,
			},
			(res) => {
				resolve({
					status: res.statusCode ?? 0,
					location: res.headers.location ?? null,
				});
				res.destroy();
			},
		);
		req.once("timeout", () => {
			req.destroy();
			resolve(null);
		});
		req.once("error", () => resolve(null));
		req.end();
	});
}

/** The address a redirect leads to, without the query: that one may hold what only its visitor should have. */
const bare = (location: string | null) =>
	location === null
		? null
		: (location.split(/[?#]/, 1)[0]?.slice(0, 300) ?? null);

export function visitorAnswer(
	at: number,
	reply: VisitorReply | null,
	signInHost: string,
): VisitorCheck {
	const status = reply?.status ?? null;
	const to = bare(reply?.location ?? null);
	const [outcome, message] =
		reply === null
			? ([
					"down",
					"The gateway did not answer this server for this name",
				] as const)
			: reply.status >= 500
				? (["down", `The name answers this server ${reply.status}`] as const)
				: to?.startsWith(`https://${signInHost}/`)
					? ([
							"sign-in",
							"Asked from this server, a visitor is sent to sign in first",
						] as const)
					: reply.status === 401 || reply.status === 403
						? ([
								"refused",
								`Asked from this server, a visitor is refused (${reply.status})`,
							] as const)
						: ([
								"app",
								"Asked from this server, a visitor reaches the app without a sign-in with neod",
							] as const);
	return { at, status, to, outcome, message, probes: [] };
}
