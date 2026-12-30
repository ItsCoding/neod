import { createHost, createMockHelperHandle } from "@neo/host";
import type { FeatureId } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { PRESET, writePolicy } from "../access/policy.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(
	features: FeatureId[] = ["updates"],
	lanMaxHours?: number,
) {
	const db = openDb(":memory:");
	runMigrations(db);
	const clock = { t: T0 };
	const auth = createAuth(db, { now: () => clock.t });
	const helper = createMockHelperHandle({
		now: () => clock.t,
		apt: { manual: true },
	});
	const app = await createApp({
		db,
		auth,
		host: { ...createHost({ NEO_HOST: "mock" }), helper },
		clock: () => clock.t,
		config: {
			origins: [ORIGIN],
			features,
			version: "1",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	if (lanMaxHours !== undefined) {
		const policy = structuredClone(PRESET);
		policy.signin.lan.maxHours = lanMaxHours;
		writePolicy(db, policy, "test", T0);
	}
	const login = await app.inject({
		method: "POST",
		url: "/trpc/auth.login",
		headers: {
			origin: ORIGIN,
			"content-type": "application/json",
			cookie: knownDevice(auth),
		},
		payload: JSON.stringify({ password: PASSWORD }),
	});
	const cookie = sessionCookieOf(login.headers["set-cookie"]) as string;
	const csrf = login.json().result.data.csrfToken as string;
	return { app, db, helper, cookie, csrf, clock };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

const mutate = (
	c: Ctx,
	path: string,
	body: unknown,
	over: { csrf?: string | null; cookie?: string | null } = {},
) =>
	c.app.inject({
		method: "POST",
		url: `/trpc/${path}`,
		headers: {
			origin: ORIGIN,
			...(over.cookie === null ? {} : { cookie: over.cookie ?? c.cookie }),
			...(over.csrf === null ? {} : { "x-neo-csrf": over.csrf ?? c.csrf }),
			"content-type": "application/json",
		},
		payload: JSON.stringify(body),
	});

const query = (c: Ctx, path: string, input?: unknown, cookie?: string | null) =>
	c.app.inject({
		method: "GET",
		url: `/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
		headers: cookie === null ? {} : { cookie: cookie ?? c.cookie },
	});

const audits = (c: Ctx) =>
	c.db
		.select()
		.from(audit)
		.all()
		.map((r) => r.action);

/** A check that ran: the fixture list of three packages. */
async function checked(c: Ctx) {
	const r = await mutate(c, "updates.apt.check", {});
	expect(r.statusCode, r.body).toBe(200);
	c.helper.apt.finish("check", true);
	c.clock.t += 60_000;
	await query(c, "updates.apt.status");
}

describe("updates.apt", () => {
	test("status needs a session and the feature", async () => {
		const c = await setup();
		expect(
			(await query(c, "updates.apt.status", undefined, null)).statusCode,
		).toBe(401);
		const status = await query(c, "updates.apt.status");
		expect(status.statusCode, status.body).toBe(200);
		expect(status.json().result.data).toMatchObject({
			available: true,
			running: null,
			lastCheck: null,
			reboot: { required: false },
		});
		const off = await setup(["home"]);
		const r = await query(off, "updates.apt.status");
		expect(r.statusCode).toBe(503);
		const m = await mutate(off, "updates.apt.check", {});
		expect(m.statusCode).toBe(503);
		expect(off.helper.apt.starts()).toEqual([]);
	});

	test("a check needs the CSRF token, is audited, and shows its list once the unit ended", async () => {
		const c = await setup();
		expect(
			(await mutate(c, "updates.apt.check", {}, { csrf: null })).statusCode,
		).toBe(403);
		expect(c.helper.apt.starts()).toEqual([]);
		await checked(c);
		expect(audits(c)).toContain("updates.apt.check");
		const status = (await query(c, "updates.apt.status")).json().result.data;
		expect(
			status.lastCheck.packages.map((p: { name: string }) => p.name),
		).toEqual(["libssl3t64", "openssh-server", "base-files"]);
		const runs = (await query(c, "updates.apt.runs")).json().result.data;
		expect(runs[0]).toMatchObject({
			kind: "check",
			state: "succeeded",
			// three from `upgrade` and the security kernel it keeps back
			summary: "4 updates found (3 security)",
		});
		const detail = await query(c, "updates.apt.run", { id: runs[0].id });
		expect(detail.json().result.data.log).toContain("== simulate ==");
		expect((await query(c, "updates.apt.run", { id: "nope" })).statusCode).toBe(
			404,
		);
	});

	test("an upgrade needs the acknowledgement for workload packages, no fresh login, and is audited", async () => {
		const c = await setup();
		await checked(c);
		// A day later the sign-in is the same (no 12 h rule any more), but the list of updates is old.
		c.clock.t += DAY_MS;
		const { cookie, csrf } = c;
		// the list is old now: check again first
		const stale = await mutate(
			c,
			"updates.apt.upgrade",
			{ acknowledgeWorkloads: true },
			{ cookie, csrf },
		);
		expect(stale.statusCode).toBe(400);
		expect(stale.json().error.message).toMatch(/Check for updates first/);
		await mutate(c, "updates.apt.check", {}, { cookie, csrf });
		c.helper.apt.finish("check", true);
		await query(c, "updates.apt.status", undefined, cookie);
		c.clock.t += 60_000;
		const noAck = await mutate(
			c,
			"updates.apt.upgrade",
			{ acknowledgeWorkloads: false },
			{ cookie, csrf },
		);
		expect(noAck.statusCode).toBe(400);
		expect(noAck.json().error.message).toContain("openssh-server");
		expect(c.helper.apt.starts()).toEqual(["check", "check"]);
		const ok = await mutate(
			c,
			"updates.apt.upgrade",
			{ acknowledgeWorkloads: true },
			{ cookie, csrf },
		);
		expect(ok.statusCode, ok.body).toBe(200);
		expect(c.helper.apt.starts().at(-1)).toBe("upgrade");
		expect(audits(c)).toContain("updates.apt.upgrade+workloads");
	});

	test("a former recent-login call passes with a session whose sign-in is 30 days old", async () => {
		const c = await setup(["updates"], 720);
		await checked(c);
		c.clock.t += 30 * DAY_MS - 10 * 60_000;
		await mutate(c, "updates.apt.check", {});
		c.helper.apt.finish("check", true);
		await query(c, "updates.apt.status");
		c.clock.t += 60_000;
		const ok = await mutate(c, "updates.apt.upgrade", {
			acknowledgeWorkloads: true,
		});
		expect(ok.statusCode, ok.body).toBe(200);
		expect(c.helper.apt.starts().at(-1)).toBe("upgrade");
	});

	test("hostile or extra input never reaches the service", async () => {
		const c = await setup();
		await checked(c);
		for (const body of [
			{ acknowledgeWorkloads: "yes" },
			{ acknowledgeWorkloads: true, mode: "dist-upgrade" },
			{ command: "rm -rf /" },
		]) {
			const r = await mutate(c, "updates.apt.upgrade", body);
			expect(r.statusCode, JSON.stringify(body)).toBe(400);
		}
		expect(c.helper.apt.starts()).toEqual(["check"]);
	});

	test("reboot: the typed word and the password are required each time, the audit row comes first and the helper is asked once", async () => {
		const c = await setup();
		expect((await mutate(c, "updates.apt.reboot", {})).statusCode).toBe(400);
		expect(
			(await mutate(c, "updates.apt.reboot", { confirm: "yes" })).statusCode,
		).toBe(400);
		expect(
			(await mutate(c, "updates.apt.reboot", { confirm: "reboot" })).statusCode,
		).toBe(403);
		expect(c.helper.apt.rebootCalls()).toBe(0);
		await mutate(c, "auth.confirm", { password: PASSWORD });
		const ok = await mutate(c, "updates.apt.reboot", { confirm: "reboot" });
		expect(ok.statusCode, ok.body).toBe(200);
		expect(c.helper.apt.rebootCalls()).toBe(1);
		expect(audits(c)).toContain("updates.apt.reboot");
		// a confirmation is good for one restart
		const again = await mutate(c, "updates.apt.reboot", { confirm: "reboot" });
		expect(again.statusCode, again.body).toBe(403);
		expect(c.helper.apt.rebootCalls()).toBe(1);
	});

	test("a reboot while apt runs is refused before the password is asked for", async () => {
		const c = await setup();
		await mutate(c, "updates.apt.check", {});
		const r = await mutate(c, "updates.apt.reboot", { confirm: "reboot" });
		expect(r.statusCode).toBe(409);
		expect(r.body).toContain("Packages of this server are being installed");
		expect(c.helper.apt.rebootCalls()).toBe(0);
		expect(audits(c)).not.toContain("updates.apt.reboot");
	});

	test("the security switch and the image policy are gone: auto-update owns them now", async () => {
		const c = await setup();
		const on = await mutate(c, "updates.apt.security.set", { enabled: true });
		expect(on.statusCode).toBe(404);
		expect(audits(c)).not.toContain("updates.apt.security.on");
		expect((await query(c, "updates.images.policy")).statusCode).toBe(404);
		expect((await query(c, "updates.images.history")).statusCode).toBe(404);
		const status = (await query(c, "updates.apt.status")).json().result.data;
		// the state of the switch is still shown (read only)
		expect(status.securityUpdates.enabled).toBe(false);
	});

	test("the reboot dialog asks what a reboot stops", async () => {
		const c = await setup();
		const r = await query(c, "updates.apt.rebootImpact");
		expect(r.statusCode, r.body).toBe(200);
		expect(r.json().result.data).toEqual({ machines: [], containers: 0 });
	});

	test("Home's attention list carries a waiting reboot", async () => {
		const c = await setup();
		await checked(c);
		await mutate(c, "updates.apt.upgrade", { acknowledgeWorkloads: true });
		c.helper.apt.finish("upgrade", true);
		await query(c, "updates.apt.status");
		const items = (await query(c, "attention.list")).json().result.data;
		expect(items.map((i: { id: string }) => i.id)).toContain(
			"apt-reboot-required",
		);
		expect(
			items.find((i: { id: string }) => i.id === "apt-reboot-required").href,
		).toBe("/settings/updates");
	});
});
