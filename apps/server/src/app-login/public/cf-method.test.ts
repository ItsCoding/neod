import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createMockAddresses,
	createMockCaddy,
	createMockTailscale,
	createMockUnits,
} from "@neo/host";
import { NeoError } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeCloudflare,
	type FakeCloudflareOptions,
	type FakeIdp,
	type FakeToken,
	startFakeCloudflare,
} from "../../../../../tests/fakes/fake-cloudflare.js";
import { CloudflareService } from "../../cloudflare/service.js";
import { readCloudflareSettings } from "../../cloudflare/settings.js";
import type { Context } from "../../context.js";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { audit, setting } from "../../db/schema.js";
import { Gateway } from "../../gateway/service.js";
import { appRouter } from "../../routers/index.js";
import { SecretStore } from "../../secrets/store.js";
import { loginMethodAttention } from "./cf-method.js";
import { createOidcClients } from "./clients.js";
import { createRecords } from "./records.js";

// The login method neod makes in the owner's Cloudflare account, against a fake Cloudflare that holds others: whatever
// neod does, those stay byte for byte as they were.

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const NAMES = { base: "example.test", sub: "lab" };
const PANEL = "https://neo.lab.example.test";
const HOST = "signin.example.test";
const T0 = 1_800_000_000_000;
/** The time as the sign-in sees it; a test may move it. */
let at = T0;
const KEY = "signin-cloudflare-method";
const NARROW = "Access: Identity Providers: Edit";
const WIDE = "Access: Organizations, Identity Providers, and Groups: Edit";

let dir: string;
let fake: FakeCloudflare;
let db: ReturnType<typeof openDb>;
let gateway: Gateway;
let cloudflare: CloudflareService;
let confirmed: boolean;
let host: string | null;
/** The entries of the account that are not neod's, as they were at the start. */
let others: string;
let otherIds: string[];
const dataKey = randomBytes(32);

async function start(
	options: {
		token?: Partial<FakeToken>;
		idps?: FakeCloudflareOptions["idps"];
	} = {},
) {
	at = T0;
	dir = mkdtempSync(join(tmpdir(), "neo-cf-method-"));
	fake = await startFakeCloudflare({
		zones: [NAMES.base],
		tokens: { [TOKEN]: options.token ?? {} },
		idps: options.idps ?? "full",
	});
	db = openDb(join(dir, "neo.db"));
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
	cloudflare = new CloudflareService({
		db,
		secrets: new SecretStore(db, dataKey, () => T0),
		clock: () => at,
		gateway: { names: () => NAMES },
		refreshTunnel: async () => {},
		api: fake.api,
		certsUrl: fake.certs,
		caddyPort: 8444,
		stacks: { byName: () => null, byId: () => null, list: () => [] },
		sleep: async () => {},
		audit: () => {},
		onError: () => {},
	});
	await cloudflare.setToken(TOKEN);
	confirmed = false;
	host = HOST;
	otherIds = fake.idps.map((i) => i.id);
	others = JSON.stringify(fake.idps);
}

