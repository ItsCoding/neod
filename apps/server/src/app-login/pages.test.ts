import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	LOGO_COLORS,
	LOGO_LETTERS,
	LOGO_SYMBOL,
	logoSvg,
	sourceUrl,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import { pageHtml, SIGN_IN_DOWN } from "../gateway/pages.js";
import { invitePage, ownPage, signInPage } from "./guest-pages.js";
import {
	askPage,
	downPage,
	expiredPage,
	framePage,
	guestSignedOutPage,
	heldPage,
	loopPage,
	networkPage,
	noAccessPage,
	notLoadedPage,
	oldBrowserPage,
	PAGE_CSP,
	type Page,
	panelSignInPage,
	passkeyPage,
	publicPage,
	renderPage,
	signedOutPage,
	signOutPage,
} from "./pages.js";
import { PAGE_STYLE, STYLE_SOURCE } from "./style.js";

// The sign-in pages as text: what every one of them must hold to, whatever it says.

const HOST = "immich.lab.example.net";
const LOGIN = "login.lab.example.net";
const AT = { host: LOGIN, version: "1.2.3" };

/** Every page neod itself renders, built with this app name. */
const made = (app: string): Record<string, Page> => ({
	ask: askPage(app, HOST, `https://${LOGIN}/continue`, true),
	"another network": networkPage(app, HOST, `https://${LOGIN}/continue`, true),
	"sign in": signInPage(),
	invitation: invitePage(LOGIN),
	"own page": ownPage({
		name: app,
		email: "robin@example.com",
		apps: [{ name: app, host: HOST, picture: "data:image/png;base64,AAAA" }],
		signedIn: [{ name: app, host: HOST, grant: "g" }],
		passkeys: [{ id: "p", name: app, used: "Last used today" }],
		access: false,
	}),
	expired: expiredPage(app, `https://${HOST}/`),
	"signed out": signedOutPage(app, HOST, null),
	"a guest signed out": guestSignedOutPage(app, HOST, LOGIN),
	"sign out?": signOutPage(app, HOST),
	"not shared": noAccessPage(app, {
		email: "robin@example.com",
		apps: `https://${LOGIN}/`,
		out: `https://${HOST}/.well-known/neo-login/logout`,
	}),
	"in a frame": framePage(app, `https://${HOST}/`),
	held: heldPage(app, HOST, { reason: "direct-port", ports: [8000] }, "stack"),
	passkey: passkeyPage(app, HOST, "https://neo.lab.example.net/"),
	"not loaded": notLoadedPage(app, HOST),
	loop: loopPage(app, HOST),
	"old browser": oldBrowserPage(app, HOST),
	"on the panel": panelSignInPage(
		"https://neo.lab.example.net/",
		"https://neo.lab.example.net/app-login/confirm?hop=x",
	),
	"at a public address": publicPage("blocked", "share.example.com"),
});

const PAGES: Record<string, string> = Object.fromEntries(
	Object.entries(made("Immich")).map(([name, page]) => [
		name,
		renderPage(page, AT),
	]),
);

/** The page without the one stylesheet and the guests' script. */
const bare = (html: string) =>
	html
		.replaceAll(`<style>${PAGE_STYLE}</style>`, "")
		.replaceAll('<script src="/guest.js"></script>', "");

