import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { createSoftAuthenticator } from "../../test/webauthn.js";
import {
	appGrant,
	appPasskey,
	appSession,
	audit,
	publicHostname,
	signinFailure,
} from "../db/schema.js";
import { GUEST_CSP, GUEST_PICTURES_CSP } from "./guest-host.js";
import { GUEST_SCRIPT } from "./guest-script.js";
import { GUEST_COOKIE } from "./guest-sessions.js";
import { GUEST_INVITE_TTL_MS } from "./guests.js";
import { PAGE_CSP } from "./pages.js";
import { PAGE_STYLE, STYLE_SOURCE } from "./style.js";
import {
	type Answer,
	APP,
	APP2,
	acceptInvitation,
	at,
	type Browser,
	createWorld,
	LOGIN,
	PANEL,
	passkeySignIn,
	TAILNET_IP,
} from "./test-harness.js";

// The sign-in host as a guest meets it: the invitation, the passkey, their own page and the way into an app.

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

const INTERNET = "203.0.113.5";
const appUrl = (host = APP, path = "/") => `https://${host}${path}`;
const UNKNOWN = "x".repeat(43);

const world = () => createWorld(cleanup);
type World = Awaited<ReturnType<typeof world>>;

/** A guest who accepted the invitation in this browser, and is signed in there. */
async function joined(
	w: World,
	apps: ReadonlyArray<"immich" | "grafana"> = ["immich"],
	name = "robin",
	browser: Browser = w.browser({ signedIn: false }),
) {
	const invited = w.invite(name, apps);
	const authenticator = createSoftAuthenticator();
	const answer = await acceptInvitation(browser, invited.secret, authenticator);
	expect(answer.status, answer.body).toBe(200);
	return { ...invited, browser, authenticator };
}

const sessionsOf = (w: World, personId: string) =>
	w.db.select().from(appSession).where(eq(appSession.personId, personId)).all();
const keysOf = (w: World, personId: string) =>
	w.db.select().from(appPasskey).where(eq(appPasskey.personId, personId)).all();
const grantsOf = (w: World, personId: string) =>
	w.db.select().from(appGrant).where(eq(appGrant.personId, personId)).all();
const audits = (w: World, action: string) =>
	w.db
		.select()
		.from(audit)
		.where(and(eq(audit.action, action)))
		.all();

/** The id of the sign-in under way, as the page that asks has it in its address. */
const pendingOf = (asked: Answer) =>
	new URL(asked.url).searchParams.get("app") ?? "";

/** Every request a page or its script can make of the guests' part, with a body that would do something. */
const posts = (secret: string) => [
	["/guest/invite/open", { secret }],
	["/guest/invite/options", { secret }],
	["/guest/invite/register", { secret, ceremony: UNKNOWN, name: "Phone" }],
	["/guest/signin/options", {}],
	["/guest/signin", { ceremony: UNKNOWN, response: {} }],
	["/guest/signout", { everywhere: true }],
	["/guest/passkey/remove", { id: "none" }],
	["/guest/app-signout", { grant: "none" }],
];

