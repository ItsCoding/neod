// The pages of signing in to apps, until the screens of a later milestone: plain HTML made by the server, without any
// asset, in the words of the approved mock. Every value is escaped. Styled by style attributes only, so that the content
// policy allows no style element at all; the only script is the guests' own file (`/guest.js`).

import { logoSvg } from "@neo/shared";
import type { Held } from "./settings.js";
import { TONES } from "./style.js";

/** As tall as on the panel's own sign-in page. */
const LOGO_HEIGHT = 30;

export interface Page {
	status: number;
	title: string;
	/** The app's host, shown under the title. */
	host?: string;
	lines: string[];
	/** Links; the first is the one to take, unless it is `quiet` or the page offers the passkey. */
	actions?: Array<{ label: string; href: string; quiet?: boolean }>;
	/** Offers the passkey sign-in of guests, above the links and as the one to take. */
	passkey?: boolean;
	/** A short note under the buttons. */
	after?: string;
	/** The page has buttons that `/guest.js` moves. */
	script?: boolean;
	/** HTML that `guest-pages.ts` made, its values escaped there. */
	extra?: string;
}

export const escapeHtml = (text: string) =>
	text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");

/** The policy of a page on the sign-in host and on the panel: nothing runs, nothing loads, nobody frames it. */
export const PAGE_CSP =
	"default-src 'none'; style-src-attr 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export const PAGE_HEADERS = {
	"cache-control": "no-store",
	"content-security-policy": PAGE_CSP,
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
	"x-frame-options": "DENY",
} as const;

const dark = (prop: string, lightValue: string, darkValue: string) =>
	`${prop}:${darkValue};${prop}:light-dark(${lightValue},${darkValue})`;
const FG = dark("color", "#0a0a0a", "#ededed");
const MUTED = dark("color", "#575757", "#a1a1a1");
export const MUTED_STYLE = MUTED;
export const LINE_STYLE = dark("border-color", "#d4d4d8", "#353535");
export const SURFACE_STYLE = dark("background", "#fff", "#0a0a0a");
// the values of the panel's buttons: the one to take is filled, the others are outlined
const BLOCK = `display:block;box-sizing:border-box;width:100%;margin-top:10px;padding:11px 14px;border:1px solid;border-radius:8px;text-align:center;text-decoration:none;font:inherit;font-weight:600;cursor:pointer`;
export const BUTTON_STYLE = `${BLOCK};${LINE_STYLE};${SURFACE_STYLE};${FG}`;
export const PRIMARY_STYLE = `${BLOCK};${dark("border-color", "#0a0a0a", "#ededed")};${dark("background", "#0a0a0a", "#ededed")};${dark("color", "#fff", "#0a0a0a")}`;

export function renderPage(page: Page): string {
	const host =
		page.host === undefined
			? ""
			: `<p style="margin:0 0 14px;font-family:ui-monospace,monospace;font-size:13px;word-break:break-all;${MUTED}">${escapeHtml(page.host)}</p>`;
	const paragraph = (line: string, style = "margin:0 0 12px") =>
		`<p style="${style};text-wrap:balance;${MUTED}">${escapeHtml(line)}</p>`;
	const lines = page.lines.map((line) => paragraph(line)).join("");
	const actions = (page.actions ?? [])
		.map((a, at) => {
			const style =
				at === 0 && !a.quiet && !page.passkey ? PRIMARY_STYLE : BUTTON_STYLE;
			return `<a href="${escapeHtml(a.href)}" style="${style}">${escapeHtml(a.label)}</a>`;
		})
		.join("");
	return [
		`<!doctype html><html lang="en" style="color-scheme:dark;color-scheme:light dark">`,
		`<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(page.title)}</title></head>`,
		`<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;font:15px/1.5 ui-sans-serif,system-ui,sans-serif;${dark("background", "#fafafa", "#000")};${FG}">`,
		`<main style="width:100%;max-width:420px;text-align:center">`,
		// small above the heading: the page is about the app, and neod says who asks
		`<p style="margin:0 0 28px">${logoSvg(LOGO_HEIGHT)}</p>`,
		`<h1 style="margin:0 0 10px;font-size:24px;line-height:1.3;font-weight:600;text-wrap:balance">${escapeHtml(page.title)}</h1>`,
		host,
		lines,
		page.passkey
			? `<button type="button" id="signin" style="${PRIMARY_STYLE}">Sign in with passkey</button>`
			: "",
		actions,
		page.after === undefined
			? ""
			: paragraph(page.after, "margin:12px 0 0;font-size:13px"),
		page.extra ?? "",
		page.passkey || page.script
			? `<p id="note" role="alert" style="margin:12px 0 0;${MUTED}"></p><script src="/guest.js"></script>`
			: "",
		"</main></body></html>",
	].join("");
}

/** One of neod's colours as a style attribute takes it: dark, and light where the browser prefers it. */
const tone = (property: string, name: keyof typeof TONES) =>
	`${property}:${TONES[name].dark};${property}:light-dark(${TONES[name].light},${TONES[name].dark})`;

