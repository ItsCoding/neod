import { randomBytes } from "node:crypto";
import {
	APPROVAL_BUSY,
	CONFIRM_MESSAGE,
	DEVICE_UNKNOWN,
	NEED_2FA,
	type Network,
	SIGNIN_OFF,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import {
	approvalCode,
	knownDevice,
	login,
	loginTotp,
	signIn,
} from "../../test/signin.js";
import { type Policy, readPolicy, writePolicy } from "../access/policy.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, loginRequest, owner, session } from "../db/schema.js";
import { decrypt } from "../secrets/cipher.js";
import { createAuth } from "./sessions.js";
import { issueSetupToken } from "./setup-token.js";
import { totpAt } from "./totp.js";

const T0 = 1_800_000_000_000;
const STEP = 30_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const PASSWORD = "correct horse battery";
const IP = "10.0.0.1";
const SAFARI =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

/** An owner; with `totp` the second factor is on (needed to sign in off the LAN). */
async function setup(opts: { totp?: boolean } = {}) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const key = randomBytes(32);
	const clock = { t: T0 };
	const auth = createAuth(db, { now: () => clock.t, dataKey: key });
	await auth.setupWithToken(issueSetupToken(db, clock.t), PASSWORD);
	let secret: Buffer | undefined;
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
		auth.totp.confirm(totpAt(secret, Math.floor(clock.t / STEP)));
	}
	/** A fresh code: a code works once, so every call moves the clock one step on (30 s). */
	const code = () => {
		clock.t += STEP;
		return totpAt(secret as Buffer, Math.floor(clock.t / STEP));
	};
	const rules = (change: (p: Policy) => void) => {
		const next = readPolicy(db);
		change(next);
		writePolicy(db, next, "owner", clock.t);
	};
	const actions = () =>
		db
			.select()
			.from(audit)
			.all()
			.map((r) => r.action);
	/** A session of a known device on Tailscale: password, code. */
	const tailscale = async () => {
		const device = knownDevice(auth);
		const first = await login(
			auth,
			PASSWORD,
			IP,
			undefined,
			false,
			"tailscale",
			device,
		);
		if (!("challenge" in first)) throw new Error("expected a challenge");
		return loginTotp(
			auth,
			first.challenge,
			code(),
			IP,
			undefined,
			false,
			"tailscale",
			device,
		);
	};
	return { db, auth, clock, code, rules, actions, tailscale };
}

async function fail(p: Promise<unknown> | (() => unknown)) {
	try {
		await (typeof p === "function" ? p() : p);
	} catch (e) {
		return e as { code: string; message: string };
	}
	throw new Error("did not throw");
}

const attrs = (cookie: string) => cookie.split("; ").slice(1);

