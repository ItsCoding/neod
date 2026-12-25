import { createHost } from "@neo/host";
import { AttentionItem } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { signInEvents } from "./attention.js";
import { writeAudit } from "./audit.js";
import { createDevices } from "./devices.js";
import { createAuth } from "./sessions.js";
import { issueSetupToken } from "./setup-token.js";

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

function setup() {
	const db = openDb(":memory:");
	cleanup.push(() => void db.$client.close());
	runMigrations(db);
	const clock = { t: T0 };
	const devices = createDevices(db, () => clock.t);
	const items = () => signInEvents(db, clock.t);
	const happened = (action: string, detail?: Record<string, unknown>) =>
		writeAudit(db, clock.t, {
			action,
			ip: "192.168.1.66",
			...(detail && { detail }),
		});
	return { db, clock, devices, items, happened };
}

describe("sign-in events the owner is told of", () => {
	test("nothing happened, nothing to tell", () => {
		const t = setup();
		t.happened("login.success");
		t.happened("login.failure");
		expect(t.items()).toEqual([]);
	});

	test("a changed password", () => {
		const t = setup();
		t.happened("password.changed");
		expect(t.items()).toMatchObject([
			{
				detail: expect.stringContaining("the password was changed"),
				href: "/settings/sign-in",
			},
		]);
	});

	test("a device that was approved, by name", () => {
		const t = setup();
		t.devices.issue("Chrome on Linux", "button", false);
		t.clock.t += 1000;
		t.devices.issue("Safari on iOS", "cli", false);
		expect(t.items()).toMatchObject([
			{
				id: "signin-new-device",
				level: "warn",
				title: "A new device was approved",
				detail: expect.stringContaining("Safari on iOS"),
				href: "/settings/sign-in",
			},
		]);
		t.clock.t += 1000;
		t.devices.issue("Firefox on Windows", "cli", false);
		expect(t.items()[0]?.title).toBe("2 new devices were approved");
	});

	test("what was written while the clock was ahead is not news once it is right", () => {
		const t = setup();
		t.devices.issue("Chrome on Linux", "button", false);
		const right = t.clock.t;
		t.clock.t += 7 * 86_400_000;
		t.devices.issue("Safari on iOS", "cli", false);
		t.clock.t = right;
		expect(t.items()).toEqual([]);
	});

	test("the first device of all is the one neod was set up with: no news", () => {
		const t = setup();
		t.devices.issue("Chrome on Linux", "button", false);
		expect(t.items()).toEqual([]);
	});

	test("sign-in had to wait after wrong tries", () => {
		const t = setup();
		t.happened("login.slowed", { network: "lan" });
		t.happened("login.slowed", { network: "internet" });
		expect(t.items().map((i) => i.id)).toEqual(["signin-slowed"]);
	});

	test("the second factor or a passkey changed, said once with what", () => {
		const t = setup();
		t.happened("totp.disabled");
		t.happened("passkey.added");
		t.happened("passkey.added");
		const [item, ...rest] = t.items();
		expect(rest).toEqual([]);
		expect(item?.id).toBe("signin-factor-changed");
		expect(item?.detail).toContain("two-factor was turned off");
		expect(item?.detail).toContain("a passkey was added");
		expect(item?.detail).not.toContain("turned on");
		t.clock.t += 25 * HOUR;
		for (const action of ["totp.enabled", "passkey.removed"])
			t.happened(action);
		expect(t.items()[0]?.detail).toContain("two-factor was turned on");
		expect(t.items()[0]?.detail).toContain("a passkey was removed");
	});

	test("a passkey for signing in from outside was added", () => {
		const t = setup();
		t.happened("signin.passkey.added", { passkey: "p1" });
		expect(t.items()).toMatchObject([
			{ id: "signin-outside-passkey", href: "/settings/sign-in-outside" },
		]);
	});

	test("all of it is gone after 24 hours", () => {
		const t = setup();
		t.devices.issue("Chrome on Linux", "button", false);
		t.clock.t += 1000;
		t.devices.issue("Safari on iOS", "cli", false);
		t.happened("login.slowed");
		t.happened("totp.disabled");
		t.happened("signin.passkey.added");
		t.clock.t += 24 * HOUR - 1;
		expect(t.items()).toHaveLength(4);
		t.clock.t += 1;
		expect(t.items()).toEqual([]);
	});

	test("no IP address is in any text, and each item is one the panel takes", () => {
		const t = setup();
		t.devices.issue("Chrome on Linux", "button", false);
		t.clock.t += 1000;
		t.devices.issue("Safari on iOS", "cli", false);
		t.happened("login.slowed", { network: "lan", ip: "192.168.1.66" });
		t.happened("totp.disabled");
		t.happened("signin.passkey.added");
		expect(JSON.stringify(t.items())).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
		for (const item of t.items()) AttentionItem.parse(item);
	});

	test("they are in the panel's list", async () => {
		const origin = "https://neo.example.com";
		const db = openDb(":memory:");
		runMigrations(db);
		const auth = createAuth(db, { now: () => T0 });
		const app = await createApp({
			db,
			auth,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => T0,
			config: {
				origins: [origin],
				features: ["home"],
				version: "9.9.9",
				cookieSecure: "false",
			},
		});
		cleanup.push(async () => {
			await app.close();
			db.$client.close();
		});
		await auth.setupWithToken(issueSetupToken(db, T0), "correct horse battery");
		writeAudit(db, T0, { action: "login.slowed" });
		const login = await app.inject({
			method: "POST",
			url: "/trpc/auth.login",
			headers: {
				origin,
				cookie: knownDevice(auth),
				"content-type": "application/json",
			},
			payload: JSON.stringify({ password: "correct horse battery" }),
		});
		const list = await app.inject({
			url: "/trpc/attention.list",
			headers: {
				cookie: sessionCookieOf(login.headers["set-cookie"]) as string,
			},
		});
		expect(list.json().result.data.map((i: { id: string }) => i.id)).toContain(
			"signin-slowed",
		);
	});
});
