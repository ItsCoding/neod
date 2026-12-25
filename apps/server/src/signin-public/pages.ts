import { logoSvg } from "@neo/shared";

// The pages of the public sign-in. Nothing a visitor sent is ever written into one: the only text that is not fixed is the
// name the owner gave an app. No inline script and no form: what a button does is in /signin.js, which the policy below
// allows. Styled by style attributes only, so that the policy allows no style element and no style file, and in the look of
// neod's sign-in pages at home.

export const PAGE_CSP =
	"default-src 'none'; script-src 'self'; style-src-attr 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

/** A declaration for both colour schemes, with the dark one for a browser that has no `light-dark()`. */
const both = (prop: string, light: string, dark: string) =>
	`${prop}:${dark};${prop}:light-dark(${light},${dark})`;
const TEXT = both("color", "#0a0a0a", "#ededed");
const MUTED = both("color", "#575757", "#a1a1a1");
const LINE = both("border-color", "#e6e6e8", "#242424");
const BUTTON = `display:block;width:100%;margin-top:10px;padding:11px 14px;border:1px solid;border-radius:8px;background:transparent;font:inherit;font-weight:600;cursor:pointer;${LINE};${TEXT}`;

const ENTITIES: Record<string, string> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&#39;",
};

const escaped = (text: string) =>
	text.replace(/[&<>"']/g, (character) => ENTITIES[character] as string);

// The logo names neod, so the page whose heading is that name goes without it.
const LOGO = `<p style="margin:0 0 22px">${logoSvg(30)}</p>`;

const page = (title: string, body: string, logo = LOGO) =>
	[
		'<!doctype html><html lang="en" style="color-scheme:dark;color-scheme:light dark">',
		`<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head>`,
		`<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;font:15px/1.5 ui-sans-serif,system-ui,sans-serif;${both("background", "#fafafa", "#000")};${TEXT}">`,
		'<main style="width:100%;max-width:420px;text-align:center">',
		logo,
		`<h1 style="margin:0 0 10px;font-size:21px;line-height:1.3;font-weight:600">${title}</h1>`,
		body,
		'</main><script src="/signin.js" defer></script></body></html>',
	].join("");

const line = (text: string, attributes = "") =>
	`<p${attributes} style="margin:0 0 12px;${MUTED}">${text}</p>`;

/** Where the script says what happened. */
const status = (text: string) => line(text, ' id="status" role="status"');

const button = (id: string, label: string) =>
	`<button id="${id}" type="button" style="${BUTTON}">${label}</button>`;

export const homePage = (signedIn: boolean) =>
	page(
		"neod",
		line("This is the sign-in for apps.") +
			(signedIn ? status("") + button("signout", "Sign out") : ""),
		"",
	);

export const signInPage = (app: string) =>
	page(
		"Sign in",
		line(`Sign in to continue to ${escaped(app)}.`) +
			status("") +
			button("signin", "Use your passkey"),
	);

export const noticePage = (text: string) => page("Start again", line(text));

export const START_AGAIN =
	"This sign-in is over or was not started in this browser. Start again from the app.";
