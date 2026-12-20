import { NeoError, type Network, TRANSPORT_REFUSED_MESSAGE } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { sessionOn, signIn } from "../../test/signin.js";
import { PRESET, readPolicy, writePolicy } from "../access/policy.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { createRefusalAudit } from "../terminal/ws.js";
import { createPreflightGate, createShellGate, shellGateOf } from "./gates.js";
import { ownerOfContext } from "./owner.js";
import type { RunOwner } from "./service.js";

// `shellGate`: the terminal's two rules for the tools that act like a shell. Real sessions and a real refusal audit; the context of the
// run is built by hand so a test can say which peer the run's request came in from.

const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;

let db: ReturnType<typeof openDb>;
let clock: { now: number };
let auth: ReturnType<typeof createAuth>;
let cookie = "";

beforeEach(async () => {
	db = openDb(":memory:");
	runMigrations(db);
	clock = { now: T0 };
	auth = createAuth(db, { now: () => clock.now });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "10.0.0.5", "test", false);
	if (!("cookie" in login)) throw new Error("no session");
	cookie = login.cookie;
});
afterEach(() => undefined);

function ownerFrom(
	peer: string | undefined,
	extra: Partial<
		Pick<Context, "forwardedProto" | "ingress" | "gatePassed" | "network">
	> = {},
): RunOwner {
	const refusal = createRefusalAudit(db, () => clock.now);
	return {
		ownerId: "owner",
		ip: "10.0.0.5",
		context: () =>
			({
				deps: { auth, db },
				services: {},
				session: auth.validate(cookie, "lan"),
				peer,
				forwardedProto: undefined,
				listener: undefined,
				ingress: "main",
				gatePassed: false,
				policy: { transportMode: () => "interim" },
				refusal,
				ip: "10.0.0.5",
				network: "lan",
				...extra,
			}) as unknown as Context,
	};
}

const gateFor = (owner: RunOwner | undefined) =>
	createShellGate({
		owner: () => owner,
	});

const call = (signal = new AbortController().signal) => ({
	chatId: "chat-1",
	signal,
});
const refusals = () =>
	db
		.select()
		.from(audit)
		.all()
		.filter((row) => row.action.startsWith("terminal.refused"));

