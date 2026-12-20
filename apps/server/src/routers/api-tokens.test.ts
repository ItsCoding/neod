import { CONFIRM_MESSAGE } from "@neo/shared";
import type { TRPCError } from "@trpc/server";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { signIn } from "../../test/signin.js";
import {
	createTokenService,
	type TokenService,
} from "../api-tokens/service.js";
import { tokenContext } from "../api-tokens/session.js";
import { createAuth, type Session } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { appRouter } from "./index.js";

// The router of the Settings page: list, create, revoke and the call log. A browser session does all four; a token
// session none of them; create is a critical call (one confirmation, one call).

const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;

let db: ReturnType<typeof openDb>;
let clock: { now: number };
let auth: ReturnType<typeof createAuth>;
let tokens: TokenService;
let ctx: Context;
let session: Session;

beforeEach(async () => {
	db = openDb(":memory:");
	runMigrations(db);
	clock = { now: T0 };
	auth = createAuth(db, { now: () => clock.now });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	tokens = createTokenService(db, () => clock.now);
	const login = await signIn(auth, PASSWORD, "10.0.0.5", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	session = login.session;
	const csrf = createCsrf(db, T0);
	ctx = {
		deps: {
			db,
			auth,
			clock: () => clock.now,
			config: { features: ["home"] },
		},
		csrf,
		services: { apiTokens: tokens },
		session,
		ip: "10.0.0.5",
		network: "lan",
		peer: "127.0.0.1",
		csrfHeader: csrf.token(session.id),
	} as unknown as Context;
});
afterEach(() => db.$client.close());

const caller = (context: Context = ctx) => appRouter.createCaller(context);
/** Creating a token is a critical call: the owner confirms with the password first, and one confirmation lets one create through. */
const confirm = () => auth.confirm(session, PASSWORD, undefined, "10.0.0.5");
const create = async (
	body: Parameters<ReturnType<typeof caller>["apiTokens"]["create"]>[0],
) => {
	await confirm();
	return caller().apiTokens.create(body);
};
const errorOf = async (run: () => Promise<unknown>) => {
	try {
		await run();
	} catch (error) {
		return error as TRPCError;
	}
	throw new Error("did not throw");
};
const input = {
	name: "laptop",
	ceiling: "control",
	allowShell: false,
	lifetime: "90d",
} as const;

describe("apiTokens", () => {
	test("create returns the token once and list shows it without the hash or the token", async () => {
		const made = await create(input);
		expect(made.token).toMatch(/^neo_[a-z2-7]{52}$/);
		const list = await caller().apiTokens.list();
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({
			id: made.id,
			name: "laptop",
			prefix: made.token.slice(4, 12),
			ceiling: "control",
			allowShell: false,
			state: "active",
			expiresAt: T0 + 90 * 24 * HOUR,
		});
		const json = JSON.stringify(list);
		expect(json).not.toContain(made.token);
		expect(json).not.toContain("hash");
		expect(Object.keys(list[0] ?? {})).not.toContain("hash");
	});

	test("an upload-only token for the Shortcut is made here, shows once, is listed only when its kind is asked for, and is read-only", async () => {
		const made = await create({
			name: "iPhone",
			kind: "drop-upload",
			ceiling: "always",
			allowShell: true,
			lifetime: "none",
		});
		expect(made.token).toMatch(/^neo_[a-z2-7]{52}$/);
		expect(tokens.get(made.id)).toMatchObject({
			kind: "drop-upload",
			ceiling: "read",
			allowShell: false,
		});
		// The page of Claude Code's tokens does not show it; the Drop settings ask for its kind.
		expect(await caller().apiTokens.list()).toEqual([]);
		expect(await caller().apiTokens.list({ kind: "mcp" })).toEqual([]);
		const list = await caller().apiTokens.list({ kind: "drop-upload" });
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({ name: "iPhone", kind: "drop-upload" });
		expect(JSON.stringify(list)).not.toContain(made.token);
		const row = db
			.select()
			.from(audit)
			.all()
			.find((r) => r.action === "api-token.create");
		expect(row?.detail).toMatchObject({ kind: "drop-upload" });
		// It can be revoked like any other.
		await caller().apiTokens.revoke({ id: made.id });
		expect(
			(await caller().apiTokens.list({ kind: "drop-upload" }))[0]?.state,
		).toBe("revoked");
	});

	test("create takes the defaults of the spec: control, no shell, 90 days", async () => {
		const made = await create({ name: "defaults" } as never);
		expect(tokens.get(made.id)).toMatchObject({
			ceiling: "control",
			allowShell: false,
			expiresAt: T0 + 90 * 24 * HOUR,
		});
	});

	test("create refuses a bad name or an unknown ceiling", async () => {
		const bad = await errorOf(() => create({ ...input, name: "  " }));
		expect(bad.code).toBe("BAD_REQUEST");
		const ceiling = await errorOf(() =>
			create({ ...input, ceiling: "shell" } as never),
		);
		expect(ceiling.code).toBe("BAD_REQUEST");
	});

	test("create refuses the shell switch with a ceiling below control (INVALID) and stores nothing", async () => {
		for (const ceiling of ["read", "safe"] as const) {
			const error = await errorOf(() =>
				create({ ...input, ceiling, allowShell: true }),
			);
			expect(error.message).toBe(
				"Allow shell needs the Control or Always ceiling.",
			);
			expect(error.code).toBe("BAD_REQUEST");
		}
		expect(tokens.list()).toEqual([]);
		for (const ceiling of ["control", "always"] as const)
			await create({
				...input,
				name: ceiling,
				ceiling,
				allowShell: true,
			});
		expect(tokens.list()).toHaveLength(2);
	});

	test("a name used by an active token is a CONFLICT", async () => {
		await create(input);
		const error = await errorOf(() => create(input));
		expect(error.code).toBe("CONFLICT");
		expect(error.message).toBe("A token with this name exists.");
	});

	test("create is a critical call: refused without the confirmation, one create per confirmation; revoke, list and calls ask for nothing, hours later too", async () => {
		const made = await create(input);
		// no confirmation left: the second create is refused with the sentence the page turns into the confirm dialog
		const second = await errorOf(() =>
			caller().apiTokens.create({ ...input, name: "other" }),
		);
		expect(second.code).toBe("FORBIDDEN");
		expect(second.message).toBe(CONFIRM_MESSAGE);
		expect(tokens.list()).toHaveLength(1);
		// a confirmation older than two minutes is no confirmation
		await confirm();
		clock.now += 3 * 60_000;
		const late = await errorOf(() =>
			caller().apiTokens.create({ ...input, name: "other" }),
		);
		expect(late.message).toBe(CONFIRM_MESSAGE);
		// hours after the sign-in: no fresh login is asked for revoke, list or calls
		clock.now += 13 * HOUR;
		expect(await caller().apiTokens.list()).toHaveLength(1);
		expect(await caller().apiTokens.calls({ id: made.id, limit: 50 })).toEqual(
			[],
		);
		expect(await caller().apiTokens.revoke({ id: made.id })).toEqual({
			ok: true,
		});
		expect(tokens.get(made.id)?.revokedAt).not.toBeNull();
	});

	test("revoke ends the token; an unknown id is NOT_FOUND; a second revoke too", async () => {
		const made = await create(input);
		expect(await caller().apiTokens.revoke({ id: made.id })).toEqual({
			ok: true,
		});
		expect(tokens.authenticate(made.token)).toBeNull();
		expect((await caller().apiTokens.list())[0]?.state).toBe("revoked");
		const again = await errorOf(() =>
			caller().apiTokens.revoke({ id: made.id }),
		);
		expect(again.code).toBe("NOT_FOUND");
		const unknown = await errorOf(() =>
			caller().apiTokens.revoke({ id: "nope" }),
		);
		expect(unknown.code).toBe("NOT_FOUND");
	});

	test("calls pages the log, newest first, and an unknown token is NOT_FOUND", async () => {
		const made = await create(input);
		for (let i = 0; i < 5; i++) {
			clock.now = T0 + i * 10;
			tokens.logCall({
				tokenId: made.id,
				tool: "stacks_list",
				summary: `s${i}`,
				outcome: i === 2 ? "refused" : "ran",
				reason: i === 2 ? "why" : null,
				source: "10.0.0.7",
			});
		}
		const first = await caller().apiTokens.calls({ id: made.id, limit: 2 });
		expect(first.map((r) => r.summary)).toEqual(["s4", "s3"]);
		const next = await caller().apiTokens.calls({
			id: made.id,
			limit: 2,
			before: first[1]?.id,
		});
		expect(next.map((r) => r.summary)).toEqual(["s2", "s1"]);
		expect(next[0]).toMatchObject({ outcome: "refused", reason: "why" });
		const defaults = await caller().apiTokens.calls({ id: made.id } as never);
		expect(defaults).toHaveLength(5);
		const error = await errorOf(() =>
			caller().apiTokens.calls({ id: "nope", limit: 5 }),
		);
		expect(error.code).toBe("NOT_FOUND");
		const tooMany = await errorOf(() =>
			caller().apiTokens.calls({ id: made.id, limit: 201 }),
		);
		expect(tooMany.code).toBe("BAD_REQUEST");
	});

	test("every change is audited as the owner, by name and id, and the token is in no row", async () => {
		const made = await create(input);
		await caller().apiTokens.revoke({ id: made.id });
		const rows = db
			.select()
			.from(audit)
			.all()
			.filter((row) => row.action.startsWith("api-token."));
		expect(rows.map((row) => [row.action, row.target, row.actor])).toEqual([
			["api-token.create", "laptop", "owner"],
			["api-token.revoke", "laptop", "owner"],
		]);
		expect(rows[0]?.detail).toMatchObject({
			tokenId: made.id,
			ceiling: "control",
			allowShell: false,
			lifetime: "90d",
		});
		const dump = JSON.stringify(db.select().from(audit).all());
		expect(dump).not.toContain(made.token);
		expect(dump).not.toContain(made.token.slice(4));
	});

	test("a failed change writes no row", async () => {
		await errorOf(() => caller().apiTokens.revoke({ id: "nope" }));
		await create(input);
		await errorOf(() => create(input));
		expect(
			db
				.select()
				.from(audit)
				.all()
				.filter((row) => row.action.startsWith("api-token.")),
		).toHaveLength(1);
	});
});

describe("a token session", () => {
	const asToken = (made: { id: string }) =>
		caller(tokenContext(ctx, { id: made.id, name: "laptop" }));

	test("may not create or revoke tokens, even with a good ceiling (a token cannot mint or end tokens)", async () => {
		const made = await create({
			...input,
			ceiling: "always",
			allowShell: true,
		});
		const minted = await errorOf(() =>
			asToken(made).apiTokens.create({ ...input, name: "minted" }),
		);
		expect(minted.code).toBe("FORBIDDEN");
		expect(minted.message).toBe("API tokens are managed in the panel.");
		const revoke = await errorOf(() =>
			asToken(made).apiTokens.revoke({ id: made.id }),
		);
		expect(revoke.code).toBe("FORBIDDEN");
		expect(revoke.message).toBe("API tokens are managed in the panel.");
		expect(tokens.list()).toHaveLength(1);
		expect(tokens.get(made.id)?.revokedAt).toBeNull();
	});

	test("it does not read the token list or the call logs either", async () => {
		const made = await create(input);
		const list = await errorOf(() => asToken(made).apiTokens.list());
		expect(list.message).toBe("API tokens are managed in the panel.");
		const calls = await errorOf(() =>
			asToken(made).apiTokens.calls({ id: made.id, limit: 5 }),
		);
		expect(calls.message).toBe("API tokens are managed in the panel.");
	});

	test("the refusal comes before the confirmation step", async () => {
		const made = await create(input);
		clock.now += 13 * HOUR;
		const error = await errorOf(() =>
			asToken(made).apiTokens.create({ ...input, name: "x" }),
		);
		expect(error.message).toBe("API tokens are managed in the panel.");
	});
});

describe("without the service", () => {
	test("the router is UNAVAILABLE rather than failing open", async () => {
		const bare = { ...ctx, services: {} } as unknown as Context;
		const error = await errorOf(() => caller(bare).apiTokens.list());
		expect(error.code).toBe("SERVICE_UNAVAILABLE");
	});
});