beforeEach(() => start());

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
		origin: PANEL,
		policy: { transportMode: () => "gateway" },
		services: { gateway, cloudflare },
		deps: {
			db,
			dataKey,
			clock: () => at,
			config: { features: ["gateway", "app-login", "app-login.provider"] },
			signIn: { hostname: () => host },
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

const calls = (over: Partial<Context> = {}) =>
	appRouter.createCaller(ctx(over)).signInProvider;
/** The next call that asks for the password gets it. */
const sure = (over: Partial<Context> = {}) => {
	confirmed = true;
	return calls(over);
};

const addCloudflare = (team = fake.team) =>
	sure().clientAddCloudflare({ team });

const setUp = async (id: string) => {
	const seen = await calls().cloudflareApplications();
	return sure().cloudflareSetUp({
		id,
		seen: seen.accepting.map((a) => a.id),
		partial: !seen.complete,
	});
};

/** A Cloudflare app at neod and the login method for it. */
const made = async () => {
	const app = await addCloudflare();
	await setUp(app.id);
	return { app, entry: mine() as FakeIdp };
};

/** The entries the fake did not have at the start. */
const added = () => fake.idps.filter((i) => !otherIds.includes(i.id));
const mine = () => added()[0];
const untouched = () =>
	expect(JSON.stringify(fake.idps.filter((i) => otherIds.includes(i.id)))).toBe(
		others,
	);
const writes = () =>
	fake.requests.filter(
		(r) => r.method !== "GET" && r.path.includes("identity_providers"),
	);
const record = () =>
	db.select().from(setting).where(eq(setting.key, KEY)).get()?.value as
		| Record<string, unknown>
		| undefined;
const patchRecord = (change: Record<string, unknown>) =>
	db
		.update(setting)
		.set({ value: { ...record(), ...change } })
		.where(eq(setting.key, KEY))
		.run();
const stored = (id: string) =>
	new SecretStore(db, dataKey, () => T0)
		.get(`app-login/client/${id}`)
		?.reveal();
const attention = () => loginMethodAttention(db, at);
/** What neod gives the public sign-in for the app. */
const given = (id: string) =>
	createOidcClients(
		db,
		new SecretStore(db, dataKey, () => at),
		() => at,
		createRecords(db, () => at),
	).metadata(id);

describe("setting it up", () => {
	test("makes one login method with neod's values and leaves the others as they are", async () => {
		const app = await addCloudflare();
		expect((await calls().cloudflareMethod())?.state).toBe("not-set-up");

		const after = await setUp(app.id);

		expect(added()).toHaveLength(1);
		const entry = mine() as FakeIdp;
		expect(entry.type).toBe("oidc");
		expect(entry.name).toMatch(/^neod \S/);
		expect(entry.config).toEqual({
			client_id: app.id,
			client_secret: app.secret,
			auth_url: `https://${HOST}/authorize`,
			token_url: `https://${HOST}/token`,
			certs_url: `https://${HOST}/jwks`,
			pkce_enabled: true,
			scopes: ["openid", "email", "profile"],
			claims: ["preferred_username", "groups"],
			email_claim_name: "email",
		});
		expect(after).toMatchObject({
			state: "ready",
			byNeod: true,
			app: app.id,
			fields: [],
			held: null,
			waiting: false,
			problem: null,
		});
		untouched();
	});

	test("the secret is in no answer and in no line of the activity log", async () => {
		const app = await addCloudflare();
		const answers = [
			await setUp(app.id),
			await calls().cloudflareMethod(),
			await calls().cloudflareApplications(),
			await calls().status(),
		];
		const rest = JSON.stringify([
			answers,
			db.select().from(audit).all(),
			db.select().from(setting).all(),
		]);
		expect(rest).not.toContain(app.secret);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((a) => a.action),
		).toContain("signin.cloudflare.created");
	});

	test("asks for the password, and an API token or the Assistant cannot", async () => {
		const app = await addCloudflare();
		const input = { id: app.id, seen: [], partial: false };
		await expect(calls().cloudflareSetUp(input)).rejects.toThrow(/password/);
		await expect(calls().cloudflareForget()).rejects.toThrow(/password/);
		for (const over of [
			{ apiToken: { id: "t1" } },
			{ assistant: { sessionId: "s1" } },
		] as unknown as Partial<Context>[]) {
			for (const run of [
				() => sure(over).cloudflareSetUp(input),
				() => sure(over).cloudflareRepair({}),
				() => sure(over).cloudflareRemove({}),
				() => calls(over).cloudflareForget(),
				() => calls(over).cloudflareMethod(),
				() => calls(over).cloudflareApplications(),
			])
				await expect(run()).rejects.toThrow(/password/);
		}
		expect(writes()).toHaveLength(0);
	});

	test("without the right it says which one, where, and what else it allows, and keeps nothing", async () => {
		const app = await addCloudflare();
		const token = fake.tokens.get(TOKEN) as FakeToken;
		token.idpEdit = false;

		const refused = await setUp(app.id).catch((e: Error) => e.message);

		for (const word of [NARROW, WIDE, "API Tokens", "take", "organisation"])
			expect(refused).toContain(word);
		expect(added()).toHaveLength(0);
		expect(record()).toBeUndefined();

		token.idpEdit = true;
		expect((await setUp(app.id))?.state).toBe("ready");
	});

	test("names the applications that accept every login method, and waits for the owner to see them", async () => {
		const app = await addCloudflare();
		const open = (id: string, name: string, type: string, idps: string[]) =>
			fake.apps.set(id, {
				id,
				aud: id,
				name,
				domain: `${id}.example.test`,
				type,
				session_duration: "24h",
				allowed_idps: idps,
				policies: [],
			});
		open("wiki", "Wiki", "self_hosted", []);
		open("named", "Named", "self_hosted", [otherIds[0] as string]);
		open("link", "Link", "bookmark", []);

		const seen = await calls().cloudflareApplications();
		expect(seen.complete).toBe(true);
		expect(seen.accepting.map((a) => a.name)).toEqual(["Wiki"]);

		// one more since the owner looked
		open("late", "Late", "self_hosted", []);
		await expect(
			sure().cloudflareSetUp({ id: app.id, seen: ["wiki"], partial: false }),
		).rejects.toThrow(/changed/);
		expect(added()).toHaveLength(0);

		const before = JSON.stringify([...fake.apps.values()]);
		await setUp(app.id);
		expect(added()).toHaveLength(1);
		expect(JSON.stringify([...fake.apps.values()])).toBe(before);
	});

	test("says when it cannot read all applications, and the owner's OK has to say it too", async () => {
		const app = await addCloudflare();
		fake.failNext.push(
			...[1, 2, 3, 4].map(() => ({ method: "GET", path: "/access/apps" })),
		);
		const seen = await calls().cloudflareApplications();
		expect(seen).toMatchObject({ complete: false, accepting: [] });

		fake.failNext.push(
			...[1, 2, 3, 4].map(() => ({ method: "GET", path: "/access/apps" })),
		);
		await expect(
			sure().cloudflareSetUp({ id: app.id, seen: [], partial: false }),
		).rejects.toThrow(/changed/);

		fake.failNext.push(
			...[1, 2, 3, 4].map(() => ({ method: "GET", path: "/access/apps" })),
		);
		const after = await sure().cloudflareSetUp({
			id: app.id,
			seen: [],
			partial: true,
		});
		expect(after?.state).toBe("ready");
	});

	test("needs the sign-in page online and an app of this account's team", async () => {
		const app = await addCloudflare();
		host = null;
		await expect(setUp(app.id)).rejects.toThrow(/online/);
		host = HOST;
		const other = await addCloudflare("another-team");
		await expect(setUp(other.id)).rejects.toThrow(/team/);
		expect(writes()).toHaveLength(0);
	});

	test("two clicks at once make one", async () => {
		const app = await addCloudflare();
		const input = { id: app.id, seen: [], partial: false };
		// both clicks come with their own confirmation
		const both = ctx();
		both.deps.auth.consumeCritical = () => {};
		const caller = appRouter.createCaller(both).signInProvider;
		await Promise.all([
			caller.cloudflareSetUp(input),
			caller.cloudflareSetUp(input),
		]);
		expect(added()).toHaveLength(1);
		expect(writes()).toHaveLength(1);
	});

	test("an answer lost after Cloudflare made it: the one that is there is taken, no second", async () => {
		const app = await addCloudflare();
		fake.failAfter.push({ method: "POST", path: "/identity_providers" });
		const after = await setUp(app.id);
		expect(after?.state).toBe("ready");
		expect(added()).toHaveLength(1);
	});

	test("lost and unreadable, then neod restarts: the next click finds it", async () => {
		const app = await addCloudflare();
		fake.failAfter.push({ method: "POST", path: "/identity_providers" });
		// the look right after fails too
		const seen = await calls().cloudflareApplications();
		const real = cloudflare.withAccess.bind(cloudflare);
		cloudflare.withAccess = (need, run) =>
			real(need, (d) =>
				run({
					...d,
					client: {
						call: async (method, path, opts) => {
							const out = await d.client
								.call(method, path, opts)
								.catch((error: unknown) => {
									if (method === "POST")
										fake.failNext.push(
											...[1, 2, 3, 4].map(() => ({
												method: "GET",
												path: "/identity_providers",
											})),
										);
									throw error;
								});
							return out as never;
						},
					},
				}),
			);
		await expect(
			sure().cloudflareSetUp({
				id: app.id,
				seen: seen.accepting.map((a) => a.id),
				partial: false,
			}),
		).rejects.toThrow(/did not confirm/);
		cloudflare.withAccess = real;
		expect(added()).toHaveLength(1);
		expect((await calls().cloudflareMethod())?.state).toBe("unfinished");

		await setUp(app.id);
		expect(added()).toHaveLength(1);
		expect((await calls().cloudflareMethod())?.state).toBe("ready");
	});

	test("one made by hand is never taken over", async () => {
		const app = await addCloudflare();
		fake.idps.push({
			id: "0".repeat(32),
			name: "By hand",
			type: "oidc",
			config: { client_id: app.id, auth_url: `https://${HOST}/authorize` },
		});
		const before = JSON.stringify(fake.idps);

		expect((await calls().cloudflareMethod())?.state).toBe("by-hand");
		await expect(setUp(app.id)).rejects.toThrow(/by hand/);
		await expect(sure().cloudflareRepair({})).rejects.toThrow();
		await expect(sure().cloudflareRemove({})).rejects.toThrow();
		expect(JSON.stringify(fake.idps)).toBe(before);
		expect(writes()).toHaveLength(0);
	});

	test("an installation that never chose a default keeps the one it had", async () => {
		await fake.close();
		gateway.stop();
		db.$client.close();
		await start({ idps: "otp" });
		await calls().cloudflareMethod();
		await made();
		expect(readCloudflareSettings(db).idps.defaultIds).toEqual(otherIds);
	});
});

