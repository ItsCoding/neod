import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import {
	CloudflareService,
	type CloudflareServiceOptions,
	TOKEN_SECRET,
} from "../cloudflare/service.js";
import {
	readCloudflareSettings,
	writeCloudflareSettings,
} from "../cloudflare/settings.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { appPublic, publicHostname } from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import { AUD_RETRY_MS, publicName } from "./public-names.js";

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const BASE = "example.test";

let fake: FakeCloudflare;
let db: Db;
let secrets: SecretStore;
let svc: CloudflareService;
let now: number;

function build(extra: Partial<CloudflareServiceOptions> = {}) {
	const stacks = [
		{ id: "stack000001a", name: "music", autoDeploy: { mode: "manual" } },
	];
	return new CloudflareService({
		db,
		secrets,
		clock: () => now,
		gateway: { names: () => ({ base: BASE, sub: "lab" }) },
		refreshTunnel: async () => {},
		api: fake.api,
		certsUrl: fake.certs,
		caddyPort: 8444,
		stacks: {
			byName: (n) => stacks.find((s) => s.name === n) ?? null,
			byId: (i) => stacks.find((s) => s.id === i) ?? null,
			list: () => stacks,
		},
		services: async () => ["web"],
		sleep: async () => {},
		log: () => {},
		audit: () => {},
		onError: () => {},
		...extra,
	});
}

beforeEach(async () => {
	now = 1_800_000_000_000;
	fake = await startFakeCloudflare({ zones: [BASE], tokens: { [TOKEN]: {} } });
	db = openDb(":memory:");
	runMigrations(db);
	secrets = new SecretStore(db, randomBytes(32), () => now);
	svc = build();
	await svc.setToken(TOKEN);
	await svc.accessDefaults({
		teamDomain: fake.team,
		sessionDuration: "24h",
		defaultEmails: ["owner@example.test"],
	});
	await svc.createTunnel("neo-host");
});

afterEach(async () => {
	svc.stop();
	await fake.close();
	db.$client.close();
});

const add = async (label = "music") =>
	svc.addHostname("music", {
		label,
		zone: BASE,
		service: "web",
		port: 8080,
		access: { mode: "access", emails: ["owner@example.test"] },
	});

const rowOf = (id: string) =>
	db.select().from(publicHostname).where(eq(publicHostname.id, id)).get();

/** How often neod asked Cloudflare for one application. */
const reads = () =>
	fake.requests.filter(
		(r) => r.method === "GET" && /\/access\/apps\/[^/?]+$/.test(r.path),
	).length;

