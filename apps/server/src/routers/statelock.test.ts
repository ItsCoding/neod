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
import { UnlockLog } from "../statelock/log.js";
import { appRouter } from "./index.js";

// The router of the unlock log: read-only for the owner's browser session (and dismissing Home's notice), nothing for a token.

const PASSWORD = "correct horse battery";
const T0 = Date.parse("2026-11-26T12:00:00.000Z");

let db: ReturnType<typeof openDb>;
let auth: ReturnType<typeof createAuth>;
let session: Session;
let attemptsFile: string;

const makeCtx = (log: UnlockLog | undefined, withSession = true): Context => {
	const csrf = createCsrf(db, T0);
	return {
		deps: { db, auth, clock: () => T0, config: { features: ["home"] } },
		csrf,
		services: { ...(log ? { statelock: log } : {}) },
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
	attemptsFile = [
		{
			at: new Date(T0 - 5000).toISOString(),
			source: "console",
			result: "opened",
		},
		{
			at: new Date(T0 - 4000).toISOString(),
			source: "10.0.0.9",
			result: "wrong",
		},
		{
			at: new Date(T0 - 3000).toISOString(),
			source: "10.0.0.9",
			result: "wrong",
		},
	]
		.map((l) => JSON.stringify(l))
		.join("\n");
});
afterEach(() => db.$client.close());

const log = (configured = true) =>
	new UnlockLog({
		db,
		configured,
		now: () => T0,
		readAttempts: async () => attemptsFile,
	});
const errorOf = async (run: () => Promise<unknown>) => {
	try {
		await run();
	} catch (error) {
		return error as TRPCError;
	}
	throw new Error("did not throw");
};

describe("statelock", () => {
	test("status and attempts show the log of a configured host", async () => {
		const l = log();
		await l.importAttempts();
		const caller = appRouter.createCaller(makeCtx(l));
		expect(await caller.statelock.status()).toEqual({
			configured: true,
			lastUnlock: { at: T0 - 5000, source: "console" },
			failedSinceLast: 2,
		});
		const rows = await caller.statelock.attempts({ limit: 2 });
		expect(rows.map((r) => [r.source, r.result])).toEqual([
			["10.0.0.9", "wrong"],
			["10.0.0.9", "wrong"],
		]);
		const rest = await caller.statelock.attempts({
			limit: 5,
			before: rows[1]?.id,
		});
		expect(rest.map((r) => r.result)).toEqual(["opened"]);
		// a page size over the limit is refused by the schema
		expect(
			(await errorOf(() => caller.statelock.attempts({ limit: 1000 }))).code,
		).toBe("BAD_REQUEST");
	});

	test("a host without the state lock says so and has no rows (no service, or one that is not configured)", async () => {
		for (const l of [undefined, log(false)]) {
			const caller = appRouter.createCaller(makeCtx(l));
			expect(await caller.statelock.status()).toEqual({
				configured: false,
				lastUnlock: null,
				failedSinceLast: 0,
			});
			expect(await caller.statelock.attempts({ limit: 50 })).toEqual([]);
			expect(
				(await errorOf(() => caller.statelock.dismissFailures())).code,
			).toBe("NOT_FOUND");
		}
	});

	test("dismissing clears the count, keeps the log, and is audited", async () => {
		const l = log();
		await l.importAttempts();
		const caller = appRouter.createCaller(makeCtx(l));
		expect(await caller.statelock.dismissFailures()).toEqual({ ok: true });
		expect((await caller.statelock.status()).failedSinceLast).toBe(0);
		expect(await caller.statelock.attempts({ limit: 50 })).toHaveLength(3);
		const rows = db.select().from(audit).all();
		expect(rows.map((r) => r.action)).toContain("statelock.dismiss-failures");
		// The sign-in rows name the method (`"method":"password"`), which is not the password.
		expect(
			JSON.stringify(rows).replaceAll(`"method":"password"`, ""),
		).not.toMatch(/secret|password/i);
	});

	test("signed out: every call is refused", async () => {
		const caller = appRouter.createCaller(makeCtx(log(), false));
		for (const run of [
			() => caller.statelock.status(),
			() => caller.statelock.attempts({ limit: 10 }),
			() => caller.statelock.dismissFailures(),
		]) {
			expect((await errorOf(run)).code).toBe("UNAUTHORIZED");
		}
	});

	test("a token session sees and changes nothing: no MCP route to the unlock log", async () => {
		const tokens = createTokenService(db, () => T0);
		const made = tokens.create({
			name: "laptop",
			ceiling: "always",
			allowShell: true,
			lifetime: "90d",
		});
		const base = makeCtx(log());
		base.services = { ...base.services, apiTokens: tokens };
		const caller = appRouter.createCaller(
			tokenContext(base, { id: made.id, name: "laptop" }),
		);
		for (const run of [
			() => caller.statelock.status(),
			() => caller.statelock.attempts({ limit: 10 }),
			() => caller.statelock.dismissFailures(),
		]) {
			const e = await errorOf(run);
			expect(e.code).toBe("FORBIDDEN");
			expect(e.message).toBe("The unlock log is shown in the panel.");
		}
	});
});