describe("what is at Cloudflare", () => {
	test("changed there: the fields are named, without a value, and Repair puts neod's back", async () => {
		const { app, entry } = await made();
		entry.name = "Renamed";
		entry.config = {
			...entry.config,
			token_url: "https://evil.example.com/token",
			pkce_enabled: false,
			claims: ["groups"],
		};

		const state = await calls().cloudflareMethod();
		expect(state?.state).toBe("changed");
		expect(state?.fields).toEqual(["Name", "Token URL", "PKCE", "OIDC claims"]);
		expect(JSON.stringify(state)).not.toContain("evil.example.com");

		expect((await sure().cloudflareRepair({}))?.state).toBe("ready");
		expect(mine()?.id).toBe(entry.id);
		expect(mine()?.config).toMatchObject({
			client_secret: app.secret,
			token_url: `https://${HOST}/token`,
			pkce_enabled: true,
			claims: ["preferred_username", "groups"],
		});
		untouched();
	});

	test("gone there: said so, and setting it up again makes it anew", async () => {
		const { app, entry } = await made();
		fake.idps.splice(fake.idps.indexOf(entry), 1);
		expect((await calls().cloudflareMethod())?.state).toBe("gone");
		await expect(sure().cloudflareRepair({})).rejects.toThrow(/gone/);
		await setUp(app.id);
		expect(added()).toHaveLength(1);
		expect(mine()?.id).not.toBe(entry.id);
	});

	test("an entry that lost neod's app ID is not neod's to change any more", async () => {
		const { app, entry } = await made();
		entry.config = { ...entry.config, client_id: "somebody-elses" };
		const before = JSON.stringify(fake.idps);
		const sent = writes().length;

		expect((await calls().cloudflareMethod())?.state).toBe("not-ours");
		await expect(sure().cloudflareRepair({})).rejects.toThrow();
		await expect(sure().cloudflareRemove({})).rejects.toThrow();
		await expect(sure().clientNewSecret({ id: app.id })).rejects.toThrow(
			"no login method of neod’s",
		);
		expect(JSON.stringify(fake.idps)).toBe(before);
		expect(writes()).toHaveLength(sent);

		await sure().cloudflareForget();
		expect(record()).toBeUndefined();
		expect(JSON.stringify(fake.idps)).toBe(before);
	});

	test("an answer neod does not understand is an error, never 'set up'", async () => {
		await made();
		fake.failNext.push(
			...[1, 2, 3, 4].map(() => ({
				method: "GET",
				path: "/identity_providers",
			})),
		);
		const state = await calls().cloudflareMethod();
		expect(state).toMatchObject({ state: "unknown", byNeod: true });
		expect(state?.problem).toBeTruthy();
	});

	test("in another Cloudflare account nothing is changed", async () => {
		await made();
		patchRecord({ accountId: "f".repeat(32) });
		const sent = writes().length;
		expect((await calls().cloudflareMethod())?.state).toBe("other-account");
		await expect(sure().cloudflareRepair({})).rejects.toThrow(/account/);
		await expect(sure().cloudflareRemove({})).rejects.toThrow(/account/);
		expect(writes()).toHaveLength(sent);
	});

	test("with nothing of Cloudflare's to show, Cloudflare is not asked", async () => {
		const asked = fake.requests.length;
		expect(await calls().cloudflareMethod()).toBeNull();
		expect(fake.requests.length).toBe(asked);
	});
});

describe("a new secret", () => {
	test("goes to Cloudflare at once and is not shown", async () => {
		const { app } = await made();
		const answer = await sure().clientNewSecret({ id: app.id });
		expect(answer).toEqual({ secret: null, applied: true, problem: null });
		const now = stored(app.id);
		expect(now).not.toBe(app.secret);
		expect(mine()?.config?.client_secret).toBe(now);
		expect(
			JSON.stringify([answer, db.select().from(audit).all()]),
		).not.toContain(now);
		untouched();
	});

	test("Cloudflare cannot take it: the old one stays, the page and the overview say so, Repair sends it", async () => {
		const { app } = await made();
		(fake.tokens.get(TOKEN) as FakeToken).idpEdit = false;

		const answer = await sure().clientNewSecret({ id: app.id });

		expect(answer).toMatchObject({ secret: null, applied: false });
		expect(answer.problem).toContain(NARROW);
		expect(stored(app.id)).toBe(app.secret);
		expect(mine()?.config?.client_secret).toBe(app.secret);
		expect(await calls().cloudflareMethod()).toMatchObject({
			waiting: true,
			unsure: null,
		});
		// a refusal: only the one in use is right
		expect(given(app.id)?.client_secret_next).toBeUndefined();
		expect(attention()).toMatchObject([
			{ id: "app-login-cloudflare-secret", level: "warn" },
		]);

		(fake.tokens.get(TOKEN) as FakeToken).idpEdit = true;
		expect((await sure().cloudflareRepair({}))?.waiting).toBe(false);
		expect(stored(app.id)).not.toBe(app.secret);
		expect(mine()?.config?.client_secret).toBe(stored(app.id));
		expect(attention()).toEqual([]);
	});

	test("taken at Cloudflare but the answer is lost: Repair brings both to the same one", async () => {
		const { app } = await made();
		fake.failAfter.push(
			...[1, 2, 3, 4].map(() => ({
				method: "PUT",
				path: "/identity_providers",
			})),
		);
		const answer = await sure().clientNewSecret({ id: app.id });
		expect(answer.applied).toBe(false);
		expect(stored(app.id)).toBe(app.secret);

		await sure().cloudflareRepair({});
		expect(mine()?.config?.client_secret).toBe(stored(app.id));
		expect(stored(app.id)).not.toBe(app.secret);
	});

	test("neod stopped between storing a new secret and sending it: the overview says so", async () => {
		const { app } = await made();
		new SecretStore(db, dataKey, () => T0).put(
			`app-login/client/${app.id}/next`,
			"left-waiting",
		);
		expect(attention()).toHaveLength(1);
		expect(await calls().cloudflareMethod()).toMatchObject({
			waiting: true,
			unsure: null,
		});
		// never sent, so it is not one neod accepts
		expect(given(app.id)?.client_secret_next).toBeUndefined();
	});

	test("a secret left waiting does not come back after one made by hand", async () => {
		const { app } = await made();
		(fake.tokens.get(TOKEN) as FakeToken).idpEdit = false;
		await sure().clientNewSecret({ id: app.id });
		(fake.tokens.get(TOKEN) as FakeToken).idpEdit = true;
		// the login method is gone at Cloudflare and neod forgets it, then the app's secret is renewed by hand
		fake.idps.splice(fake.idps.indexOf(mine() as FakeIdp), 1);
		await sure().cloudflareForget();
		const byHand = await sure().clientNewSecret({ id: app.id });
		await setUp(app.id);
		expect(mine()?.config?.client_secret).toBe(byHand.secret);
	});

	test("remove clicked twice removes once", async () => {
		await made();
		const both = ctx();
		both.deps.auth.consumeCritical = () => {};
		const caller = appRouter.createCaller(both).signInProvider;
		await Promise.all([
			caller.cloudflareRemove({}),
			caller.cloudflareRemove({}),
		]);
		expect(added()).toHaveLength(0);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.filter((a) => a.action === "signin.cloudflare.removed"),
		).toHaveLength(1);
	});

	test("an app set up by hand shows its secret as before", async () => {
		const app = await addCloudflare();
		const answer = await sure().clientNewSecret({ id: app.id });
		expect(answer.secret).toBe(stored(app.id));
		expect(writes()).toHaveLength(0);
	});
});