describe("the refusals before the password", () => {
	test("sign-in switched off answers before the password and never touches the limiter", async () => {
		const { auth } = await setup({ totp: true });
		// The Internet is off in the defaults. Wrong and right passwords get the same sentence.
		for (const password of ["wrong", PASSWORD, "wrong", PASSWORD, "wrong", "w"])
			expect(
				await fail(login(auth, password, IP, undefined, true, "internet")),
			).toMatchObject({
				code: "FORBIDDEN",
				message: SIGNIN_OFF("internet"),
			});
		// Six refusals later the same browser at that address still has all five password tries.
		const browser = knownDevice(auth, "Mine", true);
		const guess = () =>
			login(auth, "wrong", IP, undefined, true, "lan", browser);
		for (let i = 0; i < 5; i++)
			expect((await fail(guess())).code).toBe("UNAUTHENTICATED");
		expect((await fail(guess())).code).toBe("FORBIDDEN");
	});

	test("off the LAN without 2FA: set it up first, before the password and without the limiter", async () => {
		const { auth } = await setup();
		for (const password of [
			"wrong",
			PASSWORD,
			"wrong",
			"wrong",
			"wrong",
			"wrong",
		])
			expect(
				await fail(login(auth, password, IP, undefined, true, "tailscale")),
			).toMatchObject({ code: "FORBIDDEN", message: NEED_2FA });
		// The LAN signs in with the password alone, and the address is not locked out.
		expect(await login(auth, PASSWORD, IP)).toHaveProperty("session");
	});

	test("an unknown device on a network that takes no new devices: before the password", async () => {
		const { auth, rules } = await setup({ totp: true });
		rules((p) => {
			p.signin.tailscale.newDevices = "none";
		});
		const ask = (password: string, cookie?: string) =>
			auth.login({
				password,
				ip: IP,
				network: "tailscale",
				cookie,
				secure: true,
			});
		for (const password of ["wrong", PASSWORD])
			expect(await fail(ask(password))).toMatchObject({
				code: "FORBIDDEN",
				message: DEVICE_UNKNOWN,
			});
		// An unreadable or unknown device cookie is no device.
		for (const cookie of [
			"neo_device=",
			"neo_device=zzz",
			"__Host-neo_device=;;",
		])
			expect((await fail(ask(PASSWORD, cookie))).message).toBe(DEVICE_UNKNOWN);
		// A known device passes (it asks for its code next).
		const result = await login(
			auth,
			PASSWORD,
			IP,
			undefined,
			true,
			"tailscale",
		);
		expect(result).toHaveProperty("challenge");
	});

	test("the second step refuses the same way", async () => {
		const { auth, code, rules } = await setup({ totp: true });
		const first = await login(auth, PASSWORD, IP, undefined, true, "tailscale");
		if (!("challenge" in first)) throw new Error("expected a challenge");
		rules((p) => {
			p.signin.tailscale.allowed = false;
		});
		expect(
			await fail(() =>
				loginTotp(
					auth,
					first.challenge,
					code(),
					IP,
					undefined,
					true,
					"tailscale",
				),
			),
		).toMatchObject({ code: "FORBIDDEN", message: SIGNIN_OFF("tailscale") });
	});

	test("a challenge made on one network does not finish on another", async () => {
		const { auth, code } = await setup({ totp: true });
		const first = await login(auth, PASSWORD, IP, undefined, true, "lan");
		if (!("challenge" in first)) throw new Error("expected a challenge");
		expect(
			(
				await fail(() =>
					loginTotp(
						auth,
						first.challenge,
						code(),
						IP,
						undefined,
						true,
						"tailscale",
					),
				)
			).code,
		).toBe("UNAUTHENTICATED");
	});

	test("a revoked device is an unknown one", async () => {
		const { auth, rules } = await setup({ totp: true });
		rules((p) => {
			p.signin.tailscale.newDevices = "none";
		});
		const cookie = knownDevice(auth);
		auth.devices.revoke(auth.devices.fromCookie(cookie)?.id as string);
		expect(
			(
				await fail(
					auth.login({
						password: PASSWORD,
						ip: IP,
						network: "tailscale",
						cookie,
						secure: false,
					}),
				)
			).message,
		).toBe(DEVICE_UNKNOWN);
	});
});

describe("a known device", () => {
	test("gets a session that carries its network and device, and its device cookie is renewed", async () => {
		const { auth, db, tailscale } = await setup({ totp: true });
		const done = await tailscale();
		const row = db.select().from(session).get();
		expect(row).toMatchObject({ network: "tailscale" });
		expect(row?.deviceId).toBe(auth.devices.fromCookie(done.deviceCookie)?.id);
		expect(done.session).toMatchObject({
			network: "tailscale",
			deviceId: row?.deviceId,
		});
		// The device cookie comes first and lives 400 days.
		expect(done.setCookies).toHaveLength(2);
		expect(done.setCookies[0]).toMatch(/^neo_device=/);
		expect(done.setCookies[0]).toContain("Max-Age=34560000");
		expect(auth.devices.fromCookie(done.setCookies[0] as string)?.id).toBe(
			row?.deviceId,
		);
	});

	test("a LAN password login with the device cookie: network lan, no code", async () => {
		const { auth, db } = await setup();
		await signIn(auth, PASSWORD, IP);
		expect(db.select().from(session).get()?.network).toBe("lan");
	});
});

