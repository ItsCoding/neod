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
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { createSoftAuthenticator } from "../../test/webauthn.js";
import { createRecords } from "../app-login/public/records.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appPasskey, appPerson, audit, passkey } from "../db/schema.js";
import { Gateway } from "../gateway/service.js";
import { appRouter } from "./index.js";

// What the owner does with the sign-in from outside: what needs the password, who may call, and where a secret appears.

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const NAMES = { base: "example.test", sub: "lab" };
const PANEL = "https://neo.lab.example.test";
const T0 = 1_800_000_000_000;
const APP = {
	name: "Photos",
	redirectUris: ["https://photos.example.test/callback"],
};

let dir: string;
let fake: FakeCloudflare;
let db: ReturnType<typeof openDb>;
let gateway: Gateway;
let features: string[];
let confirmed: boolean;
let name: string | null;
const dataKey = randomBytes(32);

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-signin-router-"));
	fake = await startFakeCloudflare({
		zones: ["example.test"],
		tokens: { [TOKEN]: {} },
	});
	db = openDb(":memory:");
	runMigrations(db);
	db.$client
		.prepare("UPDATE app_person SET email = ? WHERE kind = 'owner'")
		.run("sam@example.com");
	db.insert(appPerson)
		.values({
			id: "guest-robin",
			kind: "guest",
			shortName: "robin",
			email: "robin@example.com",
			state: "active",
			createdAt: 1,
			updatedAt: 1,
		})
		.run();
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
	features = ["gateway", "app-login", "app-login.provider"];
	confirmed = false;
	name = "signin.example.test";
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
		origin: PANEL,
		policy: { transportMode: () => "gateway" },
		services: { gateway },
		deps: {
			db,
			dataKey,
			clock: () => T0,
			config: { features },
			signIn: { hostname: () => name },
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
const confirm = () => {
	confirmed = true;
};
const NOT_CONFIRMED = /Confirm with your password/;

const added = async () => {
	confirm();
	return calls().clientAdd(APP);
};

/** An outside passkey, made as the panel would. */
async function makePasskey() {
	const device = createSoftAuthenticator();
	confirm();
	const options = await calls().ownerPasskeyOptions();
	const made = await calls().ownerPasskeyAdd({
		name: "Laptop",
		response: device.register(options as never, { origin: PANEL }) as never,
	});
	return { device, ...made };
}

describe("the sign-in from outside in the panel", () => {
	test("status says the name, the three addresses, the apps without their secrets and the passkeys", async () => {
		const app = await added();
		await makePasskey();
		const status = await calls().status();
		expect(status).toMatchObject({
			name: "signin.example.test",
			issuer: "https://signin.example.test",
			authorizeUrl: "https://signin.example.test/authorize",
			tokenUrl: "https://signin.example.test/token",
			keysUrl: "https://signin.example.test/jwks",
			apps: [{ id: app.id, name: "Photos", people: [] }],
			passkeys: [{ name: "Laptop" }],
		});
		expect(JSON.stringify(status)).not.toContain(app.secret);
		name = null;
		await expect(calls().status()).resolves.toMatchObject({
			name: null,
			issuer: null,
			authorizeUrl: null,
		});
	});

	test("each call that lets more in asks for the password", async () => {
		const app = await added();
		for (const [call, run] of [
			["clientAdd", () => calls().clientAdd(APP)],
			["clientAddCloudflare", () => calls().clientAddCloudflare({ team: "t" })],
			["clientNewSecret", () => calls().clientNewSecret({ id: app.id })],
			[
				"clientGive",
				() => calls().clientGive({ id: app.id, persons: ["guest-robin"] }),
			],
			["ownerPasskeyOptions", () => calls().ownerPasskeyOptions()],
		] as const)
			await expect(run(), call).rejects.toThrow(NOT_CONFIRMED);
		expect((await calls().status()).apps).toHaveLength(1);
	});

	test("taking away needs no password, and ends what was open", async () => {
		const app = await added();
		confirm();
		await calls().clientGive({ id: app.id, persons: ["guest-robin"] });
		const records = createRecords(db, () => T0);
		const holds = () => records.find("AccessToken", "t") !== null;
		const signIn = () =>
			records.upsert(
				"AccessToken",
				"t",
				{ accountId: "guest-robin", clientId: app.id },
				300,
			);
		signIn();
		await calls().clientTake({ id: app.id, person: "guest-robin" });
		expect(holds()).toBe(false);
		signIn();
		await calls().signOutPerson({ person: "guest-robin" });
		expect(holds()).toBe(false);
		signIn();
		await calls().clientRemove({ id: app.id });
		expect(holds()).toBe(false);
		expect((await calls().status()).apps).toEqual([]);
	});

	test("an API token and an Assistant run change nothing", async () => {
		const app = await added();
		for (const over of [
			{ apiToken: { id: "t1" } },
			{ assistant: { sessionId: "s1" } },
		] as unknown as Partial<Context>[]) {
			confirm();
			const caller = calls(over);
			for (const run of [
				() => caller.clientAdd(APP),
				() => caller.clientRemove({ id: app.id }),
				() => caller.clientTake({ id: app.id, person: "guest-robin" }),
				() => caller.signOutPerson({ person: "guest-robin" }),
				() => caller.ownerPasskeyOptions(),
				() => caller.ownerPasskeyRemove({ id: "x" }),
				() => caller.clientNewSecret({ id: app.id }),
				() => caller.cloudflareMethod(),
				() => caller.cloudflareApplications(),
				() => caller.cloudflareSetUp({ id: app.id, seen: [], partial: false }),
				() => caller.cloudflareRepair({}),
				() => caller.cloudflareRemove({}),
				() => caller.cloudflareForget(),
			])
				await expect(run()).rejects.toThrow();
		}
		expect((await calls().status()).apps).toHaveLength(1);
	});

	test("a secret is in the answer that made it and in no other, and in no line of the activity log", async () => {
		const app = await added();
		confirm();
		const cloudflare = await calls().clientAddCloudflare({ team: "home" });
		confirm();
		const next = await calls().clientNewSecret({ id: app.id });
		expect(next.secret).not.toBe(app.secret);
		const rest = JSON.stringify([
			await calls().status(),
			db.select().from(audit).all(),
		]);
		for (const secret of [app.secret, cloudflare.secret, next.secret])
			expect(rest).not.toContain(secret);
		expect((await calls().status()).apps[1]?.redirectUris).toEqual([
			"https://home.cloudflareaccess.com/cdn-cgi/access/callback",
		]);
	});

	test("an outside passkey needs the password, the panel's origin and the session that asked", async () => {
		const device = createSoftAuthenticator();
		await expect(
			calls().ownerPasskeyAdd({
				name: "Laptop",
				response: { id: "x", response: {} } as never,
			}),
		).rejects.toThrow(/start again/i);
		confirm();
		const options = await calls().ownerPasskeyOptions();
		const response = device.register(options as never, {
			origin: PANEL,
		}) as never;
		const other = {
			session: { id: "s2", ownerId: "owner", expiresAt: T0 + 3_600_000 },
		} as Partial<Context>;
		await expect(
			calls(other).ownerPasskeyAdd({ name: "Laptop", response }),
		).rejects.toThrow(/start again/i);
		await calls().ownerPasskeyAdd({ name: "Laptop", response });
		// the ceremony is used up
		await expect(
			calls().ownerPasskeyAdd({ name: "Laptop", response }),
		).rejects.toThrow(/start again/i);

		confirm();
		const again = await calls().ownerPasskeyOptions();
		await expect(
			calls().ownerPasskeyAdd({
				name: "Phone",
				response: createSoftAuthenticator().register(again as never, {
					origin: "https://login.lab.example.test",
				}) as never,
			}),
		).rejects.toThrow(/not accepted/);
	});

	test("the outside passkey is not a panel passkey, and it can be removed", async () => {
		const made = await makePasskey();
		expect(db.select().from(passkey).all()).toEqual([]);
		const kept = db.select().from(appPasskey).all();
		expect(kept).toHaveLength(1);
		expect(
			db
				.select()
				.from(appPerson)
				.where(eq(appPerson.id, kept[0]?.personId as string))
				.get()?.kind,
		).toBe("owner");
		await calls().ownerPasskeyRemove({ id: made.passkeyId });
		expect(db.select().from(appPasskey).all()).toEqual([]);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((row) => row.action),
		).toEqual(
			expect.arrayContaining([
				"signin.passkey.added",
				"signin.passkey.removed",
			]),
		);
	});

	test("publishing the name asks for the password, taking it down does not", async () => {
		const asked: string[] = [];
		const cloudflare = {
			signInHostname: () => null,
			publishSignIn: async (label: string) => {
				asked.push(`publish ${label}`);
				return `${label}.example.test`;
			},
			unpublishSignIn: async () => {
				asked.push("unpublish");
			},
		};
		const over = {
			services: { gateway, cloudflare },
		} as unknown as Partial<Context>;
		await expect(calls(over).publish({ label: "signin" })).rejects.toThrow(
			NOT_CONFIRMED,
		);
		expect(asked).toEqual([]);
		confirm();
		await expect(calls(over).publish({ label: "signin" })).resolves.toEqual({
			name: "signin.example.test",
		});
		await calls(over).unpublish();
		expect(asked).toEqual(["publish signin", "unpublish"]);
		await expect(calls().unpublish()).rejects.toThrow(/Cloudflare tunnel/);
	});

	test("without the feature nothing is given, and what takes away still works", async () => {
		const app = await added();
		const { passkeyId } = await makePasskey();
		const asked: string[] = [];
		const cloudflare = {
			signInHostname: () => null,
			unpublishSignIn: async () => {
				asked.push("unpublish");
			},
		};
		const over = {
			services: { gateway, cloudflare },
		} as unknown as Partial<Context>;
		for (const off of [["gateway", "app-login"], ["gateway"]]) {
			features = off;
			confirm();
			await expect(calls().clientAdd(APP)).rejects.toThrow(
				/app-login\.provider/,
			);
			confirm();
			await expect(calls().ownerPasskeyOptions()).rejects.toThrow(
				/app-login\.provider/,
			);
			await expect(calls().status()).resolves.toMatchObject({ enabled: false });
		}
		await calls(over).unpublish();
		expect(asked).toEqual(["unpublish"]);
		await calls().signOutPerson({ person: "guest-robin" });
		await calls().clientTake({ id: app.id, person: "guest-robin" });
		await calls().ownerPasskeyRemove({ id: passkeyId });
		await calls().clientRemove({ id: app.id });
		expect((await calls().status()).apps).toEqual([]);
	});

	test("one confirmation gives an app to several guests, all of them or none", async () => {
		const app = await added();
		db.insert(appPerson)
			.values({
				id: "guest-kim",
				kind: "guest",
				shortName: "kim",
				email: "kim@example.com",
				state: "active",
				createdAt: 2,
				updatedAt: 2,
			})
			.run();
		confirm();
		await expect(
			calls().clientGive({ id: app.id, persons: ["guest-kim", "nobody"] }),
		).rejects.toThrow(/no such person/);
		expect((await calls().status()).apps[0]?.people).toEqual([]);
		confirm();
		await calls().clientGive({
			id: app.id,
			persons: ["guest-robin", "guest-kim"],
		});
		expect((await calls().status()).apps[0]?.people.sort()).toEqual([
			"guest-kim",
			"guest-robin",
		]);
	});

	test("status says where the public name is, where the panel is and whether a name is stuck", async () => {
		await expect(calls().status()).resolves.toMatchObject({
			base: "example.test",
			panel: PANEL,
			broken: null,
		});
		name = null;
		const cloudflare = {
			signInHostname: () => null,
			signInBroken: () => "signin.example.test",
		};
		await expect(
			calls({ services: { gateway, cloudflare } as never }).status(),
		).resolves.toMatchObject({ name: null, broken: "signin.example.test" });
	});

	test("status says what the settings page needs: the owner's e-mail, a restore, which app is Cloudflare", async () => {
		await added();
		confirm();
		await calls().clientAddCloudflare({ team: "example-team" });
		await makePasskey();
		const before = await calls().status();
		expect(before).toMatchObject({
			enabled: true,
			ownerEmail: true,
			restoredAt: null,
			checked: null,
			passkeys: [{ name: "Laptop", waiting: false, lastUsedAt: null }],
			apps: [{ name: "Photos", cloudflare: false }, { cloudflare: true }],
		});
		db.update(appPerson)
			.set({ email: "", restoredAt: T0 + 1 })
			.where(eq(appPerson.kind, "owner"))
			.run();
		await expect(calls().status()).resolves.toMatchObject({
			ownerEmail: false,
			restoredAt: T0 + 1,
			passkeys: [{ waiting: true }],
		});
		// as neod stores "none"
		db.update(appPerson)
			.set({ email: null })
			.where(eq(appPerson.kind, "owner"))
			.run();
		await expect(calls().status()).resolves.toMatchObject({
			ownerEmail: false,
		});
		await expect(calls().ownerPasskeysConfirm()).rejects.toThrow(NOT_CONFIRMED);
		confirm();
		await calls().ownerPasskeysConfirm();
		await expect(calls().status()).resolves.toMatchObject({
			restoredAt: null,
			passkeys: [{ waiting: false }],
		});
	});

	test("check asks the public name and keeps what it found, with the time", async () => {
		const fetched: string[] = [];
		vi.stubGlobal("fetch", async (url: string) => {
			fetched.push(url);
			return new Response("{}", { status: url.endsWith("/jwks") ? 502 : 200 });
		});
		await expect(calls().check()).resolves.toEqual({
			at: T0,
			ok: false,
			problem: "https://signin.example.test/jwks: 502",
		});
		expect(fetched).toEqual([
			"https://signin.example.test/.well-known/openid-configuration",
			"https://signin.example.test/jwks",
		]);
		await expect(calls().status()).resolves.toMatchObject({
			checked: { at: T0, ok: false },
		});
		name = null;
		await expect(calls().check()).rejects.toThrow(/not published/);
		vi.unstubAllGlobals();
	});
});