describe("after a restore, and on a second server", () => {
	for (const [held, mark] of [
		// what `auth/sign-outs.ts` writes into the restored database
		["restore", { afterRestore: true }],
		["other-server", { machine: "another-machine" }],
	] as const) {
		test(`${held}: nothing at Cloudflare changes without the owner's yes`, async () => {
			const { app } = await made();
			const before = JSON.stringify(fake.idps);
			patchRecord(mark);

			expect((await calls().cloudflareMethod())?.held).toBe(held);
			await expect(sure().clientNewSecret({ id: app.id })).rejects.toThrow(
				/Repair/,
			);
			await expect(sure().cloudflareRepair({})).rejects.toThrow();
			await expect(sure().cloudflareRemove({})).rejects.toThrow();
			expect(JSON.stringify(fake.idps)).toBe(before);
			expect(stored(app.id)).toBe(app.secret);

			const after = await sure().cloudflareRepair({ takeOver: true });
			expect(after).toMatchObject({ state: "ready", held: null });
			untouched();
		});
	}
});

describe("a copy that only knows neod asked for it", () => {
	for (const [held, mark] of [
		["restore", { afterRestore: true }],
		["other-server", { machine: "another-machine" }],
	] as const) {
		test(`${held}: setting up takes nothing over and writes nothing`, async () => {
			const { app } = await made();
			// as if the answer had been lost on the first server and the database copied then
			patchRecord({ idpId: null, ...mark });
			const before = JSON.stringify(fake.idps);
			const sent = writes().length;

			await expect(setUp(app.id)).rejects.toThrow(/does not take it over/);
			expect(JSON.stringify(fake.idps)).toBe(before);
			expect(writes()).toHaveLength(sent);
			expect(record()).toMatchObject({ idpId: null });
		});
	}
});

describe("removing it", () => {
	const naming = (id: string, name: string, idps: string[]) =>
		fake.apps.set(id, {
			id,
			aud: id,
			name,
			domain: `${id}.example.test`,
			type: "self_hosted",
			session_duration: "24h",
			allowed_idps: idps,
			policies: [],
		});
	/** Every page of the application list fails, retries included. */
	const noList = () =>
		fake.failNext.push(
			...[1, 2, 3, 4].map(() => ({ method: "GET", path: "/access/apps" })),
		);

	test("removes neod's and nothing else", async () => {
		const { entry } = await made();
		naming("uses", "Uses it", [entry.id, otherIds[0] as string]);
		expect(await calls().cloudflareApplications()).toMatchObject({
			naming: [{ id: "uses", name: "Uses it" }],
			only: [],
		});
		await expect(calls().cloudflareRemove({})).rejects.toThrow(/password/);

		expect(await sure().cloudflareRemove({})).toEqual({
			removed: true,
			reason: null,
		});

		expect(added()).toHaveLength(0);
		expect(record()).toBeUndefined();
		untouched();
	});

	test("refused while an application names only this method, which it then names", async () => {
		const { entry } = await made();
		naming("wiki", "Team wiki", [entry.id]);
		// a method that is gone does not count as another one
		naming("files", "Files", [entry.id, "f".repeat(32)]);
		const apps = JSON.stringify([...fake.apps.values()]);
		expect((await calls().cloudflareApplications()).only).toEqual([
			{ id: "wiki", name: "Team wiki" },
			{ id: "files", name: "Files" },
		]);

		const refused = await sure()
			.cloudflareRemove({})
			.catch((e: Error) => e.message);

		for (const word of ["Team wiki", "Files", "Choose another method"])
			expect(refused).toContain(word);
		expect(added()).toHaveLength(1);
		expect(record()).toBeDefined();
		expect(JSON.stringify([...fake.apps.values()])).toBe(apps);
		expect(writes().filter((r) => r.method === "DELETE")).toHaveLength(0);
	});

	test("refused when the applications cannot all be read, and says why", async () => {
		await made();
		noList();
		await expect(sure().cloudflareRemove({})).rejects.toThrow(
			/could not read all your applications/,
		);
		expect(added()).toHaveLength(1);
		expect(record()).toBeDefined();
	});

	for (const [why, spoil, word] of [
		[
			"an application names only it",
			(id: string) => naming("wiki", "Team wiki", [id]),
			"Team wiki",
		],
		["the applications cannot be read", () => noList(), "could not read all"],
	] as const) {
		test(`with the app or the page going, it stays at Cloudflare where ${why}`, async () => {
			const { app, entry } = await made();
			spoil(entry.id);

			const answer = await sure().cloudflareRemove({ orKeep: true });

			expect(answer.removed).toBe(false);
			expect(answer.reason).toContain(word);
			expect(added()).toHaveLength(1);
			// neod's own side goes all the same, and the method is still neod's to remove
			await calls().clientRemove({ id: app.id });
			expect(await calls().cloudflareMethod()).toMatchObject({
				orphan: true,
				byNeod: true,
			});
		});
	}

	test("with the app or the page going, it goes too where nothing stands against it", async () => {
		await made();
		expect(await sure().cloudflareRemove({ orKeep: true })).toEqual({
			removed: true,
			reason: null,
		});
		expect(added()).toHaveLength(0);
	});

	test("the app removed here first: it can still be removed there", async () => {
		const { app } = await made();
		await calls().clientRemove({ id: app.id });
		expect(await calls().cloudflareMethod()).toMatchObject({
			orphan: true,
			byNeod: true,
		});
		await sure().cloudflareRemove({});
		expect(added()).toHaveLength(0);
		untouched();
	});

	test("an answer lost after Cloudflare removed it is not a failure", async () => {
		await made();
		fake.failAfter.push(
			...[1, 2, 3, 4].map(() => ({
				method: "DELETE",
				path: "/identity_providers",
			})),
		);
		await sure().cloudflareRemove({});
		expect(added()).toHaveLength(0);
		expect(record()).toBeUndefined();
	});
});