describe("an invitation", () => {
	test("ends on the guest's page with their apps", async () => {
		const w = await world();
		const { id, secret } = w.invite("robin", ["immich"]);
		const browser = w.browser({ signedIn: false });
		const page = await browser.request(at("/invite"));
		expect(page.status).toBe(200);
		expect(page.body).not.toContain(secret);

		const opened = await browser.post(at("/guest/invite/open"), { secret });
		expect(JSON.parse(opened.body)).toEqual({
			name: "robin",
			apps: [{ name: "Immich", host: APP }],
		});
		const done = await acceptInvitation(
			browser,
			secret,
			createSoftAuthenticator(),
		);
		expect(JSON.parse(done.body)).toEqual({ ok: true });
		expect(browser.setCookies.map((c) => c.line)).toContainEqual(
			expect.stringMatching(
				new RegExp(
					`^${GUEST_COOKIE}=[A-Za-z0-9_-]{43}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=43200$`,
				),
			),
		);
		expect(browser.cookies(LOGIN)["__Host-neo_way"]).toBe("guest");

		const own = await browser.request(at("/"));
		expect(own.status).toBe(200);
		for (const text of [
			"robin",
			"robin@example.com",
			`href="https://${APP}/"`,
			"Phone",
			"Sign out everywhere",
		])
			expect(own.body).toContain(text);
		expect(own.body).not.toContain(APP2);
		expect(keysOf(w, id)).toHaveLength(1);
		expect(sessionsOf(w, id)).toHaveLength(1);
	});

	test("the secret is never in an address, an answer or an audit row", async () => {
		const w = await world();
		const { id, secret, browser } = await joined(w);
		expect(JSON.stringify(browser.setCookies)).not.toContain(secret);
		const rows = w.db.select().from(audit).all();
		expect(JSON.stringify(rows)).not.toContain(secret);
		expect(audits(w, "guest.link.used").map((r) => r.target)).toEqual([id]);
		expect(audits(w, "guest.signed-in").map((r) => r.target)).toEqual([id]);
		for (const row of rows.filter((r) => r.action.startsWith("guest.")))
			expect(JSON.stringify(row)).not.toMatch(/robin/);
	});

	test("a used link says so, an old one too, an unknown one reads as expired", async () => {
		const w = await world();
		const { secret } = await joined(w);
		const browser = w.browser({ signedIn: false });
		const open = async (value: string) =>
			JSON.parse(
				(await browser.post(at("/guest/invite/open"), { secret: value })).body,
			);
		expect(await open(secret)).toEqual({ closed: "used" });
		expect(await open(UNKNOWN)).toEqual({ closed: "expired" });
		const late = w.invite("kim");
		w.clock.now += GUEST_INVITE_TTL_MS;
		expect(await open(late.secret)).toEqual({ closed: "expired" });
		for (const value of [secret, late.secret, UNKNOWN, ""]) {
			const refused = await browser.post(at("/guest/invite/options"), {
				secret: value,
			});
			expect(refused.status).toBe(403);
			expect(refused.headers["set-cookie"]).toBeUndefined();
		}
	});

	test("works once, also for two that send it at the same time", async () => {
		const w = await world();
		const { id, secret } = w.invite("robin");
		const both = await Promise.all(
			[w.browser({ signedIn: false }), w.browser({ signedIn: false })].map(
				(browser) =>
					acceptInvitation(browser, secret, createSoftAuthenticator()),
			),
		);
		expect(both.map((a) => a.status).sort()).toEqual([200, 403]);
		expect(keysOf(w, id)).toHaveLength(1);
		expect(sessionsOf(w, id)).toHaveLength(1);
	});

	test("a ceremony works once, for its own purpose and in the browser that asked", async () => {
		const w = await world();
		const { secret } = w.invite("robin");
		const browser = w.browser({ signedIn: false });
		const other = w.browser({ signedIn: false });
		const authenticator = createSoftAuthenticator();
		const made = JSON.parse(
			(await browser.post(at("/guest/invite/options"), { secret })).body,
		);
		const body = {
			secret,
			ceremony: made.ceremony,
			name: "Phone",
			response: authenticator.register(made.options, {
				origin: `https://${LOGIN}`,
			}),
		};
		expect((await other.post(at("/guest/invite/register"), body)).status).toBe(
			403,
		);
		expect(
			(
				await browser.post(at("/guest/signin"), {
					ceremony: made.ceremony,
					response: {},
				})
			).status,
		).toBe(403);
		const kept = browser.cookies(LOGIN);
		const first = await browser.post(at("/guest/invite/register"), body);
		expect(first.status, first.body).toBe(200);
		// the same ceremony and cookie again
		for (const [name, value] of Object.entries(kept))
			browser.set(LOGIN, name, value);
		expect(
			(await browser.post(at("/guest/invite/register"), body)).status,
		).toBe(403);
	});

	test("a signed-in guest cannot add a passkey without a link", async () => {
		const w = await world();
		const { id, secret, browser } = await joined(w);
		for (const value of [secret, "", UNKNOWN]) {
			const options = await browser.post(at("/guest/invite/options"), {
				secret: value,
			});
			expect(options.status).toBe(403);
		}
		expect(keysOf(w, id)).toHaveLength(1);
	});
});

