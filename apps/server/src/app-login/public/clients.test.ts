import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { appPerson, audit } from "../../db/schema.js";
import { SecretStore } from "../../secrets/store.js";
import { createOidcClients, MAX_CLIENTS } from "./clients.js";
import { createRecords } from "./records.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const BY = { actor: "owner" };
const URI = "https://app.example.com/callback";
const APP = { name: "Photos", redirectUris: [URI] };

function setup(vault: Buffer | undefined = randomBytes(32)) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const clock = { now: 1_800_000_000_000 };
	const secrets = new SecretStore(db, vault, () => clock.now);
	const records = createRecords(db, () => clock.now);
	const clients = createOidcClients(db, secrets, () => clock.now, records);
	const owner = db
		.select()
		.from(appPerson)
		.where(eq(appPerson.kind, "owner"))
		.get();
	if (!owner) throw new Error("no owner");
	const person = (
		change: Partial<typeof appPerson.$inferInsert>,
		id = owner.id,
	) => db.update(appPerson).set(change).where(eq(appPerson.id, id)).run();
	person({ email: "sam@example.com", state: "active" });
	// guests come with their own milestone: here one is written straight into the table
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
	/** A token of `who` at `client`, and whether it is still there. */
	const holds = (who: string, client: string) => {
		const id = `${who}-${client}`;
		records.upsert("AccessToken", id, { accountId: who, clientId: client }, 60);
		return () => records.find("AccessToken", id) !== null;
	};
	const said = () => db.select().from(audit).all();
	return { db, secrets, clients, records, sam: owner.id, person, holds, said };
}

