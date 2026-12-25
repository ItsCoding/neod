import { createHost } from "@neo/host";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { addAlsoAt, parseAlsoAt, readAlsoAt, removeAlsoAt } from "./also-at.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

function database() {
	const db = openDb(":memory:");
	cleanup.push(() => {
		db.$client.close();
	});
	runMigrations(db);
	return db;
}

const ORIGIN = "https://second.lab.example.com";

describe("the other addresses a panel answers to", () => {
	test.each([
		[ORIGIN, ORIGIN],
		["HTTPS://Second.Lab.example.com", ORIGIN],
		[
			"https://second.lab.example.com:8443",
			"https://second.lab.example.com:8443",
		],
	])("%s is taken", (value, stored) => {
		expect(parseAlsoAt(value)).toBe(stored);
	});

	test.each([
		"http://second.lab.example.com",
		"https://second.lab.example.com/",
		"https://second.lab.example.com/panel",
		"https://second.lab.example.com?x=1",
		"https://second.lab.example.com:443",
		"https://sam:secret@second.lab.example.com",
		"https://*.example.com",
		"second.lab.example.com",
		"wss://second.lab.example.com",
		"null",
		"",
	])("%s is refused", (value) => {
		expect(() => parseAlsoAt(value)).toThrow(/https/);
	});

	test("are added once and removed", () => {
		const db = database();
		expect(readAlsoAt(db)).toEqual([]);
		expect(addAlsoAt(db, ORIGIN, 1)).toBe(true);
		expect(addAlsoAt(db, ORIGIN, 2)).toBe(false);
		expect(readAlsoAt(db)).toEqual([ORIGIN]);
		expect(removeAlsoAt(db, "https://other.example.com", 3)).toBe(false);
		expect(removeAlsoAt(db, ORIGIN, 4)).toBe(true);
		expect(readAlsoAt(db)).toEqual([]);
	});

	test("are few", () => {
		const db = database();
		for (let i = 0; i < 8; i++) addAlsoAt(db, `https://n${i}.example.com`, 1);
		expect(() => addAlsoAt(db, "https://n8.example.com", 1)).toThrow(/8/);
	});

	test("anything else stored counts for nothing", () => {
		const db = database();
		db.$client
			.prepare(
				"insert into setting (key, value, updated_at) values ('gateway.also-at', ?, 1)",
			)
			.run(JSON.stringify(["http://evil.example.com", 5]));
		expect(readAlsoAt(db)).toEqual([]);
	});
});

describe("a panel with another address", () => {
	const OWN = "http://neod.test:8080";
	const PASSWORD = "correct horse battery";

	async function panel() {
		const db = database();
		const auth = createAuth(db, { now: () => 1000 });
		const app = await createApp({
			db,
			auth,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => 1000,
			config: {
				origins: [OWN],
				features: ["home"],
				version: "9.9.9",
				cookieSecure: "false",
			},
		});
		cleanup.push(() => app.close());
		await auth.setupWithToken(issueSetupToken(db, 1000), PASSWORD);
		const login = (host: string, origin: string) =>
			app.inject({
				method: "POST",
				url: "/trpc/auth.login",
				headers: {
					host,
					origin,
					"content-type": "application/json",
					cookie: knownDevice(auth),
				},
				payload: JSON.stringify({ password: PASSWORD }),
			});
		return { db, login };
	}

	test("also-at accepts that origin and host and nothing else, from the next request on", async () => {
		const { db, login } = await panel();
		const host = "second.lab.example.com";
		expect((await login(host, ORIGIN)).statusCode).not.toBe(200);
		expect((await login("neod.test:8080", ORIGIN)).statusCode).toBe(403);

		addAlsoAt(db, ORIGIN, 1000);
		expect((await login(host, ORIGIN)).statusCode).toBe(200);
		expect((await login("neod.test:8080", ORIGIN)).statusCode).toBe(200);
		expect((await login("neod.test:8080", OWN)).statusCode).toBe(200);
		for (const origin of [
			"http://second.lab.example.com",
			"https://other.lab.example.com",
			`${ORIGIN}.evil.example.com`,
			`${ORIGIN}:8443`,
		])
			expect((await login(host, origin)).statusCode, origin).toBe(403);
		expect((await login("other.lab.example.com", ORIGIN)).statusCode).not.toBe(
			200,
		);

		removeAlsoAt(db, ORIGIN, 1000);
		expect((await login(host, ORIGIN)).statusCode).not.toBe(200);
		expect((await login("neod.test:8080", ORIGIN)).statusCode).toBe(403);
	});
});
