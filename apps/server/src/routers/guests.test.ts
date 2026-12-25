import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createMockAddresses,
	createMockCaddy,
	createMockTailscale,
	createMockUnits,
} from "@neo/host";
import {
	DEFAULT_LOGIN_POLICY,
	GuestAppChoice,
	GuestLink,
	GuestView,
	NeoError,
	type RouteOwner,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { saveClient } from "../app-login/clients.js";
import { createGuestSessions } from "../app-login/guest-sessions.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	appAccess,
	appGrant,
	appPasskey,
	appPerson,
	appSession,
	audit,
	publicHostname,
} from "../db/schema.js";
import { RouteStore } from "../gateway/routes.js";
import { Gateway } from "../gateway/service.js";
import { appRouter } from "./index.js";

// What the owner does with guests from the panel: who may call it, what needs the password, and what it never says twice.

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const NAMES = { base: "example.test", sub: "lab" };
const T0 = 1_800_000_000_000;

let dir: string;
let fake: FakeCloudflare;
let db: ReturnType<typeof openDb>;
let gateway: Gateway;
let features: string[];
let confirmed: boolean;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-guests-"));
	fake = await startFakeCloudflare({
		zones: ["example.test"],
		tokens: { [TOKEN]: {} },
	});
	db = openDb(":memory:");
	runMigrations(db);
	db.$client
		.prepare("UPDATE app_person SET email = ? WHERE kind = 'owner'")
		.run("sam@example.com");
	gateway = new Gateway({
		db,
		clock: () => T0,
		caddy: createMockCaddy(),
		units: createMockUnits(["neo-caddy.service"]),
		addresses: createMockAddresses({ tailscale: createMockTailscale() }),
		panelPort: 8080,
		issuer: "internal",
		acmeCa: "production",
		tokenFile: join(dir, "caddy", "cf-dns-token"),
		cloudflare: { api: fake.api },
		debounceMs: 1,
		probe: async () => null,
		visitorRequest: async () => null,
		appLoginSocket: "/run/neo/app-login.sock",
	});
	await gateway.configure({ names: NAMES, token: TOKEN });
	features = ["gateway", "app-login"];
	confirmed = false;
});