const WIFI_OFF =
	'<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h.01"/><path d="M8.5 16.4a5 5 0 0 1 7 0"/><path d="M5 12.9a10 10 0 0 1 5.2-2.7"/><path d="M19 12.9a10 10 0 0 0-2-1.5"/><path d="M2 8.8a15 15 0 0 1 4.2-2.6"/><path d="M22 8.8a15 15 0 0 0-11.3-3.8"/><path d="m2 2 20 20"/></svg>';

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
		`<div style="display:grid;place-items:center;width:60px;height:60px;margin:0 auto;border:1px solid;border-radius:50%;${tone("border-color", "warn")};${tone("color", "warn")};${tone("background", "warn-soft")}">${WIFI_OFF}</div>`,
		`<h1 style="margin:18px 0 0;font-size:22px;font-weight:600;line-height:1.25;overflow-wrap:anywhere">${title}</h1>`,
		`<p style="margin:8px 0 0;${tone("color", "fg-2")}">neod may be restarting, or the app is stopped. This page tries again by itself.</p>`,
		`<a href="" style="display:block;margin-top:26px;padding:12px 16px;border:1px solid;border-radius:8px;font-size:15px;font-weight:600;text-decoration:none;${tone("background", "btn-bg")};${tone("border-color", "btn-bg")};${tone("color", "btn-fg")}">Try again</a>`,
		`<p style="margin:26px 0 0;font-size:12px;${tone("color", "fg-3")}">neod</p>`,
		"</main></body></html>",
	].join("");
}

// ---- the pages -----------------------------------------------------------------------------------------------------

/** The owner's way is on every such page, as the quieter button. */
const asOwner = (href: string) => ({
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
	host,
	lines: [],
	actions: [asOwner(owner)],
	...(passkey
		? {
				passkey,
				after:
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
	host,
	lines: ["You are on a different network than when you signed in."],
	actions: [asOwner(owner)],
	...(passkey ? { passkey } : {}),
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
	lines: [
		`It works once, and only for a minute. Open ${app ?? "the app"} again to get a new one.`,
	],
	actions:
		link === null
			? []
			: [{ label: `Open ${app ?? "the app"} again`, href: link }],
});

/**
 * `signOut`: the address that ends this browser's sign-in to the app, so that a shared browser is not stuck. `apps`: the
 * guest's own page.
 */
export const noAccessPage = (
	app: string,
	signOut?: string,
	apps?: string,
): Page => ({
	status: 403,
	title: `You can’t open ${app}`,
	lines: [
		"This app is not shared with you.",
		"If you need it, ask the person who invited you.",
	],
	actions: [
		...(apps ? [{ label: "Your apps", href: apps }] : []),
		...(signOut ? [{ label: "Sign out", href: signOut, quiet: true }] : []),
	],
});

/** For a signed-in guest on the sign-in host: not theirs; whoever is the owner can go on as that. */
export const notSharedPage = (app: string, owner: string): Page => ({
	...noAccessPage(app),
	actions: [{ label: "Your apps", href: "/" }, asOwner(owner)],
});

/** For a guest: the app is not opened, and why is the owner's business. */
export const notOpenedPage = (app: string, host: string): Page => ({
	status: 403,
	title: `${app} was not opened`,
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
	host,
	lines: [
		`Sign out of neod and sign in with your passkey. Then open ${app} again.`,
	],
	actions: [
		{ label: "Open neod", href: panel },
		{ label: `Open ${app} again`, href: `https://${host}/` },
	],
});

/** For the signed-in owner only: why an app that neod is to tell who signed in is not opened. */
export const heldPage = (app: string, host: string, held: Held): Page => ({
	status: 403,
	title: `${app} was not opened`,
	host,
	lines:
		held.reason === "direct-port"
			? [
					`neod is set to tell this app who you are, but the app also has a direct port (${held.ports.join(", ")}). Anyone on your network can send it the same headers there, so neod holds them back.`,
					"Remove the direct port, or stop telling the app who signed in (network.gateway.route.set).",
				]
			: [
					"neod is set to tell this app who you are, but it cannot see which ports the app answers on, and nobody has confirmed that only neod reaches it.",
					"Confirm that only neod reaches it, or stop telling the app who signed in (network.gateway.route.set).",
				],
});

export const notLoadedPage = (app: string, host: string): Page => ({
	status: 503,
	title: `${app} cannot be opened yet`,
	host,
	lines: [
		"Something about this address changed and the gateway has not loaded it yet. neod lets nobody in here before it has.",
		"Try again in a moment. If it stays, look at the gateway in neod (Settings > Network).",
	],
});

export const signOutPage = (app: string, host: string): Page => ({
	status: 200,
	title: `Sign out of ${app}?`,
	host,
	lines: ["You came here from somewhere else, so nothing was done yet."],
	actions: [
		{ label: "Sign out", href: `https://${host}/.well-known/neo-login/logout` },
	],
});

export const signedOutPage = (app: string, host: string): Page => ({
	status: 200,
	title: `You are signed out of ${app}`,
	lines: ["Your other apps stay signed in."],
	actions: [{ label: "Sign in again", href: `https://${host}/` }],
});

/** For a guest: their sign-in on the sign-in host goes on, and it opens this app again. */
export const guestSignedOutPage = (
	app: string,
	host: string,
	login: string,
): Page => {
	const page = signedOutPage(app, host);
	return {
		...page,
		lines: [
			`You are still signed in at ${login}, so this browser can open ${app} again without your passkey.`,
			...page.lines,
		],
		actions: [
			...(page.actions ?? []),
			{ label: "Sign out everywhere", href: `https://${login}/signout` },
		],
	};
};

export const oldBrowserPage = (app: string, host: string): Page => ({
	status: 403,
	title: `This browser cannot open ${app}`,
	host,
	lines: [
		"neod checks where each request comes from, and this browser does not say (it sends no fetch metadata). Update it, or use another one.",
	],
});

/** Two automatic rounds did not open the app. */
export const loopPage = (app: string, host: string): Page => ({
	status: 401,
	title: `${app} did not open`,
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
