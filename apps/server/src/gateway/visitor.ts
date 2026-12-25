import { request as httpsRequest } from "node:https";
import type { VisitorCheck, VisitorProbe } from "@neo/shared";

// What a visitor who is not signed in gets for an address: page views through the gateway, without a cookie. Asked from
// this server's own addresses, so rules that go by where a visitor is answer for those places only, and the messages say so.

export interface VisitorReply {
	status: number;
	location: string | null;
}

/** As a browser asks for a page; nothing is followed and the body is not read. */
export function visitorRequest(
	address: string,
	host: string,
	path = "/",
): Promise<VisitorReply | null> {
	return new Promise((resolve) => {
		const req = httpsRequest(
			{
				host: address,
				port: 443,
				servername: host,
				path,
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

/** What one reply means, and how it is said. */
function judged(
	reply: VisitorReply | null,
	signInHost: string,
): [VisitorCheck["outcome"], string] {
	if (reply === null)
		return ["down", "The gateway did not answer this server for this name"];
	if (reply.status >= 500)
		return ["down", `The name answers this server ${reply.status}`];
	if (bare(reply.location)?.startsWith(`https://${signInHost}/`))
		return [
			"sign-in",
			"Asked from this server, a visitor is sent to sign in first",
		];
	if (reply.status === 401 || reply.status === 403)
		return [
			"refused",
			`Asked from this server, a visitor is refused (${reply.status})`,
		];
	return [
		"app",
		"Asked from this server, a visitor reaches the app without a sign-in with neod",
	];
}

export interface VisitorAsked {
	from: VisitorProbe["from"];
	path: string;
	reply: VisitorReply | null;
}

/** The answer as a whole is that of the first question asked; none asked: nothing answered. */
export function visitorAnswer(
	at: number,
	asked: readonly VisitorAsked[],
	signInHost: string,
): VisitorCheck {
	const first = asked[0]?.reply ?? null;
	const [outcome, message] = judged(first, signInHost);
	return {
		at,
		status: first?.status ?? null,
		to: bare(first?.location ?? null),
		outcome,
		message,
		probes: asked.map(({ from, path, reply }) => ({
			from,
			path,
			status: reply?.status ?? null,
			outcome: judged(reply, signInHost)[0],
		})),
	};
}
