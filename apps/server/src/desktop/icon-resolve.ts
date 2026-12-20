import type { IncomingHttpHeaders } from "node:http";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { DESKTOP_ICON } from "@neo/shared";
import { asciiLower, type IconKind, inspectIcon } from "./icon-image.js";

// Milestone AI: finding an app's icon at its own upstream. The dial is the one the frame probe makes (the route's pinned
// address, never through the public internet), and nothing the app says can move it: a link or a redirect that leads
// anywhere but the same site is not followed, and only its path is ever used, against the pinned address.
//
// Order: the `neo.icon` path of a stack service, then the `<link rel="icon"|"apple-touch-icon"|"shortcut icon">` of the
// page at `/` (best size first), then `/favicon.ico`, then `/apple-touch-icon.png`.

export interface IconTarget {
	host: string;
	port: number;
	scheme: "http" | "https";
	tlsInsecure: boolean;
	/**
	 * https only: the name the certificate is checked against and the `Host` the device is asked for (the same as the gateway
	 * sends; not with `tlsInsecure`, where the gateway sends none), where the route's upstream is an address but the device
	 * answers to a name. Absent: the address.
	 */
	serverName?: string | undefined;
}

export interface UpstreamResponse {
	status: number;
	headers: IncomingHttpHeaders;
	body: Buffer;
	/** The body was longer than the limit; `body` holds the part that was read. */
	truncated: boolean;
}

export type UpstreamGet = (
	target: IconTarget,
	path: string,
	options: { maxBytes: number; accept: string; timeoutMs: number },
) => Promise<UpstreamResponse>;

/** Limits, exported for the tests and the as-built note. */
export const ICON_LIMITS = {
	/** One request (connect and body). */
	REQUEST_MS: 5000,
	/** The whole search for one app. */
	TOTAL_MS: 15000,
	/** How much of the page at `/` is read to find its `<link>` tags (they are in the head, which is near the start). */
	HTML_BYTES: 64 * 1024,
	/** The longest tag looked at, in characters (an inline `data:` icon of a few KB sits in one; the page is cut at 64 KB anyway). */
	MAX_TAG: 64 * 1024,
	/** The most `<link>` tags looked at in one page. */
	MAX_TAGS: 256,
	/** The most attributes read from one tag. */
	ATTRIBUTES: 32,
	/** The longest media type of a `data:` reference. */
	DATA_HEAD: 256,
	/** Same-site redirects followed for one request. */
	REDIRECTS: 3,
	/** Pictures tried from the page's links before the well-known paths. */
	CANDIDATES: 4,
} as const;

/** A host name (the gateway's rule for `server_name`); anything else is not sent, it would end up in a header. */
const SERVER_NAME = /^(?!\d+\.\d+\.\d+\.\d+$)[a-z0-9.-]{1,253}$/;

/** One GET to the pinned upstream: no cookie, no credential, no neo header; the body is read up to `maxBytes`. */
export const dialUpstream: UpstreamGet = (target, path, options) =>
	new Promise((resolve, reject) => {
		const make = target.scheme === "https" ? httpsRequest : httpRequest;
		// the certificate and the Host are those of the name the device answers to, as the gateway sends them
		const named =
			target.scheme === "https" &&
			!target.tlsInsecure &&
			target.serverName &&
			SERVER_NAME.test(target.serverName)
				? target.serverName
				: undefined;
		const req = make(
			{
				host: target.host,
				port: target.port,
				method: "GET",
				path,
				headers: {
					host: `${named ?? target.host}:${target.port}`,
					accept: options.accept,
					"accept-encoding": "identity",
				},
				timeout: options.timeoutMs,
				...(target.scheme === "https"
					? {
							rejectUnauthorized: !target.tlsInsecure,
							...(named ? { servername: named } : {}),
						}
					: {}),
			},
			(res) => {
				const chunks: Buffer[] = [];
				let size = 0;
				let truncated = false;
				const finish = () =>
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks),
						truncated,
					});
				res.on("data", (chunk: Buffer) => {
					if (truncated) return;
					const room = options.maxBytes - size;
					if (chunk.length > room) {
						chunks.push(chunk.subarray(0, room));
						size += room;
						truncated = true;
						res.destroy();
						finish();
						return;
					}
					chunks.push(chunk);
					size += chunk.length;
				});
				res.once("end", finish);
				res.once("error", () => {
					if (!truncated) reject(new Error("read failed"));
				});
			},
		);
		// The timeout above is an idle timeout; the total of the request is bounded here.
		const total = setTimeout(
			() => req.destroy(new Error("timeout")),
			options.timeoutMs,
		);
		req.once("timeout", () => req.destroy(new Error("timeout")));
		req.once("error", reject);
		req.once("close", () => clearTimeout(total));
		req.end();
	});