describe("a new secret whose arrival neod does not know", () => {
	const DAY = 24 * 3_600_000;
	const DOUBT = "does not know whether Cloudflare has the new secret";
	const PUT = { method: "PUT", path: "/identity_providers" };
	/** Every try of the next write is carried out and its answer lost. */
	const lose = () => fake.failAfter.push(PUT, PUT, PUT, PUT);
	const theirs = () => mine()?.config?.client_secret as string;
	const token = () => fake.tokens.get(TOKEN) as FakeToken;
	const state = () => calls().cloudflareMethod();

	test("is neither taken nor refused: both are right until Repair, then only the new one", async () => {
		const { app } = await made();
		lose();
		const answer = await sure().clientNewSecret({ id: app.id });
		const sent = theirs();

		expect(answer).toMatchObject({ secret: null, applied: false });
		expect(answer.problem).toContain(DOUBT);
		expect(given(app.id)).toMatchObject({
			client_secret: app.secret,
			client_secret_next: sent,
		});
		expect(await state()).toMatchObject({
			waiting: true,
			unsure: "both",
			problem: null,
		});
		expect(attention()).toMatchObject([
			{
				title: "neod does not know whether Cloudflare has the new secret",
				detail: expect.stringContaining("at most 24 hours"),
			},
		]);
		expect(
			JSON.stringify([answer, attention(), db.select().from(audit).all()]),
		).not.toContain(sent);

		await sure().cloudflareRepair({});

		expect(theirs()).toBe(sent);
		expect(given(app.id)?.client_secret).toBe(sent);
		expect(given(app.id)?.client_secret_next).toBeUndefined();
		expect(await state()).toMatchObject({ waiting: false, unsure: null });
		expect(attention()).toEqual([]);
	});

	test("for a day: then only the old one is right and the overview asks for Repair", async () => {
		const { app } = await made();
		lose();
		await sure().clientNewSecret({ id: app.id });

		at = T0 + DAY - 1;
		expect(given(app.id)?.client_secret_next).toBe(theirs());
		at = T0 + DAY;
		expect(given(app.id)?.client_secret).toBe(app.secret);
		expect(given(app.id)?.client_secret_next).toBeUndefined();
		// gone for good: a clock set back brings nothing back
		expect(await state()).toMatchObject({ waiting: false, unsure: "old" });
		at = T0 + 3_600_000;
		expect(given(app.id)?.client_secret_next).toBeUndefined();
		expect(await state()).toMatchObject({ waiting: false, unsure: "old" });
		expect(attention()).toMatchObject([
			{ detail: expect.stringContaining("Signing in may fail.") },
		]);
	});

	test("another lost answer does not start the day again", async () => {
		const { app } = await made();
		lose();
		await sure().clientNewSecret({ id: app.id });
		at = T0 + DAY - 3_600_000;
		lose();
		await expect(sure().cloudflareRepair({})).rejects.toThrow(DOUBT);
		at = T0 + DAY + 3_600_000;
		expect(given(app.id)?.client_secret_next).toBeUndefined();
	});

	test("it is marked before it is sent: a neod that stops on the way is not sure either", async () => {
		const { app } = await made();
		let during: string | undefined;
		fake.failAfter.push({
			...PUT,
			done: () => {
				during = given(app.id)?.client_secret_next;
			},
		});
		await sure().clientNewSecret({ id: app.id });
		expect(during).toBe(theirs());
	});

	test("a refusal after a lost answer says nothing about the first try", async () => {
		const { app } = await made();
		fake.failAfter.push({
			...PUT,
			done: () => {
				token().idpEdit = false;
			},
		});
		const answer = await sure().clientNewSecret({ id: app.id });

		expect(answer.applied).toBe(false);
		expect(await state()).toMatchObject({ unsure: "both" });
		expect(given(app.id)?.client_secret_next).toBe(theirs());
	});

	test("nor does a later refusal undo what is not known", async () => {
		const { app } = await made();
		lose();
		await sure().clientNewSecret({ id: app.id });
		token().idpEdit = false;
		await expect(sure().cloudflareRepair({})).rejects.toThrow(NARROW);
		expect(given(app.id)?.client_secret_next).toBe(theirs());
		token().idpEdit = true;
		await sure().cloudflareRepair({});
		expect(given(app.id)?.client_secret).toBe(theirs());
	});

	test("no second new one until the first is settled", async () => {
		const { app } = await made();
		lose();
		await sure().clientNewSecret({ id: app.id });
		const sent = theirs();
		await expect(sure().clientNewSecret({ id: app.id })).rejects.toThrow(
			"Press Repair first",
		);
		expect(given(app.id)?.client_secret_next).toBe(sent);
	});

	test("forgetting the login method ends it", async () => {
		const { app } = await made();
		lose();
		await sure().clientNewSecret({ id: app.id });
		await sure().cloudflareForget();
		expect(given(app.id)?.client_secret).toBe(app.secret);
		expect(given(app.id)?.client_secret_next).toBeUndefined();
	});
});

/** The login method's calls, with something that happens after the click and before neod's turn at Cloudflare. */
const meanwhile = (
	happens: () => void,
	as: (accountId: string) => string = (id) => id,
): Partial<Context> => ({
	services: {
		gateway,
		cloudflare: {
			signInHostname: () => null,
			keepDefaultIdps: cloudflare.keepDefaultIdps.bind(cloudflare),
			readAccess: cloudflare.readAccess.bind(cloudflare),
			withAccess: (need: never, run: (d: never) => Promise<unknown>) =>
				cloudflare.withAccess(need, (d) => {
					happens();
					return run({ ...d, accountId: as(d.accountId) } as never);
				}),
		},
	} as unknown as Context["services"],
});

describe("what changes while a new secret waits its turn", () => {
	test("the key's account: nothing is sent and the old secret stays", async () => {
		const { app } = await made();
		const before = writes().length;
		const answer = await sure(
			meanwhile(
				() => {},
				() => "another-account",
			),
		).clientNewSecret({ id: app.id });

		expect(answer).toMatchObject({ applied: false });
		expect(answer.problem).toContain("another Cloudflare account");
		expect(stored(app.id)).toBe(app.secret);
		expect(writes()).toHaveLength(before);
	});

	test("neod's note is gone: it does not say that Cloudflare has it", async () => {
		const { app } = await made();
		await expect(
			sure(
				meanwhile(() => db.delete(setting).where(eq(setting.key, KEY)).run()),
			).clientNewSecret({ id: app.id }),
		).rejects.toThrow("meanwhile");
	});
});

