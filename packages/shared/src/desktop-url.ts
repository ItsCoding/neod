import { isSafeNextPath } from "./desktop.js";
import { GatewayLabel } from "./gateway.js";

// The one URL classifier of the Desktop view (spec 9.5, 9.6): the Browser app's address bar and the "Add app" dialog (M9)
// both decide with it what an address is allowed to become. Only an address the gateway serves (`https://<label>.<zone>`
// of a known route) is ever put into a frame; everything else is a real browser tab, a shortcut or a refusal. It is
// pure (no DNS, no network), so a host name that merely *looks* like a LAN device is only a candidate: the server checks
// and pins the address when a route is created (9.11). The panel's CSP `frame-src https://*.<zone>` stays the enforcement
// point; this module keeps the UI honest and must never be the only guard.

export type UrlRefusal =
	| "empty"
	| "too-long"
	| "characters"
	| "scheme"
	| "scheme-relative"
	| "userinfo"
	| "invalid"
	| "ipv6"
	| "special-address"
	| "rebind-name"
	| "port"
	| "http-in-zone"
	| "not-an-app"
	| "unknown-app"
	| "path";

export type UrlClass =
	/** A route of the gateway: framed in a window or a Browser tab. `path` keeps the path, query and fragment. */
	| {
			kind: "service";
			routeId: string;
			label: string;
			origin: string;
			path: string;
	  }
	/** neo itself (the panel's own name): never framed, never opened by the Browser. */
	| { kind: "panel" }
	/** A device on the home network (private IPv4 literal, or a name that looks like one): a tab, or routed through neo. */
	| {
			kind: "lan";
			url: string;
			host: string;
			ip: string | null;
			port: number | null;
			scheme: "http" | "https";
	  }
	/** Any other http(s) address: a real browser tab, never a frame. */
	| { kind: "external"; url: string }
	| { kind: "refused"; reason: UrlRefusal; message: string };

export type UrlContext = {
	/** `<sub>.<base>`; null while the gateway has no names (nothing is a neo address then). */
	zone: string | null;
	/** The https origins the panel is served from (its own name and a published one of the same site). */
	panelOrigins: readonly string[];
	/** The gateway's routes: only these can be framed. */
	routes: readonly { routeId: string; label: string }[];
};

const MAX_LENGTH = 2048;

const REFUSED_MESSAGES: Record<UrlRefusal, string> = {
	empty: "Type an address.",
	"too-long": "That address is too long.",
	characters:
		"That address has spaces, control or look-alike characters in it. Type it again.",
	scheme: "Only http and https addresses can be opened.",
	"scheme-relative": "Start the address with https://",
	userinfo:
		"Addresses with a user name or password in them are not opened: the part before the @ is not the site.",
	invalid: "That is not a valid address.",
	ipv6: "IPv6 addresses are not opened here.",
	"special-address":
		"That address points at this device or a special network (loopback, link-local, a cloud metadata address).",
	"rebind-name":
		"That name is built to point at an IP address of your choice. Use the real address or a normal host name.",
	port: "neod addresses have no port. Remove it.",
	"http-in-zone": "neod addresses use https://",
	"not-an-app": "That is not the address of an app on this neod.",
	"unknown-app": "No app has that name.",
	path: "The path of that address cannot be opened.",
};

const refuse = (reason: UrlRefusal): UrlClass => ({
	kind: "refused",
	reason,
	message: REFUSED_MESSAGES[reason],
});

/** Schemes whose rejection should never depend on how they are spelled; everything but http(s) is refused anyway. */
const SCHEME = /^([a-z][a-z0-9+.-]*):/i;
// C0/C1 controls, whitespace, DEL, backslash (a browser reads it as a slash), line/paragraph separators, zero-width and
// bidi controls and the BOM: a URL parser silently drops or reinterprets several of these ("java\nscript:").
function hasBadCharacter(input: string): boolean {
	for (const ch of input) {
		const c = ch.codePointAt(0) ?? 0;
		if (
			c <= 0x20 ||
			(c >= 0x7f && c <= 0x9f) ||
			c === 0x5c ||
			c === 0xad ||
			c === 0x61c ||
			c === 0x180e ||
			(c >= 0x200b && c <= 0x200f) ||
			(c >= 0x2028 && c <= 0x202e) ||
			(c >= 0x2060 && c <= 0x206f) ||
			c === 0xfeff
		)
			return true;
	}
	return false;
}