afterEach(async () => {
	gateway.stop();
	await fake.close();
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

const ctx = (over: Partial<Context> = {}): Context =>
	({
		session: { id: "s1", ownerId: "owner", expiresAt: T0 + 3_600_000 },
		ip: "192.168.1.9",
		network: "lan",
		peer: "127.0.0.1",
		forwardedProto: "https",
		listener: "internal",
		origin: "https://neo.lab.example.test",
		policy: { transportMode: () => "gateway" },
		services: { gateway },
		deps: {
			db,
			clock: () => T0,
			config: { features },
			auth: {
				isActive: () => true,
				consumeCritical: () => {
					if (!confirmed)
						throw new NeoError("FORBIDDEN", "Confirm with your password");
					confirmed = false;
				},
			},
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
		...over,
	}) as unknown as Context;

const guests = (over: Partial<Context> = {}) =>
	appRouter.createCaller(ctx(over)).guests;
const confirm = () => {
	confirmed = true;
};

const address = (owner: RouteOwner, label: string) =>
	new RouteStore(db, () => T0).put({
		owner,
		label,
		upstream: {
			host: "192.168.1.60",
			port: 80,
			scheme: "http",
			tlsInsecure: false,
		},
		access: { kind: "any" },
		auth: "login",
	}).id;
const immich = () =>
	address(
		{ kind: "machine", uuid: "00000000-0000-4000-8000-000000000001" },
		"immich",
	);
const grafana = () =>
	address(
		{ kind: "machine", uuid: "00000000-0000-4000-8000-000000000002" },
		"grafana",
	);
const vscode = () => address({ kind: "vscode", id: "a1b2c3d4e5f6" }, "code");

const ROBIN = { name: "Robin", email: "robin@example.com", shortName: "robin" };

async function added(apps: string[] = []) {
	confirm();
	return guests().add({ ...ROBIN, apps });
}
const secretOf = (url: string) => new URL(url).hash.slice(1);
const rows = () =>
	db
		.select()
		.from(appPerson)
		.all()
		.filter((row) => row.kind === "guest");

/** A passkey, a sign-in on the sign-in host and a grant for one address, as the guest's browser would have made them. */
function signedIn(personId: string, routeId: string) {
	const passkeyId = `key-${personId}`;
	db.insert(appPasskey)
		.values({
			id: passkeyId,
			personId,
			credentialId: "credential",
			publicKey: Buffer.from([1]),
			counter: 0,
			rpId: NAMES.base,
			name: "Phone",
			createdAt: T0,
		})
		.run();
	db.$client
		.prepare("UPDATE app_person SET state = 'active' WHERE id = ?")
		.run(personId);
	const made = createGuestSessions(db, () => T0).create({
		personId,
		passkeyId,
		network: "lan",
		userAgent: "Phone browser",
	});
	db.insert(appGrant)
		.values({
			id: "grant-1",
			tokenHash: "hash-of-the-grant",
			kind: "login",
			personId,
			guestSessionId: made.id,
			routeId,
			clientId: saveClient(
				db,
				T0,
				{ kind: "machine", uuid: "00000000-0000-4000-8000-000000000001" },
				{
					name: "Immich",
					policy: DEFAULT_LOGIN_POLICY,
					enabled: true,
				},
			),
			host: "immich.lab.example.test",
			subject: personId,
			network: "lan",
			createdAt: T0,
			expiresAt: T0 + 3_600_000,
			lastSeenAt: T0,
		} as typeof appGrant.$inferInsert)
		.run();
	return { passkeyId, session: made };
}

const refusedCalls = (id: string, app: string) => [
	["add", () => guests().add({ ...ROBIN, shortName: "kim", apps: [] })],
	["link", () => guests().link({ id })],
	["give", () => guests().give({ id, app })],
	["switchOn", () => guests().switchOn({ id })],
];

describe("guests from the panel", () => {
	test("adding, a new link, giving and switching on need the password", async () => {
		const app = immich();
		const { id } = await added();
		await guests().switchOff({ id });
		const before = JSON.stringify([rows(), db.select().from(appAccess).all()]);
		for (const [name, call] of refusedCalls(id, app) as Array<
			[string, () => Promise<unknown>]
		>)
			await expect(call(), name).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(JSON.stringify([rows(), db.select().from(appAccess).all()])).toBe(
			before,
		);
	});

	test("an API token and an Assistant run change nothing", async () => {
		const app = immich();
		const { id } = await added([app]);
		const { passkeyId } = signedIn(id, app);
		const before = () =>
			JSON.stringify([
				rows(),
				db.select().from(appAccess).all(),
				db.select().from(appSession).all(),
				db.select().from(appGrant).all(),
				db.select().from(appPasskey).all(),
			]);
		const was = before();
		for (const over of [
			{ assistant: { chatId: "chat" } },
			{ apiToken: { id: "t1", name: "script", risk: "critical" } },
			{
				session: {
					id: "s1",
					ownerId: "owner",
					expiresAt: T0 + 1,
					tokenId: "t1",
				},
			},
		] as unknown as Array<Partial<Context>>) {
			confirm();
			const call = guests(over);
			for (const attempt of [
				() => call.add({ ...ROBIN, shortName: "kim", apps: [] }),
				() => call.link({ id }),
				() => call.give({ id, app }),
				() => call.take({ id, app }),
				() => call.switchOff({ id }),
				() => call.switchOn({ id }),
				() => call.remove({ id }),
				() => call.undo({ id }),
				() => call.signOutEverywhere({ id }),
				() => call.signOutApp({ id, grant: "grant-1" }),
				() => call.removePasskey({ id, passkey: passkeyId }),
			])
				await expect(attempt()).rejects.toBeDefined();
			// and the owner's confirmation was not spent on it
			expect(confirmed).toBe(true);
		}
		expect(before()).toBe(was);
	});

	test("the link is returned once and no call shows it again", async () => {
		const made = await added();
		expect(GuestLink.parse(made)).toEqual(made);
		expect(made.url).toMatch(
			/^https:\/\/login\.lab\.example\.test\/invite#[A-Za-z0-9_-]{43}$/,
		);
		const secret = secretOf(made.url);
		expect(JSON.stringify(await guests().list())).not.toContain(secret);
		expect(JSON.stringify(db.select().from(audit).all())).not.toContain(secret);

		confirm();
		const again = await guests().link({ id: made.id });
		expect(again.id).toBe(made.id);
		expect(secretOf(again.url)).not.toBe(secret);
		expect(JSON.stringify(await guests().list())).not.toContain(
			secretOf(again.url),
		);
	});

	test("the list has apps, passkeys and where they are signed in", async () => {
		const app = immich();
		const { id } = await added([app]);
		const { passkeyId } = signedIn(id, app);
		const listed = z.array(GuestView).parse(await guests().list());
		expect(listed).toEqual([
			{
				id,
				shortName: "robin",
				email: "robin@example.com",
				displayName: "Robin",
				state: "active",
				createdAt: T0,
				stateSince: T0,
				apps: [app],
				inviteUntil: T0 + 3 * 24 * 3_600_000,
				passkeys: [
					{ id: passkeyId, name: "Phone", createdAt: T0, lastUsedAt: null },
				],
				signedIn: true,
				sessions: [
					{
						grant: "grant-1",
						app,
						userAgent: "Phone browser",
						network: "lan",
						since: T0,
					},
				],
			},
		]);
		expect(JSON.stringify(listed)).not.toMatch(/hash|credential|publicKey/i);

		await guests().remove({ id });
		expect(await guests().list()).toMatchObject([
			{ id, state: "removed", stateSince: T0, sessions: [] },
		]);
		await guests().undo({ id });
		expect((await guests().list())[0]?.state).toBe("off");
		confirm();
		await guests().switchOn({ id });
		// their passkeys went with the removal: they need a new link
		expect((await guests().list())[0]?.state).toBe("invited");
	});

	test("VS Code and the panel are not offered", async () => {
		const app = immich();
		const code = vscode();
		const offered = z.array(GuestAppChoice).parse(await guests().apps());
		expect(offered).toEqual([{ id: app, label: "immich", auth: "login" }]);
		const { id } = await added();
		confirm();
		await expect(guests().give({ id, app: code })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		// a saved server's VS Code is one more of them
		const server = address(
			{ kind: "vscode", id: "srv-0a1b2c3d" },
			"code-srv-0a1b2c3d",
		);
		confirm();
		await expect(guests().give({ id, app: server })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect((await guests().apps()).map((a) => a.id)).toEqual([app]);
		expect(db.select().from(appAccess).all()).toEqual([]);
	});

	test("a guest with apps is added with them; a wrong app adds nobody", async () => {
		const app = immich();
		const code = vscode();
		for (const wrong of ["nosuchaddress", code]) {
			confirm();
			await expect(
				guests().add({ ...ROBIN, apps: [app, wrong] }),
			).rejects.toBeDefined();
			expect(rows()).toEqual([]);
			expect(db.select().from(appAccess).all()).toEqual([]);
		}
		const other = grafana();
		const { id } = await added([app, other]);
		expect((await guests().list())[0]?.apps.sort()).toEqual(
			[app, other].sort(),
		);
		await guests().take({ id, app });
		expect((await guests().list())[0]?.apps).toEqual([other]);
	});

	/** `immich` and `grafana` lead to one app here; this address tells it who signed in. */
	const tellsAt = (machine: 1 | 2, label: string, portsConfirmed = true) =>
		saveClient(
			db,
			T0,
			{
				kind: "machine",
				uuid: `00000000-0000-4000-8000-00000000000${machine}`,
			},
			{
				name: label,
				policy: { ...DEFAULT_LOGIN_POLICY, tellApp: true },
				enabled: true,
				portsConfirmed,
			},
		);

	test("where the telling address is held, the refusal says what is so and names switching it off", async () => {
		immich();
		const other = grafana();
		const { id } = await added();
		// nobody has said yet that only neod reaches this machine
		tellsAt(1, "immich", false);
		confirm();
		await expect(guests().give({ id, app: other })).rejects.toThrow(
			'immich is set to tell the app who signed in. At grafana neod tells it no name, and it may treat a guest as its owner. Switch "Tell the app" on at grafana too, or switch "Tell the app" off at immich.',
		);
	});

	test("an address that tells nothing is not given beside one that tells the app", async () => {
		const app = immich();
		const other = grafana();
		tellsAt(1, "immich");
		const why =
			/At immich the app knows who is there\. At grafana neod tells it no name, and it may treat a guest as its owner\. Switch "Tell the app" on at grafana too\./;
		confirm();
		await expect(
			guests().add({ ...ROBIN, apps: [app, other] }),
		).rejects.toThrow(why);
		expect(rows()).toEqual([]);
		expect(db.select().from(appAccess).all()).toEqual([]);
		const { id } = await added([app]);
		confirm();
		await expect(guests().give({ id, app: other })).rejects.toThrow(why);
		expect((await guests().list())[0]?.apps).toEqual([app]);
		tellsAt(2, "grafana");
		confirm();
		await guests().give({ id, app: other });
		expect((await guests().list())[0]?.apps.sort()).toEqual(
			[app, other].sort(),
		);
	});

	test("a guest who has such an address is not switched on", async () => {
		immich();
		const other = grafana();
		const { id } = await added([other]);
		await guests().switchOff({ id });
		tellsAt(1, "immich");
		confirm();
		await expect(guests().switchOn({ id })).rejects.toThrow(
			/At immich the app knows who is there.*Switch "Tell the app" on at grafana too, or take grafana from them\./,
		);
		expect(rows()[0]?.state).toBe("off");
		await guests().take({ id, app: other });
		confirm();
		await guests().switchOn({ id });
		expect(rows()[0]?.state).not.toBe("off");
	});

	test("says that a public name behind Cloudflare Access exists, where one does", async () => {
		await added([immich()]);
		expect((await guests().list())[0]).not.toHaveProperty("behindAccess");
		const name = (id: string, mode: "public" | "access") =>
			db
				.insert(publicHostname)
				.values({
					id,
					kind: "machine",
					machineId: "0".repeat(32),
					hostname: `${id}.example.test`,
					zone: "example.test",
					port: 3000,
					access:
						mode === "public"
							? { mode }
							: { mode, emails: ["robin@example.com"] },
					createdAt: 1,
				})
				.run();
		name("open", "public");
		expect((await guests().list())[0]).not.toHaveProperty("behindAccess");
		name("films", "access");
		expect((await guests().list())[0]).toMatchObject({ behindAccess: true });
	});

	test("taking, switching off and signing out need no password and end at once", async () => {
		const app = immich();
		const { id } = await added([app]);
		signedIn(id, app);
		await expect(
			guests().signOutApp({ id, grant: "no-such" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await guests().signOutApp({ id, grant: "grant-1" });
		expect(db.select().from(appGrant).all()).toEqual([]);
		expect(db.select().from(appSession).all()).toHaveLength(1);
		// no app is open, but the sign-in at the sign-in page stands: the list says so
		expect((await guests().list())[0]).toMatchObject({
			signedIn: true,
			sessions: [],
		});
		await guests().signOutEverywhere({ id });
		expect(db.select().from(appSession).all()).toEqual([]);
		expect((await guests().list())[0]).not.toHaveProperty("signedIn");
	});

	test("removing a passkey, also the last one, ends what was signed in with it", async () => {
		const app = immich();
		const { id } = await added([app]);
		const { passkeyId } = signedIn(id, app);
		await expect(
			guests().removePasskey({ id, passkey: "no-such" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await guests().removePasskey({ id, passkey: passkeyId });
		expect(db.select().from(appPasskey).all()).toEqual([]);
		expect(db.select().from(appSession).all()).toEqual([]);
		expect(db.select().from(appGrant).all()).toEqual([]);
	});

	test("a right on a name that is switched off is listed, and can be taken", async () => {
		const blog = { kind: "stack", id: "blog" } as const;
		const app = address(blog, "blog");
		const { id } = await added([app]);
		new RouteStore(db, () => T0).remove(blog);
		const [listed] = await guests().list();
		expect(listed?.apps).toEqual([]);
		expect(listed?.away).toEqual([{ key: "stack:blog:", name: "blog" }]);
		await expect(
			guests().take({ id, away: "stack:other:" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await guests().take({ id, away: "stack:blog:" });
		expect((await guests().list())[0]?.away).toBeUndefined();
		expect(db.select().from(appAccess).all()).toEqual([]);
	});

	test("after a restore, switching a guest on answers with the passkeys the backup had", async () => {
		const app = immich();
		const { id } = await added([app]);
		const { passkeyId } = signedIn(id, app);
		db.$client
			.prepare(
				"UPDATE app_person SET state = 'off', restored_at = ? WHERE id = ?",
			)
			.run(T0, id);
		expect((await guests().list())[0]?.fromBackup).toBe(true);
		confirm();
		expect(await guests().switchOn({ id })).toEqual({
			ok: true,
			fromBackup: [
				{ id: passkeyId, name: "Phone", createdAt: T0, lastUsedAt: null },
			],
		});
		expect((await guests().list())[0]?.fromBackup).toBeUndefined();
		confirm();
		expect(await guests().switchOn({ id })).toEqual({ ok: true });
	});

	test("the audit says who did it and names nobody", async () => {
		const app = immich();
		const { id } = await added([app]);
		await guests().remove({ id });
		const written = db
			.select()
			.from(audit)
			.all()
			.filter((row) => row.action.startsWith("guest."));
		expect(written.map((row) => [row.action, row.actor, row.ip])).toEqual([
			["guest.added", "owner", "192.168.1.9"],
			["guest.app.given", "owner", "192.168.1.9"],
			["guest.removed", "owner", "192.168.1.9"],
		]);
		expect(JSON.stringify(written)).not.toMatch(/robin/i);
	});

	test("without the feature or without names every call is unavailable", async () => {
		const app = immich();
		const { id } = await added([app]);
		const all = () => [
			() => guests().list(),
			() => guests().apps(),
			() => guests().add({ ...ROBIN, shortName: "kim", apps: [] }),
			() => guests().link({ id }),
			() => guests().give({ id, app }),
			() => guests().take({ id, app }),
			() => guests().switchOff({ id }),
			() => guests().switchOn({ id }),
			() => guests().remove({ id }),
			() => guests().undo({ id }),
			() => guests().signOutEverywhere({ id }),
			() => guests().signOutApp({ id, grant: "g" }),
			() => guests().removePasskey({ id, passkey: "p" }),
		];
		features = ["gateway"];
		for (const call of all()) {
			confirm();
			await expect(call()).rejects.toMatchObject({
				code: "SERVICE_UNAVAILABLE",
			});
		}
		features = ["gateway", "app-login"];
		db.$client.prepare("DELETE FROM setting WHERE key = 'gateway'").run();
		for (const call of all()) {
			confirm();
			await expect(call()).rejects.toMatchObject({
				code: "SERVICE_UNAVAILABLE",
			});
		}
	});
});