/** Every way a page could ask somebody for something: none but the guests' own script and links a visitor follows. */
const asks = (html: string) =>
	bare(html)
		// a picture the page carries itself asks nobody
		.replace(/\bsrc="data:[^"]*"/g, "")
		.match(/\b(src|srcset|xlink:href)=|url\(|@import|<link|<image|<use/g);

/** Where the logo ends: the pictures of a page come after it. */
const count = (html: string, part: string) => html.split(part).length - 1;

describe("every page of signing in", () => {
	test.each(Object.entries(PAGES))("%s", (_, html) => {
		// neod's logo, once, above the first heading
		expect(count(html, logoSvg(30))).toBe(1);
		expect(html.indexOf(logoSvg(30))).toBeLessThan(html.indexOf("<h1"));
		// one stylesheet, the one the policy names by its hash
		expect(count(html, `<style>${PAGE_STYLE}</style>`)).toBe(1);
		expect(bare(html)).not.toContain("<style");
		expect(bare(html)).not.toContain("<script");
		expect(html).not.toMatch(/ on[a-z]+="/);
		expect(asks(html)).toBeNull();
		expect(html).toContain("<footer><span>neod</span>");
		expect(html).toContain(`<span>${LOGIN}</span>`);
	});

	test("escapes the app's name", () => {
		for (const [name, page] of Object.entries(made(`<i>"a" & 'b'</i>`))) {
			const html = renderPage(page, AT);
			expect(html, name).not.toContain("<i>");
		}
	});

	test("links to the source of the running version, except inside a frame", () => {
		const source = `<a href="${sourceUrl("1.2.3")}" rel="noreferrer">Source</a>`;
		expect(PAGES.ask).toContain(source);
		expect(PAGES["in a frame"]).not.toContain("Source</a>");
	});

	test("the policy allows that stylesheet and nothing more", () => {
		expect(PAGE_CSP).toBe(
			`default-src 'none'; style-src ${STYLE_SOURCE}; style-src-attr 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
		);
	});

	test("the gateway's own page keeps to style attributes", () => {
		const html = pageHtml(SIGN_IN_DOWN);
		expect(html).toContain(logoSvg(30));
		expect(html).not.toContain("<style");
	});
});

describe("the texts of the mock", () => {
	const has = (name: string, ...texts: string[]) => {
		for (const text of texts) expect(PAGES[name], text).toContain(text);
	};

	test("sign in to open an app", () => {
		has(
			"ask",
			"Sign in to open Immich",
			"Sign in with passkey",
			"Continue as owner with neod",
			"No passkey yet? Ask the person who runs this server for an invitation link.",
		);
		// the app's letter above the title
		expect(PAGES.ask).toContain('<div class="tile" aria-hidden="true">I</div>');
	});

	test("on another network", () => {
		has(
			"another network",
			"Sign in again to open Immich",
			"You are on a different network than when you signed in.",
			"Use your passkey",
		);
	});

	test("switched off is said on the page that signs in", () => {
		has(
			"ask",
			'<template id="off">',
			"Your access is switched off",
			"You can’t open apps here at the moment. Ask the person who invited you.",
		);
	});

	test("no access", () => {
		has(
			"not shared",
			"You can’t open Immich",
			"You are signed in as robin@example.com. This app is not shared with you.",
			"If you need it, ask the person who invited you.",
			"Your apps</a>",
			"Sign out</a>",
		);
		expect(
			renderPage(
				noAccessPage("Immich", { email: null, apps: null, out: null }),
			),
		).toContain("This app is not shared with you.");
	});

	test("an old link", () => {
		has(
			"expired",
			"This sign-in link has expired",
			"It works once, and only for a minute. Open Immich again to get a new one.",
			"Open Immich again</a>",
		);
	});

	test("signed out of an app", () => {
		has(
			"signed out",
			"You are signed out of Immich",
			"Your other apps stay signed in.",
			"Sign in again</a>",
		);
		expect(PAGES["signed out"]).not.toContain("Your apps</a>");
		has("a guest signed out", "Your apps</a>", "Sign out everywhere</a>");
		// beside a public name behind Cloudflare Access, "signed out" is said of this address only
		const note = "Signing out here does not end it there.";
		for (const [plain, behind] of [
			["signed out", signedOutPage("Immich", HOST, null, true)],
			["a guest signed out", guestSignedOutPage("Immich", HOST, LOGIN, true)],
		] as const) {
			expect(PAGES[plain], plain).not.toContain(note);
			expect(behind.lines, plain).toContain(
				`At a public address Cloudflare decides who gets in. ${note}`,
			);
		}
	});

	test("inside a frame", () => {
		has(
			"in a frame",
			"You are not signed in",
			"Signing in does not work inside another page.",
			`<a href="https://${HOST}/" target="_blank" rel="noopener noreferrer" class="btn primary">Open Immich in a new tab</a>`,
		);
		expect(count(PAGES["in a frame"] ?? "", "<a ")).toBe(1);
	});

	test("an app that is held says what it is and where to change it", () => {
		const held = (kind: "stack" | "machine" | "app") =>
			renderPage(
				heldPage("x", HOST, { reason: "direct-port", ports: [8000] }, kind),
			);
		expect(held("stack")).toContain("tell this app who you are");
		expect(held("machine")).toContain("tell this virtual machine who you are");
		expect(held("app")).toContain("tell this device who you are");
		for (const reason of [
			held("stack"),
			renderPage(heldPage("x", HOST, { reason: "unconfirmed" }, "machine")),
		]) {
			expect(reason).toContain("under Sign-in in neod.");
			expect(reason).not.toContain("network.gateway");
		}
	});
});

describe("the logo", () => {
	test("has a name for a screen reader and both schemes, and no braces", () => {
		const svg = logoSvg(30);
		expect(svg).toContain('role="img" aria-label="neod"');
		expect(svg).toContain("<title>neod</title>");
		for (const { ink, plug } of Object.values(LOGO_COLORS)) {
			expect(svg).toContain(ink);
			expect(svg).toContain(plug);
		}
		expect(svg).not.toMatch(/[{}]|https?:/);
	});

	test("is drawn as in docs/brand", () => {
		const brand = (name: string) =>
			readFileSync(
				join(import.meta.dirname, "../../../../docs/brand", name),
				"utf8",
			);
		for (const [name, { ink, plug }] of [
			["neod-on-light.svg", LOGO_COLORS.light],
			["neod-on-dark.svg", LOGO_COLORS.dark],
		] as const) {
			const drawn = brand(name);
			const shapes = [...drawn.matchAll(/ d="([^"]+)"/g)].map((m) => m[1]);
			expect(shapes, name).toEqual([LOGO_SYMBOL, ...LOGO_LETTERS]);
			expect(drawn, name).toContain(ink);
			expect(drawn, name).toContain(plug);
		}
	});
});

describe("the page of an app that cannot be reached", () => {
	const html = downPage("immich");

	test("says so, and tries again by itself", () => {
		expect(html).toContain("immich can’t be reached");
		expect(html).toContain(
			"neod may be restarting, or the app is stopped. This page tries again by itself.",
		);
		expect(html).toContain('<meta http-equiv="refresh" content="5">');
		expect(html).toContain('<a href=""');
		expect(html).toContain("Try again");
		expect(html).toContain(logoSvg(30));
	});

	// Caddy answers it, and reads a brace as a placeholder; the gateway's policy allows style attributes only
	test("has no brace, no script, no style element and loads nothing", () => {
		expect(html).not.toMatch(/[{}]/);
		expect(html).not.toMatch(/<script|<style|<link|src=|url\(/i);
	});

	test("escapes the app's name", () => {
		const odd = downPage(`<b>"x" & 'y'</b>`);
		expect(odd).not.toContain("<b>");
		expect(odd).toContain("&lt;b&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/b&gt;");
	});
});
