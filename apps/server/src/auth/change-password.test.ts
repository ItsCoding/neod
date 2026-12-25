import {
	NEW_PASSWORDS_DIFFER,
	type Network,
	PASSWORD_CHANGE_PASSKEY,
	PASSWORD_UNCHANGED,
	PRESET,
	refusalMessage,
} from "@neo/shared";
import { eq, isNull } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { sessionOn } from "../../test/signin.js";
import { writePolicy } from "../access/policy.js";
import { nameOwnerPerson } from "../app-login/ground.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appPasskey, appPerson, audit, owner, session } from "../db/schema.js";
import { appRouter } from "../routers/index.js";
import { decrypt } from "../secrets/cipher.js";
import { createAuth } from "./sessions.js";
import { issueSetupToken } from "./setup-token.js";
import { totpAt } from "./totp.js";

// The password changed in the panel: what it asks, what it ends, and who may.

const OLD = "correct horse battery";
const NEW = "staple gravel window tree";
const T0 = 1_800_000_000_000;
const STEP = 30_000;

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

async function setup(opts: { totp?: boolean } = {}) {
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	const clock = { now: T0 };
	const key = Buffer.alloc(32, 1);
	const auth = createAuth(db, { now: () => clock.now, dataKey: key });
	await auth.setupWithToken(issueSetupToken(db, T0), OLD);

	let secret = Buffer.alloc(0);
	/** A code of the owner's app; each call is one step later, as a code works once. */
	const code = () => {
		clock.now += STEP;
		return totpAt(secret, Math.floor(clock.now / STEP));
	};
	const context = (
		network: Network = "lan",
		over: Record<string, unknown> = {},
	) => {
		const made = sessionOn(db, network, clock.now);
		const s = auth.validate(made.cookie, network);
		if (!s) throw new Error("no session");
		return {
			session: s,
			ip: "192.168.1.20",
			network,
			deps: { db, auth, clock: () => clock.now },
			services: {},
			csrf: { valid: () => true, token: () => "token" },
			csrfHeader: "token",
			...over,
		} as unknown as Context & { session: NonNullable<Context["session"]> };
	};
	const callerOf = (ctx: Context) => appRouter.createCaller(ctx);
	const change = (
		ctx: Context,
		over: Partial<{
			currentPassword: string;
			newPassword: string;
			newPasswordAgain: string;
			code: string;
		}> = {},
	) =>
		callerOf(ctx).auth.changePassword({
			currentPassword: OLD,
			newPassword: NEW,
			newPasswordAgain: NEW,
			...over,
		});
	const hash = () => db.select().from(owner).get()?.passwordHash;
	const signIn = (password: string, ip = "192.168.1.30") =>
		auth.login({ password, ip, network: "lan", secure: false });
	if (opts.totp) {
		auth.totp.begin("host");
		secret = Buffer.from(
			decrypt(
				key,
				db.select().from(owner).get()?.totpPendingEnc as string,
				"owner-totp-pending",
			),
			"hex",
		);
		auth.totp.confirm(code());
	}
	return { db, auth, clock, context, callerOf, change, hash, signIn, code };
}

