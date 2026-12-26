import { APPROVAL_BUSY } from "@neo/shared";
import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	audit,
	loginDevice,
	loginRequest,
	session,
	signinFailure,
} from "../db/schema.js";
import { createDevices } from "./devices.js";

const T0 = 1_800_000_000_000;
const clock = { now: T0 };
const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
	clock.now = T0;
});

function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	db.$client
		.prepare(
			"insert into owner (id, password_hash, created_at) values ('owner', 'x', 1)",
		)
		.run();
	const devices = createDevices(db, () => clock.now);
	const actions = () =>
		db
			.select()
			.from(audit)
			.all()
			.map((r) => r.action);
	const addSession = (id: string, deviceId: string | null) =>
		db
			.insert(session)
			.values({
				id,
				tokenHash: `hash-${id}`,
				ownerId: "owner",
				createdAt: T0,
				lastSeenAt: T0,
				expiresAt: T0 + 1e9,
				network: "lan",
				deviceId,
			})
			.run();
	const live = (id: string) =>
		db.select().from(session).where(eq(session.id, id)).get()?.revokedAt ===
		null;
	return { db, devices, actions, addSession, live };
}

const cookieValue = (setCookie: string) =>
	(setCookie.split(";")[0] as string).split("=")[1] as string;

describe("issue and fromCookie", () => {
	test("a device round trip over a secure cookie", () => {
		const t = setup();
		const { device, cookie } = t.devices.issue(
			"Safari on macOS",
			"button",
			true,
		);
		expect(cookie).toMatch(/^__Host-neo_device=[0-9a-f]{64};/);
		expect(cookie).toContain("; Path=/");
		expect(cookie).toContain("; HttpOnly");
		expect(cookie).toContain("; SameSite=Lax");
		expect(cookie).toContain("; Max-Age=34560000");
		expect(cookie).toContain("; Secure");
		expect(device).toMatchObject({
			name: "Safari on macOS",
			approvedVia: "button",
			approvedAt: T0,
			createdAt: T0,
			revokedAt: null,
		});
		const header = `a=b; ${cookie.split(";")[0]}; c=d`;
		expect(t.devices.fromCookie(header)?.id).toBe(device.id);
	});

	test("on plain HTTP the name is neo_device and the cookie is not Secure", () => {
		const t = setup();
		const { device, cookie } = t.devices.issue("Browser", "cli", false);
		expect(cookie).toMatch(/^neo_device=/);
		expect(cookie).not.toContain("Secure");
		expect(cookie).not.toContain("__Host-");
		expect(t.devices.fromCookie(cookie.split(";")[0] as string)?.id).toBe(
			device.id,
		);
	});

	test("only the hash of the cookie is stored", () => {
		const t = setup();
		const { cookie } = t.devices.issue("Browser", "cli", true);
		const row = t.db.select().from(loginDevice).get();
		expect(row?.tokenHash).not.toContain(cookieValue(cookie));
		expect(JSON.stringify(row)).not.toContain(cookieValue(cookie));
	});

	test("no cookie, an unknown value, junk and an empty value find nothing", () => {
		const t = setup();
		t.devices.issue("Browser", "cli", true);
		expect(t.devices.fromCookie("")).toBeNull();
		expect(t.devices.fromCookie("__Host-neo_device=")).toBeNull();
		expect(
			t.devices.fromCookie(`__Host-neo_device=${"a".repeat(64)}`),
		).toBeNull();
		expect(t.devices.fromCookie("neo_device=%%%;;;")).toBeNull();
		expect(t.devices.fromCookie("other=1")).toBeNull();
	});

	test("renew re-sends the same cookie for a known device, and nothing for another", () => {
		const t = setup();
		const { device, cookie } = t.devices.issue("Browser", "cli", false);
		const header = cookie.split(";")[0] as string;
		const renewed = t.devices.renew(header, true);
		expect(renewed).toMatch(/^__Host-neo_device=/);
		expect(renewed).toContain("; Secure");
		expect(renewed).toContain("Max-Age=34560000");
		expect(cookieValue(renewed as string)).toBe(cookieValue(cookie));
		expect(t.devices.fromCookie(renewed as string)?.id).toBe(device.id);
		expect(t.devices.renew("neo_device=nope", true)).toBeNull();
		expect(t.devices.renew("", true)).toBeNull();
		t.devices.revoke(device.id);
		expect(t.devices.renew(header, true)).toBeNull();
	});

	test("a revoked device is not found", () => {
		const t = setup();
		const { device, cookie } = t.devices.issue("Browser", "cli", true);
		t.devices.revoke(device.id);
		expect(t.devices.fromCookie(cookie.split(";")[0] as string)).toBeNull();
	});
});

