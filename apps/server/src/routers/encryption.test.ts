import type { TRPCError } from "@trpc/server";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { signIn } from "../../test/signin.js";
import { createTokenService } from "../api-tokens/service.js";
import { tokenContext } from "../api-tokens/session.js";
import { createAuth, type Session } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { NOT_CONFIGURED, PrebootHost } from "../preboot-host/service.js";
import { appRouter } from "./index.js";

// encryption.status / encryption.refresh: the owner's panel only. The status is facts and flags; refresh is critical and starts the job.

const PASSWORD = "correct horse battery";
const T0 = Date.parse("2026-12-21T12:00:00.000Z");
const CANARY = "CANARY-DO-NOT-LEAK";

let db: ReturnType<typeof openDb>;
let auth: ReturnType<typeof createAuth>;
let session: Session;
let started: { kind: string; params: unknown }[];
let active: boolean;

const host = (enabled = true, answer?: unknown) =>
	new PrebootHost({
		helper: {
			call: (async () =>
				answer ?? {
					...NOT_CONFIGURED,
					configured: true,
					layout: "fresh",
					pinnedKernel: "6.12.1",
					initramfs: [{ kernel: "6.12.1", ok: true, missing: [], builtAt: 1 }],
					recoveryKeyPresent: true,
					sshLogins: 1,
					tailscale: "host",
				}) as never,
		},
		enabled,
		now: () => T0,
	});

const makeCtx = (
	preboot: PrebootHost | undefined,
	withSession = true,
): Context => {
	const csrf = createCsrf(db, T0);
	return {
		deps: { db, auth, clock: () => T0, config: { features: ["home"] } },
		csrf,
		services: {
			...(preboot ? { preboot } : {}),
			jobs: {
				list: () => (active ? [{ id: "running" }] : []),
				start: async (kind: string, params: unknown) => {
					started.push({ kind, params });
					return { id: "job123456789" };
				},
			},
		},
		...(withSession ? { session, csrfHeader: csrf.token(session.id) } : {}),
		ip: "10.0.0.5",
		network: "lan",
		peer: "127.0.0.1",
	} as unknown as Context;
};

beforeEach(async () => {
	db = openDb(":memory:");
	runMigrations(db);
	auth = createAuth(db, { now: () => T0 });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "10.0.0.5", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	session = login.session;
	started = [];
	active = false;
});
afterEach(() => db.$client.close());

const errorOf = async (run: () => Promise<unknown>) => {
	try {
		await run();
	} catch (error) {
		return error as TRPCError;
	}
	throw new Error("did not throw");
};
const confirm = () => auth.confirm(session, PASSWORD, undefined, "10.0.0.5");

describe("encryption.status", () => {
	test("shows the status of the helper", async () => {
		const caller = appRouter.createCaller(makeCtx(host()));
		const s = await caller.encryption.status();
		expect(s).toMatchObject({
			configured: true,
			layout: "fresh",
			pinnedKernel: "6.12.1",
			recoveryKeyPresent: true,
			sshLogins: 1,
		});
	});

	test("a host without the service, or with it off, says not configured and the helper is not asked", async () => {
		for (const h of [undefined, host(false)]) {
			const caller = appRouter.createCaller(makeCtx(h));
			expect(await caller.encryption.status()).toEqual({
				...NOT_CONFIGURED,
				outdatedKernels: [],
			});
		}
	});

	test("an answer of the helper with anything outside the schema is not passed on", async () => {
		const caller = appRouter.createCaller(
			makeCtx(host(true, { ...NOT_CONFIGURED, recoveryKey: CANARY })),
		);
		const e = await errorOf(() => caller.encryption.status());
		expect(e.message).not.toContain(CANARY);
	});

	test("signed out: refused", async () => {
		const caller = appRouter.createCaller(makeCtx(host(), false));
		expect((await errorOf(() => caller.encryption.status())).code).toBe(
			"UNAUTHORIZED",
		);
		expect((await errorOf(() => caller.encryption.refresh())).code).toBe(
			"UNAUTHORIZED",
		);
	});

	test("an API token sees nothing and rebuilds nothing", async () => {
		const tokens = createTokenService(db, () => T0);
		const made = tokens.create({
			name: "laptop",
			ceiling: "always",
			allowShell: true,
			lifetime: "90d",
		});
		const base = makeCtx(host());
		base.services = { ...base.services, apiTokens: tokens };
		const caller = appRouter.createCaller(
			tokenContext(base, { id: made.id, name: "laptop" }),
		);
		for (const run of [
			() => caller.encryption.status(),
			() => caller.encryption.refresh(),
		]) {
			const e = await errorOf(run);
			expect(e.code).toBe("FORBIDDEN");
			expect(e.message).toBe("The encryption status is shown in the panel.");
		}
		expect(started).toEqual([]);
	});
});

describe("encryption.refresh", () => {
	test("is critical: refused without the confirmation, one job per confirmation, audited", async () => {
		const caller = appRouter.createCaller(makeCtx(host()));
		const refused = await errorOf(() => caller.encryption.refresh());
		expect(refused.code).toBe("FORBIDDEN");
		expect(started).toEqual([]);
		await confirm();
		expect(await caller.encryption.refresh()).toEqual({
			jobId: "job123456789",
		});
		expect(started).toEqual([{ kind: "preboot.refresh", params: {} }]);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
		).toContain("encryption.refresh");
		// the confirmation is spent
		expect((await errorOf(() => caller.encryption.refresh())).code).toBe(
			"FORBIDDEN",
		);
	});

	test("a host that does not encrypt at boot has nothing to rebuild; a rebuild that runs is not started twice", async () => {
		await confirm();
		const none = appRouter.createCaller(makeCtx(host(false)));
		expect((await errorOf(() => none.encryption.refresh())).code).toBe(
			"NOT_FOUND",
		);
		await confirm();
		active = true;
		const caller = appRouter.createCaller(makeCtx(host()));
		expect((await errorOf(() => caller.encryption.refresh())).code).toBe(
			"CONFLICT",
		);
		expect(started).toEqual([]);
	});
});

describe("encryption.status: which images are only outdated (E9)", () => {
	const KERNEL = "6.12.122+deb13-amd64";
	const stale =
		"not rebuilt since its inputs changed: it may still hold what was taken away ?a removed ssh key?";
	const statusWith = async (missing: string[]) => {
		const caller = appRouter.createCaller(
			makeCtx(
				host(true, {
					...NOT_CONFIGURED,
					configured: true,
					pinnedKernel: KERNEL,
					initramfs: [{ kernel: KERNEL, ok: false, missing, builtAt: 1 }],
				}),
			),
		);
		return caller.encryption.status();
	};

	test("an image held back for no other reason is named", async () => {
		expect((await statusWith([stale])).outdatedKernels).toEqual([KERNEL]);
	});

	test("an image with a part missing is not", async () => {
		expect((await statusWith([stale, "dropbear"])).outdatedKernels).toEqual([]);
		expect((await statusWith(["dropbear"])).outdatedKernels).toEqual([]);
	});
});
