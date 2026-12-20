import {
	NeoError,
	TOKEN_NEEDS_SESSION,
	TRANSPORT_REFUSED_MESSAGE,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type AppHarness, createAppHarness } from "../../test/assistant-app.js";
import { signIn } from "../../test/signin.js";
import {
	createTokenService,
	type TokenService,
} from "../api-tokens/service.js";
import { tokenOwner } from "../api-tokens/session.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, session as sessionTable } from "../db/schema.js";
import { createRefusalAudit } from "../terminal/ws.js";
import { createPreflightGate } from "./gates.js";
import type { RunOwner } from "./service.js";

// The calls of API tokens at the gates (spec 4.4): the owner of such a call is a token owner (`tokenOwner`), registered for the call's
// own chat id. The gates keep the transport rule. A token call needs some live session of the owner (`TOKEN_NEEDS_SESSION`), and nobody
// can sign in for a token call, so it is refused at once instead of waiting. No password is asked for again inside a session.

const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const CHAT = "token:abc:call-1";

let db: ReturnType<typeof openDb>;
let clock: { now: number };
let auth: ReturnType<typeof createAuth>;
let tokens: TokenService;
let tokenId: string;

beforeEach(async () => {
	db = openDb(":memory:");
	runMigrations(db);
	clock = { now: T0 };
	auth = createAuth(db, { now: () => clock.now });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	tokens = createTokenService(db, () => clock.now);
	tokenId = tokens.create({
		name: "laptop",
		ceiling: "always",
		allowShell: true,
		lifetime: "90d",
	}).id;
	const login = await signIn(auth, PASSWORD, "10.0.0.5", "test", false);
	if (!("cookie" in login)) throw new Error("no session");
});
afterEach(() => db.$client.close());

function owner(peer: string | undefined, extra: Partial<Context> = {}) {
	const base = {
		deps: { auth, clock: () => clock.now },
		csrf: createCsrf(db, T0),
		services: { apiTokens: tokens },
		session: null,
		peer,
		forwardedProto: undefined,
		listener: undefined,
		ingress: "main",
		gatePassed: false,
		policy: { transportMode: () => "interim" },
		refusal: createRefusalAudit(db, () => clock.now),
		ip: "10.0.0.5",
		...extra,
	} as unknown as Context;
	return tokenOwner(base, { id: tokenId, name: "laptop" });
}

const deps = (who: RunOwner | undefined, external = true) => ({
	owner: (chatId: string) => (chatId === CHAT ? who : undefined),
	external: (chatId: string) => external && chatId === CHAT,
});
// the adapter applies the gate before the tool runs (`createPreflightGate`); the m-4 rule for a tool that calls it from inside is in gates.test.ts
const call = () => ({
	chatId: CHAT,
	signal: new AbortController().signal,
});
const refusals = () =>
	db
		.select()
		.from(audit)
		.all()
		.filter((row) => row.action.startsWith("terminal.refused"));
/** The owner signs out everywhere: no live session is left for a token call to lean on. */
const signOut = () => {
	for (const row of db.select().from(sessionTable).all()) auth.revoke(row.id);
};