describe("touch", () => {
	test("writes last seen and network at most once a minute", () => {
		const t = setup();
		const { device } = t.devices.issue("Browser", "cli", true);
		t.devices.touch(device.id, "lan");
		const first = t.db.select().from(loginDevice).get();
		expect(first).toMatchObject({ lastSeenAt: T0, lastNetwork: "lan" });
		clock.now = T0 + 59_999;
		t.devices.touch(device.id, "tailscale");
		expect(t.db.select().from(loginDevice).get()).toMatchObject({
			lastSeenAt: T0,
			lastNetwork: "lan",
		});
		clock.now = T0 + 60_000;
		t.devices.touch(device.id, "tailscale");
		expect(t.db.select().from(loginDevice).get()).toMatchObject({
			lastSeenAt: T0 + 60_000,
			lastNetwork: "tailscale",
		});
	});
});

describe("list, rename, revoke", () => {
	test("lists every device, newest first, revoked ones too, without the hash", () => {
		const t = setup();
		const a = t.devices.issue("A", "cli", true).device;
		clock.now += 10;
		const b = t.devices.issue("B", "button", true).device;
		t.devices.revoke(a.id);
		const list = t.devices.list();
		expect(list.map((d) => d.id)).toEqual([b.id, a.id]);
		expect(list[1]?.revokedAt).toBe(clock.now);
		expect(JSON.stringify(list)).not.toContain("tokenHash");
	});

	test("rename trims and bounds the name", () => {
		const t = setup();
		const { device } = t.devices.issue("A", "cli", true);
		expect(t.devices.rename(device.id, "  Sam's iPhone  ")?.name).toBe(
			"Sam's iPhone",
		);
		expect(() => t.devices.rename(device.id, "   ")).toThrow();
		expect(() => t.devices.rename(device.id, "x".repeat(61))).toThrow();
		expect(t.devices.rename("nope", "B")).toBeNull();
		expect(t.devices.list()[0]?.name).toBe("Sam's iPhone");
	});

	test("revoke ends that device's live sessions and no others", () => {
		const t = setup();
		const a = t.devices.issue("A", "cli", true).device;
		const b = t.devices.issue("B", "cli", true).device;
		t.addSession("a1", a.id);
		t.addSession("a2", a.id);
		t.addSession("b1", b.id);
		t.addSession("old", null);
		expect(t.devices.revoke(a.id)?.name).toBe("A");
		expect(t.live("a1")).toBe(false);
		expect(t.live("a2")).toBe(false);
		expect(t.live("b1")).toBe(true);
		expect(t.live("old")).toBe(true);
		expect(t.actions()).toContain("device.revoked");
	});

	test("revoke removes that device's count of sign-in attempts and no other", () => {
		const t = setup();
		const a = t.devices.issue("A", "cli", true).device;
		t.db
			.insert(signinFailure)
			.values([
				{ key: `device:${a.id}`, failures: 3, lastAt: T0 },
				{ key: "network:lan", failures: 2, lastAt: T0 },
			])
			.run();
		t.devices.revoke(a.id);
		expect(t.db.select().from(signinFailure).all()).toMatchObject([
			{ key: "network:lan" },
		]);
	});

	test("revoking twice keeps the first time; an unknown id is null", () => {
		const t = setup();
		const { device } = t.devices.issue("A", "cli", true);
		t.devices.revoke(device.id);
		clock.now += 5000;
		expect(t.devices.revoke(device.id)?.revokedAt).toBe(T0);
		expect(t.devices.revoke("nope")).toBeNull();
		expect(t.actions().filter((a) => a === "device.revoked")).toHaveLength(1);
	});

	test("does not end a session that already ended", () => {
		const t = setup();
		const { device } = t.devices.issue("A", "cli", true);
		t.addSession("s", device.id);
		t.db.update(session).set({ revokedAt: 5 }).where(eq(session.id, "s")).run();
		t.devices.revoke(device.id);
		expect(
			t.db
				.select()
				.from(session)
				.where(and(eq(session.id, "s")))
				.get()?.revokedAt,
		).toBe(5);
	});
});