describe("a post to the sign-in host", () => {
	test("from an app beside neod is refused and changes nothing", async () => {
		const w = await world();
		const open = w.invite("kim");
		const { id, browser } = await joined(w);
		const sessions = sessionsOf(w, id);
		for (const headers of [
			{ origin: `https://${APP}`, "sec-fetch-site": "same-site" },
			{ origin: `https://${APP}` },
			{ "sec-fetch-site": "same-site" },
			{ "sec-fetch-site": "cross-site" },
			{ "sec-fetch-site": "none" },
			{ origin: "" },
			{ origin: "null" },
			{ origin: `http://${LOGIN}` },
		] as Array<Record<string, string>>)
			for (const [path, body] of posts(open.secret)) {
				const refused = await browser.post(at(path as string), body, headers);
				expect(refused.status, `${path} ${JSON.stringify(headers)}`).toBe(403);
				expect(refused.headers["set-cookie"]).toBeUndefined();
			}
		expect(sessionsOf(w, id)).toEqual(sessions);
		expect(keysOf(w, id)).toHaveLength(1);
		// and none of it counted against this address
		expect(
			(await browser.post(at("/guest/invite/open"), { secret: open.secret }))
				.status,
		).toBe(200);
	});

	test("that is not JSON is refused", async () => {
		const w = await world();
		const { id, browser } = await joined(w);
		for (const type of [
			"text/plain",
			"application/x-www-form-urlencoded",
			"multipart/form-data; boundary=x",
			"",
		]) {
			const refused = await browser.post(
				at("/guest/signout"),
				'{"everywhere":true}',
				{ "content-type": type },
			);
			expect(refused.status, type).toBe(415);
		}
		expect((await browser.post(at("/guest/signout"), "not json")).status).toBe(
			400,
		);
		expect(
			(await browser.post(at("/guest/signout"), { x: "y".repeat(17_000) }))
				.status,
		).toBe(413);
		expect(sessionsOf(w, id)).toHaveLength(1);
	});

	test("from the Internet nothing of a guest works", async () => {
		const w = await world();
		const open = w.invite("kim");
		const { id, browser, authenticator } = await joined(w);
		browser.ip = INTERNET;
		for (const path of ["/", "/invite", "/guest.js"])
			expect((await browser.request(at(path))).status, path).toBe(403);
		for (const [path, body] of posts(open.secret)) {
			const refused = await browser.post(at(path as string), body);
			expect(refused.status, path as string).toBe(403);
		}
		expect((await passkeySignIn(browser, authenticator)).status).toBe(403);
		expect(sessionsOf(w, id)).toHaveLength(1);
		expect(keysOf(w, id)).toHaveLength(1);
	});

	test("after ten wrong tries the address waits, another one is answered", async () => {
		const w = await world();
		const { secret } = w.invite("robin");
		const browser = w.browser({ signedIn: false });
		const open = (value: string, b = browser) =>
			b.post(at("/guest/invite/open"), { secret: value });
		// what is right does not count
		for (let i = 0; i < 20; i++) expect((await open(secret)).status).toBe(200);
		for (let i = 0; i < 9; i++) expect((await open(UNKNOWN)).status).toBe(200);
		const wrong = await passkeySignIn(browser, createSoftAuthenticator());
		expect(wrong.status).toBe(403);
		expect((await open(UNKNOWN)).status).toBe(429);
		expect((await open(secret)).status).toBe(429);
		expect((await browser.post(at("/guest/signin/options"), {})).status).toBe(
			429,
		);
		const other = w.browser({ signedIn: false, ip: "192.168.1.77" });
		expect((await open(secret, other)).status).toBe(200);
		w.clock.now += 15 * 60_000 + 1;
		expect((await open(secret)).status).toBe(200);
	});

	// the owner's sign-in counts its own tries (`auth/signin-limit.ts`); nothing done here may make the owner wait
	test("counts its tries apart from the owner's sign-in", async () => {
		const w = await world();
		const browser = w.browser({ signedIn: false });
		for (let i = 0; i < 12; i++)
			await browser.post(at("/guest/invite/open"), { secret: UNKNOWN });
		for (let i = 0; i < 3; i++)
			await passkeySignIn(browser, createSoftAuthenticator());
		expect(w.db.select().from(signinFailure).all()).toEqual([]);
	});
});

