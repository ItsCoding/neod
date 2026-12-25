// The pages of guests on the sign-in host: the invitation and the guest's own page, in the words of the approved mock.
// Plain HTML like the other pages; `/guest.js` moves the buttons and fills in what the invitation says. Every value is
// escaped.

import { GUEST_INVITE_TTL_MS } from "./guests.js";
import { icon, markOf, type Page, escapeHtml as safe, tile } from "./pages.js";

export interface PageApp {
	name: string;
	host: string;
	/** Its picture as a `data:` address, so that the page asks nobody for it. */
	picture?: string;
}

export interface OwnPage {
	name: string;
	email: string | null;
	apps: PageApp[];
	/** What this browser is signed in to, each with the id of its grant. */
	signedIn: Array<PageApp & { grant: string }>;
	/** A public name of this server is behind Cloudflare Access. */
	access: boolean;
	/** `used`: when it was last used, in words. */
	passkeys: Array<{ id: string; name: string; used: string }>;
}

const INVITE_DAYS = GUEST_INVITE_TTL_MS / (24 * 60 * 60 * 1000);

const button = (attributes: string, label: string, kind = "btn") =>
	`<button type="button" ${attributes} class="${kind}">${label}</button>`;
const acts = (...buttons: string[]) =>
	`<div class="acts">${buttons.join("")}</div>`;

export const signInPage = (): Page => ({
	status: 200,
	title: "Sign in",
	lines: ["For guests of this server."],
	passkey: true,
});

// Where a public name is behind Cloudflare Access (`access`), a sign-out here does not end what Cloudflare holds: no
// page promises that it does.
const AT_PUBLIC =
	"At a public address Cloudflare decides who gets in. Signing out here does not end it there.";

/** After a sign-out from the guest's own page. */
export const gonePage = (everywhere: boolean, access: boolean): Page => ({
	status: 200,
	title: "You are signed out",
	mark: "check",
	lines: [
		everywhere
			? access
				? "On every device."
				: "On every device, and from every app."
			: "Here, on this device. Your apps here are signed out too.",
		...(access ? [AT_PUBLIC] : []),
	],
	passkey: true,
});

/** One of the two facts a person reads before they make their first passkey. */
const fact = (name: "fingerprint" | "link", title: string, text: string) =>
	`<div>${icon(name)}<span>${title}<small>${text}</small></span></div>`;

/** A state of the invitation; `/guest.js` shows one. */
const step = (name: string, ...parts: string[]) =>
	`<section data-step="${name}" hidden>${parts.join("")}</section>`;

/** `login`: the sign-in host, where a guest comes back to. */
export const invitePage = (login: string): Page => ({
	status: 200,
	title: "Your invitation",
	lines: [],
	script: true,
	untitled: true,
	// the apps' pictures are put in by the script
	pictures: true,
	extra: [
		step(
			"hello",
			`<div class="apps" id="hello-apps"></div>`,
			`<h1 id="hello">Hello</h1>`,
			`<p id="invited"></p>`,
			`<div class="facts">`,
			fact(
				"fingerprint",
				"You sign in with a passkey",
				"Your fingerprint, face or device PIN. There is no password.",
			),
			fact(
				"link",
				"This link works once",
				"After the next step it is used up.",
			),
			"</div>",
			acts(button(`id="next"`, "Set up a passkey", "btn primary")),
		),
		step(
			"passkey",
			markOf("fingerprint", "accent"),
			"<h1>Set up your passkey</h1>",
			"<p>It stays on your device. neod keeps only the public half, never your fingerprint or face.</p>",
			`<label class="field">Name for this device<input id="passkey-name" value="Phone" maxlength="60" autocomplete="off"></label>`,
			acts(
				button(`id="create"`, `${icon("key")}Create passkey`, "btn primary"),
				button(`id="back"`, "Back", "btn ghost"),
			),
		),
		step(
			"done",
			markOf("check", "ok"),
			`<h1 id="done">You’re all set</h1>`,
			`<p id="some" hidden>These are your apps.</p>`,
			`<p id="none" hidden>No app is shared with you yet. It appears on your page when one is.</p>`,
			`<div class="apps" id="done-apps"></div>`,
			acts(`<a href="/" class="btn primary">Go to your page</a>`),
			`<p class="small">Next time, open an app or go to ${safe(login)}. For another phone or computer, ask for a new link.</p>`,
		),
		// whoever made a passkey with a used link goes on from here
		step(
			"used",
			markOf("link", "warn"),
			"<h1>This link has already been used</h1>",
			"<p>If you set up your passkey with it, sign in. If not, ask the person who invited you for a new link.</p>",
			acts(
				button(
					`id="signin"`,
					`${icon("fingerprint")}Sign in with passkey`,
					"btn primary",
				),
			),
		),
		step(
			"expired",
			markOf("clock", "warn"),
			"<h1>This link has expired</h1>",
			`<p>A link works for ${INVITE_DAYS} days. Ask the person who invited you for a new one.</p>`,
		),
		step(
			"unsupported",
			markOf("alert", "warn"),
			"<h1>This browser can’t use passkeys</h1>",
			"<p>Open the same link in a current Safari, Chrome, Firefox or Edge. The link has not been used up.</p>",
			acts(button(`id="copy"`, `${icon("copy")}Copy the link`, "btn primary")),
		),
	].join(""),
});