type Octets = [number, number, number, number];

function octetsOf(host: string): Octets | null {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (!m) return null;
	const octets = m.slice(1, 5).map(Number) as Octets;
	return octets.every((n) => n <= 255) ? octets : null;
}

const METADATA = new Set([
	"169.254.169.254",
	"169.254.170.2",
	"100.100.100.200",
	"192.0.0.192",
	"168.63.129.16",
]);

/** `private` (RFC 1918), `special` (everything that is not a normal public unicast address) or `public`. */
function ipv4Kind(octets: Octets): "private" | "special" | "public" {
	const [a, b, c] = octets;
	if (METADATA.has(octets.join("."))) return "special";
	if (a === 10) return "private";
	if (a === 172 && b >= 16 && b <= 31) return "private";
	if (a === 192 && b === 168) return "private";
	if (a === 0 || a === 127 || a >= 224) return "special";
	if (a === 100 && b >= 64 && b <= 127) return "special";
	if (a === 169 && b === 254) return "special";
	if (a === 192 && b === 0 && (c === 0 || c === 2)) return "special";
	if (a === 192 && b === 88 && c === 99) return "special";
	if (a === 198 && (b === 18 || b === 19)) return "special";
	if (a === 198 && b === 51 && c === 100) return "special";
	if (a === 203 && b === 0 && c === 113) return "special";
	return "public";
}

// Services that turn an IP address in the name into an A record: a name that "is" a loopback or LAN address and passes
// every name-based rule. Also the dotted and dashed forms in any name.
const REBIND_SUFFIXES = [
	"nip.io",
	"sslip.io",
	"xip.io",
	"traefik.me",
	"localtest.me",
	"lvh.me",
	"vcap.me",
	"lacolhost.com",
];
const EMBEDDED_QUAD =
	/(^|\.)\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(\.|$)|(^|[.-])\d{1,3}-\d{1,3}-\d{1,3}-\d{1,3}([.-]|$)/;