describe("the waiting approval", () => {
	const start = (t: ReturnType<typeof setup>, over = {}) =>
		t.devices.startApproval({
			deviceName: "Safari on macOS",
			network: "lan",
			ip: "192.168.1.5",
			via: "button",
			method: "password",
			...over,
		});

	test("start answers a challenge and the end time, and stores hashes only", () => {
		const t = setup();
		const out = start(t);
		expect(out.expiresAt).toBe(T0 + 120_000);
		expect(out.challenge.length).toBeGreaterThanOrEqual(32);
		const row = t.db.select().from(loginRequest).get();
		expect(row).toMatchObject({
			deviceName: "Safari on macOS",
			network: "lan",
			via: "button",
			createdAt: T0,
			expiresAt: T0 + 120_000,
			state: "waiting",
		});
		expect(JSON.stringify(row)).not.toContain(out.challenge);
		// the address is kept for the owner's list; the poll is matched by its hash
		expect(row?.ip).toBe("192.168.1.5");
		expect(row?.ipHash).not.toContain("192.168.1.5");
		expect(t.actions()).toContain("device.approval.started");
	});

	test("the poll must come from the network the approval started on: another network reads expired and takes nothing", () => {
		const t = setup();
		const { challenge } = start(t);
		const ip = "192.168.1.5";
		expect(t.devices.approvalState(challenge, ip, "tailscale")).toEqual({
			state: "expired",
		});
		expect(t.devices.approvalState(challenge, ip, "internet").state).toBe(
			"expired",
		);
		expect(t.devices.approve("button")).not.toBeNull();
		expect(t.devices.approvalState(challenge, ip, "tailscale").state).toBe(
			"expired",
		);
		expect(t.devices.takeApproved(challenge, ip, "tailscale")).toBe(false);
		// the row is still there for the network it started on
		expect(t.devices.takeApproved(challenge, ip, "lan")).toBe(true);
	});

	test("one that was started while the clock was ahead keeps no slot once the clock is right", () => {
		const t = setup();
		clock.now = T0 + 30 * 86_400_000;
		const early = start(t);
		clock.now = T0;
		expect(
			t.devices.approvalState(early.challenge, "192.168.1.5", "lan"),
		).toEqual({ state: "expired" });
		expect(t.devices.approve("button")).toBeNull();
		expect(t.devices.approve("cli", early.code)).toBeNull();
		const { challenge } = start(t);
		expect(t.devices.approvalState(challenge, "192.168.1.5", "lan").state).toBe(
			"waiting",
		);
	});

	test("an approval given while the clock was ahead is not taken once the clock is right", () => {
		const t = setup();
		clock.now = T0 + 86_400_000;
		const { challenge } = start(t);
		expect(t.devices.approve("button")).not.toBeNull();
		clock.now = T0;
		expect(t.devices.takeApproved(challenge, "192.168.1.5", "lan")).toBe(false);
		expect(t.devices.approvalState(challenge, "192.168.1.5", "lan").state).toBe(
			"expired",
		);
	});

	test("waiting, then approved, then taken once", () => {
		const t = setup();
		const { challenge } = start(t);
		expect(t.devices.approvalState(challenge, "192.168.1.5", "lan")).toEqual({
			state: "waiting",
			via: "button",
			method: "password",
			withCode: false,
		});
		expect(t.devices.approve("button")).toEqual({
			deviceName: "Safari on macOS",
			network: "lan",
		});
		expect(t.devices.approvalState(challenge, "192.168.1.5", "lan")).toEqual({
			state: "approved",
			via: "button",
			deviceName: "Safari on macOS",
			method: "password",
			withCode: false,
		});
		expect(t.devices.takeApproved(challenge, "192.168.1.5", "lan")).toBe(true);
		expect(t.devices.takeApproved(challenge, "192.168.1.5", "lan")).toBe(false);
		expect(t.devices.approvalState(challenge, "192.168.1.5", "lan").state).toBe(
			"expired",
		);
		expect(t.db.select().from(loginRequest).get()).toMatchObject({
			state: "approved",
			takenAt: T0,
			code: "",
		});
		expect(t.actions()).toContain("device.approved button");
	});

	test("the row remembers how the browser proved who it is", () => {
		const t = setup();
		const { challenge } = start(t, { method: "passkey" });
		expect(
			t.devices.approvalState(challenge, "192.168.1.5", "lan").method,
		).toBe("passkey");
		expect(t.db.select().from(loginRequest).get()?.method).toBe("passkey");
	});

	test("start answers a code of six characters that can be typed", () => {
		const t = setup();
		expect(start(t).code).toMatch(/^[a-hj-km-np-tv-z2-9]{6}$/);
	});

	test("approve without or with a wrong code approves nothing", () => {
		const t = setup();
		const { challenge, code } = start(t, { via: "cli" });
		const wrong = code === "222222" ? "333333" : "222222";
		expect(t.devices.approve("cli")).toBe("wrong-code");
		expect(t.devices.approve("cli", "")).toBe("wrong-code");
		expect(t.devices.approve("cli", wrong)).toBe("wrong-code");
		expect(t.devices.approve("cli", code.slice(0, 5))).toBe("wrong-code");
		expect(t.devices.approvalState(challenge, "192.168.1.5", "lan").state).toBe(
			"waiting",
		);
		expect(t.devices.approve("cli", ` ${code.toUpperCase()} `)).toMatchObject({
			deviceName: "Safari on macOS",
		});
	});

	test("a second attempt at the same address does not get in, and is noted", () => {
		const t = setup();
		const first = start(t);
		clock.now += 1000;
		expect(() => start(t, { deviceName: "Firefox on Linux" })).toThrow(
			APPROVAL_BUSY,
		);
		expect(t.db.select().from(loginRequest).all()).toHaveLength(1);
		expect(
			t.devices.approvalState(first.challenge, "192.168.1.5", "lan").state,
		).toBe("waiting-several");
		expect(t.actions()).toContain("device.approval.contested");
		expect(t.devices.approve("cli", first.code)).toMatchObject({
			deviceName: "Safari on macOS",
		});
		// an approved one that was not fetched yet keeps its place too
		expect(() => start(t)).toThrow(APPROVAL_BUSY);
	});

	test("the button refuses a contested one", () => {
		const t = setup();
		const first = start(t);
		start(t, { ip: "10.0.0.9" });
		expect(t.devices.approve("button")).toBeNull();
		expect(t.actions()).toContain("power.press");
		expect(
			t.devices.approvalState(first.challenge, "192.168.1.5", "lan").state,
		).toBe("waiting-several");
	});

	test("once the waiting ones ended, the next starts fresh, with its own code and uncontested", () => {
		const t = setup();
		start(t);
		start(t, { ip: "10.0.0.9" });
		clock.now = T0 + 120_000;
		const next = start(t, { deviceName: "Firefox on Linux", ip: "10.0.0.9" });
		expect(t.devices.approve("button")).toMatchObject({
			deviceName: "Firefox on Linux",
		});
		expect(
			t.devices.approvalState(next.challenge, "10.0.0.9", "lan").state,
		).toBe("approved");
	});

	test("a waiting row without a code is approved by no code", () => {
		const t = setup();
		start(t);
		t.db.$client.exec("update login_request set code = ''");
		expect(t.devices.approve("cli", "")).toBe("wrong-code");
		expect(t.devices.approve("cli", "222222")).toBe("wrong-code");
	});

	test("expires after 120 000 ms and nothing can approve it then", () => {
		const t = setup();
		const { challenge } = start(t);
		clock.now = T0 + 119_999;
		expect(t.devices.approvalState(challenge, "192.168.1.5", "lan").state).toBe(
			"waiting",
		);
		clock.now = T0 + 120_000;
		expect(t.devices.approvalState(challenge, "192.168.1.5", "lan").state).toBe(
			"expired",
		);
		expect(t.devices.approve("cli")).toBeNull();
		expect(t.devices.approve("button")).toBeNull();
	});

	test("another IP or another challenge sees expired, never the state", () => {
		const t = setup();
		const { challenge, code } = start(t);
		t.devices.approve("cli", code);
		expect(t.devices.approvalState(challenge, "192.168.1.6", "lan").state).toBe(
			"expired",
		);
		expect(
			t.devices.approvalState("x".repeat(43), "192.168.1.5", "lan").state,
		).toBe("expired");
		expect(t.devices.approvalState("", "192.168.1.5", "lan").state).toBe(
			"expired",
		);
		expect(t.devices.takeApproved(challenge, "192.168.1.6", "lan")).toBe(false);
		expect(t.devices.takeApproved("x".repeat(43), "192.168.1.5", "lan")).toBe(
			false,
		);
		// The row is still there for its own browser.
		expect(t.devices.takeApproved(challenge, "192.168.1.5", "lan")).toBe(true);
	});

	test("approve(button) is refused for a cli row; approve(cli) approves a button row", () => {
		const t = setup();
		const cli = start(t, { via: "cli", network: "tailscale" });
		expect(t.devices.approve("button")).toBeNull();
		expect(
			t.devices.approvalState(cli.challenge, "192.168.1.5", "tailscale").state,
		).toBe("waiting");
		expect(t.actions()).toContain("power.press");
		expect(t.devices.approve("cli", cli.code)).toEqual({
			deviceName: "Safari on macOS",
			network: "tailscale",
		});
		// taken or ended: the slot is free again
		clock.now += 30_000;
		expect(t.devices.approve("cli", start(t).code)).toMatchObject({
			deviceName: "Safari on macOS",
		});
		expect(t.actions()).toContain("device.approved cli");
	});

	test("a press with nothing waiting does nothing but audit power.press", () => {
		const t = setup();
		expect(t.devices.approve("button")).toBeNull();
		expect(t.actions()).toEqual(["power.press"]);
		expect(t.devices.approve("cli")).toBeNull();
		expect(t.actions()).toEqual(["power.press"]);
	});

	test("an approved row cannot be approved again; the browser still has a moment to take it", () => {
		const t = setup();
		const { challenge } = start(t);
		clock.now = T0 + 119_000;
		expect(t.devices.approve("button")).not.toBeNull();
		expect(t.devices.approve("button")).toBeNull();
		clock.now = T0 + 124_000;
		// Past the original end, but approved a moment ago: the poll still gets it.
		expect(t.devices.takeApproved(challenge, "192.168.1.5", "lan")).toBe(true);
	});

	test("an approved row that nobody takes ends too", () => {
		const t = setup();
		const { challenge, code } = start(t);
		t.devices.approve("cli", code);
		clock.now = T0 + 60_000;
		expect(t.devices.takeApproved(challenge, "192.168.1.5", "lan")).toBe(false);
	});
});