describe("a new device waits for its approval", () => {
	test("on the LAN: password, then the approval, then both cookies; no session before it", async () => {
		const { auth, db, clock } = await setup();
		const result = await auth.login({
			password: PASSWORD,
			ip: IP,
			network: "lan",
			userAgent: SAFARI,
			secure: false,
		});
		expect(result.setCookies).toEqual([]);
		expect(result.answer).toEqual({
			kind: "approval",
			challenge: expect.any(String),
			via: "button",
			code: expect.stringMatching(/^[a-z2-9]{6}$/),
			// five minutes where the owner's devices can approve
			expiresAt: T0 + 300_000,
			devices: true,
		});
		if (result.answer.kind !== "approval") throw new Error("approval");
		const { challenge } = result.answer;
		expect(db.select().from(session).all()).toHaveLength(0);
		const poll = () =>
			auth.finishApproval({
				challenge,
				ip: IP,
				network: "lan",
				userAgent: SAFARI,
				secure: false,
			});
		expect(poll()).toEqual({ state: "waiting", setCookies: [] });
		// The press of the button.
		expect(auth.devices.approve("button")).toEqual({
			deviceName: "Safari on macOS",
			network: "lan",
		});
		clock.t += 2000;
		const done = poll();
		expect(done.state).toBe("approved");
		expect(done.setCookies).toHaveLength(2);
		const [deviceCookie, sessionCookie] = done.setCookies as [string, string];
		expect(deviceCookie).toMatch(/^neo_device=/);
		expect(sessionCookie).toMatch(/^neo_session=/);
		// The device is known now (approved by the button), and the session works.
		const device = auth.devices.fromCookie(deviceCookie);
		expect(device).toMatchObject({
			approvedVia: "button",
			name: "Safari on macOS",
		});
		expect(auth.validate(sessionCookie, "lan")).toMatchObject({
			network: "lan",
			deviceId: device?.id,
		});
		// The same answer is not given twice.
		expect(poll().state).toBe("expired");
		// A second sign-in with the device cookie needs no approval.
		const again = await auth.login({
			password: PASSWORD,
			ip: IP,
			network: "lan",
			cookie: deviceCookie,
			secure: false,
		});
		expect(again.answer.kind).toBe("session");
		expect(auth.devices.list()).toHaveLength(1);
	});

	test("on Tailscale it is the CLI only: the button does not approve it", async () => {
		const { auth, code, db } = await setup({ totp: true });
		const first = await auth.login({
			password: PASSWORD,
			ip: IP,
			network: "tailscale",
			secure: false,
		});
		// The password is right; 2FA asks for its code before the device waits.
		expect(first.answer.kind).toBe("code");
		if (first.answer.kind !== "code") throw new Error("code");
		const second = auth.loginTotp({
			challenge: first.answer.challenge,
			code: code(),
			ip: IP,
			network: "tailscale",
			secure: false,
		});
		expect(second.answer).toMatchObject({ kind: "approval", via: "cli" });
		if (second.answer.kind !== "approval") throw new Error("approval");
		const { challenge } = second.answer;
		const poll = () =>
			auth.finishApproval({
				challenge,
				ip: IP,
				network: "tailscale",
				secure: false,
			});
		expect(auth.devices.approve("button")).toBeNull();
		expect(poll().state).toBe("waiting");
		expect(auth.devices.approve("cli", approvalCode(db))).toMatchObject({
			network: "tailscale",
		});
		expect(poll().state).toBe("approved");
		expect(auth.devices.list()[0]).toMatchObject({ approvedVia: "cli" });
	});

	test("another address, a wrong challenge and the end of the two minutes read as expired", async () => {
		const { auth, clock } = await setup();
		const result = await auth.login({
			password: PASSWORD,
			ip: IP,
			network: "lan",
			secure: false,
		});
		if (result.answer.kind !== "approval") throw new Error("approval");
		const { challenge, code } = result.answer;
		auth.devices.approve("cli", code);
		for (const [c, ip] of [
			[challenge, "10.0.0.2"],
			["x".repeat(43), IP],
		] as const)
			expect(
				auth.finishApproval({
					challenge: c,
					ip,
					network: "lan",
					secure: false,
				}),
			).toEqual({ state: "expired", setCookies: [] });
		// Past the two minutes (and the grace after the approval) nothing comes of it.
		clock.t += 125_000;
		expect(
			auth.finishApproval({ challenge, ip: IP, network: "lan", secure: false }),
		).toEqual({ state: "expired", setCookies: [] });
		expect(auth.devices.list()).toHaveLength(0);
	});

	test("one waiting browser per address: the second is refused and the first keeps its place", async () => {
		const { auth } = await setup();
		const attempt = (ip: string) =>
			auth.login({ password: PASSWORD, ip, network: "lan", secure: false });
		const a = await attempt("10.0.0.1");
		await expect(attempt("10.0.0.1")).rejects.toThrow(APPROVAL_BUSY);
		if (a.answer.kind !== "approval") throw new Error("approval");
		const { challenge } = a.answer;
		expect(
			auth.finishApproval({
				challenge,
				ip: "10.0.0.1",
				network: "lan",
				secure: false,
			}).state,
		).toBe("waiting-several");
		expect(auth.devices.approve("button")).toBeNull();
	});

	test("sign-in switched off while the device waited: the approval makes no session", async () => {
		const { auth, db, rules } = await setup({ totp: true });
		const waiting = auth.devices.startApproval({
			deviceName: "Browser",
			network: "tailscale",
			ip: IP,
			via: "button",
			method: "password",
		});
		auth.devices.approve("button");
		rules((p) => {
			p.signin.tailscale.allowed = false;
		});
		expect(
			await fail(() =>
				auth.finishApproval({
					challenge: waiting.challenge,
					ip: IP,
					network: "tailscale",
					secure: false,
				}),
			),
		).toMatchObject({ code: "FORBIDDEN", message: SIGNIN_OFF("tailscale") });
		expect(db.select().from(session).all()).toHaveLength(0);
		expect(db.select().from(loginRequest).all()).toHaveLength(1);
	});

	test("2FA taken away while the device waited: off the LAN the approval makes no session", async () => {
		const { auth, db } = await setup();
		const waiting = auth.devices.startApproval({
			deviceName: "Browser",
			network: "tailscale",
			ip: IP,
			via: "button",
			method: "password",
		});
		auth.devices.approve("button");
		expect(
			await fail(() =>
				auth.finishApproval({
					challenge: waiting.challenge,
					ip: IP,
					network: "tailscale",
					secure: false,
				}),
			),
		).toMatchObject({ code: "FORBIDDEN", message: NEED_2FA });
		expect(db.select().from(session).all()).toHaveLength(0);
	});
});

