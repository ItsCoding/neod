// The pages of guests on the sign-in host. Plain HTML like the other pages; the buttons are moved by `/guest.js`. Every
// value is escaped.

import { type Page, escapeHtml as safe } from "./pages.js";

export interface OwnPage {
	name: string;
	email: string | null;
	apps: Array<{ name: string; host: string }>;
	passkeys: Array<{ id: string; name: string }>;
}

/** One of the two facts a person reads before they make their first passkey. */
const fact = (title: string, text: string) =>
	`<div><span>${title}<small>${text}</small></span></div>`;

const button = (attributes: string, label: string, kind = "btn") =>
	`<button type="button" ${attributes} class="${kind}">${label}</button>`;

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
		`<p id="hello"></p>`,
		"<p>You are invited to use apps on a private server that runs neod.</p>",
		"<p>You get:</p>",
		`<ul id="apps"></ul>`,
		`<div class="facts">`,
		fact(
			"You sign in with a passkey",
			"Your fingerprint, face or device PIN. There is no password.",
		),
		fact("This link works once", "After the next step it is used up."),
		"</div>",
		`<label class="field">Name of this passkey<input id="passkey-name" value="Phone" maxlength="60"></label>`,
		`<div class="acts">${button(`id="create"`, "Set up a passkey", "btn primary")}</div>`,
		"</div>",
		// shown by the script for a link that was used: whoever made a passkey with it goes on from here
		`<div id="used" hidden><div class="acts"><a href="/" class="btn primary">Sign in with your passkey</a></div></div>`,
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
		`<div class="acts">`,
		button(`data-signout="everywhere"`, "Sign out everywhere", "btn primary"),
		button(`data-signout="here"`, "Sign out here"),
		`<a href="/" class="btn">Your apps</a>`,
		"</div>",
	].join(""),
});

export function ownPage(of: OwnPage): Page {
	const apps = of.apps.length
		? of.apps
				.map(
					(app) =>
						`<a href="https://${safe(app.host)}/" class="btn">${safe(app.name)}</a>`,
				)
				.join("")
		: "<p>Nothing is shared with you right now.</p>";
	// the only passkey has no button: without it nothing could sign in
	const passkeys = of.passkeys
		.map(
			(key) =>
				`<div class="row"><div>${safe(key.name)}</div>${
					of.passkeys.length > 1
						? button(`data-remove="${safe(key.id)}"`, "Remove")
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
			"<h2>Your apps</h2>",
			`<div class="acts">${apps}</div>`,
			"<h2>Your passkeys</h2>",
			`<div class="rows">${passkeys}</div>`,
			`<div class="acts">`,
			button(`data-signout="here"`, "Sign out here"),
			button(`data-signout="everywhere"`, "Sign out everywhere"),
			"</div>",
		].join(""),
	};
}
