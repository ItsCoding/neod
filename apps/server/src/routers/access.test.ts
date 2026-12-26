import { randomBytes } from "node:crypto";
import { createHost } from "@neo/host";
import { CONFIRM_MESSAGE } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { addPasskeyRow, setGatewayNames, signIn } from "../../test/signin.js";
import type { Network } from "../access/network.js";
import {
	type Policy,
	PRESET,
	readPolicy,
	writePolicy,
} from "../access/policy.js";
import { createAccessService } from "../access/service.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { totpAt } from "../auth/totp.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, owner, setting } from "../db/schema.js";
import { decrypt } from "../secrets/cipher.js";
import { appRouter } from "./index.js";

const T0 = 1_800_000_000_000;
const STEP = 30_000;
const HOUR = 3_600_000;
const PASSWORD = "correct horse battery";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(opts: { totp?: boolean } = {}) {
	const clock = { now: T0 };
	const db = openDb(":memory:");
	runMigrations(db);
	const key = randomBytes(32);
	const auth = createAuth(db, { now: () => clock.now, dataKey: key });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	const { session } = login;
	const host = createHost({ NEO_HOST: "mock" });
	const csrf = createCsrf(db, T0);
	const access = createAccessService({ db, clock: () => clock.now });
	let secret: Buffer | undefined;
	if (opts.totp) {
		auth.totp.begin("test");
		const pending = db.select().from(owner).get()?.totpPendingEnc as string;
		secret = Buffer.from(decrypt(key, pending, "owner-totp-pending"), "hex");
		auth.totp.confirm(totpAt(secret, Math.floor(clock.now / STEP)));
	}
	const ctxOn = (network: Network, over: Partial<Context> = {}) =>
		({
			deps: {
				db,
				auth,
				host,
				clock: () => clock.now,
				config: {
					origins: [],
					features: ["home"],
					version: "1",
					cookieSecure: "false",
				},
			},
			csrf,
			metrics: {},
			terminal: {},
			services: { access },
			session,
			ip:
				network === "tailscale"
					? "100.101.102.103"
					: network === "internet"
						? "8.8.8.8"
						: "127.0.0.1",
			network,
			peer: "127.0.0.1",
			forwardedProto: undefined,
			policy: { transportMode: () => "interim" },
			refusal: () => {},
			consoleRefusal: () => {},
			userAgent: undefined,
			csrfHeader: csrf.token(session.id),
			secureCookie: false,
			requireHttp: () => {},
			setCookie: () => {},
			...over,
		}) as unknown as Context;
	cleanup.push(() => void db.$client.close());
	/** A code of the step `ahead` steps after the clock's. */
	const code = (ahead = 0) =>
		secret ? totpAt(secret, Math.floor(clock.now / STEP) + ahead) : "000000";
	const callerOn = (network: Network, over: Partial<Context> = {}) =>
		appRouter.createCaller(ctxOn(network, over));
	/** The page's critical step: confirm with the password (and the current code), then the call it unlocks. */
	const confirm = () => {
		// A code counts once: the next confirmation takes the next step's.
		if (secret) clock.now += STEP;
		return auth.confirm(
			session,
			PASSWORD,
			secret ? code() : undefined,
			"127.0.0.1",
		);
	};
	const save = async (caller: ReturnType<typeof callerOn>, policy: Policy) => {
		await confirm();
		return caller.access.save({ policy, base: readPolicy(db) });
	};
	const actions = () =>
		db
			.select()
			.from(audit)
			.all()
			.map((r) => r.action);
	return {
		db,
		auth,
		clock,
		access,
		session,
		ctxOn,
		callerOn,
		code,
		confirm,
		save,
		actions,
	};
}

describe("access.mine", () => {
	test("reports the network, its levels and TOTP; there is no unlock any more", async () => {
		const t = await setup({ totp: true });
		const mine = await t.callerOn("tailscale").access.mine();
		expect(mine).toMatchObject({
			network: "tailscale",
			ip: "100.101.102.103",
			totpEnrolled: true,
		});
		expect(mine).not.toHaveProperty("unlocks");
		// the old `code` level reads as full
		expect(mine.levels.hostTerminal).toBe("full");
		expect(mine.levels.docker).toBe("view");
		expect(mine.levels.files).toBe("full");
		const lan = await t.callerOn("lan").access.mine();
		expect(lan.levels.docker).toBe("full");
		const net = await t.callerOn("internet").access.mine();
		expect(net.levels.docker).toBe("hidden");
		expect(net.levels.files).toBe("full");
	});

	test("says whether a shell may be used over this connection at all", async () => {
		const t = await setup();
		expect((await t.callerOn("lan").access.mine()).shellTransport).toBe(true);
		// plain HTTP from the LAN: the terminal's transport rule refuses every shell call
		const plain = t.callerOn("lan", { peer: "192.168.1.20" });
		expect((await plain.access.mine()).shellTransport).toBe(false);
	});

	test("without TOTP it says so", async () => {
		const t = await setup();
		expect((await t.callerOn("lan").access.mine()).totpEnrolled).toBe(false);
	});

	test("access.unlock is gone", async () => {
		const t = await setup({ totp: true });
		expect(t.callerOn("tailscale").access).not.toHaveProperty("unlock");
	});
});