describe("sessions follow their network", () => {
	test("a session works on the network it was made on and nowhere else", async () => {
		const { auth } = await setup();
		const { cookie } = await signIn(auth, PASSWORD, IP, undefined, false);
		expect(auth.validate(cookie, "lan")).not.toBeNull();
		for (const other of ["tailscale", "internet"] as const) {
			expect(auth.validate(cookie, other)).toBeNull();
			expect(auth.otherNetwork(cookie, other)).toBe(true);
		}
		expect(auth.otherNetwork(cookie, "lan")).toBe(false);
		expect(auth.otherNetwork("neo_session=nope", "tailscale")).toBe(false);
		expect(auth.otherNetwork("", "tailscale")).toBe(false);
		// Nothing ended: back on the LAN it is still the session.
		expect(auth.validate(cookie, "lan")).not.toBeNull();
	});

	test("a request with a network that is none of the three has no session", async () => {
		const { auth } = await setup();
		const { cookie } = await signIn(auth, PASSWORD, IP, undefined, false);
		expect(auth.validate(cookie, "nowhere" as Network)).toBeNull();
		expect(auth.validate(cookie, undefined as unknown as Network)).toBeNull();
	});

	test("a new sign-in of the same device ends its other session; another device's stays", async () => {
		const { auth } = await setup();
		const first = await signIn(auth, PASSWORD, IP, undefined, false);
		const second = await signIn(
			auth,
			PASSWORD,
			IP,
			undefined,
			false,
			"lan",
			first.deviceCookie,
		);
		const other = await signIn(auth, PASSWORD, IP, undefined, false);
		expect(auth.validate(first.cookie, "lan")).toBeNull();
		expect(auth.validate(second.cookie, "lan")).not.toBeNull();
		expect(auth.validate(other.cookie, "lan")).not.toBeNull();
	});

	test("a row from before the migration (no network or no device) never validates", async () => {
		const { auth, db } = await setup();
		const noNetwork = await signIn(auth, PASSWORD, IP, undefined, false);
		const noDevice = await signIn(auth, PASSWORD, IP, undefined, false);
		db.$client
			.prepare("update session set network = null where id = ?")
			.run(noNetwork.session.id);
		db.$client
			.prepare("update session set device_id = null where id = ?")
			.run(noDevice.session.id);
		for (const old of [noNetwork, noDevice]) {
			expect(auth.validate(old.cookie, "lan")).toBeNull();
			expect(auth.isActive(old.session.id)).toBe(false);
		}
		expect(auth.anyLive()).toBe(false);
	});
});

