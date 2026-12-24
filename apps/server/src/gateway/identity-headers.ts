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

// Only names that say who somebody is go: an app behind the gateway may be a sign-in proxy itself, and its own page talks
// to its own server. A family is taken whole only where no product is known to use a name in it for that.

/** Families of such names that sign-in proxies write, and apps configured for one of them read. */
const IDENTITY_FAMILIES = [
	"X-Remote",
	"X-Auth-Request",
	"X-Authentik-Meta",
	"X-Webauth",
	"Tailscale-User",
];
/** authentik's identity names one by one: its own web page sends `X-authentik-CSRF`, which has to arrive. */
const AUTHENTIK_IDENTITY = [
	"X-Authentik-Username",
	"X-Authentik-Groups",
	"X-Authentik-Entitlements",
	"X-Authentik-Email",
	"X-Authentik-Name",
	"X-Authentik-Uid",
	"X-Authentik-Jwt",
];
const OTHER_IDENTITY = [
	"X-Authenticated-User",
	...AUTHENTIK_IDENTITY,
	// oauth2-proxy's `--pass-access-token`: the signed-in person's token
	"X-Forwarded-Access-Token",
	// what `tailscale serve` says the signed-in person may do
	"Tailscale-App-Capabilities",
];

/**
 * Names some apps take the address of a request from, in place of the request line: a visitor could name another path
 * there than the one neod judged. neod's own pages are asked about no such header, so only apps lose them.
 */
const ADDRESS_OVERRIDES = ["X-Original-URL", "X-Rewrite-URL"];

/** What Cloudflare Access tells an app. Real only on a public name that a Cloudflare Access policy protects. */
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

/**
 * A header name may hold more than letters, digits, `-` and `_`, and servers differ in how they read the rest: some read
 * every such character like `-` or `_`, which makes `Remote.User` the same variable as `Remote-User`. The lists here know
 * `-` and `_`, so a name with any other character is not handed on at all. These are all of them, as patterns for
 * "contains"; Caddy takes one `*` off each end, so `***` is "contains `*`".
 */
const OTHER_CHARACTERS = [..."!#$%&'*+.^`|~"].map((c) => `*${c}*`);

// Cloudflare Access also leaves its signed token in a cookie. PHP reads `.`, ` ` and `[` in a cookie's name as `_`.
const CF_COOKIE_STRIP = [
	{
		search_regexp: "(^|;)\\s*CF[_. \\[]Authorization\\s*=[^;]*",
		replace: "",
	},
	// the separator left in front when the first pair went
	{ search_regexp: "^\\s*;\\s*", replace: "" },
];

export interface StripOptions {
	/** The route goes to neod itself (the panel), whose page sends `X-Neo-*` headers (CSRF token, uploads). */
	toNeod?: boolean;
	/**
	 * A public name for which neod's own data says that a Cloudflare Access policy protects it: what Cloudflare sets there
	 * (`Cf-Access-*`, the `CF_Authorization` cookie) stays. Everywhere else only a visitor can have sent it.
	 */
	cloudflareAccess?: boolean;
}

/** The handler that removes a visitor's identity headers. Without options it is the strictest one, for an app on a home name. */
export function stripIdentity({
	toNeod,
	cloudflareAccess,
}: StripOptions = {}): CaddyHandler {
	return {
		handler: "headers",
		request: {
			delete: [
				...OTHER_CHARACTERS,
				...[...IDENTITY_HEADERS, ...OTHER_IDENTITY].flatMap(spellings),
				...IDENTITY_FAMILIES.flatMap(spellings).flatMap((n) => [
					`${n}-*`,
					`${n}_*`,
				]),
				...(toNeod ? [] : ADDRESS_OVERRIDES.flatMap(spellings)),
				...(toNeod ? NEOD_ODD : ["X-Neo-*", ...NEOD_ODD]),
				...(cloudflareAccess
					? [
							...CF_ACCESS_ODD,
							// a `_` further back, which the prefixes above do not reach
							...CF_ACCESS_IDENTITY.flatMap(spellings).filter(
								(n) => n.startsWith("Cf-Access-") && n.includes("_"),
							),
						]
					: ["Cf-Access-*", ...CF_ACCESS_ODD]),
			],
			...(cloudflareAccess ? {} : { replace: { Cookie: CF_COOKIE_STRIP } }),
		},
	};
}