function looksLikeRebind(host: string): boolean {
	return (
		EMBEDDED_QUAD.test(host) ||
		REBIND_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`))
	);
}

const LAN_SUFFIXES = [
	"local",
	"lan",
	"home",
	"home.arpa",
	"internal",
	"intranet",
	"localdomain",
	"corp",
];

/** A host name that reads like a device on the home network: a single label (`nas`) or a LAN-only suffix. */
function looksLikeLanName(host: string): boolean {
	return (
		!host.includes(".") || LAN_SUFFIXES.some((s) => host.endsWith(`.${s}`))
	);
}

/** The panel's parent domain (`lab.example.test` for `neo.lab.example.test`), or null if it has no usable one. */
function parentOf(host: string): string | null {
	const at = host.indexOf(".");
	if (at < 1) return null;
	const parent = host.slice(at + 1);
	return parent.includes(".") ? parent : null;
}

/**
 * Whether a frame of `serviceOrigin` can work on a panel served from `panelOrigin`: https, the shape of a gateway name
 * (`<label>.<zone>`, no port, path, credentials), not the panel's own origin or host, and the same site as the panel
 * (the grant cookie is `SameSite=Strict`, so a frame of another site never holds it). The WebView calls this before
 * it creates a frame; it is the UI half of the rule that the frame is always another origin than the panel, which is
 * what makes `allow-scripts allow-same-origin` safe (spec 5.6).
 */
export function frameCheck(
	serviceOrigin: string,
	panelOrigin: string,
):
	| { ok: true }
	| {
			ok: false;
			reason: "shape" | "not-https" | "same-origin" | "cross-site";
	  } {
	let service: URL;
	let panel: URL;
	try {
		service = new URL(serviceOrigin);
		panel = new URL(panelOrigin);
	} catch {
		return { ok: false, reason: "shape" };
	}
	if (
		service.origin !== serviceOrigin ||
		service.username ||
		service.password ||
		service.port
	)
		return { ok: false, reason: "shape" };
	if (service.protocol !== "https:") return { ok: false, reason: "not-https" };
	if (service.origin === panel.origin || service.hostname === panel.hostname)
		return { ok: false, reason: "same-origin" };
	const parent = parentOf(panel.hostname);
	if (!parent || !service.hostname.endsWith(`.${parent}`))
		return { ok: false, reason: "cross-site" };
	const label = service.hostname.slice(
		0,
		service.hostname.length - parent.length - 1,
	);
	// One label directly under the panel's parent (the zone), or any depth under a wider parent of a published name:
	// every label must be a valid gateway label.
	if (!label.split(".").every((l) => GatewayLabel.safeParse(l).success))
		return { ok: false, reason: "shape" };
	return { ok: true };
}

/** What an address in the Browser's bar or the "Add app" dialog is allowed to become. */
export function classifyUrl(raw: string, ctx: UrlContext): UrlClass {
	const input = raw.trim();
	if (input === "") return refuse("empty");
	if (input.length > MAX_LENGTH) return refuse("too-long");
	if (hasBadCharacter(input)) return refuse("characters");
	if (input.startsWith("//")) return refuse("scheme-relative");

	let candidate = input;
	const scheme = SCHEME.exec(input);
	if (scheme) {
		const rest = input.slice(scheme[0].length);
		const name = (scheme[1] ?? "").toLowerCase();
		if (rest.startsWith("//")) {
			if (name !== "http" && name !== "https") return refuse("scheme");
		} else if (/^\d{1,5}(?:[/?#]|$)/.test(rest)) {
			// `nas.lan:5000/x` is a host and a port, not a scheme.
			candidate = `https://${input}`;
		} else {
			// javascript:, data:, file:, blob:, mailto:, `http:evil.com`, `https:/evil.com` ...
			return refuse("scheme");
		}
	} else {
		candidate = `https://${input}`;
	}

	// The authority is read before parsing: a URL parser forgives an empty or odd userinfo.
	const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(candidate)?.[1];
	if (authority?.includes("@")) return refuse("userinfo");

	let url: URL;
	try {
		url = new URL(candidate);
	} catch {
		return refuse("invalid");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:")
		return refuse("scheme");
	if (url.username || url.password) return refuse("userinfo");

	const trailingDot = url.hostname.endsWith(".");
	const host = trailingDot ? url.hostname.slice(0, -1) : url.hostname;
	if (host === "" || host.startsWith(".")) return refuse("invalid");
	if (host.startsWith("[")) return refuse("ipv6");

	// The panel and the zone first: they decide what may be framed.
	const panelHosts = ctx.panelOrigins.flatMap((origin) => {
		try {
			return [new URL(origin).hostname];
		} catch {
			return [];
		}
	});
	if (panelHosts.includes(host)) return { kind: "panel" };
	const { zone } = ctx;
	if (zone && (host === zone || host.endsWith(`.${zone}`))) {
		const label = host === zone ? "" : host.slice(0, -(zone.length + 1));
		if (label === "neo") return { kind: "panel" };
		if (trailingDot || label === "" || label.includes("."))
			return refuse("not-an-app");
		if (!GatewayLabel.safeParse(label).success) return refuse("not-an-app");
		if (url.protocol !== "https:") return refuse("http-in-zone");
		if (url.port) return refuse("port");
		const route = ctx.routes.find((r) => r.label === label);
		if (!route) return refuse("unknown-app");
		const path = `${url.pathname}${url.search}${url.hash}`;
		if (!isSafeNextPath(path)) return refuse("path");
		return {
			kind: "service",
			routeId: route.routeId,
			label,
			origin: `https://${host}`,
			path,
		};
	}

	const octets = octetsOf(host);
	if (octets) {
		const kind = ipv4Kind(octets);
		if (kind === "special") return refuse("special-address");
		if (kind === "private")
			return lan(url, host, host, url.protocol === "https:" ? "https" : "http");
		return { kind: "external", url: url.href };
	}
	// A purely numeric last label that the parser did not turn into an address cannot happen (it throws), but a name
	// like `1.2.3.4.example.com` can: those are rebinding names.
	if (host === "localhost" || host.endsWith(".localhost"))
		return refuse("special-address");
	if (looksLikeRebind(host)) return refuse("rebind-name");
	if (looksLikeLanName(host))
		return lan(url, host, null, url.protocol === "https:" ? "https" : "http");
	return { kind: "external", url: url.href };
}

function lan(
	url: URL,
	host: string,
	ip: string | null,
	scheme: "http" | "https",
): UrlClass {
	return {
		kind: "lan",
		url: url.href,
		host,
		ip,
		port: url.port ? Number(url.port) : null,
		scheme,
	};
}