describe("deviceNameOf", () => {
	const SAFARI_MAC =
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
	const CHROME_WIN =
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
	const EDGE_WIN = `${CHROME_WIN} Edg/130.0.0.0`;
	const FIREFOX_LINUX =
		"Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0";
	const SAFARI_IOS =
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
	const CHROME_ANDROID =
		"Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";
	const CHROME_IOS =
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.0.0 Mobile/15E148 Safari/604.1";

	test.each([
		[SAFARI_MAC, "Safari on macOS"],
		[CHROME_WIN, "Chrome on Windows"],
		[EDGE_WIN, "Edge on Windows"],
		[FIREFOX_LINUX, "Firefox on Linux"],
		[SAFARI_IOS, "Safari on iOS"],
		[CHROME_ANDROID, "Chrome on Android"],
		[CHROME_IOS, "Chrome on iOS"],
		["curl/8.0", "Browser"],
		["", "Browser"],
	])("%s", (ua, name) => {
		const t = setup();
		expect(t.devices.deviceNameOf(ua)).toBe(name);
	});

	test("no user agent is Browser, and a huge one is cut", () => {
		const t = setup();
		expect(t.devices.deviceNameOf(undefined)).toBe("Browser");
		expect(t.devices.deviceNameOf("x".repeat(100_000)).length).toBeLessThan(61);
	});
});