describe("idle and length", () => {
	/** The LAN with an idle limit: the same rules as any network's, without a code to type. */
	const idleLan =
		(minutes: number | null, hours = 168) =>
		(p: Policy) => {
			p.signin.lan.idleMinutes = minutes;
			p.signin.lan.maxHours = hours;
		};

	test("idle 10 minutes: alive at 10:00, gone at 10:01", async () => {
		const { auth, db, clock, rules } = await setup();
		rules(idleLan(10));
		const made = await signIn(auth, PASSWORD, IP, undefined, false);
		clock.t += 10 * MIN;
		expect(auth.isActive(made.session.id)).toBe(true);
		clock.t += 1;
		expect(auth.validate(made.cookie, "lan")).toBeNull();
		expect(auth.isActive(made.session.id)).toBe(false);
		expect(db.select().from(session).get()?.revokedAt).not.toBeNull();
		// Ended for good: the clock going back brings nothing back.
		clock.t -= 9 * MIN;
		expect(auth.validate(made.cookie, "lan")).toBeNull();
	});

	test("a heartbeat at 9:00 keeps the session alive past 10:00", async () => {
		const { auth, clock, rules } = await setup();
		rules(idleLan(10));
		const made = await signIn(auth, PASSWORD, IP, undefined, false);
		clock.t += 9 * MIN;
		expect(auth.validate(made.cookie, "lan")).not.toBeNull();
		clock.t += 9 * MIN;
		expect(auth.validate(made.cookie, "lan")).not.toBeNull();
		clock.t += 10 * MIN + 1;
		expect(auth.validate(made.cookie, "lan")).toBeNull();
	});

	test("isActive does not count as activity: a held socket cannot keep a session open", async () => {
		const { auth, clock, rules } = await setup();
		rules(idleLan(10));
		const made = await signIn(auth, PASSWORD, IP, undefined, false);
		clock.t += 6 * MIN;
		expect(auth.isActive(made.session.id)).toBe(true);
		clock.t += 6 * MIN;
		expect(auth.isActive(made.session.id)).toBe(false);
	});

	test("the length ends a session however busy it is", async () => {
		const { auth, clock, rules } = await setup();
		rules(idleLan(null, 12));
		const made = await signIn(auth, PASSWORD, IP, undefined, false);
		clock.t += 12 * HOUR - 1;
		expect(auth.validate(made.cookie, "lan")).not.toBeNull();
		clock.t += 1;
		expect(auth.validate(made.cookie, "lan")).toBeNull();
	});

	test("the LAN default: the session and its cookie live 7 days, with no idle limit", async () => {
		const { auth, clock } = await setup();
		const made = await signIn(auth, PASSWORD, IP, undefined, true);
		expect(attrs(made.cookie)).toContain("Max-Age=604800");
		clock.t += 7 * 24 * HOUR - MIN;
		expect(auth.validate(made.cookie, "lan")).not.toBeNull();
		clock.t += MIN;
		expect(auth.validate(made.cookie, "lan")).toBeNull();
	});

	test("Tailscale: a cookie without Max-Age (it ends with the browser), HttpOnly", async () => {
		const { tailscale } = await setup({ totp: true });
		const made = await tailscale();
		expect(made.cookie).toMatch(/^neo_session=/);
		expect(attrs(made.cookie).some((a) => a.startsWith("Max-Age"))).toBe(false);
		expect(attrs(made.cookie)).toContain("HttpOnly");
		expect(attrs(made.cookie)).toContain("SameSite=Lax");
	});

	test("Tailscale defaults: 10 minutes idle, 12 hours", async () => {
		const { auth, clock, tailscale } = await setup({ totp: true });
		const made = await tailscale();
		clock.t += 10 * MIN;
		expect(auth.validate(made.cookie, "tailscale")).not.toBeNull();
		clock.t += 10 * MIN + 1;
		expect(auth.validate(made.cookie, "tailscale")).toBeNull();
		const long = await tailscale();
		// A heartbeat every 9 minutes for 11 h 51 min: busy, never idle, and still over at 12 h.
		for (let beat = 0; beat < 79; beat++) {
			clock.t += 9 * MIN;
			expect(auth.validate(long.cookie, "tailscale")).not.toBeNull();
		}
		clock.t += 9 * MIN;
		expect(auth.validate(long.cookie, "tailscale")).toBeNull();
	});

	test("a stricter save applies to a session that already exists", async () => {
		const { auth, clock, rules } = await setup();
		rules(idleLan(10));
		const made = await signIn(auth, PASSWORD, IP, undefined, false);
		clock.t += 6 * MIN;
		rules(idleLan(5));
		expect(auth.validate(made.cookie, "lan")).toBeNull();

		rules(idleLan(null));
		const second = await signIn(auth, PASSWORD, IP, undefined, false);
		clock.t += HOUR + 1;
		rules(idleLan(null, 1));
		expect(auth.validate(second.cookie, "lan")).toBeNull();
	});

	test("switching sign-in off ends the sessions of that network for good", async () => {
		const { auth, rules, tailscale } = await setup({ totp: true });
		const made = await tailscale();
		rules((p) => {
			p.signin.tailscale.allowed = false;
		});
		expect(auth.validate(made.cookie, "tailscale")).toBeNull();
		// Switching it on again does not bring the session back.
		rules((p) => {
			p.signin.tailscale.allowed = true;
		});
		expect(auth.validate(made.cookie, "tailscale")).toBeNull();
		expect(auth.isActive(made.session.id)).toBe(false);
	});

	test("why a session ended is kept: only running out of time (idle, length) or a new sign-in of its device is `endedByTime`", async () => {
		const { auth, clock, db, rules, tailscale } = await setup({ totp: true });
		const reasonOf = (id: string) =>
			db.select().from(session).where(eq(session.id, id)).get()?.endedBy;
		const idle = await tailscale();
		clock.t += 11 * MIN;
		expect(auth.isActive(idle.session.id)).toBe(false);
		expect(reasonOf(idle.session.id)).toBe("idle");
		expect(auth.endedByTime(idle.session.id)).toBe(true);

		const long = await tailscale();
		rules((p) => {
			p.signin.tailscale.idleMinutes = null;
			p.signin.tailscale.maxHours = 1;
		});
		clock.t += HOUR - 5 * MIN;
		expect(auth.validate(long.cookie, "tailscale")).not.toBeNull();
		clock.t += 6 * MIN;
		expect(auth.validate(long.cookie, "tailscale")).toBeNull();
		expect(reasonOf(long.session.id)).toBe("expired");
		expect(auth.endedByTime(long.session.id)).toBe(true);

		const off = await tailscale();
		rules((p) => {
			p.signin.tailscale.allowed = false;
		});
		expect(auth.isActive(off.session.id)).toBe(false);
		expect(reasonOf(off.session.id)).toBe("signin-off");
		expect(auth.endedByTime(off.session.id)).toBe(false);
		// Sign-in switched off on its network after the time-out: no longer by time (a run stops at its next look and stays stopped).
		expect(reasonOf(idle.session.id)).toBe("idle");
		expect(auth.endedByTime(idle.session.id)).toBe(false);

		rules((p) => {
			p.signin.tailscale.allowed = true;
			p.signin.tailscale.maxHours = 12;
		});
		const logout = await tailscale();
		auth.revoke(logout.session.id);
		expect(reasonOf(logout.session.id)).toBe("revoked");
		expect(auth.endedByTime(logout.session.id)).toBe(false);

		// A session that already ran out of time stops counting as such once its device is revoked.
		expect(auth.endedByTime(idle.session.id)).toBe(true);
		auth.devices.revoke(idle.session.deviceId);
		expect(reasonOf(idle.session.id)).toBe("idle");
		expect(auth.endedByTime(idle.session.id)).toBe(false);

		const others = await tailscale();
		const keep = await tailscale();
		expect(auth.endedByTime(long.session.id)).toBe(true);
		expect(auth.revokeOthers(keep.session.id)).toBeGreaterThanOrEqual(1);
		expect(reasonOf(others.session.id)).toBe("revoked");
		expect(auth.endedByTime(others.session.id)).toBe(false);
		// So does one that ran out of time before 2FA was turned on: its reason becomes `revoked`.
		expect(reasonOf(long.session.id)).toBe("revoked");
		expect(auth.endedByTime(long.session.id)).toBe(false);

		const gone = await tailscale();
		auth.devices.revoke(gone.session.deviceId);
		expect(reasonOf(gone.session.id)).toBe("revoked");
		expect(auth.endedByTime(gone.session.id)).toBe(false);
		expect(auth.endedByTime(keep.session.id)).toBe(false);
	});

	test("a device revoked while its password was checked gets no session; one revoked behind a live session ends that session", async () => {
		const { auth, db } = await setup();
		// Revoked by another process in the middle of `login`: the device row is read first, the password checked after.
		const device = knownDevice(auth);
		const racing = auth.login({
			password: PASSWORD,
			ip: IP,
			network: "lan",
			cookie: device,
			userAgent: undefined,
			secure: false,
		});
		const row = auth.devices.fromCookie(device);
		if (!row) throw new Error("no device");
		auth.devices.revoke(row.id);
		await expect(racing).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(db.select().from(session).all()).toEqual([]);

		// A live session whose device is revoked by a write that bypasses `devices.revoke` is not live either.
		const made = await signIn(auth, PASSWORD, IP, undefined, false);
		db.$client
			.prepare("update login_device set revoked_at = 1 where id = ?")
			.run(made.session.deviceId);
		expect(auth.validate(made.cookie, "lan")).toBeNull();
		expect(auth.isActive(made.session.id)).toBe(false);
		expect(auth.anyLive()).toBe(false);
	});

	test("anyLive: false with nothing, with only an idle or an ended session; true with a live one", async () => {
		const { auth, clock, rules } = await setup();
		rules(idleLan(10));
		expect(auth.anyLive()).toBe(false);
		await signIn(auth, PASSWORD, IP, undefined, false);
		expect(auth.anyLive()).toBe(true);
		clock.t += 11 * MIN;
		expect(auth.anyLive()).toBe(false);
		const fresh = await signIn(auth, PASSWORD, IP, undefined, false);
		expect(auth.anyLive()).toBe(true);
		auth.revoke(fresh.session.id);
		expect(auth.anyLive()).toBe(false);
	});

	test("session ends are audited", async () => {
		const { auth, clock, rules, actions } = await setup();
		rules(idleLan(10));
		const made = await signIn(auth, PASSWORD, IP, undefined, false);
		clock.t += 11 * MIN;
		auth.validate(made.cookie, "lan");
		expect(actions()).toContain("session.ended idle");
	});
});

