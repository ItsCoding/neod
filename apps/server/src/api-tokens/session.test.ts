import { TOKEN_NEEDS_SESSION } from "@neo/shared";
import type { TRPCError } from "@trpc/server";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { signIn } from "../../test/signin.js";
import { auditActor } from "../auth/audit.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { appRouter } from "../routers/index.js";
import { sessionActive } from "../trpc.js";
import { createTokenService, type TokenService } from "./service.js";
import { tokenContext } from "./session.js";

// A token session through the real routers (`createCaller`), over a real auth, token service and CSRF. The base context is built by
// hand (what a `/mcp` request would carry); `settings.activity.price` is a plain `authedProcedure` query and a `recentLoginProcedure`
// mutation that audits through `auditActor`, so it exercises every part of the session.

const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const PRICE = { perKwh: 0.31, currency: "EUR" } as const;

let db: ReturnType<typeof openDb>;
let clock: { now: number };
let auth: ReturnType<typeof createAuth>;
let tokens: TokenService;
let base: Context;

beforeEach(async () => {
	db = openDb(":memory:");
	runMigrations(db);
	clock = { now: T0 };
	auth = createAuth(db, { now: () => clock.now });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	tokens = createTokenService(db, () => clock.now);
	base = {
		deps: {
			db,
			auth,
			clock: () => clock.now,
			config: { features: ["activity"] },
		},
		csrf: createCsrf(db, T0),
		services: { apiTokens: tokens },
		session: null,
		ip: "10.0.0.9",
		network: "lan",
		peer: "10.0.0.9",
		cookie: "stale=cookie",
		assistant: { chatId: "not-this" },
	} as unknown as Context;
});
afterEach(() => db.$client.close());

const make = (name = "laptop") =>
	tokens.create({
		name,
		ceiling: "control",
		allowShell: false,
		lifetime: "90d",
	});
const callerFor = (token: { id: string; name: string }) =>
	appRouter.createCaller(tokenContext(base, token));
const browserLogin = async () => {
	const login = await signIn(auth, PASSWORD, "10.0.0.5", "test", false);
	if (!("cookie" in login)) throw new Error("no session");
	return login;
};
const errorOf = async (run: () => Promise<unknown>) => {
	try {
		await run();
	} catch (error) {
		return error as TRPCError;
	}
	throw new Error("did not throw");
};

describe("tokenContext", () => {
	test("is a token session of the owner with the token's own CSRF, no cookie and no assistant marker", () => {
		const { id } = make();
		const ctx = tokenContext(base, { id, name: "laptop" });
		expect(ctx.session).toMatchObject({
			id: `token:${id}`,
			tokenId: id,
			ownerId: "owner",
			createdAt: T0,
			// a token is no known device, and its calls come in on the network of the /mcp request
			deviceId: "",
		});
		expect(ctx.csrf.valid(ctx.session?.id ?? "", ctx.csrfHeader)).toBe(true);
		expect(ctx.cookie).toBeUndefined();
		expect(ctx.assistant).toBeUndefined();
		expect(ctx.apiToken).toEqual({ id, name: "laptop" });
		expect(() => ctx.requireHttp()).toThrow(/plain HTTP/);
		expect(() => ctx.setCookie("x")).toThrow(/plain HTTP/);
		// the rest is what the request carried
		expect(ctx.ip).toBe("10.0.0.9");
		expect(ctx.peer).toBe("10.0.0.9");
	});

	test("the session ends with the token's expiry", () => {
		const { id } = make();
		expect(tokenContext(base, { id, name: "laptop" }).session?.expiresAt).toBe(
			T0 + 90 * 24 * HOUR,
		);
	});
});