describe("changing the password", () => {
	test("sets the new one and keeps the session that did it", async () => {
		const t = await setup();
		const me = t.context();
		const other = t.context("tailscale");
		await t.change(me);
		expect(t.auth.isActive(me.session.id)).toBe(true);
		expect(t.auth.isActive(other.session.id)).toBe(false);
		expect(
			t.db
				.select()
				.from(session)
				.where(isNull(session.revokedAt))
				.all()
				.map((s) => s.id),
		).toEqual([me.session.id]);
		// known browsers stay
		expect(t.auth.devices.isApproved(other.session.deviceId)).toBe(true);
		await expect(t.signIn(OLD)).rejects.toMatchObject({
			code: "UNAUTHENTICATED",
		});
		await expect(t.signIn(NEW, "192.168.1.31")).resolves.toMatchObject({
			answer: { kind: "approval" },
		});
	});

	test("the new one has to differ from the current one", async () => {
		const t = await setup();
		const me = t.context();
		const other = t.context("tailscale");
		const before = t.hash();
		await expect(
			t.change(me, { newPassword: OLD, newPasswordAgain: OLD }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: PASSWORD_UNCHANGED,
		});
		expect(t.hash()).toBe(before);
		expect(t.auth.isActive(other.session.id)).toBe(true);
	});

	test("ends what `neo reset-password` ends beside that: waiting browsers, approvals not picked up, sign-in from outside", async () => {
		const t = await setup();
		const me = t.context();
		const waiting = t.auth.devices.startApproval({
			deviceName: "Browser",
			network: "lan",
			ip: "192.168.1.101",
			via: "button",
			method: "password",
		});
		const approved = t.auth.devices.startApproval({
			deviceName: "Browser",
			network: "lan",
			ip: "192.168.1.102",
			via: "button",
			method: "password",
		});
		t.auth.devices.approve("cli", approved.code);
		nameOwnerPerson(t.db, "sam", T0);
		const person = t.db
			.select()
			.from(appPerson)
			.where(eq(appPerson.kind, "owner"))
			.get()?.id as string;
		t.db
			.insert(appPasskey)
			.values({
				id: "outside",
				personId: person,
				credentialId: "c",
				publicKey: Buffer.from([1]),
				counter: 0,
				rpId: "example.com",
				name: "Phone",
				createdAt: T0,
			})
			.run();
		await t.change(me);
		expect(t.auth.devices.approve("cli", waiting.code)).toBeNull();
		expect(
			t.auth.devices.takeApproved(approved.challenge, "192.168.1.102", "lan"),
		).toBe(false);
		expect(t.db.select().from(appPasskey).all()).toEqual([]);
		const rows = t.db.select().from(audit).all();
		expect(rows.map((r) => r.action)).toContain("password.changed");
		expect(JSON.stringify(rows)).not.toContain(OLD);
		expect(JSON.stringify(rows)).not.toContain(NEW);
	});

	test("a sign-in waiting for its code with the old password cannot finish", async () => {
		const t = await setup({ totp: true });
		const step = await t.signIn(OLD);
		if (step.answer.kind !== "code") throw new Error(step.answer.kind);
		await t.change(t.context(), { code: t.code() });
		expect(() =>
			t.auth.loginTotp({
				challenge: (step.answer as { challenge: string }).challenge,
				code: t.code(),
				ip: "192.168.1.30",
				network: "lan",
				secure: false,
			}),
		).toThrow("Invalid credentials");
	});

	test("an old password still being checked while it changes opens nothing", async () => {
		const t = await setup();
		const pending = t.signIn(OLD);
		t.db.update(owner).set({ passwordHash: "changed meanwhile" }).run();
		await expect(pending).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
	});

	test.each([
		["a wrong current password", { currentPassword: "wrong horse battery" }],
		["two different new ones", { newPasswordAgain: `${NEW}!` }],
		["a short new one", { newPassword: "short", newPasswordAgain: "short" }],
		[
			"a common new one",
			{ newPassword: "password1234", newPasswordAgain: "password1234" },
		],
	])("is refused for %s, and nothing changes", async (_name, over) => {
		const t = await setup();
		const me = t.context();
		const other = t.context("tailscale");
		const before = t.hash();
		await expect(t.change(me, over)).rejects.toThrow();
		expect(t.hash()).toBe(before);
		expect(t.auth.isActive(other.session.id)).toBe(true);
	});

	test("names the two new ones when they differ", async () => {
		const t = await setup();
		await expect(
			t.change(t.context(), { newPasswordAgain: `${NEW}!` }),
		).rejects.toThrow(NEW_PASSWORDS_DIFFER);
	});

	test("with two-factor on it needs a current code from the app", async () => {
		const t = await setup({ totp: true });
		const before = t.hash();
		const me = t.context();
		await expect(t.change(me)).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(t.change(me, { code: "000000" })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(t.hash()).toBe(before);
		await t.change(me, { code: t.code() });
		expect(t.hash()).not.toBe(before);
	});

	test("is limited like the sign-in", async () => {
		const t = await setup();
		const me = t.context();
		const wrong = { currentPassword: "wrong horse battery" };
		let refused = "";
		for (let i = 0; i < 30 && !refused.includes("Too many"); i += 1)
			await t.change(me, wrong).catch((error: Error) => {
				refused = error.message;
			});
		expect(refused).toContain("Too many attempts");
		await expect(t.change(me)).rejects.toThrow("Too many attempts");
	});
});

describe("who may change it", () => {
	test("the panel of an approved browser only", async () => {
		const t = await setup();
		const before = t.hash();
		const plain = t.context();
		const revoked = t.context();
		t.auth.devices.revoke(revoked.session.deviceId);
		for (const ctx of [
			t.context("lan", { assistant: { chatId: "c1" } }),
			t.context("lan", {
				session: { ...plain.session, tokenId: "t1" },
				apiToken: { id: "t1", ceiling: "control" },
				services: { apiTokens: { isActive: () => true } },
			}),
			{
				...revoked,
				deps: { ...revoked.deps, auth: { ...t.auth, isActive: () => true } },
			} as Context,
		])
			await expect(t.change(ctx)).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			t.change(t.context("lan", { session: null })),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		expect(t.hash()).toBe(before);
	});

	test("not from a network where Settings is view only", async () => {
		const t = await setup({ totp: true });
		const policy = structuredClone(PRESET);
		policy.levels.settings.tailscale = "view";
		writePolicy(t.db, policy, "owner", T0);
		await expect(
			t.change(t.context("tailscale"), { code: t.code() }),
		).rejects.toThrow(refusalMessage("settings", "tailscale", "view"));
	});

	test("not where the password is switched off: it says how to set one", async () => {
		const t = await setup();
		const me = t.context();
		const before = t.hash();
		// Passwordless, or Passkey only on this network: both are in force only with a working passkey, stood for here.
		t.auth.passkeys.passwordOffIn = () => true;
		await expect(t.change(me)).rejects.toThrow(PASSWORD_CHANGE_PASSKEY);
		expect(t.hash()).toBe(before);
	});
});
