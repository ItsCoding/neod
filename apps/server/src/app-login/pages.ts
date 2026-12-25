// The pages of signing in to apps: plain HTML made by the server, in the words of the approved mock. Every value is
// escaped. A page carries the one stylesheet of `style.ts`, which its content policy allows by its hash, and neod's logo,
// drawn in the page; it loads nothing. The only script is the guests' own file (`/guest.js`).

import { logoSvg, type RouteOwner, sourceUrl } from "@neo/shared";
import type { Held } from "./settings.js";
import { PAGE_STYLE, STYLE_SOURCE, TONES } from "./style.js";

// Where a public name is behind Cloudflare Access (`access`), a sign-out here does not end what Cloudflare holds: no
// page promises that it does.
export const AT_PUBLIC =
	"At a public address Cloudflare decides who gets in. Signing out here does not end it there.";

/** As tall as on the panel's own sign-in page. */
const LOGO_HEIGHT = 30;

/** What stands above a title: the app's letter, or a picture of what happened. */
export type Mark = "app" | "ban" | "clock" | "check" | "wifi-off" | "lock";

export interface Action {
	label: string;
	href: string;
	/** Never the one to take. */
	quiet?: boolean;
	/** Without an outline: the way back, or out. */
	ghost?: boolean;
	/** Leaves the frame the page is in. */
	newTab?: boolean;
}

export interface Page {
	status: number;
	title: string;
	/** The app's host, shown under the title. */
	host?: string;
	lines: string[];
	mark?: Mark;
	/** The app whose letter the tile of `mark: "app"` shows. */
	app?: string;
	/** Links; the first is the one to take, unless it is `quiet` or the page offers the passkey. */
	actions?: Action[];
	/** Offers the passkey sign-in of guests, above the links and as the one to take. */
	passkey?: boolean;
	passkeyLabel?: string;
	/** A short note under the buttons. */
	small?: string;
	/** The page has buttons that `/guest.js` moves. */
	script?: boolean;
	/** HTML that `guest-pages.ts` made, its values escaped there. */
	extra?: string;
	/** `extra` has the headings: the title is only the tab's. */
	untitled?: boolean;
	/** Wider and left aligned: a guest's own page. */
	wide?: boolean;
	/** Shows pictures of apps, which the page carries itself. */
	pictures?: boolean;
	/** For a frame of another page: no link in the footer. */
	bare?: boolean;
}

/** Where a page is shown and by which version, for its footer. */
export interface PageAt {
	host?: string | null;
	version?: string;
}

export const escapeHtml = (text: string) =>
	text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");

/** The policy of a page on the sign-in host and on the panel: nothing runs, nothing loads, nobody frames it. */
export const PAGE_CSP = `default-src 'none'; style-src ${STYLE_SOURCE}; style-src-attr 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

export const PAGE_HEADERS = {
	"cache-control": "no-store",
	"content-security-policy": PAGE_CSP,
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
	"x-frame-options": "DENY",
} as const;

// the outlines of the pictures, 24 by 24
const ICONS = {
	ban: '<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>',
	clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
	check: '<path d="M20 6 9 17l-5-5"/>',
	"wifi-off":
		'<path d="M12 20h.01"/><path d="M8.5 16.4a5 5 0 0 1 7 0"/><path d="M5 12.9a10 10 0 0 1 5.2-2.7"/><path d="M19 12.9a10 10 0 0 0-2-1.5"/><path d="M2 8.8a15 15 0 0 1 4.2-2.6"/><path d="M22 8.8a15 15 0 0 0-11.3-3.8"/><path d="m2 2 20 20"/>',
	lock: '<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
	fingerprint:
		'<path d="M12 10a2 2 0 0 0-2 2c0 1-.1 2.5-.3 4"/><path d="M14 13.1c0 2.4 0 6.4-1 8.9"/><path d="M17.3 21c.1-.6.4-2.3.5-3"/><path d="M2 12a10 10 0 0 1 18-6"/><path d="M2 16h.01"/><path d="M21.8 16c.2-2 .1-5.4 0-6"/><path d="M5 19.5C5.5 18 6 15 6 12a6 6 0 0 1 .3-2"/><path d="M8.6 22c.2-.7.5-1.3.6-2"/><path d="M9 6.8a6 6 0 0 1 9 5.2v2"/>',
	link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.8 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
	alert:
		'<path d="m21.7 18-8-14a2 2 0 0 0-3.5 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
	copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
	key: '<path d="m15.5 7.5 2.3 2.3a1 1 0 0 0 1.4 0l2.1-2.1a1 1 0 0 0 0-1.4L19 4"/><path d="m21 2-9.6 9.6"/><circle cx="7.5" cy="15.5" r="5.5"/>',
	out: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
} as const;

export const icon = (name: keyof typeof ICONS) =>
	`<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