describe("a token session in the routers", () => {
	test("runs an authed query and a mutation (CSRF holds)", async () => {
		const token = make();
		await browserLogin();
		const caller = callerFor({ id: token.id, name: "laptop" });
		expect(await caller.settings.activity.price.get()).toBeNull();
		expect(await caller.settings.activity.price.set(PRICE)).toEqual(PRICE);
		expect(await caller.settings.activity.price.get()).toEqual(PRICE);
	});

	test("a wrong CSRF header is refused (the token session is no bypass of the check)", async () => {
		const token = make();
		await browserLogin();
		const ctx = tokenContext(base, { id: token.id, name: "laptop" });
		const caller = appRouter.createCaller({ ...ctx, csrfHeader: "wrong" });
		const error = await errorOf(() =>
			caller.settings.activity.price.set(PRICE),
		);
		expect(error.message).toMatch(/CSRF/);
	});

	test("after a revoke the next call is UNAUTHENTICATED", async () => {
		const token = make();
		await browserLogin();
		expect(
			await callerFor({
				id: token.id,
				name: "laptop",
			}).settings.activity.price.get(),
		).toBeNull();
		tokens.revoke(token.id);
		const error = await errorOf(() =>
			callerFor({ id: token.id, name: "laptop" }).settings.activity.price.get(),
		);
		expect(error.code).toBe("UNAUTHORIZED");
		expect(error.message).toBe("Sign in first");
	});

	test("an expired token is UNAUTHENTICATED too", async () => {
		const token = make();
		const caller = callerFor({ id: token.id, name: "laptop" });
		clock.now = T0 + 91 * 24 * HOUR;
		const error = await errorOf(() => caller.settings.activity.price.get());
		expect(error.code).toBe("UNAUTHORIZED");
	});

	test("a token call needs some live session of the owner: refused with none, runs after a browser sign-in, refused again when it ends", async () => {
		const token = make();
		const who = { id: token.id, name: "laptop" };
		const refused = await errorOf(() =>
			callerFor(who).settings.activity.price.set(PRICE),
		);
		expect(refused.code).toBe("FORBIDDEN");
		expect(refused.message).toBe(TOKEN_NEEDS_SESSION);
		// the owner signs in on another device: the next call (a new context) counts it
		const browser = await browserLogin();
		expect(await callerFor(who).settings.activity.price.set(PRICE)).toEqual(
			PRICE,
		);
		// hours later the same sign-in still carries it (no 12 h rule)
		clock.now = T0 + 13 * HOUR;
		expect(await callerFor(who).settings.activity.price.set(PRICE)).toEqual(
			PRICE,
		);
		auth.revoke(browser.session.id);
		const ended = await errorOf(() =>
			callerFor(who).settings.activity.price.set(PRICE),
		);
		expect(ended.message).toBe(TOKEN_NEEDS_SESSION);
	});

	test("the rows a router audits say `token:<name>` with the token id, and never the token", async () => {
		const token = make("ci-box");
		await browserLogin();
		await callerFor({
			id: token.id,
			name: "ci-box",
		}).settings.activity.price.set(PRICE);
		const rows = db
			.select()
			.from(audit)
			.all()
			.filter((row) => row.action === "settings.activity.price.set");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			actor: "token:ci-box",
			detail: { tokenId: token.id },
			ip: "10.0.0.9",
		});
		expect(JSON.stringify(db.select().from(audit).all())).not.toContain(
			token.token,
		);
	});
});

describe("sessionActive and the audit actor", () => {
	test("a browser session is judged by the session table, as before", async () => {
		const login = await browserLogin();
		expect(sessionActive(base, login.session)).toBe(true);
		auth.revoke(login.session.id);
		expect(sessionActive(base, login.session)).toBe(false);
	});

	test("a token session is judged by its token only; unknown token or no service fails closed", async () => {
		const token = make();
		const session = tokenContext(base, { id: token.id, name: "laptop" })
			.session as NonNullable<Context["session"]>;
		expect(sessionActive(base, session)).toBe(true);
		expect(
			sessionActive({ ...base, services: {} } as unknown as Context, session),
		).toBe(false);
		expect(sessionActive(base, { ...session, tokenId: "nope" })).toBe(false);
		// A made-up token session is not a browser session: auth.isActive of its id is false either way.
		expect(auth.isActive(session.id)).toBe(false);
	});

	test("auditActor: token beats assistant beats owner", () => {
		const session = { ownerId: "owner" };
		expect(auditActor({ session })).toEqual({ actor: "owner" });
		expect(auditActor({ session, assistant: { chatId: "c" } })).toEqual({
			actor: "assistant",
			detail: { chatId: "c" },
		});
		expect(
			auditActor({
				session,
				assistant: { chatId: "c" },
				apiToken: { id: "t1", name: "mac" },
			}),
		).toEqual({ actor: "token:mac", detail: { tokenId: "t1" } });
	});
});