describe("apps registered by hand", () => {
	test("the secret is returned once, and only sealed", () => {
		const { db, clients, said } = setup();
		const { id, secret } = clients.add(APP, BY);
		expect(Buffer.from(id, "base64url")).toHaveLength(16);
		expect(Buffer.from(secret, "base64url")).toHaveLength(32);
		expect(clients.metadata(id)).toEqual({
			client_id: id,
			client_secret: secret,
			client_name: "Photos",
			redirect_uris: [URI],
		});
		expect(JSON.stringify(clients.list())).not.toContain(secret);
		const tables = db.$client
			.prepare("select name from sqlite_master where type = 'table'")
			.pluck()
			.all() as string[];
		for (const table of tables)
			expect(
				JSON.stringify(db.$client.prepare(`select * from "${table}"`).all()),
				table,
			).not.toContain(secret);
		expect(said().map((row) => [row.action, row.target, row.actor])).toEqual([
			["signin.client.added", id, "owner"],
		]);
		expect(JSON.stringify(said())).not.toContain(URI);
	});

	test("cloudflare gets its callback from the team name", () => {
		const { clients } = setup();
		const { id } = clients.addCloudflare("team", BY);
		expect(clients.list()).toMatchObject([
			{
				id,
				name: "Cloudflare Access",
				redirectUris: [
					"https://team.cloudflareaccess.com/cdn-cgi/access/callback",
				],
			},
		]);
		for (const team of ["", "team.cloudflareaccess.com", "a/b", "a b", "-x"])
			expect(() => clients.addCloudflare(team, BY), team).toThrow();
		expect(clients.list()).toHaveLength(1);
	});

	test("the owner may always, a guest only when given", () => {
		const { clients, sam, said } = setup();
		const { id } = clients.add(APP, BY);
		expect(clients.mayUse(sam, id)).toBe(true);
		expect(clients.mayUse("guest-robin", id)).toBe(false);
		clients.give(id, "guest-robin", BY);
		clients.give(id, "guest-robin", BY);
		expect(clients.mayUse("guest-robin", id)).toBe(true);
		expect(clients.list()[0]?.people).toEqual(["guest-robin"]);
		clients.take(id, "guest-robin", BY);
		expect(clients.mayUse("guest-robin", id)).toBe(false);
		expect(clients.list()[0]?.people).toEqual([]);
		expect(said().map((row) => [row.action, row.detail])).toEqual([
			["signin.client.added", null],
			["signin.client.given", { person: "guest-robin" }],
			["signin.client.taken", { person: "guest-robin" }],
		]);
		expect(() => clients.give(id, sam, BY)).toThrow(/owner/);
		expect(() => clients.give(id, "nobody", BY)).toThrow(/person/);
		expect(() => clients.give("nothing", "guest-robin", BY)).toThrow(/app/);
		// an app that is not there is nobody's
		expect(clients.mayUse(sam, "nothing")).toBe(false);
		expect(clients.mayUse("nobody", id)).toBe(false);
	});

	test("nobody who is off, removed or without e-mail", () => {
		const { clients, sam, person } = setup();
		const { id } = clients.add(APP, BY);
		clients.give(id, "guest-robin", BY);
		for (const change of [
			{ state: "invited" as const },
			{ state: "off" as const },
			{ state: "removed" as const },
			{ email: null },
			{ email: "not an address" },
		]) {
			// the table itself keeps the owner active
			for (const who of "state" in change
				? ["guest-robin"]
				: [sam, "guest-robin"]) {
				const good = {
					state: "active" as const,
					email: `${who}@example.com`,
				};
				person({ ...good, ...change }, who);
				expect(clients.mayUse(who, id), JSON.stringify(change)).toBe(false);
				person(good, who);
				expect(clients.mayUse(who, id)).toBe(true);
			}
		}
	});

	test("taking away ends what was open", () => {
		const { clients, sam, holds } = setup();
		const one = clients.add(APP, BY).id;
		const two = clients.add(APP, BY).id;
		clients.give(one, "guest-robin", BY);
		const robinOne = holds("guest-robin", one);
		const samOne = holds(sam, one);
		clients.take(one, "guest-robin", BY);
		expect([robinOne(), samOne()]).toEqual([false, true]);

		const again = holds("guest-robin", one);
		const samTwo = holds(sam, two);
		const before = clients.metadata(one)?.client_secret;
		const next = clients.newSecret(one, BY);
		expect(next).not.toBe(before);
		expect(clients.metadata(one)?.client_secret).toBe(next);
		expect([samOne(), again(), samTwo()]).toEqual([false, false, true]);

		const held = holds(sam, two);
		clients.remove(two, BY);
		expect([held(), samTwo()]).toEqual([false, false]);
		expect(clients.metadata(two)).toBeNull();
		expect(clients.mayUse(sam, two)).toBe(false);
		expect(clients.list().map((c) => c.id)).toEqual([one]);
		expect(() => clients.remove(two, BY)).toThrow(/app/);
		expect(() => clients.newSecret(two, BY)).toThrow(/app/);
	});

	test("a removed app leaves no secret behind", () => {
		const { db, clients } = setup();
		const { id } = clients.add(APP, BY);
		clients.remove(id, BY);
		expect(db.$client.prepare("select name from sealed_secret").all()).toEqual(
			[],
		);
	});

	test("no twenty-first", () => {
		const { clients } = setup();
		expect(MAX_CLIENTS).toBe(20);
		for (let i = 0; i < MAX_CLIENTS; i++) clients.add(APP, BY);
		expect(() => clients.add(APP, BY)).toThrow(/20/);
		expect(clients.list()).toHaveLength(20);
	});

	test("an address that is not exact https is refused here too", () => {
		const { clients } = setup();
		expect(() =>
			clients.add(
				{ name: "x", redirectUris: ["http://app.example.com/cb"] },
				BY,
			),
		).toThrow();
		expect(clients.list()).toEqual([]);
	});

	test("without the vault key there is no app, and asking throws nothing", () => {
		const { db, clients } = setup();
		const { id } = clients.add(APP, BY);
		const clock = () => 1;
		const locked = createOidcClients(
			db,
			new SecretStore(db, undefined, clock),
			clock,
			createRecords(db, clock),
		);
		expect(locked.metadata(id)).toBeNull();
		expect(() => locked.add(APP, BY)).toThrow();
		const other = createOidcClients(
			db,
			new SecretStore(db, randomBytes(32), clock),
			clock,
			createRecords(db, clock),
		);
		expect(other.metadata(id)).toBeNull();
	});
});