describe("the way into an app", () => {
	/** A guest whose browser is new again: the passkey is there, no sign-in and no way are remembered. */
	async function returning(
		w: World,
		apps?: ReadonlyArray<"immich" | "grafana">,
	) {
		const guest = await joined(w, apps);
		guest.browser.forgetAll(LOGIN);
		return guest;
	}

	test("signing in on the way to an app ends in the app", async () => {
		const w = await world();
		const { id, browser, authenticator } = await returning(w, [
			"immich",
			"grafana",
		]);
		const asked = await browser.go(appUrl(APP, "/albums/7?x=1"));
		expect(asked.body).toContain("Sign in with passkey");
		expect(asked.body).toContain("Continue as owner with neod");
		const signedIn = await passkeySignIn(
			browser,
			authenticator,
			pendingOf(asked),
		);
		const { next } = JSON.parse(signedIn.body);
		expect(next).toBe(`/start?app=${pendingOf(asked)}`);
		const done = await browser.go(at(next));
		expect(done.url).toBe(appUrl(APP, "/albums/7?x=1"));
		expect(done.app).toEqual({
			"remote-user": "robin",
			"remote-email": "robin@example.com",
			"remote-name": "robin",
			"remote-groups": "guest",
		});
		// the other app of theirs needs no click
		const second = await browser.go(appUrl(APP2));
		expect(second.app?.["remote-user"]).toBe("robin");
		expect(second.trail.some((url) => url.includes(PANEL))).toBe(false);
		expect(grantsOf(w, id)).toHaveLength(2);
	});

	test("an app taken while the sign-in is on its way there gives no sign-in", async () => {
		const w = await world();
		const { id, browser, authenticator } = await returning(w, ["immich"]);
		const asked = await browser.go(appUrl());
		const signedIn = await passkeySignIn(
			browser,
			authenticator,
			pendingOf(asked),
		);
		// up to the callback at the app, not into it
		let url = at(JSON.parse(signedIn.body).next);
		while (!url.includes("/.well-known/neo-login/")) {
			const answer = await browser.request(url);
			url = new URL(String(answer.headers.location), url).href;
		}
		w.take({ id }, "immich");
		const done = await browser.request(url, { site: "same-site" });
		expect(done.status).toBe(403);
		expect(done.body).toContain("You can’t open Immich");
		expect(done.headers.location).toBeUndefined();
		expect(grantsOf(w, id)).toEqual([]);
	});

	test("an app that is not theirs says so, and offers the owner's way", async () => {
		const w = await world();
		const { id, browser } = await joined(w);
		const refused = await browser.go(appUrl(APP2));
		expect(refused.status).toBe(403);
		expect(refused.body).toContain("You can’t open Grafana");
		expect(refused.body).toContain(
			"You are signed in as robin@example.com. This app is not shared with you.",
		);
		expect(refused.body).toContain("Continue as owner with neod");
		expect(grantsOf(w, id)).toEqual([]);
		const owner = await browser.go(
			browser.link(refused, "Continue as owner with neod"),
		);
		expect(owner.trail.some((url) => url.includes(PANEL))).toBe(true);
	});

	test("a sign-in another browser started brings nothing", async () => {
		const w = await world();
		const stranger = w.browser({ signedIn: false });
		const asked = await stranger.go(appUrl());
		const { id, browser } = await joined(w);
		const done = await browser.go(at(`/start?app=${pendingOf(asked)}`));
		expect(done.app).toBeUndefined();
		expect(grantsOf(w, id)).toEqual([]);
		expect(stranger.cookies(APP)["__Host-neo_svc"]).toBeUndefined();
	});

	test("on another network the passkey is asked for again", async () => {
		const w = await world();
		const { id, browser, authenticator } = await joined(w);
		browser.ip = TAILNET_IP;
		const asked = await browser.go(appUrl());
		expect(asked.body).toContain("You are on a different network");
		expect(asked.body).toContain("Use your passkey");
		expect((await browser.request(at("/"))).body).toContain(
			"Sign in with passkey",
		);
		const signedIn = await passkeySignIn(
			browser,
			authenticator,
			pendingOf(asked),
		);
		const done = await browser.go(at(JSON.parse(signedIn.body).next));
		expect(done.app?.["remote-user"]).toBe("robin");
		// the sign-in of the other network went with it
		expect(sessionsOf(w, id).map((s) => s.network)).toEqual(["tailscale"]);
	});

	test("a guest who is switched off or removed gets no sign-in", async () => {
		const w = await world();
		const { id, browser, authenticator } = await returning(w);
		w.setState({ id }, "off");
		const off = await passkeySignIn(browser, authenticator);
		expect(off.status).toBe(200);
		expect(JSON.parse(off.body)).toEqual({ state: "off" });
		expect(browser.cookies(LOGIN)[GUEST_COOKIE]).toBeUndefined();
		w.setState({ id }, "removed");
		expect((await passkeySignIn(browser, authenticator)).status).toBe(403);
		expect(browser.cookies(LOGIN)[GUEST_COOKIE]).toBeUndefined();
		expect(sessionsOf(w, id).length).toBeLessThanOrEqual(1);
	});

	test("the panel's sign-in page leads back to the passkey button", async () => {
		const w = await world();
		await joined(w);
		const browser = w.browser({ signedIn: false });
		const asked = await browser.go(appUrl());
		const panel = await browser.go(
			browser.link(asked, "Continue as owner with neod"),
		);
		expect(new URL(panel.url).host).toBe(PANEL);
		const back = await browser.go(
			browser.link(panel, "Not the owner? Use a passkey"),
		);
		expect(new URL(back.url).host).toBe(LOGIN);
		expect(back.body).toContain("Sign in with passkey");
		expect(browser.cookies(LOGIN)["__Host-neo_way"]).toBeUndefined();
	});
});