/** The round picture above a title, in the colour of what happened. */
export const markOf = (
	name: keyof typeof ICONS,
	tone: "warn" | "ok" | "accent" | "" = "",
) => `<div class="mark${tone ? ` ${tone}` : ""}">${icon(name)}</div>`;

const TONE_OF = {
	ban: "warn",
	clock: "warn",
	check: "ok",
	"wifi-off": "warn",
	lock: "",
} as const;

/**
 * An app's tile: its own picture where the page carries one (a `data:` address that neod made), else its first letter.
 */
export function tile(name: string, picture?: string): string {
	if (picture)
		return `<div class="tile pic" aria-hidden="true"><img src="${escapeHtml(picture)}" alt=""></div>`;
	const letter = [...name.trim()][0]?.toUpperCase() ?? "";
	return `<div class="tile" aria-hidden="true">${escapeHtml(letter)}</div>`;
}

const paragraph = (line: string, kind = "") =>
	`<p${kind ? ` class="${kind}"` : ""}>${escapeHtml(line)}</p>`;

function actionsOf(page: Page): string {
	const passkey = page.passkey
		? `<button type="button" id="signin" class="btn primary">${icon("fingerprint")}${escapeHtml(page.passkeyLabel ?? "Sign in with passkey")}</button>`
		: "";
	const links = (page.actions ?? []).map((a, at) => {
		const kind = a.ghost
			? "btn ghost"
			: at === 0 && !a.quiet && !page.passkey
				? "btn primary"
				: "btn";
		const out = a.newTab ? ` target="_blank" rel="noopener noreferrer"` : "";
		return `<a href="${escapeHtml(a.href)}"${out} class="${kind}">${escapeHtml(a.label)}</a>`;
	});
	const all = passkey + links.join("");
	return all ? `<div class="acts">${all}</div>` : "";
}

/** A guest whose access was switched off hears it where they tried to sign in: `/guest.js` puts this in place. */
const SWITCHED_OFF = [
	`<template id="off">`,
	markOf("ban", "warn"),
	"<h1>Your access is switched off</h1>",
	paragraph(
		"You can’t open apps here at the moment. Ask the person who invited you.",
	),
	"</template>",
].join("");

function footerOf(page: Page, { host, version }: PageAt): string {
	const at = host ? `<span>${escapeHtml(host)}</span>` : "";
	const source = page.bare
		? ""
		: `<a href="${escapeHtml(sourceUrl(version ?? ""))}" rel="noreferrer">Source</a>`;
	return `<footer><span>neod</span>${at}${source}</footer>`;
}