// ---- the page ----

export interface IconLink {
	href: string;
	rel: string[];
	/** Largest edge the link announces, or null (`any` for a vector, or no `sizes`). */
	size: number | null;
	any: boolean;
	type: string;
}

const ENTITIES: Record<string, string> = {
	amp: "&",
	quot: '"',
	apos: "'",
	lt: "<",
	gt: ">",
};

function decodeEntities(text: string): string {
	return text.replace(
		/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|quot|apos|lt|gt));/gi,
		(whole, dec?: string, hex?: string, name?: string) => {
			if (name) return ENTITIES[name.toLowerCase()] ?? whole;
			const code = dec ? Number(dec) : Number.parseInt(hex ?? "", 16);
			return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
		},
	);
}

const isBlank = (c: string): boolean =>
	c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";

/** The attributes of one tag's text (after the tag name): names lower-cased, the first of a name wins, values decoded. One pass. */
function attributesOf(tag: string): Map<string, string> {
	const out = new Map<string, string>();
	const n = tag.length;
	let i = 0;
	while (i < n && out.size < ICON_LIMITS.ATTRIBUTES) {
		while (i < n && (isBlank(tag.charAt(i)) || tag.charAt(i) === "/")) i++;
		const start = i;
		while (i < n) {
			const c = tag.charAt(i);
			if (
				isBlank(c) ||
				c === "=" ||
				c === "/" ||
				c === ">" ||
				c === '"' ||
				c === "'"
			)
				break;
			i++;
		}
		if (i === start) {
			i++; // a stray `=` or quote
			continue;
		}
		const name = asciiLower(tag.slice(start, i));
		while (i < n && isBlank(tag.charAt(i))) i++;
		let value = "";
		if (tag.charAt(i) === "=") {
			i++;
			while (i < n && isBlank(tag.charAt(i))) i++;
			const quote = tag.charAt(i);
			if (quote === '"' || quote === "'") {
				const close = tag.indexOf(quote, i + 1);
				value = tag.slice(i + 1, close === -1 ? n : close);
				i = close === -1 ? n : close + 1;
			} else {
				const from = i;
				while (i < n && !isBlank(tag.charAt(i)) && tag.charAt(i) !== ">") i++;
				value = tag.slice(from, i);
			}
		}
		if (!out.has(name)) out.set(name, decodeEntities(value));
	}
	return out;
}

/** The end of a tag that starts at `from` (after its name): the first `>` outside quotes within `MAX_TAG` characters, or -1. */
function tagEnd(html: string, from: number, limit: number): number {
	const stop = Math.min(limit, from + ICON_LIMITS.MAX_TAG);
	let quote = "";
	for (let i = from; i < stop; i++) {
		const c = html.charAt(i);
		if (quote) {
			if (c === quote) quote = "";
		} else if (c === '"' || c === "'") quote = c;
		else if (c === ">") return i;
	}
	return -1;
}

/**
 * Every `<link>` of the head that names an icon. A tolerant scan, not a parser, and LINEAR in the page: the page is cut at
 * `</head` or `<body`, comments are skipped with `indexOf` (an unclosed one ends the scan), a tag is read for at most
 * `MAX_TAG` characters and at most `MAX_TAGS` tags are looked at, and a tag that does not end ends the scan (it would
 * swallow the rest of the page in a browser too), so each character is looked at once and no page of hostile markup costs
 * more than a few milliseconds (a regular expression over this text was measured at 24 s for 256 KB of `<link `). Nothing it finds is trusted.
 */