describe("the shell gate for a call of an API token", () => {
	test("a fresh login on a loopback peer passes and audits nothing", async () => {
		await createPreflightGate(deps(owner("127.0.0.1")))(call());
		expect(refusals()).toEqual([]);
	});

	test("a login hours old passes: no password is asked for again inside a session", async () => {
		clock.now += 13 * HOUR;
		await createPreflightGate(deps(owner("127.0.0.1")))(call());
		expect(refusals()).toEqual([]);
	});

	test("with no live session of the owner the call is refused at once with the sentence, and never waits", async () => {
		signOut();
		const gate = createPreflightGate(deps(owner("127.0.0.1")));
		const error = await gate(call()).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NeoError);
		expect(error).toMatchObject({
			code: "FORBIDDEN",
			message: TOKEN_NEEDS_SESSION,
		});
	});

	test("a sign-in of the owner in another session lets the next call through", async () => {
		signOut();
		const who = owner("127.0.0.1");
		const gate = createPreflightGate(deps(who));
		await expect(gate(call())).rejects.toThrow(TOKEN_NEEDS_SESSION);
		await signIn(auth, PASSWORD, "10.0.0.6", "phone", false);
		await gate(call());
	});

	test("the transport rule stays: a plain-HTTP peer is refused with the terminal's sentence, audited as the token", async () => {
		const gate = createPreflightGate(deps(owner("192.168.1.50")));
		const error = await gate(call()).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NeoError);
		expect(error).toMatchObject({
			code: "FORBIDDEN",
			message: TRANSPORT_REFUSED_MESSAGE,
		});
		expect(refusals()).toEqual([
			expect.objectContaining({
				action: "terminal.refused transport",
				actor: "token:laptop",
				target: CHAT,
			}),
		]);
	});

	test("a request the tunnel handed over is refused", async () => {
		const gate = createPreflightGate(
			deps(owner("127.0.0.1", { ingress: "tunnel", gatePassed: false })),
		);
		await expect(gate(call())).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("a revoked token ends the call (UNAUTHENTICATED), an expired one too", async () => {
		const gate = createPreflightGate(deps(owner("127.0.0.1")));
		tokens.revoke(tokenId);
		await expect(gate(call())).rejects.toMatchObject({
			code: "UNAUTHENTICATED",
		});
	});

	test("no owner registered for the chat is refused", async () => {
		await expect(
			createPreflightGate(deps(undefined))(call()),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

describe("AssistantService.withExternalOwner", () => {
	let h: AppHarness;
	afterEach(async () => {
		await h?.close();
	});

	const fake = (): RunOwner => ({
		ownerId: "owner",
		ip: "10.0.0.5",
		context: () => {
			throw new Error("not used");
		},
	});

	test("the gates' owner of the chat is the external owner while the function runs, and gone after it, also after a throw", async () => {
		h = await createAppHarness();
		const service = h.assistant.service;
		const who = fake();
		expect(service.ownerOf("token:t:1")).toBeUndefined();
		const seen = await service.withExternalOwner("token:t:1", who, async () =>
			service.ownerOf("token:t:1"),
		);
		expect(seen).toBe(who);
		expect(service.ownerOf("token:t:1")).toBeUndefined();
		await expect(
			service.withExternalOwner("token:t:1", who, async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(service.ownerOf("token:t:1")).toBeUndefined();
	});

	test("two calls run side by side, each under its own id; the same id twice is refused", async () => {
		h = await createAppHarness();
		const service = h.assistant.service;
		const a = fake();
		const b = fake();
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const first = service.withExternalOwner("token:t:1", a, () => gate);
		const second = service.withExternalOwner("token:t:2", b, async () => [
			service.ownerOf("token:t:1"),
			service.ownerOf("token:t:2"),
		]);
		expect(await second).toEqual([a, b]);
		await expect(
			service.withExternalOwner("token:t:1", b, async () => undefined),
		).rejects.toThrow(/already set/);
		release();
		await first;
		expect(service.ownerOf("token:t:1")).toBeUndefined();
	});

	test("the service's shell gate refuses an external owner with no live session at once, and the Assistant's own run is not affected", async () => {
		h = await createAppHarness();
		const service = h.assistant.service;
		const base = {
			deps: { auth: h.auth, clock: () => h.clock.now },
			csrf: createCsrf(h.db, T0),
			services: { apiTokens: createTokenService(h.db, () => h.clock.now) },
			session: null,
			peer: "127.0.0.1",
			forwardedProto: undefined,
			listener: undefined,
			ingress: "main",
			gatePassed: false,
			policy: { transportMode: () => "interim" },
			refusal: createRefusalAudit(h.db, () => h.clock.now),
			ip: "10.0.0.5",
		} as unknown as Context;
		const token = (base.services.apiTokens as TokenService).create({
			name: "mac",
			ceiling: "always",
			allowShell: true,
			lifetime: "none",
		});
		const who = tokenOwner(base, { id: token.id, name: "mac" });
		const signal = new AbortController().signal;
		// no owner has signed in
		await expect(
			service.withExternalOwner("token:mac:1", who, () =>
				service.preflightGate({ chatId: "token:mac:1", signal }),
			),
		).rejects.toThrow(TOKEN_NEEDS_SESSION);
		await h.login();
		await service.withExternalOwner("token:mac:2", who, () =>
			service.preflightGate({ chatId: "token:mac:2", signal }),
		);
		// a chat id that no run holds is still refused as before
		await expect(
			service.shellGate({ chatId: "token:mac:3", signal }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});