export function renderPage(page: Page, at: PageAt = {}): string {
	const mark =
		page.mark === undefined
			? ""
			: page.mark === "app"
				? tile(page.app ?? "")
				: markOf(page.mark, TONE_OF[page.mark]);
	const body = [
		mark,
		page.untitled ? "" : `<h1>${escapeHtml(page.title)}</h1>`,
		page.host === undefined ? "" : paragraph(page.host, "host"),
		page.lines.map((line) => paragraph(line)).join(""),
		actionsOf(page),
		page.small === undefined ? "" : paragraph(page.small, "small"),
		page.extra ?? "",
	].join("");
	return [
		`<!doctype html><html lang="en">`,
		`<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(page.title)}</title><style>${PAGE_STYLE}</style></head>`,
		`<body><main><div class="card${page.wide ? " wide" : ""}">`,
		// small above the heading: the page is about the app, and neod says who asks
		`<div class="logo">${logoSvg(LOGO_HEIGHT)}</div>`,
		page.passkey ? `<div id="ask">${body}</div>${SWITCHED_OFF}` : body,
		page.passkey || page.script
			? `<p id="note" role="alert"></p><script src="/guest.js"></script>`
			: "",
		"</div></main>",
		footerOf(page, at),
		"</body></html>",
	].join("");
}

/** One of neod's colours as a style attribute takes it: dark, and light where the browser prefers it. */
const tone = (property: string, name: keyof typeof TONES) =>
	`${property}:${TONES[name].dark};${property}:light-dark(${TONES[name].light},${TONES[name].dark})`;

/**
 * What the gateway itself answers for an address with a sign-in when neod or the app does not. It is part of the gateway's
 * configuration, so that it is there while neod is not: style attributes only (the policy of the gateway's pages), and no
 * brace anywhere, which Caddy would read as a placeholder. It asks again every five seconds.
 */
export function downPage(app: string): string {
	const title = `${escapeHtml(app)} can’t be reached`;
	return [
		`<!doctype html><html lang="en" style="color-scheme:dark;color-scheme:light dark">`,
		`<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta http-equiv="refresh" content="5"><title>${title}</title></head>`,
		`<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;font:14px/1.45 ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif;${tone("background", "bg")};${tone("color", "fg")}">`,
		`<main style="width:100%;max-width:360px;text-align:center">`,
		`<div style="margin:0 0 24px">${logoSvg(LOGO_HEIGHT)}</div>`,
		`<div style="display:grid;place-items:center;width:60px;height:60px;margin:0 auto;border:1px solid;border-radius:50%;${tone("border-color", "warn")};${tone("color", "warn")};${tone("background", "warn-soft")}">${icon("wifi-off")}</div>`,
		`<h1 style="margin:18px 0 0;font-size:22px;font-weight:600;line-height:1.25;overflow-wrap:anywhere">${title}</h1>`,
		`<p style="margin:8px 0 0;${tone("color", "fg-2")}">neod may be restarting, or the app is stopped. This page tries again by itself.</p>`,
		`<a href="" style="display:block;margin-top:26px;padding:12px 16px;border:1px solid;border-radius:8px;font-size:15px;font-weight:600;text-decoration:none;${tone("background", "btn-bg")};${tone("border-color", "btn-bg")};${tone("color", "btn-fg")}">Try again</a>`,
		`<p style="margin:26px 0 0;font-size:12px;${tone("color", "fg-3")}">neod</p>`,
		"</main></body></html>",
	].join("");
}

// ---- the pages -----------------------------------------------------------------------------------------------------

/** The owner's way is on every such page, as the quieter button. */
const asOwner = (href: string): Action => ({
	label: "Continue as owner with neod",
	href,
	quiet: true,
});

export const askPage = (
	app: string,
	host: string,
	owner: string,
	passkey = false,
): Page => ({
	status: 200,
	title: `Sign in to open ${app}`,
	mark: "app",
	app,
	host,
	lines: [],
	actions: [asOwner(owner)],
	...(passkey
		? {
				passkey,
				small:
					"No passkey yet? Ask the person who runs this server for an invitation link.",
			}
		: {}),
});

export const networkPage = (
	app: string,
	host: string,
	owner: string,
	passkey = false,
): Page => ({
	status: 200,
	title: `Sign in again to open ${app}`,
	mark: "app",
	app,
	host,
	lines: ["You are on a different network than when you signed in."],
	actions: [asOwner(owner)],
	...(passkey ? { passkey, passkeyLabel: "Use your passkey" } : {}),
});