describe("the audience of a public name's Access application", () => {
	test("is read once and kept, also by the next start", async () => {
		const name = await add();
		const before = reads();
		const first = await svc.accessFor(name.id);
		const app = fake.apps.get(rowOf(name.id)?.accessAppId as string);
		expect(first?.aud).toBe(app?.aud);
		expect(first?.aud).toBeTruthy();
		await svc.accessFor(name.id);
		expect(reads()).toBe(before + 1);
		const next = build();
		expect((await next.accessFor(name.id))?.aud).toBe(app?.aud);
		expect(reads()).toBe(before + 1);
	});

	test("its verifier accepts the pass Cloudflare makes for this name", async () => {
		const name = await add();
		const found = await svc.accessFor(name.id);
		const identity = await found?.verifier.verify(
			fake.issueJwt({ aud: found.aud }),
			found.aud,
		);
		expect(identity?.email).toBe("owner@example.test");
	});

	test("is read again when the application was made again", async () => {
		const name = await add();
		const old = await svc.accessFor(name.id);
		const appId = "0123456789abcdef0123456789abcdef";
		const oldId = rowOf(name.id)?.accessAppId as string;
		const app = fake.apps.get(oldId);
		fake.apps.set(appId, {
			...(app as NonNullable<typeof app>),
			id: appId,
			aud: "f".repeat(64),
		});
		fake.apps.delete(oldId);
		db.update(publicHostname)
			.set({ accessAppId: appId })
			.where(eq(publicHostname.id, name.id))
			.run();
		expect((await svc.accessFor(name.id))?.aud).toBe("f".repeat(64));
		expect(old?.aud).not.toBe("f".repeat(64));
	});

	test("two requests at once read it once", async () => {
		const name = await add();
		const before = reads();
		const both = await Promise.all([
			svc.accessFor(name.id),
			svc.accessFor(name.id),
		]);
		expect(both[0]?.aud).toBe(both[1]?.aud);
		expect(both[0]?.aud).toBeTruthy();
		expect(reads()).toBe(before + 1);
	});

	test("there is none without an application or a token", async () => {
		const name = await add();
		expect(await svc.accessFor("unknown")).toBeNull();
		db.update(publicHostname)
			.set({ accessAppId: null })
			.where(eq(publicHostname.id, name.id))
			.run();
		expect(await svc.accessFor(name.id)).toBeNull();
		const other = await add("music2");
		secrets.delete(TOKEN_SECRET);
		expect(await svc.accessFor(other.id)).toBeNull();
	});

	test("is still checked against once the token is gone", async () => {
		const name = await add();
		const aud = (await svc.accessFor(name.id))?.aud;
		await svc.removeToken();
		expect((await build().accessFor(name.id))?.aud).toBe(aud);
		expect(svc.unreadableNames()).toEqual([]);
	});

	test("a name that cannot be checked is listed, also before anybody has asked for it", async () => {
		const name = await add();
		await svc.removeToken();
		expect(svc.unreadableNames()).toEqual([name.id]);
		await svc.setToken(TOKEN);
		expect(svc.unreadableNames()).toEqual([]);
		db.update(publicHostname)
			.set({ accessAppId: null })
			.where(eq(publicHostname.id, name.id))
			.run();
		expect(svc.unreadableNames()).toEqual([name.id]);
		// a name the tunnel does not serve is not one neod is asked about
		db.update(publicHostname)
			.set({ dnsState: "conflict" })
			.where(eq(publicHostname.id, name.id))
			.run();
		expect(svc.unreadableNames()).toEqual([]);
	});

	test("a failed read is tried again by the notice itself, which then goes", async () => {
		const name = await add();
		for (let i = 0; i < 10; i++)
			fake.failNext.push({ method: "GET", path: "/access/apps/" });
		expect(await svc.accessFor(name.id)).toBeNull();
		fake.failNext.length = 0;
		now += AUD_RETRY_MS + 1;
		expect(svc.unreadableNames()).toEqual([name.id]);
		await vi.waitFor(() => expect(svc.unreadableNames()).toEqual([]));
	});

	test("there is none without a team", async () => {
		const name = await add();
		const bare = build();
		writeCloudflareSettings(
			db,
			{ ...readCloudflareSettings(db), teamDomain: null },
			now,
		);
		expect(await bare.accessFor(name.id)).toBeNull();
	});

	test("a failed read is not repeated for a minute and refuses meanwhile", async () => {
		const name = await add();
		// (the client tries a failing request more than once)
		for (let i = 0; i < 10; i++)
			fake.failNext.push({ method: "GET", path: "/access/apps/" });
		expect(await svc.accessFor(name.id)).toBeNull();
		fake.failNext.length = 0;
		expect(svc.unreadableNames()).toEqual([name.id]);
		const after = reads();
		now += AUD_RETRY_MS - 1;
		expect(await svc.accessFor(name.id)).toBeNull();
		expect(reads()).toBe(after);
		now += 2;
		expect((await svc.accessFor(name.id))?.aud).toBeTruthy();
		expect(reads()).toBe(after + 1);
		expect(svc.unreadableNames()).toEqual([]);
	});

	test("goes with the name", async () => {
		const name = await add();
		await svc.accessFor(name.id);
		expect(db.select().from(appPublic).all()).toHaveLength(1);
		await svc.removeHostname(name.id);
		expect(db.select().from(appPublic).all()).toEqual([]);
	});
});

describe("what neod keeps about a public name", () => {
	test("a name without a row is not told", () => {
		expect(publicName(db, "unknown")).toEqual({
			tellApp: false,
			confirmedTarget: null,
			passAudience: null,
		});
	});

	test("a row is read as it stands", async () => {
		const name = await add();
		db.insert(appPublic)
			.values({
				hostnameId: name.id,
				tellApp: true,
				passAudience: "abc123",
				confirmedTarget: "m:80",
			})
			.run();
		expect(publicName(db, name.id)).toEqual({
			tellApp: true,
			confirmedTarget: "m:80",
			passAudience: "abc123",
		});
	});

	test("reading the audience keeps what else the row says", async () => {
		const name = await add();
		db.insert(appPublic)
			.values({ hostnameId: name.id, tellApp: true, passAudience: "abc123" })
			.run();
		await svc.accessFor(name.id);
		expect(publicName(db, name.id)).toMatchObject({
			tellApp: true,
			passAudience: "abc123",
		});
	});
});