describe("asked for, never heard of again, and different there", () => {
	test("is not said to be removed: neod leaves it, says why, and can forget it", async () => {
		const app = await addCloudflare();
		fake.failAfter.push({ method: "POST", path: "/identity_providers" });
		const real = cloudflare.withAccess.bind(cloudflare);
		cloudflare.withAccess = (need, run) =>
			real(need, (d) =>
				run({
					...d,
					client: {
						call: async (method, path, opts) => {
							const out = await d.client
								.call(method, path, opts)
								.catch((error: unknown) => {
									if (method === "POST")
										fake.failNext.push(
											...[1, 2, 3, 4].map(() => ({
												method: "GET",
												path: "/identity_providers",
											})),
										);
									throw error;
								});
							return out as never;
						},
					},
				}),
			);
		await expect(setUp(app.id)).rejects.toThrow(/did not confirm/);
		cloudflare.withAccess = real;
		(mine() as FakeIdp).name = "renamed at Cloudflare";

		expect(await calls().cloudflareMethod()).toMatchObject({
			state: "by-hand",
			byNeod: true,
		});
		expect(await sure().cloudflareRemove({ orKeep: true })).toEqual({
			removed: false,
			reason: expect.stringContaining("cannot tell"),
		});
		await expect(sure().cloudflareRemove({})).rejects.toThrow("cannot tell");
		expect(added()).toHaveLength(1);
		expect(record()).toBeDefined();

		await sure().cloudflareForget();
		expect(record()).toBeUndefined();
		expect(added()).toHaveLength(1);
	});
});

describe("reading what is there", () => {
	test("does not wait behind a write that Cloudflare is slow to answer, nor hold one up", async () => {
		await made();
		let release = () => {};
		const slow = cloudflare.withAccess(
			["access_org_read"],
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
				}),
		);
		const late = new Promise((_, reject) =>
			setTimeout(() => reject(new Error("waited for the write")), 2_000),
		);
		try {
			await Promise.race([calls().cloudflareMethod(), late]);
			await Promise.race([calls().cloudflareApplications(), late]);
		} finally {
			release();
			await slow;
		}
	});

	test("a note neod cannot read is said, not hidden, and can be forgotten", async () => {
		await made();
		db.update(setting)
			.set({ value: { broken: true } })
			.where(eq(setting.key, KEY))
			.run();

		expect(await calls().cloudflareMethod()).toMatchObject({
			state: "unknown",
			byNeod: true,
			problem: expect.stringContaining("cannot read what it stored"),
		});
		expect(added()).toHaveLength(1);

		await sure().cloudflareForget();
		expect(record()).toBeUndefined();
		expect(added()).toHaveLength(1);
		untouched();
	});
});

describe("the activity log", () => {
	test("says where Repair and Remove were done although neod was holding back", async () => {
		await made();
		const lines = (action: string) =>
			db
				.select()
				.from(audit)
				.all()
				.filter((a) => a.action === `signin.cloudflare.${action}`);
		patchRecord({ afterRestore: true });
		await sure().cloudflareRepair({ takeOver: true });
		expect(lines("repaired")[0]?.detail).toMatchObject({ takeOver: true });
		await sure().cloudflareRepair({});
		expect(lines("repaired")[1]?.detail ?? {}).not.toHaveProperty("takeOver");
		patchRecord({ afterRestore: true });
		await sure().cloudflareRemove({ takeOver: true });
		expect(lines("removed")[0]?.detail).toMatchObject({ takeOver: true });
	});
});

describe("removed", () => {
	test("is not said where Cloudflare answered but neod could not see that it is gone", async () => {
		await made();
		const real = cloudflare.withAccess.bind(cloudflare);
		cloudflare.withAccess = (need, run) =>
			real(need, (d) =>
				run({
					...d,
					client: {
						call: async (method, path, opts) => {
							const out = await d.client.call(method, path, opts);
							if (method === "DELETE")
								fake.failNext.push(
									...[1, 2, 3, 4].map(() => ({
										method: "GET",
										path: "/identity_providers",
									})),
								);
							return out as never;
						},
					},
				}),
			);
		await expect(sure().cloudflareRemove({})).rejects.toThrow();
		cloudflare.withAccess = real;
		expect(record()).toBeDefined();

		// the next click sees that it is
		expect(await sure().cloudflareRemove({})).toMatchObject({ removed: true });
		expect(record()).toBeUndefined();
	});
});

describe("what keeps neod from writing", () => {
	const elsewhere = "f".repeat(32);

	test("setting up over a note of another account", async () => {
		const app = await addCloudflare();
		await setUp(app.id);
		patchRecord({ accountId: elsewhere, idpId: null });
		const before = writes().length;
		await expect(setUp(app.id)).rejects.toThrow("another Cloudflare account");
		expect(writes()).toHaveLength(before);
		expect(record()?.accountId).toBe(elsewhere);
	});

	test("a new secret for one made in another account", async () => {
		const { app } = await made();
		patchRecord({ accountId: elsewhere });
		const before = writes().length;
		await expect(sure().clientNewSecret({ id: app.id })).rejects.toThrow(
			"another Cloudflare account",
		);
		expect(writes()).toHaveLength(before);
		expect(stored(app.id)).toBe(app.secret);
		expect(given(app.id)?.client_secret).toBe(app.secret);
	});

	test("Repair, where what is stored changed while it waited", async () => {
		await made();
		const before = writes().length;
		await expect(
			sure(meanwhile(() => patchRecord({ idpId: "another" }))).cloudflareRepair(
				{},
			),
		).rejects.toThrow("changed meanwhile");
		expect(writes()).toHaveLength(before);
	});

	test("Repair of one Cloudflare holds read-only", async () => {
		await made();
		Object.assign(mine() as FakeIdp, { read_only: true });
		const before = writes().length;
		await expect(sure().cloudflareRepair({})).rejects.toThrow("read-only");
		expect(writes()).toHaveLength(before);
	});
});

describe("what the owner added at Cloudflare", () => {
	test("is named before a Repair or a new secret drops it, without its values", async () => {
		await made();
		expect((await calls().cloudflareMethod())?.added).toEqual([]);
		const entry = mine() as FakeIdp;
		Object.assign(entry.config as object, {
			directory_id: "directory-value",
			support_groups: true,
			// what Cloudflare may answer for a setting nobody switched on
			public_client: false,
			conditional_access_enabled: null,
			prompt: "",
		});
		Object.assign(entry, {
			scim_config: { enabled: true, secret: "scim-secret-value" },
		});

		const answer = await calls().cloudflareMethod();

		expect(answer?.added).toEqual(["SCIM", "directory_id", "support_groups"]);
		expect(JSON.stringify(answer)).not.toContain("directory-value");
		expect(JSON.stringify(answer)).not.toContain("scim-secret-value");
	});

	test("SCIM that is off is not named", async () => {
		await made();
		Object.assign(mine() as FakeIdp, { scim_config: { enabled: false } });
		expect((await calls().cloudflareMethod())?.added).toEqual([]);
	});
});

