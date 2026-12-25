import { createHost } from "@neo/host";
import type { EncryptionStatus, FeatureId } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../test/signin.js";
import { createApp } from "./app.js";
import { type Auth, createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { ok } from "./connectivity/probes.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { REBOOT_ARMED_NOTE, REBOOT_SPLIT } from "./preboot-host/guard.js";
import { NOT_CONFIGURED, PrebootHost } from "./preboot-host/service.js";
import { UnlockLog } from "./statelock/log.js";

// Wiring: what createApp does with the encryption state of the host. The state is asked every time, not once at the start: a host that
// gets a preboot.conf while neod runs, or that has an armed in-place request or a half-done split of /boot with no conf at all, is
// treated accordingly by Home, the reboot guard and the reboot dialog without a restart. A plain host with none of these is unchanged.

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

const FEATURES = ["home", "updates"] as FeatureId[];

/** The facts the helper answers; the test changes them while the app runs. */
function world() {
	const w = {
		conf: false,
		status: { ...NOT_CONFIGURED } as EncryptionStatus,
		asked: 0,
	};
	const preboot = new PrebootHost({
		helper: {
			call: (async (op: string) => {
				if (op === "preboot.status") {
					w.asked++;
					return w.status;
				}
				return { text: null };
			}) as never,
		},
		enabled: () => w.conf,
		watch: true,
		now: () => T0,
		// every read is fresh: the test moves the facts
		ttlMs: 0,
	});
	return { w, preboot };
}

async function setup(preboot: PrebootHost, confNow: () => boolean) {
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0 });
	const statelock = new UnlockLog({
		db,
		configured: confNow,
		now: () => T0,
		readAttempts: async () => null,
	});
	const app = await createApp({
		db,
		auth,
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => T0,
		config: {
			origins: [ORIGIN],
			features: FEATURES,
			version: "9.9.9",
			cookieSecure: "false",
		},
		connectivity: { tickMs: 10, probe: async () => ok(3) },
		services: { statelock, preboot },
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const { cookie, csrfToken } = await signIn(app, auth);
	return { app, cookie, csrfToken, statelock };
}

async function signIn(app: FastifyInstance, auth: Auth) {
	const res = await app.inject({
		method: "POST",
		url: "/trpc/auth.login",
		headers: {
			origin: ORIGIN,
			"content-type": "application/json",
			cookie: knownDevice(auth),
		},
		payload: JSON.stringify({ password: PASSWORD }),
	});
	const { csrfToken } = res.json().result.data as { csrfToken: string };
	return {
		cookie: sessionCookieOf(res.headers["set-cookie"]) as string,
		csrfToken,
	};
}

const query = async (app: FastifyInstance, path: string, cookie: string) => {
	const res = await app.inject({
		method: "GET",
		url: `/trpc/${path}`,
		headers: { cookie },
	});
	return (res.json() as { result?: { data: unknown }; error?: unknown }).result
		?.data;
};

const reboot = async (
	app: FastifyInstance,
	cookie: string,
	csrfToken: string,
) => {
	const res = await app.inject({
		method: "POST",
		url: "/trpc/updates.apt.reboot",
		headers: {
			origin: ORIGIN,
			"content-type": "application/json",
			cookie,
			"x-neo-csrf": csrfToken,
		},
		payload: JSON.stringify({ confirm: "reboot" }),
	});
	return res;
};

const attentionIds = async (app: FastifyInstance, cookie: string) =>
	((await query(app, "attention.list", cookie)) as { id: string }[]).map(
		(i) => i.id,
	);

describe("a plain real host that watches", () => {
	test("no preboot.conf, no step: no item, no note, the reboot is not held", async () => {
		const { w, preboot } = world();
		const { app, cookie } = await setup(preboot, () => w.conf);
		expect(await attentionIds(app, cookie)).not.toEqual(
			expect.arrayContaining([expect.stringMatching(/^preboot-/)]),
		);
		const impact = (await query(app, "updates.apt.rebootImpact", cookie)) as {
			notes?: string[];
		};
		expect(impact.notes ?? []).toEqual([]);
	});
});

describe("the states before a preboot.conf exists", () => {
	test("a refused split and an armed request are Home items without a restart", async () => {
		const { w, preboot } = world();
		const { app, cookie } = await setup(preboot, () => w.conf);
		await preboot.status({ fresh: true });
		expect(await attentionIds(app, cookie)).not.toContain(
			"preboot-inplace-refused",
		);
		w.status = {
			...NOT_CONFIGURED,
			inplaceStep: "split-refused",
			inplaceReason: "The boot partition is too small",
		};
		await preboot.status({ fresh: true });
		expect(await attentionIds(app, cookie)).toContain(
			"preboot-inplace-refused",
		);
		w.status = { ...NOT_CONFIGURED, inplaceStep: "encrypt-requested" };
		await preboot.status({ fresh: true });
		const ids = await attentionIds(app, cookie);
		expect(ids).toContain("preboot-request-armed");
		expect(ids).not.toContain("preboot-inplace-refused");
		// the reboot dialog says what the next reboot does
		const impact = (await query(app, "updates.apt.rebootImpact", cookie)) as {
			notes?: string[];
		};
		expect(impact.notes).toEqual([REBOOT_ARMED_NOTE]);
	});

	test("an unfinished split of /boot is a Home error and the reboot is refused", async () => {
		const { w, preboot } = world();
		const { app, cookie, csrfToken } = await setup(preboot, () => w.conf);
		w.status = {
			...NOT_CONFIGURED,
			initramfs: [
				{
					kernel: "boot-split",
					ok: false,
					missing: ["the new /boot is not mounted"],
					builtAt: 1,
				},
			],
		};
		await preboot.status({ fresh: true });
		expect(await attentionIds(app, cookie)).toContain("preboot-boot-split");
		const res = await reboot(app, cookie, csrfToken);
		expect(res.json().error.message).toBe(REBOOT_SPLIT);
	});
});

describe("a preboot.conf that appears while neod runs", () => {
	test("the host is encrypted from then on: the unlock log, the reboot note and the guard follow it", async () => {
		const { w, preboot } = world();
		const { app, cookie, csrfToken, statelock } = await setup(
			preboot,
			() => w.conf,
		);
		expect(statelock.configured).toBe(false);
		const before = (await query(app, "updates.apt.rebootImpact", cookie)) as {
			notes?: string[];
		};
		expect(before.notes ?? []).toEqual([]);

		w.conf = true;
		w.status = {
			...NOT_CONFIGURED,
			configured: true,
			layout: "inplace",
			// no pinned kernel with a verdict: the unlock environment is not complete
			pinnedKernel: null,
			inplaceStep: "encrypt-requested",
		};
		expect(statelock.configured).toBe(true);
		await preboot.status({ fresh: true });
		const ids = await attentionIds(app, cookie);
		expect(ids).toContain("preboot-incomplete");
		expect(ids).toContain("preboot-request-armed");
		const after = (await query(app, "updates.apt.rebootImpact", cookie)) as {
			notes?: string[];
		};
		expect(after.notes?.[0]).toContain("waits for the password");
		const res = await reboot(app, cookie, csrfToken);
		expect(res.json().error.message).toContain(
			"unlock environment is incomplete",
		);
	});
});