describe("a guest's own page", () => {
	test("keeps the only passkey; a second one can go", async () => {
		const w = await world();
		const { id, browser } = await joined(w);
		const only = keysOf(w, id)[0]?.id as string;
		const refused = await browser.post(at("/guest/passkey/remove"), {
			id: only,
		});
		expect(refused.status).toBe(403);
		expect(keysOf(w, id)).toHaveLength(1);

		const link = w.guests.newLink(id, {});
		const second = createSoftAuthenticator();
		expect((await acceptInvitation(browser, link.secret, second)).status).toBe(
			200,
		);
		expect(keysOf(w, id)).toHaveLength(2);
		const removed = await browser.post(at("/guest/passkey/remove"), {
			id: only,
		});
		expect(JSON.parse(removed.body)).toEqual({ ok: true });
		expect(keysOf(w, id)).toHaveLength(1);
		// and nobody else's
		const kim = await joined(w, ["immich"], "kim");
		const theirs = keysOf(w, kim.id)[0]?.id as string;
		expect(
			(await browser.post(at("/guest/passkey/remove"), { id: theirs })).status,
		).toBe(404);
		expect(keysOf(w, kim.id)).toHaveLength(1);
	});

	test("sign out of one app says that the sign-in stays, and leads to signing out of all", async () => {
		const w = await world();
		const { browser } = await joined(w);
		await browser.go(appUrl());
		const out = await browser.request(
			appUrl(APP, "/.well-known/neo-login/logout"),
		);
		expect(out.body).toContain("You are signed out of Immich");
		expect(out.body).toContain(`You are still signed in at ${LOGIN}`);
		expect(browser.link(out, "Sign out everywhere")).toBe(at("/signout"));
		// it is so: the app opens again, without the passkey
		expect((await browser.go(appUrl())).app).toBeDefined();

		const asks = await browser.request(at("/signout"));
		expect(asks.body).toContain('data-signout="everywhere"');
		expect(asks.body).toContain('data-signout="here"');
		await browser.post(at("/guest/signout"), { everywhere: true });
		expect((await browser.request(appUrl())).app).toBeUndefined();
		expect((await browser.request(at("/signout"))).body).toContain(
			"Sign in with passkey",
		);
	});

	test("beside a public name behind Cloudflare Access, no page promises that a sign-out ends it there", async () => {
		const w = await world();
		const { id, browser } = await joined(w);
		// a second passkey, so that the page offers to remove one
		await acceptInvitation(
			browser,
			w.guests.newLink(id, {}).secret,
			createSoftAuthenticator(),
		);
		const note = "At a public address Cloudflare decides who gets in";
		const removal = "and that device is signed out.";
		const pages = () =>
			Promise.all(
				["/", "/signout"].map(
					async (path) => (await browser.request(at(path))).body,
				),
			);
		for (const body of await pages()) expect(body).not.toContain(note);
		w.db
			.insert(publicHostname)
			.values({
				id: "p1",
				kind: "machine",
				machineId: "0".repeat(32),
				hostname: "films.example.test",
				zone: "example.test",
				port: 3000,
				access: { mode: "access", emails: ["robin@example.com"] },
				createdAt: 1,
			})
			.run();
		const [own, asks] = await pages();
		expect(own).toContain(
			`${removal} At a public address Cloudflare decides who gets in; this does not end it there.</p>`,
		);
		expect(own).toContain(note);
		expect(own).not.toContain("every app");
		expect(asks).toContain(note);
		expect(asks).not.toContain("every app");
		await browser.post(at("/guest/signout"), { everywhere: true });
		const gone = (await browser.request(at("/?out=everywhere"))).body;
		expect(gone).toContain(note);
		expect(gone).not.toContain("every app");
	});

	test("sign out here ends this browser's apps, everywhere ends all of them", async () => {
		const w = await world();
		const { id, browser, authenticator } = await joined(w);
		const phone = w.browser({ signedIn: false, ip: "192.168.1.61" });
		await passkeySignIn(phone, authenticator);
		expect((await browser.go(appUrl())).app).toBeDefined();
		expect((await phone.go(appUrl())).app).toBeDefined();
		expect(sessionsOf(w, id)).toHaveLength(2);

		const here = await browser.post(at("/guest/signout"), {
			everywhere: false,
		});
		expect(JSON.parse(here.body)).toEqual({ ok: true });
		expect(browser.cookies(LOGIN)[GUEST_COOKIE]).toBeUndefined();
		expect((await browser.request(appUrl())).app).toBeUndefined();
		expect((await phone.request(appUrl())).app).toBeDefined();

		await phone.post(at("/guest/signout"), { everywhere: true });
		expect(sessionsOf(w, id)).toEqual([]);
		expect(grantsOf(w, id)).toEqual([]);
		expect((await phone.request(appUrl())).app).toBeUndefined();
		expect((await phone.request(at("/"))).body).toContain(
			"Sign in with passkey",
		);
	});

	test("lists only the addresses that still ask for a sign-in", async () => {
		const w = await world();
		const { browser } = await joined(w, ["immich", "grafana"]);
		w.setAuth("grafana", "neo");
		const own = await browser.request(at("/"));
		expect(own.body).toContain(`href="https://${APP}/"`);
		expect(own.body).not.toContain(APP2);
	});
});