/** Where an app's sign-out leads a guest who wants out of neod's sign-in too. */
export const signOutOfAllPage = (access: boolean): Page => ({
	status: 200,
	title: "Sign out?",
	mark: "lock",
	lines: [
		access
			? "Everywhere signs out every device. Here ends only this browser and its apps. Your passkeys stay."
			: "Everywhere signs out every device and every app. Here ends only this browser and its apps. Your passkeys stay.",
		...(access ? [AT_PUBLIC] : []),
	],
	script: true,
	extra: acts(
		button(`data-signout="everywhere"`, "Sign out everywhere", "btn primary"),
		button(`data-signout="here"`, "Sign out here"),
		`<a href="/" class="btn ghost">Your apps</a>`,
	),
});

/** A question before something that cannot be taken back, as a `<dialog>` of the page. */
const dialog = (id: string, title: string, text: string, confirm: string) =>
	[
		`<dialog id="${id}">`,
		`<h2>${title}</h2>`,
		`<p>${text}</p>`,
		acts(button("data-close", "Cancel"), confirm),
		"</dialog>",
	].join("");

const appTile = (app: PageApp) =>
	`<a class="app" href="https://${safe(app.host)}/">${tile(app.name, app.picture)}<span>${safe(app.name)}</span></a>`;

const initials = (name: string) =>
	name
		.split(/\s+/)
		.filter(Boolean)
		.slice(0, 2)
		.map((word) => [...word][0]?.toUpperCase() ?? "")
		.join("");

export function ownPage(of: OwnPage): Page {
	// the only passkey stays: without it nothing could sign in
	const one = of.passkeys.length === 1;
	const me = [
		`<div class="me"><div class="av" aria-hidden="true">${safe(initials(of.name))}</div>`,
		`<div><h1>${safe(of.name)}</h1>`,
		of.email === null ? "" : `<p>${safe(of.email)}</p>`,
		"</div></div>",
	].join("");
	const apps = of.apps.length
		? `<div class="apps">${of.apps.map(appTile).join("")}</div>`
		: `<div class="empty"><h3>No apps yet</h3><p>Nothing is shared with you so far. Apps appear here as soon as they are.</p></div>`;
	const signedIn = of.signedIn.length
		? [
				"<h2>Signed in on this device</h2>",
				`<div class="rows">`,
				...of.signedIn.map(
					(app) =>
						`<div class="row">${tile(app.name, app.picture)}<div><b>${safe(app.name)}</b><span>${safe(app.host)}</span></div>${button(`data-appout="${safe(app.grant)}"`, `Sign out of ${safe(app.name)}`)}</div>`,
				),
				"</div>",
			].join("")
		: "";
	const passkeys = of.passkeys
		.map(
			(key, at) =>
				`<div class="row">${icon("fingerprint")}<div><b>${safe(key.name)}</b><span>${safe(key.used)}</span></div>${button(`data-open="remove-${at}" aria-label="Remove ${safe(key.name)}"${one ? " disabled" : ""}`, "Remove")}</div>`,
		)
		.join("");
	const asks = one
		? []
		: of.passkeys.map((key, at) =>
				dialog(
					`remove-${at}`,
					`Remove “${safe(key.name)}”?`,
					of.access
						? "You can no longer sign in with it, and that device is signed out. At a public address Cloudflare decides who gets in; this does not end it there."
						: "You can no longer sign in with it, and that device is signed out.",
					button(
						`data-remove="${safe(key.id)}"`,
						"Remove passkey",
						"btn primary",
					),
				),
			);
	return {
		status: 200,
		title: of.name,
		lines: [],
		script: true,
		untitled: true,
		wide: true,
		pictures: [...of.apps, ...of.signedIn].some((app) => app.picture),
		extra: [
			me,
			"<h2>Your apps</h2>",
			apps,
			signedIn,
			"<h2>Your passkeys</h2>",
			`<div class="rows">${passkeys}</div>`,
			`<p class="hint">${one ? "You can’t remove your only passkey. " : ""}New phone or computer? Ask for a new link.</p>`,
			`<div class="two">`,
			button(`data-signout="here"`, `${icon("out")}Sign out here`),
			button(`data-open="everywhere"`, "Sign out everywhere", "btn ghost"),
			"</div>",
			dialog(
				"everywhere",
				"Sign out everywhere?",
				of.access
					? `Every device is signed out. Your passkeys stay. ${AT_PUBLIC}`
					: "Every device and every app is signed out. Your passkeys stay.",
				button(
					`data-signout="everywhere"`,
					"Sign out everywhere",
					"btn primary",
				),
			),
			...asks,
		].join(""),
	};
}
