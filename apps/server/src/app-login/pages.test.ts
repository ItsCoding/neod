import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LOGO_COLORS, LOGO_LETTERS, LOGO_SYMBOL, logoSvg } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { pageHtml, SIGN_IN_DOWN } from "../gateway/pages.js";
import { invitePage, ownPage, signInPage } from "./guest-pages.js";
import {
	askPage,
	downPage,
	guestSignedOutPage,
	noAccessPage,
	notLoadedPage,
	publicPage,
	renderPage,
	signedOutPage,
} from "./pages.js";

// The sign-in pages as text: what every one of them must hold to, whatever it says.

const HOST = "immich.lab.example.net";
const LOGIN = "login.lab.example.net";

const PAGES: Record<string, string> = {
	ask: renderPage(askPage("Immich", HOST, `https://${LOGIN}/continue`, true)),
	"sign in": renderPage(signInPage()),
	invitation: renderPage(invitePage()),
	"own page": renderPage(
		ownPage({
			name: "Robin",
			email: "robin@example.com",
			apps: [{ name: "Immich", host: HOST }],
			passkeys: [{ id: "p", name: "Phone" }],
		}),
	),
	"signed out": renderPage(signedOutPage("Immich", HOST)),
	"a guest signed out": renderPage(guestSignedOutPage("Immich", HOST, LOGIN)),
	"not shared": renderPage(noAccessPage("Immich")),
	"not loaded": renderPage(notLoadedPage("Immich", HOST)),
	"at a public address": renderPage(publicPage("blocked", "share.example.com")),
	"the sign-in is not reached": pageHtml(SIGN_IN_DOWN),
};

/** Every way a page could ask somebody for something: none but the guests' own script and links a visitor follows. */
const asks = (html: string) =>
	html
		.replaceAll('<script src="/guest.js"></script>', "")
		.match(/\b(src|srcset|xlink:href)=|url\(|@import|<link|<image|<use|<img/g);

describe("the logo on the pages of signing in", () => {
	test.each(Object.entries(PAGES))("%s", (_, html) => {
		expect(html).toContain(logoSvg(30));
		expect(html.indexOf("<svg")).toBeLessThan(html.indexOf("<h1"));
		expect(html.match(/<svg/g)).toHaveLength(1);
		expect(asks(html)).toBeNull();
		expect(html).not.toContain("<style");
	});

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