describe("access.policy and access.save", () => {
	const lowered = (): Policy => {
		const p = structuredClone(PRESET);
		p.levels.docker.tailscale = "hidden";
		return p;
	};

	test("policy reads the preset, the network, TOTP and the LAN network", async () => {
		const t = await setup();
		const out = await t.callerOn("lan").access.policy();
		expect(out.policy).toEqual(PRESET);
		expect(out.policy.signin.lan).toEqual({
			allowed: true,
			newDevices: "device-button",
			idleMinutes: null,
			maxHours: 168,
			passkeyOnly: false,
		});
		expect(out).toMatchObject({
			network: "lan",
			totpEnrolled: false,
			lanCidr: null,
		});
	});

	test("policy says whether the stored policy still has cells at the old code level, until the next save", async () => {
		const t = await setup();
		expect((await t.callerOn("lan").access.policy()).hadCodeCells).toBe(false);
		const stored = structuredClone(PRESET);
		(stored.levels.files as Record<string, string>).tailscale = "code";
		t.db
			.insert(setting)
			.values({ key: "access.policy", value: stored, updatedAt: 1 })
			.run();
		const out = await t.callerOn("lan").access.policy();
		expect(out.hadCodeCells).toBe(true);
		// it reads as full meanwhile
		expect(out.policy.levels.files.tailscale).toBe("full");
		await t.save(t.callerOn("lan"), out.policy);
		expect((await t.callerOn("lan").access.policy()).hadCodeCells).toBe(false);
	});

	test("a LAN save stores the policy and audits the changed cells", async () => {
		const t = await setup();
		await t.save(t.callerOn("lan"), lowered());
		expect(readPolicy(t.db).levels.docker.tailscale).toBe("hidden");
		const row = t.db
			.select()
			.from(audit)
			.all()
			.find((r) => r.action === "access.policy.changed");
		expect(row?.detail).toEqual({
			changes: ["docker.tailscale: view -> hidden"],
		});
		expect(row?.actor).toBe("owner");
	});

	test("the sign-in rules are saved and audited like the cells", async () => {
		const t = await setup({ totp: true });
		const p = structuredClone(PRESET);
		p.signin.tailscale.idleMinutes = 30;
		p.signin.internet = {
			allowed: true,
			newDevices: "cli",
			idleMinutes: 10,
			maxHours: 12,
			passkeyOnly: false,
		};
		await t.save(t.callerOn("lan"), p);
		expect(readPolicy(t.db).signin).toEqual(p.signin);
		const row = t.db
			.select()
			.from(audit)
			.all()
			.find((r) => r.action === "access.policy.changed");
		expect(row?.detail).toEqual({
			changes: [
				"signin.tailscale.idleMinutes: 10 -> 30",
				"signin.internet.allowed: false -> true",
				"signin.internet.newDevices: none -> cli",
			],
		});
	});

	describe("Passkey only (D6)", () => {
		const internetOnly = () => {
			const p = structuredClone(PRESET);
			p.signin.internet.passkeyOnly = true;
			return p;
		};

		test("without a passkey the save is refused and the confirmation stays for the next call", async () => {
			const t = await setup();
			setGatewayNames(t.db, "example.test");
			const caller = t.callerOn("lan");
			await t.confirm();
			await expect(
				caller.access.save({ policy: internetOnly(), base: readPolicy(t.db) }),
			).rejects.toThrow("Add a passkey first (Settings › Sign-in security).");
			expect(readPolicy(t.db).signin.internet.passkeyOnly).toBe(false);
			// The same confirmation still lets the next call through once a passkey exists.
			addPasskeyRow(t.db, { rpId: "example.test" });
			await caller.access.save({
				policy: internetOnly(),
				base: readPolicy(t.db),
			});
			expect(readPolicy(t.db).signin.internet.passkeyOnly).toBe(true);
			const row = t.db
				.select()
				.from(audit)
				.all()
				.find((r) => r.action === "access.policy.changed");
			expect(row?.detail).toEqual({
				changes: ["signin.internet.passkeyOnly: false -> true"],
			});
		});

		test("a passkey of another RP ID does not count", async () => {
			const t = await setup();
			setGatewayNames(t.db, "example.test");
			addPasskeyRow(t.db, { rpId: "old.example" });
			await expect(t.save(t.callerOn("lan"), internetOnly())).rejects.toThrow(
				"Add a passkey first",
			);
			expect(readPolicy(t.db).signin.internet.passkeyOnly).toBe(false);
		});

		test("without names there is no RP ID and no passkey works", async () => {
			const t = await setup();
			addPasskeyRow(t.db, { rpId: "example.test" });
			await expect(t.save(t.callerOn("lan"), internetOnly())).rejects.toThrow(
				"Add a passkey first",
			);
		});

		test("a save that keeps it off, or turns it off, needs no passkey", async () => {
			const t = await setup();
			await t.save(t.callerOn("lan"), structuredClone(PRESET));
			expect(readPolicy(t.db).signin.internet.passkeyOnly).toBe(false);
		});

		test("a stored Passkey only that went inert does not block an unrelated save, and may be kept or switched off", async () => {
			const t = await setup();
			setGatewayNames(t.db, "example.test");
			// Stored while a passkey worked; now there is none (the last one was removed).
			writePolicy(t.db, internetOnly(), "owner", T0);
			const caller = t.callerOn("lan");
			const unrelated = internetOnly();
			unrelated.signin.tailscale.idleMinutes = 30;
			await t.save(caller, unrelated);
			expect(readPolicy(t.db).signin.internet.passkeyOnly).toBe(true);
			expect(readPolicy(t.db).signin.tailscale.idleMinutes).toBe(30);
			// Turning it off is allowed too.
			await t.save(caller, structuredClone(PRESET));
			expect(readPolicy(t.db).signin.internet.passkeyOnly).toBe(false);
			// Turning it on again still needs a passkey that works.
			await expect(t.save(caller, internetOnly())).rejects.toThrow(
				"Add a passkey first",
			);
		});

		test("switching sign-in on with Passkey only already chosen needs a passkey too", async () => {
			const t = await setup();
			setGatewayNames(t.db, "example.test");
			// Chosen, never switched on, and there is no passkey.
			writePolicy(t.db, internetOnly(), "owner", T0);
			const on = internetOnly();
			on.signin.internet.allowed = true;
			on.signin.internet.newDevices = "cli";
			const caller = t.callerOn("lan");
			await expect(t.save(caller, on)).rejects.toThrow("Add a passkey first");
			expect(readPolicy(t.db).signin.internet.allowed).toBe(false);
			// With one that works it is saved; once on, losing the passkey does not block an unrelated save.
			addPasskeyRow(t.db, { rpId: "example.test" });
			await t.save(caller, on);
			expect(readPolicy(t.db).signin.internet.allowed).toBe(true);
		});

		test("the LAN's Passkey only is refused as invalid, with a passkey too", async () => {
			const t = await setup();
			setGatewayNames(t.db, "example.test");
			addPasskeyRow(t.db, { rpId: "example.test" });
			const p = structuredClone(PRESET);
			p.signin.lan.passkeyOnly = true;
			await expect(t.save(t.callerOn("lan"), p)).rejects.toThrow(
				/not a valid policy/,
			);
		});
	});

	test("sign-in rules out of range, or a LAN that cannot sign in, are refused as invalid", async () => {
		const t = await setup();
		const caller = t.callerOn("lan");
		const idle = structuredClone(PRESET);
		idle.signin.tailscale.idleMinutes = 4;
		await expect(t.save(caller, idle)).rejects.toThrow(/not a valid policy/);
		const hours = structuredClone(PRESET);
		hours.signin.tailscale.maxHours = 721;
		await expect(t.save(caller, hours)).rejects.toThrow(/not a valid policy/);
		const off = structuredClone(PRESET);
		off.signin.lan.allowed = false;
		await expect(t.save(caller, off)).rejects.toThrow(/not a valid policy/);
		const none = structuredClone(PRESET);
		none.signin.lan.newDevices = "none";
		await expect(t.save(caller, none)).rejects.toThrow(/not a valid policy/);
		expect(readPolicy(t.db)).toEqual(PRESET);
	});

	test("a save from Tailscale that lowers its own settings is refused with the sentence", async () => {
		const t = await setup();
		// With the preset, Settings is view only from Tailscale, so the middleware already refuses the save there.
		const preset = structuredClone(PRESET);
		await expect(t.save(t.callerOn("tailscale"), preset)).rejects.toThrow(
			"Settings and system is view only from Tailscale. Changes need your LAN.",
		);
		// Once the LAN gave Tailscale full Settings, a save from there may not take that away again.
		const open = structuredClone(PRESET);
		open.levels.settings.tailscale = "full";
		await t.save(t.callerOn("lan"), open);
		const p = structuredClone(open);
		p.levels.settings.tailscale = "view";
		await expect(t.save(t.callerOn("tailscale"), p)).rejects.toThrow(
			"This would stop you from changing the policy from Tailscale.",
		);
		expect(readPolicy(t.db)).toEqual(open);
		// Another cell is fine.
		const q = structuredClone(open);
		q.levels.docker.tailscale = "hidden";
		await t.save(t.callerOn("tailscale"), q);
		expect(readPolicy(t.db).levels.docker.tailscale).toBe("hidden");
	});

	test("a save that removes the extra LAN range the saver comes in through is refused", async () => {
		const t = await setup();
		const withRange = structuredClone(PRESET);
		withRange.extraLan = ["192.168.9.0/24"];
		await t.save(t.callerOn("lan"), withRange);
		// The saver's address is only in that range: it is the LAN because of it.
		const saver = t.callerOn("lan", { ip: "192.168.9.9" });
		await expect(t.save(saver, structuredClone(PRESET))).rejects.toThrow(
			"This would stop you from changing the policy from your LAN.",
		);
		expect(readPolicy(t.db).extraLan).toEqual(["192.168.9.0/24"]);
		// Keeping the range is fine.
		const keep = structuredClone(withRange);
		keep.levels.docker.tailscale = "hidden";
		await t.save(saver, keep);
	});

	test("settings.lan other than full is refused", async () => {
		const t = await setup();
		const p = structuredClone(PRESET);
		p.levels.settings.lan = "view";
		await expect(t.save(t.callerOn("lan"), p)).rejects.toThrow(
			/not a valid policy/,
		);
		expect(
			t.db
				.select()
				.from(setting)
				.all()
				.filter((r) => r.key === "access.policy"),
		).toEqual([]);
	});

	test("a policy that is not an object or misses apps is refused", async () => {
		const t = await setup();
		await t.confirm();
		await expect(
			t.callerOn("lan").access.save({
				policy: { levels: {}, extraLan: [] } as never,
				base: PRESET,
			}),
		).rejects.toThrow(/not a valid policy/);
	});

	test("the `code` level is gone: a policy that names it is refused", async () => {
		const t = await setup();
		const p = structuredClone(PRESET);
		(p.levels.docker as Record<string, string>).tailscale = "code";
		await expect(t.save(t.callerOn("lan"), p)).rejects.toThrow(
			/not a valid policy/,
		);
	});

	test("saving needs the critical confirmation: once, within two minutes, one call per confirmation", async () => {
		const t = await setup();
		const caller = t.callerOn("lan");
		// no confirmation at all
		await expect(
			caller.access.save({ policy: lowered(), base: readPolicy(t.db) }),
		).rejects.toThrow(CONFIRM_MESSAGE);
		expect(readPolicy(t.db)).toEqual(PRESET);
		// one confirmation, one save
		await t.confirm();
		await caller.access.save({ policy: lowered(), base: readPolicy(t.db) });
		expect(readPolicy(t.db).levels.docker.tailscale).toBe("hidden");
		await expect(
			caller.access.save({ policy: PRESET, base: readPolicy(t.db) }),
		).rejects.toThrow(CONFIRM_MESSAGE);
		expect(readPolicy(t.db).levels.docker.tailscale).toBe("hidden");
		// a confirmation is good for two minutes, not for three
		await t.confirm();
		t.clock.now += 3 * 60_000;
		await expect(
			caller.access.save({ policy: PRESET, base: readPolicy(t.db) }),
		).rejects.toThrow(CONFIRM_MESSAGE);
		// a login hours old is no obstacle: nothing asks for the 12 h login any more
		t.clock.now += 13 * HOUR;
		await t.save(caller, PRESET);
		expect(readPolicy(t.db)).toEqual(PRESET);
	});

	test("with TOTP on, the confirmation takes the password and a code", async () => {
		const t = await setup({ totp: true });
		const caller = t.callerOn("lan");
		await expect(
			t.auth.confirm(t.session, PASSWORD, undefined, "127.0.0.1"),
		).rejects.toThrow();
		await expect(
			caller.access.save({ policy: lowered(), base: readPolicy(t.db) }),
		).rejects.toThrow(CONFIRM_MESSAGE);
		await t.save(caller, lowered());
		expect(readPolicy(t.db).levels.docker.tailscale).toBe("hidden");
	});

	test("an API token session never passes the confirmation", async () => {
		const t = await setup();
		await t.confirm();
		const ctx = t.ctxOn("lan", { session: { ...t.session, tokenId: "tok" } });
		await expect(
			appRouter
				.createCaller({
					...ctx,
					services: { ...ctx.services, apiTokens: { isActive: () => true } },
				} as unknown as Context)
				.access.save({ policy: lowered(), base: readPolicy(t.db) }),
		).rejects.toThrow();
		expect(readPolicy(t.db)).toEqual(PRESET);
	});

	test("a save that is refused (invalid, or a lock-out) keeps the confirmation for the next try", async () => {
		const t = await setup();
		// Tailscale may change Settings here, so its save reaches the lock-out guard.
		const open = structuredClone(PRESET);
		open.levels.settings.tailscale = "full";
		writePolicy(t.db, open, "owner", T0);
		await t.confirm();
		// invalid
		await expect(
			t
				.callerOn("lan")
				.access.save({ policy: { levels: {} } as never, base: PRESET }),
		).rejects.toThrow(/not a valid policy/);
		// a lock-out: Tailscale takes its own Settings away
		const lockOut = structuredClone(open);
		lockOut.levels.settings.tailscale = "view";
		await expect(
			t
				.callerOn("tailscale")
				.access.save({ policy: lockOut, base: readPolicy(t.db) }),
		).rejects.toThrow(/stop you from changing the policy/);
		expect(readPolicy(t.db)).toEqual(open);
		// the confirmation of before is still good for exactly one save, and a second one needs another
		await t
			.callerOn("lan")
			.access.save({ policy: lowered(), base: readPolicy(t.db) });
		expect(readPolicy(t.db).levels.docker.tailscale).toBe("hidden");
		await expect(
			t.callerOn("lan").access.save({ policy: PRESET, base: readPolicy(t.db) }),
		).rejects.toThrow(CONFIRM_MESSAGE);
	});

	test("an Assistant run never passes the confirmation, and does not spend it", async () => {
		const t = await setup();
		await t.confirm();
		await expect(
			t
				.callerOn("lan", { assistant: { chatId: "chat-1" } })
				.access.save({ policy: lowered(), base: readPolicy(t.db) }),
		).rejects.toThrow(CONFIRM_MESSAGE);
		expect(readPolicy(t.db)).toEqual(PRESET);
		// the owner's own confirmation is still there for the owner
		await t
			.callerOn("lan")
			.access.save({ policy: lowered(), base: readPolicy(t.db) });
		expect(readPolicy(t.db).levels.docker.tailscale).toBe("hidden");
	});

	test("a save names the policy it started from; if another one is stored, the page shows it first", async () => {
		const t = await setup();
		const caller = t.callerOn("lan");
		const base = readPolicy(t.db);
		// another window saves first
		writePolicy(t.db, lowered(), "owner", T0);
		const mine = structuredClone(base);
		mine.levels.notes.tailscale = "view";
		const stale = () => caller.access.save({ policy: mine, base });
		// said at once: no password is asked for a save that cannot be made
		await expect(stale()).rejects.toMatchObject({
			cause: { code: "CONFLICT" },
		});
		// and a confirmation given for the old list is used up, so the new list is confirmed again
		await t.confirm();
		await expect(stale()).rejects.toMatchObject({
			cause: { code: "CONFLICT" },
		});
		expect(readPolicy(t.db)).toEqual(lowered());
		await expect(
			caller.access.save({ policy: mine, base: lowered() }),
		).rejects.toThrow(CONFIRM_MESSAGE);
		await t.confirm();
		await caller.access.save({ policy: mine, base: lowered() });
		expect(readPolicy(t.db)).toEqual(mine);
	});

	test("a save that names no policy asks to reload the page, and stores nothing", async () => {
		const t = await setup();
		await t.confirm();
		await expect(
			t.callerOn("lan").access.save({ policy: lowered() }),
		).rejects.toMatchObject({
			message: "Reload this page, then save.",
			cause: { code: "INVALID" },
		});
		expect(readPolicy(t.db)).toEqual(PRESET);
		// the confirmation is still good for the save after the reload
		await t.callerOn("lan").access.save({ policy: lowered(), base: PRESET });
		expect(readPolicy(t.db)).toEqual(lowered());
	});

	test("saving needs a CSRF token like any mutation", async () => {
		const t = await setup();
		await t.confirm();
		await expect(
			t
				.callerOn("lan", { csrfHeader: undefined })
				.access.save({ policy: lowered(), base: readPolicy(t.db) }),
		).rejects.toThrow("CSRF");
	});
});
