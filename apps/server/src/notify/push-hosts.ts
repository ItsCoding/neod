import { isIP } from "node:net";

// Where a push endpoint may point (spec 8 item 20, SSRF). The browser hands neo an address; neo then POSTs to it, so an address the
// owner's browser (or a stolen session) typed must not become a way to reach anything but the browsers' own push services. Only
// https, only the default port, no login in the URL, no IP literal, and only these services:
//   Chrome, Edge, Opera, Brave (Google):  fcm.googleapis.com
//   Firefox (Mozilla):                    updates.push.services.mozilla.com and other *.push.services.mozilla.com
//   Safari (Apple):                       web.push.apple.com and other *.push.apple.com
//   Edge and others on Windows (WNS):     *.notify.windows.com
// The connection itself is checked again against private and loopback addresses when it is made (`webpush.ts`).

const EXACT: readonly string[] = [
	"fcm.googleapis.com",
	"updates.push.services.mozilla.com",
	"web.push.apple.com",
];
const SUFFIX: readonly string[] = [
	".push.services.mozilla.com",
	".push.apple.com",
	".notify.windows.com",
];

export interface PushAllow {
	/** Extra https origin that is allowed as well (the mock host's fake push service in the e2e specs only). */
	extraOrigin?: string | undefined;
}

export type EndpointVerdict =
	{ ok: true; url: URL; service: string } | { ok: false; reason: string };

/** Whether `endpoint` is an address neo may send a push to. Returns the parsed URL and the service's host name when it is. */
export function checkPushEndpoint(
	endpoint: string,
	allow: PushAllow = {},
): EndpointVerdict {
	let url: URL;
	try {
		url = new URL(endpoint);
	} catch {
		return { ok: false, reason: "not an address" };
	}
	if (allow.extraOrigin && url.origin === allow.extraOrigin)
		return { ok: true, url, service: url.hostname };
	if (url.protocol !== "https:")
		return { ok: false, reason: "only https addresses are allowed" };
	if (url.username !== "" || url.password !== "")
		return { ok: false, reason: "no login in an address" };
	if (url.port !== "")
		return { ok: false, reason: "only the standard port is allowed" };
	const host = url.hostname.toLowerCase();
	if (isIP(host) !== 0 || host.startsWith("[") || host.endsWith("."))
		return { ok: false, reason: "an IP address is not a push service" };
	const known =
		EXACT.includes(host) ||
		SUFFIX.some((s) => host.endsWith(s) && host.length > s.length);
	if (!known) return { ok: false, reason: "not a known push service" };
	return { ok: true, url, service: host };
}
