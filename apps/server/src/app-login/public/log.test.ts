import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asc, eq, like } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { appPasskey, appPerson, audit, oidcClient } from "../../db/schema.js";
import { createSignInLog, LOG_SPAN_MS, REFUSED_LINES_MAX } from "./log.js";

// What the activity log says about sign-ins from outside: who, which app, from which address, with which passkey.

const T0 = 1_800_000_000_000;

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function world() {
	const dir = mkdtempSync(join(tmpdir(), "neo-signin-log-"));
	const db = openDb(join(dir, "neo.db"));
	cleanup.push(() => {
		db.$client.close();
		rmSync(dir, { recursive: true, force: true });
	});
	runMigrations(db);
	db.update(appPerson)
		.set({ shortName: "sam", updatedAt: 1 })
		.where(eq(appPerson.kind, "owner"))
		.run();
	const sam = db
		.select()
		.from(appPerson)
		.where(eq(appPerson.kind, "owner"))
		.get()?.id as string;
	db.insert(appPasskey)
		.values({
			id: "key-1",
			personId: sam,
			name: "Laptop",
			credentialId: "credential-1",
			publicKey: Buffer.from("x"),
			counter: 0,
			transports: [],
			rpId: "example.com",
			createdAt: 1,
		})
		.run();
	for (const [id, name] of [
		["photos", "Photos"],
		["wiki", "Wiki"],
	])
		db.insert(oidcClient)
			.values({
				id: id as string,
				name: name as string,
				redirectUris: [`https://${id}.example.com/callback`],
				createdAt: 1,
			})
			.run();
	const clock = { now: T0 };
	const log = createSignInLog(db, () => clock.now);
	const lines = () =>
		db
			.select()
			.from(audit)
			.where(like(audit.action, "signin.%"))
			.orderBy(asc(audit.id))
			.all()
			.map(({ actor, action, target, ip, detail }) => ({
				actor,
				action,
				target,
				ip,
				detail,
			}));
	return { log, lines, clock, sam };
}

describe("sign-ins from outside in the activity log", () => {
	test("a sign-in with a passkey says who, which app, from where and with which passkey", () => {
		const w = world();
		w.log.passkey({
			sub: w.sam,
			client: "photos",
			ip: "203.0.113.7",
			passkeyId: "key-1",
		});
		expect(w.lines()).toEqual([
			{
				actor: "sign-in",
				action: "signin.signed-in",
				target: w.sam,
				ip: "203.0.113.7",
				detail: {
					person: "sam",
					client: "photos",
					app: "Photos",
					passkey: "Laptop",
				},
			},
		]);
	});

	test("the code that follows the passkey adds no second line, a further app adds one", () => {
		const w = world();
		w.log.passkey({ sub: w.sam, client: "photos", passkeyId: "key-1" });
		w.log.code({ sub: w.sam, client: "photos", ip: "203.0.113.7" });
		expect(w.lines()).toHaveLength(1);
		w.log.code({ sub: w.sam, client: "wiki", ip: "203.0.113.7" });
		expect(w.lines()[1]).toMatchObject({
			action: "signin.signed-in",
			target: w.sam,
			ip: "203.0.113.7",
			detail: { person: "sam", app: "Wiki", singleSignOn: true },
		});
		// an app that asks again and again is one line per address and time span
		for (let n = 0; n < 30; n += 1)
			w.log.code({ sub: w.sam, client: "wiki", ip: "203.0.113.7" });
		expect(w.lines()).toHaveLength(2);
		w.clock.now += LOG_SPAN_MS;
		w.log.code({ sub: w.sam, client: "wiki", ip: "203.0.113.7" });
		expect(w.lines()).toHaveLength(3);
	});

	test("refusals are one line for a person or an address and time span, with a count", () => {
		const w = world();
		for (let n = 0; n < 7; n += 1)
			w.log.refused({
				client: "photos",
				ip: "203.0.113.7",
				reason: "passkey",
			});
		w.log.refused({
			sub: w.sam,
			client: "photos",
			ip: "198.51.100.1",
			reason: "no-access",
		});
		expect(w.lines()).toEqual([
			{
				actor: "sign-in",
				action: "signin.refused",
				target: null,
				ip: "203.0.113.7",
				detail: {
					client: "photos",
					app: "Photos",
					reason: "passkey",
					count: 7,
				},
			},
			{
				actor: "sign-in",
				action: "signin.refused",
				target: w.sam,
				ip: "198.51.100.1",
				detail: {
					person: "sam",
					client: "photos",
					app: "Photos",
					reason: "no-access",
					count: 1,
				},
			},
		]);
		w.clock.now += LOG_SPAN_MS;
		w.log.refused({ client: "photos", ip: "203.0.113.7", reason: "passkey" });
		expect(w.lines()).toHaveLength(3);
	});

	test("a line begun while the clock was ahead takes no more counts once the clock is right", () => {
		const w = world();
		const refuse = () =>
			w.log.refused({ client: "photos", ip: "203.0.113.7", reason: "passkey" });
		w.clock.now += 86_400_000;
		refuse();
		w.clock.now -= 86_400_000;
		refuse();
		expect(w.lines()).toHaveLength(2);
	});

	test("refusals from ever new addresses do not fill the log, and are still counted", () => {
		const w = world();
		for (let n = 0; n < REFUSED_LINES_MAX + 40; n += 1)
			w.log.refused({ ip: `2001:db8:${n.toString(16)}::1`, reason: "passkey" });
		expect(w.lines()).toHaveLength(REFUSED_LINES_MAX + 1);
		expect(w.lines().at(-1)).toMatchObject({
			target: null,
			ip: null,
			detail: { others: true, count: 40 },
		});
	});

	test("an app nobody registered is not named", () => {
		const w = world();
		w.log.refused({
			client: "made-up-by-a-stranger",
			ip: "203.0.113.7",
			reason: "passkey",
		});
		expect(w.lines()[0]?.detail).toEqual({ reason: "passkey", count: 1 });
	});
});
