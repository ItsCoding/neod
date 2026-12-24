// The pages of guests on the sign-in host. Plain HTML like the other pages; the buttons are moved by `/guest.js`. Every
// value is escaped.

import {
	BUTTON_STYLE,
	LINE_STYLE,
	MUTED_STYLE,
	type Page,
	PRIMARY_STYLE,
	SURFACE_STYLE,
	escapeHtml as safe,
} from "./pages.js";

export interface OwnPage {
	name: string;
	email: string | null;
	apps: Array<{ name: string; host: string }>;
	passkeys: Array<{ id: string; name: string }>;
}

const SMALL = `padding:6px 10px;border:1px solid;border-radius:8px;font:inherit;color:inherit;cursor:pointer;${LINE_STYLE};${SURFACE_STYLE}`;
const ROW = `display:flex;align-items:center;justify-content:space-between;gap:12px;margin:0 0 8px;text-align:left`;
const HEADING = `margin:22px 0 10px;font-size:15px;font-weight:600`;
/** One of the two facts a person reads before they make their first passkey. */
const fact = (title: string, text: string) =>
	`<p style="margin:0 0 10px;text-align:left"><span style="display:block">${title}</span><span style="display:block;font-size:13px;${MUTED_STYLE}">${text}</span></p>`;

const button = (attributes: string, label: string, style = BUTTON_STYLE) =>
	`<button type="button" ${attributes} style="${style}">${label}</button>`;

export const signInPage = (): Page => ({
	status: 200,
	title: "Sign in",
	lines: ["For guests of this server."],
	passkey: true,
});

export const invitePage = (): Page => ({
	status: 200,
	title: "Your invitation",
	lines: [],
	script: true,
	extra: [
		`<div id="invite" hidden>`,
		`<p id="hello" style="margin:0 0 12px;font-weight:600"></p>`,
		`<p style="margin:0 0 14px;text-wrap:balance;${MUTED_STYLE}">You are invited to use apps on a private server that runs neod.</p>`,
		`<p style="margin:0 0 6px;${MUTED_STYLE}">You get:</p>`,
		`<ul id="apps" style="margin:0 0 16px;padding:0;list-style:none"></ul>`,
		fact(
			"You sign in with a passkey",
			"Your fingerprint, face or device PIN. There is no password.",
		),
		fact("This link works once", "After the next step it is used up."),
		`<label style="display:block;text-align:left;${MUTED_STYLE}">Name of this passkey`,
		`<input id="passkey-name" value="Phone" maxlength="60" style="display:block;box-sizing:border-box;width:100%;margin-top:6px;padding:10px;border:1px solid;border-radius:8px;font:inherit;color:inherit;${LINE_STYLE};${SURFACE_STYLE}"></label>`,
		button(`id="create"`, "Set up a passkey", PRIMARY_STYLE),
		"</div>",
		// shown by the script for a link that was used: whoever made a passkey with it goes on from here
		`<div id="used" hidden><a href="/" style="${PRIMARY_STYLE}">Sign in with your passkey</a></div>`,
	].join(""),
});

/** Where an app's sign-out leads a guest who wants out of neod's sign-in too. */
export const signOutOfAllPage = (): Page => ({
	status: 200,
	title: "Sign out?",
	lines: [
		"Everywhere signs out every device and every app. Here ends only this browser and its apps. Your passkeys stay.",
	],
	script: true,
	extra: [
		button(`data-signout="everywhere"`, "Sign out everywhere", PRIMARY_STYLE),
		button(`data-signout="here"`, "Sign out here"),
		`<a href="/" style="${BUTTON_STYLE}">Your apps</a>`,
	].join(""),
});

export function ownPage(of: OwnPage): Page {
	const apps = of.apps.length
		? of.apps
				.map(
					(app) =>
						`<a href="https://${safe(app.host)}/" style="${BUTTON_STYLE}">${safe(app.name)}</a>`,
				)
				.join("")
		: `<p style="margin:0;${MUTED_STYLE}">Nothing is shared with you right now.</p>`;
	// the only passkey has no button: without it nothing could sign in
	const passkeys = of.passkeys
		.map(
			(key) =>
				`<div style="${ROW}"><span>${safe(key.name)}</span>${
					of.passkeys.length > 1
						? `<button type="button" data-remove="${safe(key.id)}" style="${SMALL}">Remove</button>`
						: ""
				}</div>`,
		)
		.join("");
	return {
		status: 200,
		title: of.name,
		lines: of.email === null ? [] : [of.email],
		script: true,
		extra: [
			`<h2 style="${HEADING}">Your apps</h2>`,
			apps,
			`<h2 style="${HEADING}">Your passkeys</h2>`,
			passkeys,
			button(`data-signout="here"`, "Sign out here"),
			button(`data-signout="everywhere"`, "Sign out everywhere"),
		].join(""),
	};
}