describe("the critical confirmation", () => {
	test("one confirmation lets one call through, within two minutes", async () => {
		const { auth, clock } = await setup();
		const { session: s } = await signIn(auth, PASSWORD, IP, undefined, false);
		expect(() => auth.consumeCritical(s)).toThrow(CONFIRM_MESSAGE);
		await auth.confirm(s, PASSWORD, undefined, IP);
		auth.consumeCritical(s);
		expect(() => auth.consumeCritical(s)).toThrow(CONFIRM_MESSAGE);
		// Two minutes: still good at 120 000 ms, gone a millisecond later.
		await auth.confirm(s, PASSWORD, undefined, IP);
		clock.t += 120_000;
		auth.consumeCritical(s);
		await auth.confirm(s, PASSWORD, undefined, IP);
		clock.t += 120_001;
		expect(() => auth.consumeCritical(s)).toThrow(CONFIRM_MESSAGE);
	});

	test("where a passkey is asked for, a password confirmation is refused and stays unspent", async () => {
		const { auth } = await setup();
		const { session: s } = await signIn(auth, PASSWORD, IP, undefined, false);
		await auth.confirm(s, PASSWORD, undefined, IP);
		expect(() => auth.consumeCritical(s, "passkey")).toThrow(CONFIRM_MESSAGE);
		auth.consumeCritical(s);
	});

	test("a confirmation belongs to its session", async () => {
		const { auth } = await setup();
		const a = await signIn(auth, PASSWORD, IP, undefined, false);
		const b = await signIn(auth, PASSWORD, IP, undefined, false);
		await auth.confirm(a.session, PASSWORD, undefined, IP);
		expect(() => auth.consumeCritical(b.session)).toThrow(CONFIRM_MESSAGE);
		auth.consumeCritical(a.session);
	});

	test("a clock that went back does not stretch a confirmation", async () => {
		const { auth, clock } = await setup();
		const { session: s } = await signIn(auth, PASSWORD, IP, undefined, false);
		await auth.confirm(s, PASSWORD, undefined, IP);
		clock.t -= 1000;
		expect(() => auth.consumeCritical(s)).toThrow(CONFIRM_MESSAGE);
	});

	test("with 2FA on it needs the password and a current code; a miss is audited and throttled", async () => {
		const { auth, code, actions, tailscale } = await setup({ totp: true });
		const { session: s } = await tailscale();
		expect((await fail(auth.confirm(s, PASSWORD, undefined, IP))).code).toBe(
			"FORBIDDEN",
		);
		expect((await fail(auth.confirm(s, "wrong", code(), IP))).message).toBe(
			"Invalid credentials",
		);
		expect(actions().filter((a) => a === "confirm.failure")).toHaveLength(2);
		expect(() => auth.consumeCritical(s)).toThrow(CONFIRM_MESSAGE);
		await auth.confirm(s, PASSWORD, code(), IP);
		auth.consumeCritical(s);
		// Wrong answers share the limiter of the sign-in: five of them lock the address, the right answer included.
		for (let i = 0; i < 5; i++)
			await fail(auth.confirm(s, "wrong", code(), IP));
		expect((await fail(auth.confirm(s, PASSWORD, code(), IP))).message).toBe(
			"Too many attempts, try again later",
		);
	});

	test("a revoked session cannot confirm", async () => {
		const { auth } = await setup();
		const { session: s } = await signIn(auth, PASSWORD, IP, undefined, false);
		auth.revoke(s.id);
		expect((await fail(auth.confirm(s, PASSWORD, undefined, IP))).code).toBe(
			"UNAUTHENTICATED",
		);
	});
});