/**
 * A refusal at a public address. Whoever Cloudflare let in may see it, so it says nothing about the server: no port, no
 * setting, and not why somebody is blocked.
 */
export const publicPage = (
	kind: "closed" | "unchecked" | "blocked" | "nobody" | "held" | "not-loaded",
	host: string,
): Page => ({
	// a change the gateway has not taken yet ends by itself
	status: kind === "not-loaded" ? 503 : 403,
	title:
		kind === "blocked" || kind === "nobody"
			? "You can’t open this app"
			: "This app was not opened",
	mark: kind === "not-loaded" ? "clock" : "ban",
	host,
	lines: {
		closed: ["neod does not serve this address right now."],
		unchecked: [
			"neod could not check the sign-in at Cloudflare. Reload the page in a minute.",
		],
		blocked: [
			"This app is not shared with you.",
			"If you need it, ask the person who invited you.",
		],
		nobody: [
			"This app needs to know who you are, and your sign-in names no e-mail address.",
		],
		held: ["Its owner can see why in neod."],
		"not-loaded": ["Try again in a moment."],
	}[kind],
});

/** `app` null: neod no longer knows which app the link was for. */
export const expiredPage = (app: string | null, link: string | null): Page => ({
	status: 400,
	title: "This sign-in link has expired",
	mark: "clock",
	lines: [
		`It works once, and only for a minute. Open ${app ?? "the app"} again to get a new one.`,
	],
	actions:
		link === null
			? []
			: [{ label: `Open ${app ?? "the app"} again`, href: link }],
});

/**
 * Signed in, and the app was not given to them. `apps`: the guest's own page. `out`: the address that ends this browser's
 * sign-in to the app, so that a shared browser is not stuck.
 */
export const noAccessPage = (
	app: string,
	who: { email: string | null; apps: string | null; out: string | null },
): Page => ({
	status: 403,
	title: `You can’t open ${app}`,
	mark: "ban",
	lines: [
		who.email
			? `You are signed in as ${who.email}. This app is not shared with you.`
			: "This app is not shared with you.",
		"If you need it, ask the person who invited you.",
	],
	actions: [
		...(who.apps ? [{ label: "Your apps", href: who.apps }] : []),
		...(who.out ? [{ label: "Sign out", href: who.out, ghost: true }] : []),
	],
});

/** For a signed-in guest on the sign-in host: not theirs; whoever is the owner can go on as that. */
export const notSharedPage = (
	app: string,
	owner: string,
	email: string | null = null,
): Page => ({
	...noAccessPage(app, { email, apps: "/", out: null }),
	actions: [{ label: "Your apps", href: "/" }, asOwner(owner)],
});

/** For a guest: the app is not opened, and why is the owner's business. */
export const notOpenedPage = (app: string, host: string): Page => ({
	status: 403,
	title: `${app} was not opened`,
	mark: "ban",
	host,
	lines: ["Ask the person who invited you."],
});

export const passkeyPage = (
	app: string,
	host: string,
	panel: string,
): Page => ({
	status: 403,
	title: `${app} asks for a passkey`,
	mark: "lock",
	host,
	lines: [
		`Sign out of neod and sign in with your passkey. Then open ${app} again.`,
	],
	actions: [
		{ label: "Open neod", href: panel },
		{ label: `Open ${app} again`, href: `https://${host}/` },
	],
});

/** What the thing behind an address is called on a page. */
const thingOf = (kind: RouteOwner["kind"]) =>
	kind === "machine" ? "virtual machine" : kind === "app" ? "device" : "app";

/** For the signed-in owner only: why an app that neod is to tell who signed in is not opened. */
export const heldPage = (
	app: string,
	host: string,
	held: Held,
	kind: RouteOwner["kind"],
): Page => {
	const thing = thingOf(kind);
	const stop = `or stop telling the ${thing} who signed in, under Sign-in in neod.`;
	return {
		status: 403,
		title: `${app} was not opened`,
		mark: "ban",
		host,
		lines:
			held.reason === "direct-port"
				? [
						`neod is set to tell this ${thing} who you are, but the ${thing} also has a direct port (${held.ports.join(", ")}). Anyone on your network can send it the same headers there, so neod holds them back.`,
						`Remove the direct port, ${stop}`,
					]
				: [
						`neod is set to tell this ${thing} who you are, but it cannot see which ports the ${thing} answers on, and nobody has confirmed that only neod reaches it.`,
						`Confirm that only neod reaches it, ${stop}`,
					],
	};
};

