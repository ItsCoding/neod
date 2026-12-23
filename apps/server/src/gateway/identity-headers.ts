// An app behind the gateway can be told who signed in by request headers that only neod may set. So every route removes what a
// visitor sent under those names before anything is proxied (the app, neod's own listeners, the waker), with or without the
// `app-login` feature. It is a handler of its own, ahead of the rest of a route: inside one set of header operations Caddy
// applies `set` before `delete`, which would take away what Caddy had just written.

export type CaddyHandler = Record<string, unknown>;

/** The names an app may read as "who signed in". */
export const IDENTITY_HEADERS: readonly string[] = [
	"Remote-User",
	"Remote-Email",
	"Remote-Name",
	"Remote-Groups",
	"X-Forwarded-User",
	"X-Forwarded-Email",
	"X-Forwarded-Preferred-Username",
	"X-Forwarded-Groups",
	"X-Webauth-User",
	"X-Neo-Jwt-Assertion",
];

/** What Cloudflare Access tells an app. Real only when it comes through the tunnel. */
const CF_ACCESS_IDENTITY = [
	"Cf-Access-Authenticated-User-Email",
	"Cf-Access-Jwt-Assertion",
];

/**
 * Every way to write a name with `-` or `_` between its words. Caddy (v2.11.8, modules/caddyhttp/headers) deletes a name in
 * Go's canonical form, so the case never matters, but `_` and `-` make two different names, which CGI-like servers (PHP,
 * WSGI) read as one. Its only wildcards are a prefix, a suffix and a substring, so the names are written out.
 */
function spellings(name: string): string[] {
	const [first = "", ...words] = name.split("-");
	return words.reduce(
		(done, word) => done.flatMap((s) => [`${s}-${word}`, `${s}_${word}`]),
		[first],
	);
}

// Prefix patterns (matched without regard to case). The "odd" ones are the spellings with a `_`, which nothing of neod or
// Cloudflare ever writes.
const NEOD_ODD = ["X-Neo_*", "X_Neo-*", "X_Neo_*"];
const CF_ACCESS_ODD = ["Cf-Access_*", "Cf_Access-*", "Cf_Access_*"];

export interface StripOptions {
	/** The route goes to neod itself (the panel), whose page sends `X-Neo-*` headers (CSRF token, uploads). */
	toNeod?: boolean;
	/** A route of the tunnel server, where Cloudflare sets `Cf-Access-*`. */
	tunnel?: boolean;
}

/** The handler that removes a visitor's identity headers. Without options it is the strictest one, for an app on a home name. */
export function stripIdentity({
	toNeod,
	tunnel,
}: StripOptions = {}): CaddyHandler {
	return {
		handler: "headers",
		request: {
			delete: [
				...IDENTITY_HEADERS.flatMap(spellings),
				...(toNeod ? NEOD_ODD : ["X-Neo-*", ...NEOD_ODD]),
				...(tunnel
					? [
							...CF_ACCESS_ODD,
							// a `_` further back, which the prefixes above do not reach
							...CF_ACCESS_IDENTITY.flatMap(spellings).filter(
								(n) => n.startsWith("Cf-Access-") && n.includes("_"),
							),
						]
					: ["Cf-Access-*", ...CF_ACCESS_ODD]),
			],
		},
	};
}