// neod keeps this name while the login method stands.
describe("the name neod keeps for the login method", () => {
	const REMOVE = "Remove the login method from Cloudflare first";
	beforeEach(async () => {
		await cloudflare.createTunnel("neo-host");
	});

	test("is not given to anything else while the method stands", async () => {
		await made();
		await expect(cloudflare.publishDrop("signin")).rejects.toThrow(REMOVE);
		expect(cloudflare.dropHostname()).toBeNull();
		// another name is as free as before, and the sign-in itself may come back
		await expect(cloudflare.publishDrop("drop")).resolves.toContain("drop.");
		await expect(cloudflare.publishSignIn("signin")).resolves.toBe(HOST);
	});

	test("is free once the method is removed here", async () => {
		await made();
		await sure().cloudflareRemove({});
		await expect(cloudflare.publishDrop("signin")).resolves.toBe(HOST);
	});

	test("is free once it is seen to be gone at Cloudflare", async () => {
		await made();
		fake.idps.splice(fake.idps.indexOf(mine() as FakeIdp), 1);
		await expect(cloudflare.publishDrop("signin")).resolves.toBe(HOST);
	});

	test("is held while neod cannot see whether it is gone", async () => {
		await made();
		fake.failNext.push(
			...[1, 2, 3, 4].map(() => ({
				method: "GET",
				path: "/identity_providers",
			})),
		);
		await expect(cloudflare.publishDrop("signin")).rejects.toThrow(REMOVE);
	});

	test("is held for a note of another account, which neod cannot see into", async () => {
		await made();
		patchRecord({ accountId: "f".repeat(32) });
		await expect(cloudflare.publishDrop("signin")).rejects.toThrow(REMOVE);
	});

	test("both names are held after a move whose answer was lost", async () => {
		await made();
		host = "moved.example.test";
		fake.failAfter.push(
			...[1, 2, 3, 4].map(() => ({
				method: "PUT",
				path: "/identity_providers",
			})),
		);
		await expect(sure().cloudflareRepair({})).rejects.toThrow();
		await expect(cloudflare.publishDrop("signin")).rejects.toThrow(REMOVE);
		await expect(cloudflare.publishDrop("moved")).rejects.toThrow(REMOVE);
	});

	test("a move Cloudflare refused holds only the old name", async () => {
		await made();
		host = "moved.example.test";
		(fake.tokens.get(TOKEN) as FakeToken).idpEdit = false;
		await expect(sure().cloudflareRepair({})).rejects.toThrow();
		await expect(cloudflare.publishDrop("moved")).resolves.toContain("moved.");
	});
});

describe("the panel's public name and the login method's", () => {
	test("moving it there is refused before the old name is taken away", async () => {
		await cloudflare.accessDefaults({
			teamDomain: fake.team,
			sessionDuration: "24h",
			defaultEmails: ["sam@example.com"],
		});
		await cloudflare.createTunnel("neo-host");
		const panel = (label: string) =>
			cloudflare.panel({
				enabled: true,
				label,
				zone: NAMES.base,
				emails: ["sam@example.com"],
				idpIds: [otherIds[0] as string],
			});
		await panel("front");
		await made();
		await expect(panel("signin")).rejects.toThrow(
			"Remove the login method from Cloudflare first",
		);
		expect((await cloudflare.status()).panel.hostname).toBe(
			`front.${NAMES.base}`,
		);
	});
});

describe("after the day", () => {
	const DAY = 24 * 3_600_000;
	const lose = () =>
		fake.failAfter.push(
			...[1, 2, 3, 4].map(() => ({
				method: "PUT",
				path: "/identity_providers",
			})),
		);

	test("Repair puts the one in use back, even where nobody had looked yet, and that settles it", async () => {
		const { app } = await made();
		lose();
		await sure().clientNewSecret({ id: app.id });
		at = T0 + DAY + 1;

		await sure().cloudflareRepair({});

		expect(mine()?.config?.client_secret).toBe(app.secret);
		expect(given(app.id)?.client_secret).toBe(app.secret);
		expect(await calls().cloudflareMethod()).toMatchObject({
			waiting: false,
			unsure: null,
		});
		expect(attention()).toEqual([]);
	});

	test("removing the method settles it too", async () => {
		const { app } = await made();
		lose();
		await sure().clientNewSecret({ id: app.id });
		at = T0 + DAY + 1;
		expect(given(app.id)?.client_secret_next).toBeUndefined();

		await sure().cloudflareRemove({});

		expect((await calls().cloudflareMethod())?.unsure).toBeNull();
	});
});

/** Set up with the answer to the POST and the look after it lost: asked for, and never heard of. */
async function unheard(set: () => Promise<unknown>) {
	fake.failAfter.push({ method: "POST", path: "/identity_providers" });
	const real = cloudflare.withAccess.bind(cloudflare);
	cloudflare.withAccess = (need, run) =>
		real(need, (d) =>
			run({
				...d,
				client: {
					call: async (method, path, opts) =>
						(await d.client.call(method, path, opts).catch((error: unknown) => {
							if (method === "POST")
								fake.failNext.push(
									...[1, 2, 3, 4].map(() => ({
										method: "GET",
										path: "/identity_providers",
									})),
								);
							throw error;
						})) as never,
				},
			}),
		);
	await expect(set()).rejects.toThrow(/did not confirm/);
	cloudflare.withAccess = real;
}

describe("setting it up again with a new secret that waits", () => {
	/** A new secret Cloudflare refused, and then the entry is deleted there. */
	const waiting = async () => {
		const { app } = await made();
		const token = fake.tokens.get(TOKEN) as FakeToken;
		token.idpEdit = false;
		await sure().clientNewSecret({ id: app.id });
		token.idpEdit = true;
		fake.idps.splice(fake.idps.indexOf(mine() as FakeIdp), 1);
		return { app, token };
	};

	test("a lost answer leaves it unsure: both are right", async () => {
		const { app } = await waiting();
		await unheard(() => setUp(app.id));
		expect(given(app.id)).toMatchObject({
			client_secret: app.secret,
			client_secret_next: mine()?.config?.client_secret,
		});
		expect(await calls().cloudflareMethod()).toMatchObject({
			unsure: "both",
		});
	});

	test("a plain no from Cloudflare leaves only the one in use", async () => {
		const { app, token } = await waiting();
		token.idpEdit = false;
		await expect(setUp(app.id)).rejects.toThrow(NARROW);
		expect(given(app.id)?.client_secret_next).toBeUndefined();
		expect(await calls().cloudflareMethod()).toMatchObject({ unsure: null });
	});
});

describe("a new secret where there is no login method of neod's to give it to", () => {
	test.each([
		[
			"it is gone",
			() => fake.idps.splice(fake.idps.indexOf(mine() as FakeIdp), 1),
		],
		[
			"the one there has another app ID",
			() => Object.assign(mine()?.config as object, { client_id: "other" }),
		],
	])("%s: it says so and nothing changes", async (_why, happen) => {
		const { app } = await made();
		happen();
		const before = writes().length;
		await expect(sure().clientNewSecret({ id: app.id })).rejects.toThrow(
			"no login method of neod’s",
		);
		expect(stored(app.id)).toBe(app.secret);
		expect(given(app.id)?.client_secret).toBe(app.secret);
		expect(await calls().cloudflareMethod()).toMatchObject({ waiting: false });
		expect(writes()).toHaveLength(before);
	});
});