export function iconLinksOf(html: string): IconLink[] {
	const lower = asciiLower(html);
	let limit = lower.length;
	for (const marker of ["</head", "<body"]) {
		const at = lower.indexOf(marker);
		if (at !== -1 && at < limit) limit = at;
	}
	const out: IconLink[] = [];
	let tags = 0;
	let at = 0;
	// The next `<link` and the next `<!--` at or after `at`; each is searched for again only once `at` has passed it, so the
	// whole scan moves forward over the page once (a `<` that starts neither costs nothing).
	let nextLink = lower.indexOf("<link", 0);
	let nextComment = lower.indexOf("<!--", 0);
	while (tags < ICON_LIMITS.MAX_TAGS) {
		if (nextLink !== -1 && nextLink < at) nextLink = lower.indexOf("<link", at);
		if (nextComment !== -1 && nextComment < at)
			nextComment = lower.indexOf("<!--", at);
		if (nextComment !== -1 && (nextLink === -1 || nextComment < nextLink)) {
			if (nextComment >= limit) break;
			const close = lower.indexOf("-->", nextComment + 4);
			if (close === -1) break;
			at = close + 3;
			continue;
		}
		if (nextLink === -1 || nextLink >= limit) break;
		const after = lower.charAt(nextLink + 5);
		if (!(isBlank(after) || after === "/")) {
			at = nextLink + 1;
			continue;
		}
		tags++;
		const end = tagEnd(html, nextLink + 5, limit);
		// a tag that does not end (within the head and the limit) swallows the rest of the page, as in a browser
		if (end === -1) break;
		const link = linkOf(attributesOf(html.slice(nextLink + 5, end)));
		if (link) out.push(link);
		at = end + 1;
	}
	return out;
}

function linkOf(attrs: Map<string, string>): IconLink | null {
	const rel = asciiLower(attrs.get("rel") ?? "")
		.split(/\s+/)
		.filter(Boolean);
	const isIcon =
		rel.includes("icon") ||
		rel.includes("apple-touch-icon") ||
		rel.includes("apple-touch-icon-precomposed");
	const href = (attrs.get("href") ?? "").trim();
	if (!isIcon || href === "") return null;
	let size: number | null = null;
	let any = false;
	for (const s of asciiLower(attrs.get("sizes") ?? "").split(/\s+/)) {
		if (s === "any") any = true;
		const m = /^(\d{1,5})x(\d{1,5})$/.exec(s);
		if (m) size = Math.max(size ?? 0, Number(m[1]), Number(m[2]));
	}
	return {
		href,
		rel,
		size,
		any,
		type: asciiLower(attrs.get("type") ?? ""),
	};
}