describe("the pages", () => {
	test("without a guest with a passkey the ask page is as before", async () => {
		const w = await world();
		const before = await w.browser({ signedIn: false }).go(appUrl());
		w.invite("kim");
		const after = await w.browser({ signedIn: false }).go(appUrl());
		for (const asked of [before, after]) {
			expect(asked.body).not.toMatch(/passkey|<script|<button/i);
			expect(asked.headers["content-security-policy"]).toBe(PAGE_CSP);
		}
		const browser = w.browser({ signedIn: false });
		const panel = await browser.go(
			browser.link(await browser.go(appUrl()), "Continue as owner with neod"),
		);
		expect(panel.body).not.toContain("passkey");

		await joined(w);
		const asked = await w.browser({ signedIn: false }).go(appUrl());
		expect(asked.body).toContain("Sign in with passkey");
		const away = await w
			.browser({ signedIn: false, ip: INTERNET })
			.go(appUrl());
		expect(away.body).not.toContain("passkey");
	});

	test("run their script from the sign-in host only", async () => {
		const w = await world();
		const { browser } = await joined(w);
		const fresh = w.browser({ signedIn: false });
		const pages = [
			await browser.request(at("/")),
			await fresh.request(at("/")),
			await fresh.request(at("/invite")),
			await fresh.go(appUrl()),
		];
		for (const page of pages) {
			// the invitation shows pictures of apps, which its script puts in
			expect(page.headers["content-security-policy"]).toBe(
				page.url.endsWith("/invite") ? GUEST_PICTURES_CSP : GUEST_CSP,
			);
			expect(page.headers["cache-control"]).toBe("no-store");
			const scripts = page.body.match(/<script[\s\S]*?<\/script>/g) ?? [];
			expect(scripts).toEqual(['<script src="/guest.js"></script>']);
			expect(page.body).not.toMatch(/ on[a-z]+="/);
		}
		const script = await fresh.request(at("/guest.js"));
		expect(script.status).toBe(200);
		expect(script.headers["content-type"]).toBe(
			"text/javascript; charset=utf-8",
		);
		expect(script.body).toBe(GUEST_SCRIPT);
		expect(GUEST_SCRIPT).not.toMatch(/innerHTML|insertAdjacentHTML|\beval\b/);
		expect(() => new Function(GUEST_SCRIPT)).not.toThrow();
	});
});

/** The sections of a page by their `data-step`. */
const step = (html: string, name: string) =>
	new RegExp(`<section data-step="${name}" hidden>([\\s\\S]*?)</section>`).exec(
		html,
	)?.[1] ?? "";

describe("the invitation's page", () => {
	test("has each state's words", async () => {
		const w = await world();
		const page = await w.browser({ signedIn: false }).request(at("/invite"));
		expect(page.status).toBe(200);
		for (const [name, texts] of Object.entries({
			hello: [
				"You sign in with a passkey",
				"Your fingerprint, face or device PIN. There is no password.",
				"This link works once",
				"After the next step it is used up.",
				"Set up a passkey",
			],
			passkey: [
				"Set up your passkey",
				"It stays on your device. neod keeps only the public half, never your fingerprint or face.",
				"Name for this device",
				"Create passkey",
				"Back",
			],
			done: [
				"These are your apps.",
				"No app is shared with you yet. It appears on your page when one is.",
				"Go to your page",
				`Next time, open an app or go to ${LOGIN}. For another phone or computer, ask for a new link.`,
			],
			used: [
				"This link has already been used",
				"If you set up your passkey with it, sign in. If not, ask the person who invited you for a new link.",
				"Sign in with passkey",
			],
			expired: [
				"This link has expired",
				"A link works for 3 days. Ask the person who invited you for a new one.",
			],
			unsupported: [
				"This browser can’t use passkeys",
				"Open the same link in a current Safari, Chrome, Firefox or Edge. The link has not been used up.",
				"Copy the link",
			],
		}))
			for (const text of texts)
				expect(step(page.body, name), `${name}: ${text}`).toContain(text);
	});

	test("is told the pictures of the apps that have one", async () => {
		const w = await createWorld(cleanup, {
			pictures: {
				loginroute00: { bytes: Buffer.from("picture"), mime: "image/png" },
			},
		});
		const { secret } = w.invite("robin", ["immich", "grafana"]);
		const browser = w.browser({ signedIn: false });
		const opened = await browser.post(at("/guest/invite/open"), { secret });
		expect(JSON.parse(opened.body).apps).toEqual([
			{
				name: "Immich",
				host: APP,
				picture: `data:image/png;base64,${Buffer.from("picture").toString("base64")}`,
			},
			{ name: "Grafana", host: APP2 },
		]);
		const page = await browser.request(at("/invite"));
		expect(page.headers["content-security-policy"]).toBe(GUEST_PICTURES_CSP);
	});
});

describe("what a guest's own page offers", () => {
	/** A guest with both apps, signed in to both from this browser. */
	async function atBoth(w: World) {
		const joinedNow = await joined(w, ["immich", "grafana"]);
		await joinedNow.browser.go(appUrl());
		await joinedNow.browser.go(appUrl(APP2));
		return joinedNow;
	}
	const grantAt = (w: World, personId: string, routeId: string) =>
		grantsOf(w, personId).find((g) => g.routeId === routeId)?.id as string;

	test("signs out of one app and keeps the others", async () => {
		const w = await world();
		const { id, browser } = await atBoth(w);
		const own = await browser.request(at("/"));
		expect(own.body).toContain("Signed in on this device");
		expect(own.body).toContain("Sign out of Immich");
		expect(own.body).toContain("Sign out of Grafana");

		const immich = grantAt(w, id, "loginroute00");
		const out = await browser.post(at("/guest/app-signout"), {
			grant: immich,
		});
		expect(JSON.parse(out.body)).toEqual({ ok: true });
		expect(grantsOf(w, id).map((g) => g.routeId)).toEqual(["loginroute01"]);
		expect(sessionsOf(w, id)).toHaveLength(1);
		const after = await browser.request(at("/"));
		expect(after.body).not.toContain("Sign out of Immich");
		expect(after.body).toContain("Sign out of Grafana");
		expect(audits(w, "guest.app.signed-out")).toHaveLength(1);
	});

	test("does not end another session's sign-in", async () => {
		const w = await world();
		const { id, authenticator } = await atBoth(w);
		const other = w.browser({ signedIn: false, ip: "192.168.1.61" });
		await passkeySignIn(other, authenticator);
		expect((await other.request(at("/"))).body).not.toContain(
			"Signed in on this device",
		);
		const refused = await other.post(at("/guest/app-signout"), {
			grant: grantAt(w, id, "loginroute00"),
		});
		expect(refused.status).toBe(404);
		expect(grantsOf(w, id)).toHaveLength(2);
		// and nobody who is not signed in ends one
		const stranger = w.browser({ signedIn: false });
		const nothing = await stranger.post(at("/guest/app-signout"), {
			grant: grantAt(w, id, "loginroute00"),
		});
		expect(nothing.status).toBe(403);
		expect(grantsOf(w, id)).toHaveLength(2);
	});

	test("ends nothing for a post from an app beside neod", async () => {
		const w = await world();
		const { id, browser } = await atBoth(w);
		const refused = await browser.post(
			at("/guest/app-signout"),
			{ grant: grantAt(w, id, "loginroute00") },
			{ origin: `https://${APP}`, "sec-fetch-site": "same-site" },
		);
		expect(refused.status).toBe(403);
		expect(grantsOf(w, id)).toHaveLength(2);
	});

	test("does not remove the only passkey, and asks before it removes one", async () => {
		const w = await world();
		const { id, browser, authenticator } = await joined(w);
		const one = await browser.request(at("/"));
		expect(one.body).toContain("You can’t remove your only passkey.");
		expect(one.body).toContain(
			'<button type="button" data-open="remove-0" aria-label="Remove Phone" disabled class="btn">Remove</button>',
		);
		const link = w.guests.newLink(id, {});
		await acceptInvitation(browser, link.secret, createSoftAuthenticator());
		await passkeySignIn(browser, authenticator);
		const two = await browser.request(at("/"));
		expect(two.body).not.toContain("You can’t remove your only passkey.");
		expect(two.body).toContain("New phone or computer? Ask for a new link.");
		expect(two.body).toContain("Last used today");
		expect(two.body).toContain("Not used yet");
		expect(two.body).toContain('<dialog id="remove-0">');
		expect(two.body).toContain("Remove “Phone”?");
		expect(two.body).toContain(
			"You can no longer sign in with it, and that device is signed out.",
		);
		expect(two.body).toContain("Remove passkey");
		expect(two.body).toContain("Sign out everywhere?");
		expect(two.body).toContain(
			"Every device and every app is signed out. Your passkeys stay.",
		);
	});

	test("says so without apps", async () => {
		const w = await world();
		const { browser } = await joined(w, []);
		const own = await browser.request(at("/"));
		expect(own.body).toContain("No apps yet");
		expect(own.body).toContain(
			"Nothing is shared with you so far. Apps appear here as soon as they are.",
		);
		expect(own.body).not.toContain("Signed in on this device");
		expect(own.headers["content-security-policy"]).toBe(GUEST_CSP);
	});

	test("shows the apps as tiles, with their pictures", async () => {
		const w = await createWorld(cleanup, {
			pictures: {
				loginroute00: { bytes: Buffer.from("picture"), mime: "image/png" },
			},
		});
		const { browser } = await joined(w, ["immich", "grafana"]);
		const own = await browser.request(at("/"));
		expect(own.body).toContain(
			`<a class="app" href="https://${APP}/"><div class="tile pic" aria-hidden="true"><img src="data:image/png;base64,`,
		);
		expect(own.body).toContain(
			`<a class="app" href="https://${APP2}/"><div class="tile" aria-hidden="true">G</div><span>Grafana</span></a>`,
		);
		expect(own.headers["content-security-policy"]).toBe(GUEST_PICTURES_CSP);
	});

	// an SVG is a picture in an `<img>` and never part of the page
	test("shows an SVG picture through an image, never inside the page", async () => {
		const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>';
		const w = await createWorld(cleanup, {
			pictures: {
				loginroute00: { bytes: Buffer.from(svg), mime: "image/svg+xml" },
			},
		});
		const { browser } = await joined(w);
		const own = await browser.request(at("/"));
		expect(own.body).toContain(
			`<img src="data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}" alt="">`,
		);
		expect(own.body).not.toContain("<circle r=");
		expect(own.headers["content-security-policy"]).toBe(GUEST_PICTURES_CSP);
		// no other page of the sign-in host allows a picture
		for (const page of [at("/signout"), at("/nothing")])
			expect(
				String(
					(await browser.request(page)).headers["content-security-policy"],
				),
			).not.toContain("img-src");
	});

	test("has no inline script, and the policy gains only the style's hash", async () => {
		const w = await world();
		const { browser } = await joined(w);
		const own = await browser.request(at("/"));
		expect(own.headers["content-security-policy"]).toBe(
			`default-src 'none'; script-src 'self'; connect-src 'self'; style-src ${STYLE_SOURCE}; style-src-attr 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
		);
		expect(own.body).toContain(`<style>${PAGE_STYLE}</style>`);
		expect(own.body.match(/<script[\s\S]*?<\/script>/g)).toEqual([
			'<script src="/guest.js"></script>',
		]);
		expect(own.body).not.toMatch(/ on[a-z]+="/);
	});

	test("says that they are signed out, here or everywhere", async () => {
		const w = await world();
		const stranger = w.browser({ signedIn: false });
		const here = await stranger.request(at("/?out=here"));
		expect(here.body).toContain("You are signed out");
		expect(here.body).toContain(
			"Here, on this device. Your apps here are signed out too.",
		);
		expect(here.body).toContain("Sign in with passkey");
		expect((await stranger.request(at("/?out=everywhere"))).body).toContain(
			"On every device, and from every app.",
		);
		// signed in, it is their own page all the same
		const { browser } = await joined(w);
		expect((await browser.request(at("/?out=here"))).body).toContain(
			"Your passkeys",
		);
	});
});