export const notLoadedPage = (app: string, host: string): Page => ({
	status: 503,
	title: `${app} cannot be opened yet`,
	mark: "clock",
	host,
	lines: [
		"Something about this address changed and the gateway has not loaded it yet. neod lets nobody in here before it has.",
		"Try again in a moment. If it stays, look at the gateway in neod (Settings > Names & DNS).",
	],
});

export const signOutPage = (app: string, host: string): Page => ({
	status: 200,
	title: `Sign out of ${app}?`,
	mark: "app",
	app,
	host,
	lines: ["You came here from somewhere else, so nothing was done yet."],
	actions: [
		{ label: "Sign out", href: `https://${host}/.well-known/neo-login/logout` },
	],
});

/** `apps`: the guest's own page; null for the owner. `access`: a public name of this server is behind Cloudflare Access. */
export const signedOutPage = (
	app: string,
	host: string,
	apps: string | null,
	access = false,
): Page => ({
	status: 200,
	title: `You are signed out of ${app}`,
	mark: "check",
	lines: ["Your other apps stay signed in.", ...(access ? [AT_PUBLIC] : [])],
	actions: [
		{ label: "Sign in again", href: `https://${host}/` },
		...(apps ? [{ label: "Your apps", href: apps, ghost: true }] : []),
	],
});

/** For a guest: their sign-in on the sign-in host goes on, and it opens this app again. */
export const guestSignedOutPage = (
	app: string,
	host: string,
	login: string,
	access = false,
): Page => {
	const page = signedOutPage(app, host, `https://${login}/`, access);
	return {
		...page,
		lines: [
			`You are still signed in at ${login}, so this browser can open ${app} again without your passkey.`,
			...page.lines,
		],
		actions: [
			...(page.actions ?? []),
			{
				label: "Sign out everywhere",
				href: `https://${login}/signout`,
				ghost: true,
			},
		],
	};
};

/** Inside a frame of another page nobody signs in: one link leads out of it. */
export const framePage = (app: string, href: string): Page => ({
	status: 403,
	title: "You are not signed in",
	mark: "lock",
	lines: ["Signing in does not work inside another page."],
	actions: [{ label: `Open ${app} in a new tab`, href, newTab: true }],
	bare: true,
});

export const oldBrowserPage = (app: string, host: string): Page => ({
	status: 403,
	title: `This browser cannot open ${app}`,
	mark: "ban",
	host,
	lines: [
		"neod checks where each request comes from, and this browser does not say (it sends no fetch metadata). Update it, or use another one.",
	],
});

/** Two automatic rounds did not open the app. */
export const loopPage = (app: string, host: string): Page => ({
	status: 401,
	title: `${app} did not open`,
	mark: "clock",
	host,
	lines: [
		"neod signed you in, but the app did not get it. Your browser may not keep cookies, or your address changes from one request to the next.",
		"Wait a minute, then open it again.",
	],
});

/** On the panel: the hop needs the owner's sign-in there. */
export const panelSignInPage = (
	panel: string,
	again: string,
	/** Where the passkey button is, once a guest has a passkey. */
	guest: string | null = null,
): Page => ({
	status: 200,
	title: "Sign in to neod first",
	mark: "lock",
	lines: [
		"neod needs you to be signed in on this network before it can sign you in to the app.",
		"Open neod, sign in, then come back to this page and continue.",
	],
	actions: [
		{ label: "Continue", href: again },
		{ label: "Open neod", href: panel },
		...(guest === null
			? []
			: [{ label: "Not the owner? Use a passkey", href: guest }]),
	],
});