describe("shellGate", () => {
	test("a fresh login on a loopback peer passes and audits nothing", async () => {
		await gateFor(ownerFrom("127.0.0.1"))(call());
		expect(refusals()).toEqual([]);
	});

	test("a run that came in over Tailscale is judged by the policy: with the shells view only the shell gate refuses, audited; the preflight gate leaves it to the tool", async () => {
		const view = structuredClone(PRESET);
		view.levels.hostTerminal.tailscale = "view";
		view.levels.shells.tailscale = "view";
		writePolicy(db, view, "owner", T0);
		const owner = ownerFrom("127.0.0.1", { network: "tailscale" });
		await expect(gateFor(owner)(call(), "hostTerminal")).rejects.toMatchObject({
			code: "FORBIDDEN",
			message:
				"Host terminal is view only from Tailscale. Changes need your LAN.",
		});
		await expect(gateFor(owner)(call(), "shells")).rejects.toThrow(
			"Terminals and consoles is view only from Tailscale.",
		);
		// no app said: both are judged (the repeat of a refusal within a minute is not written again)
		await expect(gateFor(owner)(call())).rejects.toThrow(/view only/);
		expect(refusals().map((r) => r.action)).toEqual([
			"terminal.refused access hostTerminal",
			"terminal.refused access shells",
		]);
		await expect(
			createPreflightGate({
				owner: () => owner,
			})(call()),
		).resolves.toBeUndefined();
	});

	test("from the Internet the shells are not available at all", async () => {
		const owner = ownerFrom("127.0.0.1", { network: "internet" });
		await expect(gateFor(owner)(call(), "hostTerminal")).rejects.toThrow(
			"Host terminal is not available from the Internet.",
		);
	});

	test("a peer on plain HTTP is refused with the terminal's sentence, and the refusal is audited", async () => {
		const gate = gateFor(ownerFrom("192.168.1.50"));
		const error = await gate(call()).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NeoError);
		expect(error).toMatchObject({
			code: "FORBIDDEN",
			message: TRANSPORT_REFUSED_MESSAGE,
		});
		expect(refusals()).toEqual([
			expect.objectContaining({
				action: "terminal.refused transport",
				ip: "10.0.0.5",
				// the Assistant's own call, not the owner's: the row says so and names the chat
				actor: "assistant",
				target: "chat-1",
			}),
		]);
	});

	test("a token call (external owner) is refused from inside a tool unless its owner may use the shell; the preflight and the Assistant's own runs pass (review m-4)", async () => {
		const gateDeps = (owner: RunOwner, external: boolean) => ({
			owner: () => owner,
			external: () => external,
		});
		const gateWith = (owner: RunOwner, external: boolean) =>
			createShellGate(gateDeps(owner, external));
		const base = ownerFrom("127.0.0.1");
		// a token call whose owner says no shell: refused from a tool, passes as the adapter's own preflight gate
		const noShell = gateWith({ ...base, shellAllowed: false }, true);
		await expect(noShell(call())).rejects.toThrow(
			"This token may not use the shell.",
		);
		await expect(
			createPreflightGate(gateDeps({ ...base, shellAllowed: false }, true))(
				call(),
			),
		).resolves.toBeUndefined();
		// a tool cannot pass for the preflight: a `preflight` flag in the call means nothing to the tools' gate (review m-11)
		await expect(
			noShell({ ...call(), preflight: true } as never),
		).rejects.toThrow("This token may not use the shell.");
		await expect(
			noShell({ ...call(), preflight: true, shellAllowed: true } as never),
		).rejects.toThrow("This token may not use the shell.");
		// not said at all counts as no
		await expect(gateWith(base, true)(call())).rejects.toThrow(
			"This token may not use the shell.",
		);
		// a token call that may
		await expect(
			gateWith({ ...base, shellAllowed: true }, true)(call()),
		).resolves.toBeUndefined();
		// a run of the Assistant: no external owner, the flag means nothing
		await expect(gateWith(base, false)(call())).resolves.toBeUndefined();
	});

	test("a Tailscale peer passes, a request that says it came through the tunnel does not", async () => {
		await gateFor(ownerFrom("100.100.1.1"))(call());
		const tunnel = gateFor(
			ownerFrom("127.0.0.1", { ingress: "tunnel", gatePassed: false }),
		);
		await expect(tunnel(call())).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("an unknown peer is refused", async () => {
		await expect(gateFor(ownerFrom(undefined))(call())).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	test("a login hours old passes at once: nothing asks for the password again inside a session", async () => {
		clock.now += 13 * HOUR;
		await gateFor(ownerFrom("127.0.0.1"))(call());
		expect(refusals()).toEqual([]);
	});

	test("a session that is revoked ends the call at once (no waiting)", async () => {
		const session = auth.validate(cookie, "lan");
		if (session) auth.revoke(session.id);
		await expect(gateFor(ownerFrom("127.0.0.1"))(call())).rejects.toMatchObject(
			{
				code: "UNAUTHENTICATED",
			},
		);
	});

	test("no run for the chat, or no session, is refused", async () => {
		await expect(gateFor(undefined)(call())).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const signedOut = ownerFrom("127.0.0.1");
		const session = auth.validate(cookie, "lan");
		if (session) auth.revoke(session.id);
		await expect(gateFor(signedOut)(call())).rejects.toMatchObject({
			code: "UNAUTHENTICATED",
		});
	});
});

describe("shellGateOf", () => {
	test("is the gate the Assistant put in the deps of the tool modules", async () => {
		const gate = gateFor(ownerFrom("127.0.0.1"));
		expect(shellGateOf({ shellGate: gate })).toBe(gate);
		expect(() => shellGateOf({})).toThrow(/no shellGate/);
	});
});

describe("shellGate and a run whose session the owner ended (the real owner of a run)", () => {
	/** A run started in the session of `cookie` (the first login of `beforeEach`), plus a second device the owner signed in on. */
	async function runWithPhone(ownCookie = cookie, network: Network = "lan") {
		const own = auth.validate(ownCookie, network);
		if (!own) throw new Error("no session");
		const phone = await signIn(auth, PASSWORD, "10.0.0.9", "phone", false);
		const owner = ownerOfContext({
			deps: { auth, db },
			services: {},
			csrf: createCsrf(db, 1),
			session: own,
			cookie: ownCookie,
			peer: "127.0.0.1",
			forwardedProto: undefined,
			listener: undefined,
			ingress: "main",
			gatePassed: false,
			policy: { transportMode: () => "interim" },
			refusal: createRefusalAudit(db, () => clock.now),
			ip: "10.0.0.5",
			network,
		} as unknown as Context);
		return { own, phone, gate: gateFor(owner) };
	}

	/** The idle limit of `network` is 10 minutes, and 11 minutes pass. */
	const idleOut = (network: Network) => {
		const next = readPolicy(db);
		next.signin[network].idleMinutes = 10;
		writePolicy(db, next, "owner", clock.now);
		clock.now += 11 * 60_000;
	};

	test("a revoked device of the run's session: the gate refuses every later call, though the phone's session is live", async () => {
		const { own, phone, gate } = await runWithPhone();
		await gate(call());
		auth.devices.revoke(own.deviceId);
		await expect(gate(call())).rejects.toMatchObject({
			code: "UNAUTHENTICATED",
		});
		expect(auth.isActive(phone.session.id)).toBe(true);
	});

	test("a logout of the run's session, and the sessions 2FA ends: the same", async () => {
		const first = await runWithPhone();
		auth.revoke(first.own.id);
		await expect(first.gate(call())).rejects.toMatchObject({
			code: "UNAUTHENTICATED",
		});
		const login = await signIn(auth, PASSWORD, "10.0.0.5", "again", false);
		cookie = login.cookie;
		const second = await runWithPhone();
		auth.revokeOthers(second.phone.session.id);
		await expect(second.gate(call())).rejects.toMatchObject({
			code: "UNAUTHENTICATED",
		});
	});

	test("a run whose session idled out goes on under the phone's session", async () => {
		const { gate } = await runWithPhone();
		const next = readPolicy(db);
		next.signin.lan.idleMinutes = 10;
		writePolicy(db, next, "owner", clock.now);
		clock.now += 11 * 60_000;
		await signIn(auth, PASSWORD, "10.0.0.9", "phone 2", false);
		await gate(call());
		expect(refusals()).toEqual([]);
	});

	test("a run whose session idled out and went on under the phone's session stops once its device is revoked", async () => {
		const { own, gate } = await runWithPhone();
		const next = readPolicy(db);
		next.signin.lan.idleMinutes = 10;
		writePolicy(db, next, "owner", clock.now);
		clock.now += 11 * 60_000;
		const phone2 = await signIn(auth, PASSWORD, "10.0.0.9", "phone 2", false);
		await gate(call());
		expect(auth.devices.revoke(own.deviceId)).not.toBeNull();
		await expect(gate(call())).rejects.toMatchObject({
			code: "UNAUTHENTICATED",
		});
		expect(auth.isActive(phone2.session.id)).toBe(true);
	});

	test("a run whose session idled out and went on under the phone's session stops once 2FA is turned on from the phone", async () => {
		const { gate } = await runWithPhone();
		idleOut("lan");
		const phone2 = await signIn(auth, PASSWORD, "10.0.0.9", "phone 2", false);
		await gate(call());
		auth.revokeOthers(phone2.session.id);
		await expect(gate(call())).rejects.toMatchObject({
			code: "UNAUTHENTICATED",
		});
		expect(auth.isActive(phone2.session.id)).toBe(true);
	});

	test("a Tailscale run whose session idled out and went on under the phone's session stops once sign-in is switched off for Tailscale", async () => {
		const { gate } = await runWithPhone(
			sessionOn(db, "tailscale", clock.now).cookie,
			"tailscale",
		);
		await gate(call());
		idleOut("tailscale");
		const phone2 = await signIn(auth, PASSWORD, "10.0.0.9", "phone 2", false);
		await gate(call());
		const off = readPolicy(db);
		off.signin.tailscale.allowed = false;
		writePolicy(db, off, "owner", clock.now);
		await expect(gate(call())).rejects.toMatchObject({
			code: "UNAUTHENTICATED",
		});
		expect(auth.isActive(phone2.session.id)).toBe(true);
	});
});