/** What a link is worth: a picture around 64 to 512 px is best, a vector counts as 512, a small one is a poor tile. */
function worth(link: IconLink): number {
	const apple = link.rel.some((r) => r.startsWith("apple-touch-icon"));
	const vector =
		link.type === "image/svg+xml" || /\.svg(?:[?#]|$)/i.test(link.href);
	const edge = link.any || vector ? 512 : (link.size ?? (apple ? 180 : 32));
	let score: number;
	if (edge >= 64 && edge <= 512) score = 1000 + edge;
	// larger than needed: worse than any sensible size, better than a small one
	else if (edge > 512) score = 1064;
	else score = edge * 10;
	// Pictures a browser draws without a fuss come before the rest; a vector is sharp at every size.
	if (vector) score += 10;
	else if (link.type === "image/png" || /\.png(?:[?#]|$)/i.test(link.href))
		score += 5;
	return score;
}

export function rankLinks(links: IconLink[]): IconLink[] {
	return links
		.map((link, i) => ({ link, i, score: worth(link) }))
		.sort((a, b) => b.score - a.score || a.i - b.i)
		.map((x) => x.link);
}

// ---- where a link may lead ----

export interface Site {
	target: IconTarget;
	/** The route's own public name (host only): a link that spells the app's own address resolves to the pinned upstream. */
	ownHost: string | undefined;
}

/** `http://10.0.0.5:3000` for the pinned address: what a relative reference resolves against. */
function originOf(target: IconTarget): string {
	const host = target.host.includes(":") ? `[${target.host}]` : target.host;
	return `${target.scheme}://${host}:${target.port}`;
}

/**
 * A reference found in the page or a `Location` header, as a path at the pinned upstream, or null. Only the path and query
 * of a reference to the same site are used; a reference to any other host (another site, `127.0.0.1`, `169.254.169.254`,
 * a scheme that is not http or https) is dropped, so it is never fetched.
 */
export function pathAtUpstream(
	reference: string,
	basePath: string,
	site: Site,
): string | null {
	const base = originOf(site.target);
	let url: URL;
	try {
		url = new URL(reference.trim(), new URL(basePath, base));
	} catch {
		return null;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	if (url.username !== "" || url.password !== "") return null;
	const sameSite =
		url.origin === new URL(base).origin ||
		(site.ownHost !== undefined && url.hostname === site.ownHost.toLowerCase());
	if (!sameSite) return null;
	return `${url.pathname}${url.search}`;
}

const LOCATION_STATUSES = new Set([301, 302, 303, 307, 308]);

/** GET with same-site redirects (at most `ICON_LIMITS.REDIRECTS`). A redirect anywhere else ends the request: null. */
async function getFollowing(
	get: UpstreamGet,
	site: Site,
	path: string,
	options: { maxBytes: number; accept: string },
	deadline: number,
): Promise<{ response: UpstreamResponse; path: string } | null> {
	let at = path;
	for (let hop = 0; hop <= ICON_LIMITS.REDIRECTS; hop++) {
		if (Date.now() >= deadline) return null;
		const response = await get(site.target, at, {
			...options,
			timeoutMs: ICON_LIMITS.REQUEST_MS,
		});
		if (!LOCATION_STATUSES.has(response.status)) return { response, path: at };
		const location = response.headers.location;
		const next =
			typeof location === "string" ? pathAtUpstream(location, at, site) : null;
		if (next === null) return null;
		at = next;
	}
	return null;
}

// ---- the search ----

export interface FoundIcon {
	bytes: Buffer;
	kind: IconKind;
	mime: string;
}

export interface ResolveResult {
	icon: FoundIcon | null;
	/** Something answered (any status) at the upstream; false: no connection at all. Decides how soon to look again. */
	reachable: boolean;
}

/** Decodes a `data:` reference to its bytes, or null (too long, not decodable). */
export function decodeDataUri(href: string): Buffer | null {
	const text = href.trim();
	if (asciiLower(text.slice(0, 5)) !== "data:") return null;
	const comma = text.indexOf(",", 5);
	if (comma === -1 || comma - 5 > ICON_LIMITS.DATA_HEAD) return null;
	const head = asciiLower(text.slice(5, comma)).trimEnd();
	const payload = text.slice(comma + 1);
	// base64 is 4/3 of the bytes; text escapes up to 3x.
	if (payload.length > DESKTOP_ICON.MAX_BYTES * 2) return null;
	try {
		if (head.endsWith("base64") && head.slice(0, -6).trimEnd().endsWith(";"))
			return Buffer.from(payload, "base64");
		return Buffer.from(decodeURIComponent(payload), "utf8");
	} catch {
		return null;
	}
}

function accepted(bytes: Buffer): FoundIcon | null {
	const seen = inspectIcon(bytes);
	return seen.ok ? { bytes, kind: seen.kind, mime: seen.mime } : null;
}

/** Finds the icon of one app. Never throws: an upstream that fails is "no icon". */
export async function findIcon(
	site: Site,
	get: UpstreamGet,
	explicitPath?: string,
): Promise<ResolveResult> {
	const deadline = Date.now() + ICON_LIMITS.TOTAL_MS;
	let reachable = false;

	const fetchPath = async (path: string): Promise<FoundIcon | null> => {
		try {
			const got = await getFollowing(
				get,
				site,
				path,
				{ maxBytes: DESKTOP_ICON.MAX_BYTES, accept: "image/*,*/*;q=0.1" },
				deadline,
			);
			if (!got) return null;
			reachable = true;
			const { response } = got;
			if (response.status !== 200 || response.truncated) return null;
			return accepted(response.body);
		} catch {
			return null;
		}
	};
	const tryReference = async (
		reference: string,
		pagePath: string,
	): Promise<FoundIcon | null> => {
		if (/^data:/i.test(reference.trim())) {
			const bytes = decodeDataUri(reference);
			return bytes ? accepted(bytes) : null;
		}
		const path = pathAtUpstream(reference, pagePath, site);
		return path === null ? null : fetchPath(path);
	};

	if (explicitPath) {
		const found = await tryReference(explicitPath, "/");
		if (found) return { icon: found, reachable: true };
	}

	// 1. the links of the page at `/`
	try {
		const page = await getFollowing(
			get,
			site,
			"/",
			{ maxBytes: ICON_LIMITS.HTML_BYTES, accept: "text/html" },
			deadline,
		);
		if (page) {
			reachable = true;
			const type = String(page.response.headers["content-type"] ?? "");
			if (page.response.status === 200 && /html/i.test(type)) {
				const links = rankLinks(
					iconLinksOf(page.response.body.toString("utf8")),
				);
				for (const link of links.slice(0, ICON_LIMITS.CANDIDATES)) {
					if (Date.now() >= deadline) break;
					const found = await tryReference(link.href, page.path);
					if (found) return { icon: found, reachable };
				}
			}
		}
	} catch {
		// a page that cannot be read is a page without links
	}

	// 2. and 3. the well-known paths
	for (const path of ["/favicon.ico", "/apple-touch-icon.png"]) {
		if (Date.now() >= deadline) break;
		const found = await fetchPath(path);
		if (found) return { icon: found, reachable };
	}
	return { icon: null, reachable };
}
