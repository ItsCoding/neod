import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { appPerson, audit } from "../../db/schema.js";
import { listenOnSocket } from "../../desktop/listener.js";
import { SecretStore } from "../../secrets/store.js";
import { SocketSignInApi } from "../../signin-public/api-client.js";
import { createOidcClients } from "./clients.js";
import { createSignInDoor, type PublicPasskeys } from "./internal-api.js";
import { createProviderKeys } from "./keys.js";
import { createSignInLog } from "./log.js";
import { createRecords, RECORDS_MAX } from "./records.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

const BY = { actor: "owner" };
const APP = { name: "Photos", redirectUris: ["https://app.example.com/cb"] };

async function setup(
	options: {
		hostname?: () => string | null;
		rpId?: () => string | null;
		vault?: Buffer | null;
		passkeys?: PublicPasskeys;
	} = {},
) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const clock = { now: 1_800_000_000_000 };
	const secrets = new SecretStore(
		db,
		options.vault === null ? undefined : (options.vault ?? randomBytes(32)),
		() => clock.now,
	);
	const records = createRecords(db, () => clock.now);
	const clients = createOidcClients(db, secrets, () => clock.now, records);
	const keys = createProviderKeys(db, secrets, () => clock.now);
	const errors: string[] = [];
	const door = createSignInDoor({
		db,
		clock: () => clock.now,
		hostname: options.hostname ?? (() => "signin.example.com"),
		rpId: options.rpId ?? (() => "example.com"),
		keys,
		clients,
		records,
		passkeys: options.passkeys,
		log: createSignInLog(db, () => clock.now),
		onError: (name) => errors.push(name),
	});
	const dir = mkdtempSync(join(tmpdir(), "neo-si-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const socket = join(dir, "api.sock");
	cleanup.push(() => door.close());
	await listenOnSocket(door, socket, 0o660);
	const api = new SocketSignInApi(socket);
	cleanup.push(() => api.close());

	const owner = db
		.select()
		.from(appPerson)
		.where(eq(appPerson.kind, "owner"))
		.get();
	if (!owner) throw new Error("no owner");
	db.update(appPerson)
		.set({ email: "sam@example.com", shortName: "sam", updatedAt: 1 })
		.where(eq(appPerson.id, owner.id))
		.run();
	db.insert(appPerson)
		.values({
			id: "guest-robin",
			kind: "guest",
			shortName: "robin",
			displayName: "Robin",
			email: "robin@example.com",
			state: "active",
			createdAt: 1,
			updatedAt: 1,
		})
		.run();

	/** One call as anything on the socket could make it. */
	const raw = (method: string, path: string, body?: string) =>
		new Promise<{ status: number; body: string }>((resolve, reject) => {
			const req = request(
				{
					socketPath: socket,
					method,
					path,
					headers: body
						? {
								"content-type": "application/json",
								"content-length": Buffer.byteLength(body),
							}
						: {},
				},
				(res) => {
					let text = "";
					res.on("data", (c) => {
						text += c;
					});
					res.on("end", () =>
						resolve({ status: res.statusCode ?? 0, body: text }),
					);
				},
			);
			req.on("error", reject);
			req.end(body);
		});

	return {
		db,
		clock,
		door,
		api,
		raw,
		socket,
		clients,
		records,
		keys,
		errors,
		sam: owner.id,
		said: () =>
			db
				.select()
				.from(audit)
				.all()
				.filter((row) => row.actor === "sign-in"),
	};
}

describe("neod's socket for the public sign-in", () => {
	test("these routes and no other", async () => {
		const { door, raw } = await setup();
		expect(door.printRoutes({ commonPrefix: false })).toMatchInlineSnapshot(`
			"├── /config (GET)
			├── /client/:id (GET)
			├── /account/:id (GET)
			├── /record/:model/by-uid/:uid (GET)
			├── /record/:model/:id (PUT, GET, DELETE)
			│   └── /consume (POST)
			├── /grant/:id (DELETE)
			├── /passkey/options (POST)
			├── /passkey/verify (POST)
			├── /signed-in (POST)
			└── /event (POST)
			"
		`);
		for (const [method, path] of [
			["GET", "/"],
			["GET", "/clients"],
			["GET", "/client"],
			["GET", "/account"],
			["POST", "/config"],
			["HEAD", "/config"],
			["GET", "/record/Session"],
			["GET", "/passkey/verify"],
			["GET", "/api/trpc/system.info"],
		] as const)
			expect((await raw(method, path)).status, `${method} ${path}`).toBe(404);
	});

	test("the socket is for its group, not for everybody", async () => {
		const { socket } = await setup();
		expect(statSync(socket).mode & 0o777).toBe(0o660);
	});

	test("config carries the private keys and nothing else of neod", async () => {
		const { api, clients, keys, clock } = await setup();
		const { id, secret } = clients.add(APP, BY);
		const config = await api.config();
		expect(Object.keys(config ?? {}).sort()).toEqual([
			"clients",
			"hostname",
			"keys",
			"rpId",
			"version",
		]);
		expect(config).toMatchObject({
			hostname: "signin.example.com",
			rpId: "example.com",
			clients: [id],
		});
		expect(config?.keys).toHaveLength(1);
		expect(config?.keys[0]).toMatchObject({ kty: "RSA", alg: "RS256" });
		expect(config?.keys[0]).toHaveProperty("d");
		expect(JSON.stringify(config)).not.toContain(secret);
		// the same as long as nothing changes, another when the list or the order of the keys does
		expect((await api.config())?.version).toBe(config?.version);
		await keys.rotate(false);
		const listed = await api.config();
		expect(listed?.version).not.toBe(config?.version);
		clock.now += 60 * 60_000;
		const signing = await api.config();
		expect(signing?.version).not.toBe(listed?.version);
		expect(signing?.keys[0]?.kid).not.toBe(config?.keys[0]?.kid);
	});

	test("config is 404 without a name, a passkey domain or a key", async () => {
		for (const options of [
			{ hostname: () => null },
			{ rpId: () => null },
			{ vault: null },
		]) {
			const { api, raw } = await setup(options);
			expect((await raw("GET", "/config")).status).toBe(404);
			expect(await api.config()).toBeNull();
		}
	});

	test("an app is told with its secret, and is gone at the next call once removed", async () => {
		const { api, clients } = await setup();
		const { id, secret } = clients.add(APP, BY);
		expect(await api.client(id)).toEqual({
			client_id: id,
			client_secret: secret,
			client_name: "Photos",
			redirect_uris: APP.redirectUris,
		});
		expect(await api.client("nobody")).toBeNull();
		clients.remove(id, BY);
		expect(await api.client(id)).toBeNull();
	});

	test("a person is told for an app they may use, and is nobody once switched off", async () => {
		const { api, clients, db, sam } = await setup();
		const { id } = clients.add(APP, BY);
		expect(await api.account(sam, id)).toEqual({
			sub: sam,
			email: "sam@example.com",
			name: "sam",
			preferred_username: "sam",
			groups: ["owner"],
		});
		expect(await api.account("guest-robin", id)).toBeNull();
		expect(await api.account("guest-robin")).toMatchObject({
			name: "Robin",
			groups: ["guest"],
		});
		clients.give(id, "guest-robin", BY);
		expect(await api.account("guest-robin", id)).not.toBeNull();
		db.update(appPerson)
			.set({ state: "off" })
			.where(eq(appPerson.id, "guest-robin"))
			.run();
		expect(await api.account("guest-robin", id)).toBeNull();
		expect(await api.account("guest-robin")).toBeNull();
		expect(await api.account("nobody")).toBeNull();
		db.update(appPerson)
			.set({ email: null })
			.where(eq(appPerson.id, sam))
			.run();
		expect(await api.account(sam, id)).toBeNull();
	});

	test("records go over the socket and back, and a second use is refused", async () => {
		const { api, clock } = await setup();
		// as long as an id may be
		const id = "a".repeat(128);
		const payload = { jti: id, uid: "u1", accountId: "sam", grantId: "g1" };
		expect(await api.records.upsert("Session", id, payload, 600)).toBe(
			"stored",
		);
		expect(await api.records.find("Session", id)).toEqual(payload);
		expect(await api.records.findByUid("Session", "u1")).toEqual({
			uid: "u1",
			accountId: "sam",
			grantId: "g1",
		});
		await api.records.upsert("AuthorizationCode", "c", { grantId: "g1" }, 60);
		expect(await api.records.consume("AuthorizationCode", "c")).toBe(true);
		expect(await api.records.consume("AuthorizationCode", "c")).toBe(false);
		await api.records.revokeByGrantId("g1");
		expect(await api.records.find("AuthorizationCode", "c")).toBeNull();
		await api.records.upsert("Grant", "g2", { accountId: "sam" }, 60);
		await api.records.destroy("Grant", "g2");
		expect(await api.records.find("Grant", "g2")).toBeNull();
		// however long it asks for, ten minutes is the most
		await api.records.upsert("Grant", "long", {}, 86_400);
		clock.now += 10 * 60_000;
		expect(await api.records.find("Grant", "long")).toBeNull();
	});

	test("a full table is said to be full", async () => {
		const { api, records, db } = await setup();
		db.$client.transaction(() => {
			for (let i = 0; i < RECORDS_MAX; i++)
				records.upsert("Grant", `g${i}`, {}, 600);
		})();
		expect(await api.records.upsert("Grant", "one-more", {}, 600)).toBe("full");
	});

	test("a model outside the list, a wrong body or a wrong id is refused", async () => {
		const { raw, db } = await setup();
		const put = JSON.stringify({ payload: {}, expiresIn: 60 });
		for (const [method, path, body] of [
			["PUT", "/record/Client/x", put],
			["PUT", "/record/Interaction/x", put],
			["GET", "/record/Client/x"],
			["POST", "/record/Client/x/consume"],
			["DELETE", "/record/Client/x"],
			["GET", "/record/Session/a.b"],
			["GET", "/client/a.b"],
			["PUT", "/record/Session/x", "{"],
			["PUT", "/record/Session/x", JSON.stringify({ payload: {} })],
			["POST", "/event", JSON.stringify({ reason: "anything" })],
		] as const)
			expect((await raw(method, path, body)).status, `${method} ${path}`).toBe(
				400,
			);
		expect(db.$client.prepare("select * from oidc_record").all()).toEqual([]);
		const big = JSON.stringify({
			payload: { x: "a".repeat(17 * 1024) },
			expiresIn: 60,
		});
		expect((await raw("PUT", "/record/Session/x", big)).status).toBe(413);
	});

	test("what the public part reports becomes a line, once a minute for each reason", async () => {
		const { api, clients, clock, said } = await setup();
		const { id } = clients.add(APP, BY);
		await api.event("client-secret", id);
		await api.event("client-secret", id);
		await api.event("limit-passkey");
		await api.event("limit-requests", "nobody-registered-this");
		expect(said().map((row) => [row.action, row.target])).toEqual([
			["signin.client-secret", id],
			["signin.limit-passkey", null],
			["signin.limit-requests", null],
		]);
		clock.now += 60_000;
		await api.event("client-secret", id);
		expect(said()).toHaveLength(4);
		// the last one was written while the clock was ahead
		clock.now -= 86_400_000;
		await api.event("client-secret", id);
		expect(said()).toHaveLength(5);
	});

	test("while neod has no passkeys for outside, a sign-in is said to be off", async () => {
		const { api, raw } = await setup();
		expect(
			await api.passkeyVerify({
				interaction: "i",
				client: "c",
				response: {},
			}),
		).toEqual({ reason: "off" });
		const options = await raw(
			"POST",
			"/passkey/options",
			JSON.stringify({ interaction: "i" }),
		);
		expect(options.status).toBe(404);
	});

	test("a code given to an app is written into the activity log with its address", async () => {
		const { api, clients, db } = await setup();
		const app = clients.add(
			{ name: "Wiki", redirectUris: ["https://wiki.example.com/callback"] },
			{ actor: "owner" },
		).id;
		await api.signedIn({ sub: "guest-robin", client: app, ip: "203.0.113.9" });
		expect(
			db.select().from(audit).where(eq(audit.action, "signin.signed-in")).all(),
		).toMatchObject([
			{
				target: "guest-robin",
				ip: "203.0.113.9",
				detail: { person: "robin", app: "Wiki", singleSignOn: true },
			},
		]);
	});

	test("an account says when the person was last signed out", async () => {
		const { api, records, clock } = await setup();
		expect((await api.account("guest-robin"))?.endedAt).toBeUndefined();
		records.endFor("guest-robin");
		expect((await api.account("guest-robin"))?.endedAt).toBe(clock.now / 1000);
		expect((await api.account("person-sam"))?.endedAt).toBeUndefined();
	});

	test("the passkey calls pass on what was sent and what was decided", async () => {
		const asked: unknown[] = [];
		const { api } = await setup({
			passkeys: {
				options: async (interaction) => {
					asked.push(interaction);
					return { challenge: "c" };
				},
				verify: async (input) => {
					asked.push(input);
					return input.client === "yes"
						? { sub: "person-sam" }
						: { reason: "no-access" };
				},
			},
		});
		expect(await api.passkeyOptions("i1")).toEqual({ challenge: "c" });
		const input = { interaction: "i1", client: "yes", response: { id: "k" } };
		expect(await api.passkeyVerify(input)).toEqual({ sub: "person-sam" });
		expect(await api.passkeyVerify({ ...input, client: "no" })).toEqual({
			reason: "no-access",
		});
		expect(asked).toEqual(["i1", input, { ...input, client: "no" }]);
	});

	test("an error answers with a code only", async () => {
		const { raw, records, errors } = await setup();
		const marker = "SECRET-marker-4711";
		records.find = () => {
			throw new TypeError(`no row for ${marker}`);
		};
		for (const [method, path, body] of [
			["GET", `/record/Session/${marker}`],
			["PUT", "/record/Session/x", `{"${marker}`],
			["GET", `/nothing/${marker}`],
			["GET", `/client/${marker}.x`],
		] as const) {
			const answer = await raw(method, path, body);
			expect(answer.status).toBeGreaterThanOrEqual(400);
			expect(answer.body).not.toContain(marker);
		}
		expect(errors).toEqual(["TypeError"]);
	});
});