describe("the names neod keeps", () => {
	test("are those the method may point at, not the page's name of today", async () => {
		await made();
		expect((await calls().cloudflareMethod())?.keeps).toEqual([HOST]);
		host = null;
		expect((await calls().cloudflareMethod())?.keeps).toEqual([HOST]);
		host = "moved.example.test";
		fake.failAfter.push(
			...[1, 2, 3, 4].map(() => ({
				method: "PUT",
				path: "/identity_providers",
			})),
		);
		await expect(sure().cloudflareRepair({})).rejects.toThrow();
		expect((await calls().cloudflareMethod())?.keeps).toEqual([
			HOST,
			"moved.example.test",
		]);
	});

	test("with a note neod cannot read, no new name is given", async () => {
		await cloudflare.createTunnel("neo-host");
		await made();
		db.update(setting)
			.set({ value: { broken: true } })
			.where(eq(setting.key, KEY))
			.run();
		await expect(cloudflare.publishDrop("drop")).rejects.toThrow(
			"let neod forget it",
		);
		await sure().cloudflareForget();
		await expect(cloudflare.publishDrop("drop")).resolves.toContain("drop.");
	});

	// the catalog asks first and the publish step again: both come to the same answer
	const REFUSED = "Remove the login method from Cloudflare first";
	const agree = async (given: boolean) => {
		await cloudflare.createTunnel("neo-host");
		if (!given) {
			await expect(cloudflare.assertNameFree("signin")).rejects.toThrow(
				REFUSED,
			);
			await expect(cloudflare.publishDrop("signin")).rejects.toThrow(REFUSED);
			return;
		}
		await expect(cloudflare.assertNameFree("signin")).resolves.toBeUndefined();
		await expect(cloudflare.publishDrop("signin")).resolves.toBe(HOST);
	};
	const noLook = () =>
		fake.failNext.push(
			...[1, 2, 3, 4, 5, 6, 7, 8].map(() => ({
				method: "GET",
				path: "/identity_providers",
			})),
		);
	/** The call that makes it fails unclearly and made nothing: a note stays, no login method. */
	const madeNothing = async () => {
		const app = await addCloudflare();
		fake.failNext.push({ method: "POST", path: "/identity_providers" });
		await expect(setUp(app.id)).rejects.toThrow(/did not confirm/);
		expect(added()).toHaveLength(0);
		expect(record()?.idpId).toBeNull();
	};

	test("the first check of a name knows them too", async () => {
		await made();
		await agree(false);
		await expect(cloudflare.assertNameFree("drop")).resolves.toBeUndefined();
	});

	test("the first check gives a name whose method is gone", async () => {
		await made();
		fake.idps.splice(fake.idps.indexOf(mine() as FakeIdp), 1);
		await agree(true);
	});

	test("the first check gives the name where setting up made nothing", async () => {
		await madeNothing();
		expect(await calls().cloudflareMethod()).toMatchObject({
			state: "not-set-up",
			byNeod: true,
		});
		await agree(true);
	});

	test("the refusal says where the way out is, also with the sign-in switched off", async () => {
		await made();
		await expect(cloudflare.assertNameFree("signin")).rejects.toThrow(
			"Settings > Cloudflare while that is switched off",
		);
	});

	test("a new secret for one never made names a way out that is there", async () => {
		await madeNothing();
		const app = (await calls().cloudflareMethod())?.app as string;
		await expect(sure().clientNewSecret({ id: app })).rejects.toThrow(
			"let neod forget it",
		);
	});

	test("in doubt both refuse", async () => {
		await madeNothing();
		noLook();
		await agree(false);
	});
});

describe("reading with a key that was checked a while ago", () => {
	test("does not check it again, which would write beside the writes", async () => {
		await made();
		at = T0 + 3 * 3_600_000;
		const before = fake.requests.length;
		await calls().cloudflareMethod();
		await calls().cloudflareApplications();
		expect(
			fake.requests.slice(before).filter((r) => r.path.includes("verify")),
		).toEqual([]);
	});
});

// "Press Repair" is said where there is a Repair button, and nowhere else.
describe("the button that is named", () => {
	const lose = (method: "PUT" | "POST", times: number) =>
		fake.failAfter.push(
			...Array.from({ length: times }, () => ({
				method,
				path: "/identity_providers",
			})),
		);
	const drop = () => fake.idps.splice(fake.idps.indexOf(mine() as FakeIdp), 1);
	const said = () => attention()[0]?.detail ?? "";
	/** A new secret Cloudflare refused: it waits, and neod is sure that the old one is there. */
	const refused = async () => {
		const { app } = await made();
		const token = fake.tokens.get(TOKEN) as FakeToken;
		token.idpEdit = false;
		await sure().clientNewSecret({ id: app.id });
		token.idpEdit = true;
		return app;
	};

	test("the overview cannot tell which one is there, so it names none", async () => {
		const app = await refused();
		drop();
		expect(said()).not.toMatch(/press Repair/i);
		expect(said()).toContain("Sign-in from outside");

		await unheard(() => setUp(app.id));
		expect(await calls().cloudflareMethod()).toMatchObject({
			state: "unfinished",
			unsure: "both",
		});
		expect(said()).not.toMatch(/press Repair/i);
		expect(said()).toContain("at most 24 hours");
	});

	test("a lost answer while taking over the one neod asked for", async () => {
		const app = await refused();
		drop();
		await unheard(() => setUp(app.id));
		lose("PUT", 4);
		await expect(setUp(app.id)).rejects.toThrow("Press Set it up again");
	});

	test("no further new secret where the entry is gone: Set it up again", async () => {
		const { app } = await made();
		lose("PUT", 4);
		await sure().clientNewSecret({ id: app.id });
		drop();
		await expect(sure().clientNewSecret({ id: app.id })).rejects.toThrow(
			"Press Set it up again first",
		);
	});

	test("nor where neod holds back and the entry is gone", async () => {
		const { app } = await made();
		drop();
		patchRecord({ afterRestore: true });
		await expect(sure().clientNewSecret({ id: app.id })).rejects.toThrow(
			"Press Set it up again",
		);
	});
});

describe("two new secrets at once where the entry is gone", () => {
	test("neither says that Cloudflare has it", async () => {
		const { app } = await made();
		fake.idps.splice(fake.idps.indexOf(mine() as FakeIdp), 1);
		const both = ctx();
		both.deps.auth.consumeCritical = () => {};
		const caller = appRouter.createCaller(both).signInProvider;

		const answers = await Promise.allSettled([
			caller.clientNewSecret({ id: app.id }),
			caller.clientNewSecret({ id: app.id }),
		]);

		expect(answers.map((a) => a.status)).toEqual(["rejected", "rejected"]);
		expect(stored(app.id)).toBe(app.secret);
	});
});
