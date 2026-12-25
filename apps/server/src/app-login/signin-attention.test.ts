import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appPerson } from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import { createRefusalCount, signInAttention } from "./attention.js";
import { createGuests } from "./guests.js";
import { createOidcClients } from "./public/clients.js";
import { createRecords } from "./public/records.js";

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const by = { actor: "owner" };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function world() {
	const dir = mkdtempSync(join(tmpdir(), "neo-signin-attention-"));
	const db = openDb(join(dir, "neo.db"));
	cleanup.push(() => {
		db.$client.close();
		rmSync(dir, { recursive: true, force: true });
	});
	runMigrations(db);
	let now = T0;
	const clock = () => now;
	const records = createRecords(db, clock);
	const clients = createOidcClients(
		db,
		new SecretStore(db, Buffer.alloc(32, 7)),
		clock,
		records,
	);
	const refusals = createRefusalCount(clock);
	const usable = { keys: true };
	const items = () =>
		signInAttention(db, {
			clients,
			keysUsable: () => usable.keys,
			manyRefused: refusals.many,
		});
	const ownerEmail = (email: string) =>
		db
			.update(appPerson)
			.set({ email, updatedAt: now })
			.where(eq(appPerson.kind, "owner"))
			.run();
	const app = (name: string) =>
		clients.add(
			{ name, redirectUris: ["https://photos.example.com/callback"] },
			by,
		).id;
	return {
		db,
		clients,
		guests: createGuests(db, clock),
		refusals,
		usable,
		items,
		ownerEmail,
		app,
		later: (ms: number) => {
			now += ms;
		},
	};
}

describe("notices about the sign-in from outside", () => {
	test("none while nothing is registered, whatever the key", () => {
		const w = world();
		w.usable.keys = false;
		expect(w.items()).toEqual([]);
	});

	test("an app that nobody may use, until somebody may", () => {
		const w = world();
		const id = w.app("Photos");
		expect(w.items()).toEqual([
			expect.objectContaining({
				id: `app-login-signin-unused:${id}`,
				level: "warn",
				title: "Photos: nobody may sign in to it from outside",
			}),
		]);
		// the owner may use every app once they have an e-mail address
		w.ownerEmail("sam@example.com");
		expect(w.items()).toEqual([]);
	});

	test("a guest who was given the app is somebody, and is not once switched off", () => {
		const w = world();
		w.ownerEmail("sam@example.com");
		const robin = w.guests.add(
			{ name: "Robin", email: "robin@example.com", shortName: "robin" },
			by,
		).id;
		const id = w.app("Photos");
		w.clients.give(id, robin, by);
		w.db
			.update(appPerson)
			.set({ state: "active" })
			.where(eq(appPerson.id, robin))
			.run();
		w.ownerEmail("");
		expect(w.items()).toEqual([]);
		w.guests.switchOff(robin, by);
		expect(w.items().map((i) => i.id)).toEqual([
			`app-login-signin-unused:${id}`,
		]);
	});

	test("no usable signing key, until there is one again", () => {
		const w = world();
		w.ownerEmail("sam@example.com");
		w.app("Photos");
		w.usable.keys = false;
		expect(w.items()).toEqual([
			expect.objectContaining({ id: "app-login-signin-key", level: "warn" }),
		]);
		w.usable.keys = true;
		expect(w.items()).toEqual([]);
	});

	test("twenty refused sign-ins within an hour, until an hour has passed", () => {
		const w = world();
		for (let i = 0; i < 19; i++) w.refusals.note();
		expect(w.items()).toEqual([]);
		w.refusals.note();
		expect(w.items()).toEqual([
			expect.objectContaining({
				id: "app-login-signin-refused",
				level: "warn",
			}),
		]);
		w.later(HOUR - 1);
		expect(w.items()).toHaveLength(1);
		w.later(1);
		expect(w.items()).toEqual([]);
	});

	test("refusals spread over more than an hour are not many", () => {
		const w = world();
		for (let i = 0; i < 60; i++) {
			w.refusals.note();
			w.later(HOUR / 18);
		}
		expect(w.items()).toEqual([]);
	});
});
