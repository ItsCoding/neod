import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	APPROVAL_BUSY,
	APPROVAL_TOO_SOON,
	CONFIRM_MESSAGE,
	PRESET,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { writePolicy } from "../access/policy.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, loginRequest } from "../db/schema.js";
import { createDevices } from "./devices.js";

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;
const clock = { now: T0 };
const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
	clock.now = T0;
});

function setup(path = ":memory:") {
	const db = openDb(path);
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	db.$client
		.prepare(
			"insert or ignore into owner (id, password_hash, created_at) values ('owner', 'x', 1)",
		)
		.run();
	const devices = createDevices(db, () => clock.now);
	/** An approved device of the owner. */
	const approver = (name = "Safari on iOS") =>
		devices.issue(name, "cli", true).device.id;
	/** A browser at `n` asks, on the home network, where devices are offered. */
	const ask = (n: number, over: Record<string, unknown> = {}) =>
		devices.startApproval({
			deviceName: `Browser ${n}`,
			network: "lan",
			ip: `192.168.1.${n}`,
			via: "button",
			devices: true,
			method: "password",
			...over,
		});
	/** The confirmation a caller brings: fresh or not, and what was done with it. */
	const confirmation = (fresh = true) => {
		const used: string[] = [];
		return {
			used,
			held: () => fresh,
			keep: () => used.push("kept"),
			spend: () => used.push("spent"),
		};
	};
	const approve = (
		id: string,
		code: string,
		device: string,
		given = confirmation(),
	) =>
		devices.approveFromDevice({
			id,
			code,
			deviceId: device,
			ip: "192.168.1.20",
			confirmation: given,
		});
	const refuse = (id: string, device: string) =>
		devices.refuse({ id, deviceId: device, ip: "192.168.1.20" });
	const row = (id: string) =>
		db.select().from(loginRequest).where(eq(loginRequest.id, id)).get();
	const actions = () =>
		db
			.select()
			.from(audit)
			.all()
			.map((r) => r.action);
	const setLan = (newDevices: "device-button" | "button" | "device-cli") => {
		const policy = structuredClone(PRESET);
		policy.signin.lan.newDevices = newDevices;
		writePolicy(db, policy, "owner", clock.now);
	};
	return {
		db,
		devices,
		approver,
		ask,
		confirmation,
		approve,
		refuse,
		row,
		actions,
		setLan,
	};
}

const wrongFor = (code: string) => (code === "222222" ? "333333" : "222222");

describe("how many browsers wait", () => {
	test("up to three, then the next is refused", () => {
		const t = setup();
		for (const n of [1, 2, 3]) t.ask(n);
		expect(t.devices.waiting()).toHaveLength(3);
		expect(() => t.ask(4)).toThrow(APPROVAL_BUSY);
		expect(() =>
			t.devices.refuseWhenBusy({
				deviceName: "Browser 4",
				network: "lan",
				ip: "192.168.1.4",
				via: "button",
				method: "password",
			}),
		).toThrow(APPROVAL_BUSY);
		expect(t.devices.waiting()).toHaveLength(3);
	});

	test("one per address: the same address is refused while it waits", () => {
		const t = setup();
		t.ask(1);
		expect(() => t.ask(1)).toThrow(APPROVAL_BUSY);
		expect(() =>
			t.devices.refuseWhenBusy({
				deviceName: "Browser",
				network: "lan",
				ip: "192.168.1.1",
				via: "button",
				method: "password",
			}),
		).toThrow(APPROVAL_BUSY);
		expect(() =>
			t.devices.refuseWhenBusy({
				deviceName: "Browser",
				network: "lan",
				ip: "192.168.1.2",
				via: "button",
				method: "password",
			}),
		).not.toThrow();
		expect(t.devices.waiting()).toHaveLength(1);
	});

	test("with more than one the power button approves nothing, also once only one is left", () => {
		const t = setup();
		const me = t.approver();
		const first = t.ask(1);
		const second = t.ask(2);
		expect(t.devices.approve("button")).toBeNull();
		t.refuse(second.id, me);
		expect(t.devices.approve("button")).toBeNull();
		expect(
			t.devices.approvalState(first.challenge, "192.168.1.1", "lan").state,
		).toBe("waiting-several");
		// the command names which one by its code
		expect(t.devices.approve("cli", first.code)).toMatchObject({
			deviceName: "Browser 1",
		});
	});

	test("the command approves the browser whose code it is given, and only that one", () => {
		const t = setup();
		const first = t.ask(1);
		const second = t.ask(2);
		expect(t.devices.approve("cli", second.code)).toMatchObject({
			deviceName: "Browser 2",
		});
		expect(t.row(first.id)?.state).toBe("waiting");
	});

	test("waits five minutes where devices are offered, two where they are not", () => {
		const t = setup();
		expect(t.ask(1).expiresAt).toBe(T0 + 5 * MINUTE);
		expect(t.ask(2, { devices: false }).expiresAt).toBe(T0 + 2 * MINUTE);
	});

	test("a waiting browser can give its place up, and only its own page can do it", () => {
		const t = setup();
		const first = t.ask(1);
		t.devices.withdraw("x".repeat(43), "192.168.1.1", "lan");
		t.devices.withdraw(first.challenge, "192.168.1.2", "lan");
		expect(t.devices.waiting()).toHaveLength(1);
		t.devices.withdraw(first.challenge, "192.168.1.1", "lan");
		expect(t.devices.waiting()).toEqual([]);
		expect(t.row(first.id)).toMatchObject({ state: "expired", code: "" });
		expect(() => t.ask(1)).not.toThrow();
	});
});

describe("how often one address may start to wait", () => {
	const again = (t: ReturnType<typeof setup>, n: number) => {
		const asked = t.ask(n);
		t.devices.withdraw(asked.challenge, `192.168.1.${n}`, "lan");
	};
	const busy = (ip: string) => ({
		deviceName: "Browser",
		network: "lan" as const,
		ip,
		via: "button" as const,
		method: "password" as const,
	});

	test("five times a minute, then it is asked to try again", () => {
		const t = setup();
		for (let n = 0; n < 5; n += 1) again(t, 1);
		expect(() => t.ask(1)).toThrow(APPROVAL_TOO_SOON);
		expect(() => t.devices.refuseWhenBusy(busy("192.168.1.1"))).toThrow(
			APPROVAL_TOO_SOON,
		);
		expect(t.db.select().from(loginRequest).all()).toHaveLength(5);
		expect(() => t.ask(2)).not.toThrow();
		clock.now += MINUTE;
		expect(() => t.ask(1)).not.toThrow();
	});

	test("refused attempts are not counted, and write no audit rows", () => {
		const t = setup();
		for (let n = 0; n < 5; n += 1) again(t, 1);
		t.ask(2);
		const before = t.actions().length;
		for (let n = 0; n < 20; n += 1)
			expect(() => t.ask(1)).toThrow(APPROVAL_TOO_SOON);
		expect(t.actions()).toHaveLength(before);
		clock.now += MINUTE;
		expect(() => t.ask(1)).not.toThrow();
	});

	test("it still counts as another browser that asked: the button approves none", () => {
		const t = setup();
		for (let n = 0; n < 5; n += 1) again(t, 1);
		const waiting = t.ask(2);
		expect(() => t.ask(1)).toThrow(APPROVAL_TOO_SOON);
		expect(t.devices.approve("button")).toBeNull();
		// the command names one by its code, and is not held up
		expect(t.devices.approve("cli", waiting.code)).not.toBeNull();
	});

	test("a clock that went back does not keep an address waiting", () => {
		const t = setup();
		for (let n = 0; n < 5; n += 1) again(t, 1);
		clock.now -= 60 * MINUTE;
		expect(() => t.ask(1)).not.toThrow();
	});

	test("counts right after the clock went back behind a long list: the newest written rows stay", () => {
		const t = setup();
		clock.now = T0 + 60 * MINUTE;
		for (let n = 0; n < 210; n += 1) again(t, 2 + (n % 100));
		clock.now = T0;
		for (let n = 0; n < 5; n += 1) again(t, 1);
		expect(() => t.ask(1)).toThrow(APPROVAL_TOO_SOON);
	});
});

describe("what counts as one address", () => {
	/** An address of one IPv6 /64, a different one for each `n`. */
	const within = (n: number) => `fd00:1:2:3::${n.toString(16)}`;

	test("an IPv6 /64, which one machine has to itself: one waits, and five starts a minute", () => {
		const t = setup();
		const first = t.ask(1, { ip: within(1) });
		expect(() => t.ask(1, { ip: "fd00:1:2:3:aaaa:bbbb:cccc:dddd" })).toThrow(
			APPROVAL_BUSY,
		);
		// the page that waits is still known by its own address alone
		expect(
			t.devices.approvalState(first.challenge, within(2), "lan").state,
		).toBe("expired");
		t.devices.withdraw(first.challenge, within(1), "lan");
		for (let n = 2; n <= 5; n += 1) {
			const asked = t.ask(1, { ip: within(n) });
			t.devices.withdraw(asked.challenge, within(n), "lan");
		}
		expect(() => t.ask(1, { ip: within(6) })).toThrow(APPROVAL_TOO_SOON);
		expect(() => t.ask(1, { ip: "FD00:0001:0002:0003::7" })).toThrow(
			APPROVAL_TOO_SOON,
		);
		expect(() => t.ask(1, { ip: "fd00:1:2:4::1" })).not.toThrow();
	});

	test.each(["::ffff:192.168.1.1", "::FFFF:c0a8:0101"])(
		"an IPv4 address written inside IPv6 (%s) is that IPv4 address",
		(mapped) => {
			const t = setup();
			t.ask(1);
			expect(() => t.ask(1, { ip: mapped })).toThrow(APPROVAL_BUSY);
			expect(() => t.ask(2, { ip: "::ffff:192.168.1.2" })).not.toThrow();
		},
	);
});

describe("what a refused try leaves in the audit log", () => {
	const contested = (t: ReturnType<typeof setup>) =>
		t.actions().filter((a) => a.startsWith("device.approval.contested")).length;
	const refused = (t: ReturnType<typeof setup>, n: number, times = 10) => {
		for (let i = 0; i < times; i += 1)
			expect(() => t.ask(n)).toThrow(APPROVAL_BUSY);
	};

	test("while another waits: one row a minute for each address, however often it asks", () => {
		const t = setup();
		t.ask(1);
		refused(t, 1);
		expect(contested(t)).toBe(1);
		t.ask(2);
		t.ask(3);
		const before = contested(t);
		refused(t, 4);
		refused(t, 5);
		expect(contested(t)).toBe(before + 2);
		clock.now += MINUTE;
		refused(t, 4);
		expect(contested(t)).toBe(before + 3);
	});
});

describe("approving from a device", () => {
	test("the right code with a fresh confirmation approves and spends it", () => {
		const t = setup();
		const me = t.approver();
		const asked = t.ask(1);
		const given = t.confirmation();
		const typed = `${asked.code.slice(0, 3)} ${asked.code.slice(3)}`;
		expect(t.approve(asked.id, typed.toUpperCase(), me, given)).toEqual({
			outcome: "approved",
		});
		expect(given.used).toEqual(["spent"]);
		expect(t.row(asked.id)).toMatchObject({
			state: "approved",
			answeredVia: "device",
			answeredDeviceId: me,
			code: "",
		});
		expect(t.actions()).toContain("device.approved device");
		expect(
			t.devices.approvalState(asked.challenge, "192.168.1.1", "lan"),
		).toMatchObject({ state: "approved", via: "device", approvedBy: me });
	});

	test("without a fresh confirmation nothing is looked at: the right and a wrong code answer alike", () => {
		const t = setup();
		const me = t.approver();
		const asked = t.ask(1);
		for (const code of [asked.code, wrongFor(asked.code)])
			expect(() =>
				t.approve(asked.id, code, me, t.confirmation(false)),
			).toThrow(CONFIRM_MESSAGE);
		expect(t.row(asked.id)).toMatchObject({ state: "waiting", wrongCodes: 0 });
	});

	test("a wrong code keeps the confirmation and counts; the third ends the request", () => {
		const t = setup();
		const me = t.approver();
		const asked = t.ask(1);
		const given = t.confirmation();
		const wrong = wrongFor(asked.code);
		expect(t.approve(asked.id, wrong, me, given)).toEqual({
			outcome: "wrong-code",
			triesLeft: 2,
		});
		expect(t.approve(asked.id, wrong, me, given)).toEqual({
			outcome: "wrong-code",
			triesLeft: 1,
		});
		expect(t.approve(asked.id, wrong, me, given)).toEqual({
			outcome: "wrong-code",
			triesLeft: 0,
		});
		expect(given.used).not.toContain("spent");
		expect(t.row(asked.id)).toMatchObject({ state: "too-many", code: "" });
		expect(t.approve(asked.id, asked.code, me, given)).toMatchObject({
			outcome: "closed",
			state: "too-many",
		});
		expect(t.devices.approve("cli", asked.code)).toBeNull();
		expect(t.devices.approve("button")).toBeNull();
		expect(
			t.devices.approvalState(asked.challenge, "192.168.1.1", "lan").state,
		).toBe("too-many");
	});

	test("a code of another waiting browser is a wrong code", () => {
		const t = setup();
		const me = t.approver();
		const first = t.ask(1);
		const second = t.ask(2);
		expect(t.approve(first.id, second.code, me)).toMatchObject({
			outcome: "wrong-code",
		});
		expect(t.row(second.id)?.state).toBe("waiting");
	});

	test("ten wrong codes in an hour stop approving from devices, across requests", () => {
		const t = setup();
		const me = t.approver();
		let wrong = 0;
		for (let n = 1; wrong < 10; n += 1) {
			const asked = t.ask(n);
			for (let i = 0; i < 3 && wrong < 10; i += 1, wrong += 1)
				t.approve(asked.id, wrongFor(asked.code), me);
			t.devices.withdraw(asked.challenge, `192.168.1.${n}`, "lan");
		}
		const asked = t.ask(20);
		const given = t.confirmation();
		expect(() => t.approve(asked.id, asked.code, me, given)).toThrow(
			/Too many wrong codes/,
		);
		expect(given.used).toEqual([]);
		// the command at the server still works, and an hour later the devices too
		clock.now = T0 + 61 * MINUTE;
		const later = t.ask(21);
		expect(t.approve(later.id, later.code, me)).toEqual({
			outcome: "approved",
		});
	});

	test("a request that ran out is closed", () => {
		const t = setup();
		const me = t.approver();
		const asked = t.ask(1);
		clock.now = T0 + 5 * MINUTE;
		expect(t.approve(asked.id, asked.code, me)).toMatchObject({
			outcome: "closed",
			state: "expired",
		});
		expect(t.row(asked.id)).toMatchObject({ state: "expired", code: "" });
	});

	test("an id that names nothing is closed", () => {
		const t = setup();
		expect(t.approve("nothing", "222222", t.approver())).toMatchObject({
			outcome: "closed",
		});
	});

	test("nothing is approved once the network stopped offering devices, or for one that did not", () => {
		const t = setup();
		const me = t.approver();
		const asked = t.ask(1);
		t.setLan("button");
		const given = t.confirmation();
		expect(t.approve(asked.id, asked.code, me, given)).toEqual({
			outcome: "not-offered",
		});
		expect(given.used).toEqual([]);
		expect(t.devices.waiting()).toEqual([]);
		t.setLan("device-button");
		const plain = t.ask(2, { devices: false });
		expect(t.approve(plain.id, plain.code, me)).toEqual({
			outcome: "not-offered",
		});
	});

	test("an approval is not picked up once the network stopped offering devices", () => {
		const t = setup();
		const me = t.approver();
		const asked = t.ask(1);
		t.approve(asked.id, asked.code, me);
		t.setLan("button");
		expect(t.devices.takeApproved(asked.challenge, "192.168.1.1", "lan")).toBe(
			false,
		);
		expect(
			t.devices.approvalState(asked.challenge, "192.168.1.1", "lan").state,
		).toBe("expired");
	});

	test("a revoked device approves nothing and refuses nothing", () => {
		const t = setup();
		const me = t.approver();
		const asked = t.ask(1);
		t.devices.revoke(me);
		expect(() => t.approve(asked.id, asked.code, me)).toThrow(
			/approved browser/,
		);
		expect(() => t.refuse(asked.id, me)).toThrow(/approved browser/);
		expect(t.row(asked.id)?.state).toBe("waiting");
	});

	test("revoking the approver before the browser picked its approval up lets nothing in", () => {
		const t = setup();
		const me = t.approver();
		const asked = t.ask(1);
		t.approve(asked.id, asked.code, me);
		t.devices.revoke(me);
		expect(t.devices.takeApproved(asked.challenge, "192.168.1.1", "lan")).toBe(
			false,
		);
		expect(t.row(asked.id)?.state).toBe("expired");
	});

	test("revoking the approver afterwards keeps what it approved, and the list says who", () => {
		const t = setup();
		const me = t.approver();
		const asked = t.ask(1);
		t.approve(asked.id, asked.code, me);
		expect(t.devices.takeApproved(asked.challenge, "192.168.1.1", "lan")).toBe(
			true,
		);
		const made = t.devices.issue("Browser 1", "device", true, me).device;
		t.devices.revoke(me);
		const listed = t.devices.list().find((d) => d.id === made.id);
		expect(listed).toMatchObject({
			approvedVia: "device",
			approvedBy: "Safari on iOS",
			revokedAt: null,
		});
		expect(t.devices.history()[0]).toMatchObject({
			outcome: "approved",
			answeredBy: { via: "device", device: "Safari on iOS" },
		});
	});
});

describe("one answer only", () => {
	const answers = ["approved", "refused", "too-many", "expired"] as const;
	/** Brings the request to `first`, then tries every other answer on it. */
	test.each(answers)("once %s, nothing else takes it", (first) => {
		const t = setup();
		const me = t.approver();
		const asked = t.ask(1);
		if (first === "approved") t.approve(asked.id, asked.code, me);
		if (first === "refused") t.refuse(asked.id, me);
		if (first === "too-many")
			for (let i = 0; i < 3; i += 1)
				t.approve(asked.id, wrongFor(asked.code), me);
		if (first === "expired") clock.now = T0 + 5 * MINUTE;

		expect(t.approve(asked.id, asked.code, me)).toMatchObject({
			outcome: "closed",
			state: first,
		});
		expect(t.refuse(asked.id, me)).toMatchObject({
			outcome: "closed",
			state: first,
		});
		expect(t.devices.approve("cli", asked.code)).toBeNull();
		expect(t.devices.approve("button")).toBeNull();
		t.devices.withdraw(asked.challenge, "192.168.1.1", "lan");
		expect(t.row(asked.id)?.state).toBe(first);
	});

	test("the command and the button close it for a device too", () => {
		for (const by of ["cli", "button"] as const) {
			const t = setup();
			const me = t.approver();
			const asked = t.ask(1);
			t.devices.approve(by, asked.code);
			expect(t.refuse(asked.id, me)).toMatchObject({
				outcome: "closed",
				state: "approved",
				answeredBy: { via: by, device: null },
			});
		}
	});

	test("two processes at the same moment: the second finds it answered", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-requests-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const server = setup(join(dir, "neo.db"));
		const cli = setup(join(dir, "neo.db"));
		const me = server.approver();
		const asked = server.ask(1);
		// the other process holds the write lock and has not committed yet: the server may not answer on what it read before
		cli.db.$client.exec("begin immediate");
		cli.db.$client
			.prepare("update login_request set state = 'refused' where id = ?")
			.run(asked.id);
		server.db.$client.pragma("busy_timeout = 0");
		expect(() => server.approve(asked.id, asked.code, me)).toThrow();
		cli.db.$client.exec("commit");
		expect(server.approve(asked.id, asked.code, me)).toMatchObject({
			outcome: "closed",
			state: "refused",
		});
	});

	test("while a device's approval is being decided, no other process can answer", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-requests-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const server = setup(join(dir, "neo.db"));
		const other = setup(join(dir, "neo.db"));
		other.db.$client.pragma("busy_timeout = 0");
		const me = server.approver();
		const asked = server.ask(1);
		let tried = false;
		// the confirmation is looked at after the request was read and before it is answered
		const given = server.confirmation();
		given.held = () => {
			tried = true;
			expect(() =>
				other.db.$client
					.prepare("update login_request set state = 'refused' where id = ?")
					.run(asked.id),
			).toThrow(/locked/);
			return true;
		};
		expect(server.approve(asked.id, asked.code, me, given)).toEqual({
			outcome: "approved",
		});
		expect(tried).toBe(true);
	});

	test("a new password ends what waits and what was approved but not picked up", () => {
		const t = setup();
		const me = t.approver();
		const first = t.ask(1);
		const second = t.ask(2);
		t.approve(second.id, second.code, me);
		expect(t.devices.endOpen()).toBe(2);
		expect(t.devices.approve("cli", first.code)).toBeNull();
		expect(t.devices.takeApproved(second.challenge, "192.168.1.2", "lan")).toBe(
			false,
		);
		expect(t.row(second.id)?.state).toBe("expired");
	});
});

describe("what a device is shown", () => {
	test("who waits, without a code or a hash", () => {
		const t = setup();
		const asked = t.ask(1);
		t.ask(2, { devices: false });
		const [only, ...rest] = t.devices.waiting();
		expect(rest).toEqual([]);
		expect(only).toEqual({
			id: asked.id,
			browser: "Browser 1",
			network: "lan",
			address: "192.168.1.1",
			method: "password",
			createdAt: T0,
			expiresAt: T0 + 5 * MINUTE,
			triesLeft: 3,
		});
		for (const shown of [t.devices.waiting(), t.devices.history()])
			expect(JSON.stringify(shown)).not.toContain(asked.code);
	});

	test("what was answered a moment ago, and by whom", () => {
		const t = setup();
		const me = t.approver("Safari on macOS");
		const asked = t.ask(1);
		t.refuse(asked.id, me);
		expect(t.devices.answered()).toEqual([
			{
				id: asked.id,
				browser: "Browser 1",
				network: "lan",
				outcome: "refused",
				answeredBy: { via: "device", device: "Safari on macOS" },
				at: T0,
			},
		]);
		clock.now = T0 + 6 * MINUTE;
		expect(t.devices.answered()).toEqual([]);
		expect(t.devices.history()).toHaveLength(1);
	});

	test("a push message slot is given once per request and five times an hour", () => {
		const t = setup();
		const me = t.approver();
		const got: boolean[] = [];
		for (let n = 1; n <= 7; n += 1) {
			const asked = t.ask(n);
			got.push(t.devices.claimPush(asked.id));
			expect(t.devices.claimPush(asked.id)).toBe(false);
			t.refuse(asked.id, me);
		}
		expect(got).toEqual([true, true, true, true, true, false, false]);
		clock.now = T0 + 61 * MINUTE;
		expect(t.devices.claimPush(t.ask(8).id)).toBe(true);
	});

	test("an approval no browser picked up is listed as not used", () => {
		const t = setup();
		const me = t.approver();
		const taken = t.ask(1);
		t.approve(taken.id, taken.code, me);
		t.devices.takeApproved(taken.challenge, "192.168.1.1", "lan");
		const left = t.ask(2);
		t.approve(left.id, left.code, me);
		const outcomes = () =>
			Object.fromEntries(t.devices.history().map((l) => [l.id, l.outcome]));
		// a moment to pick it up
		expect(outcomes()).toEqual({
			[taken.id]: "approved",
			[left.id]: "approved",
		});
		clock.now = T0 + MINUTE;
		expect(outcomes()).toEqual({
			[taken.id]: "approved",
			[left.id]: "unused",
		});
	});

	test("an approval dropped before the pick up is listed as not used too", () => {
		const t = setup();
		const me = t.approver();
		const asked = t.ask(1);
		t.approve(asked.id, asked.code, me);
		t.devices.endOpen();
		expect(t.devices.history()[0]?.outcome).toBe("unused");
	});

	test("browsers that ask and leave again do not push an answer of the owner off the list", () => {
		const t = setup();
		const me = t.approver();
		const asked = t.ask(1);
		t.refuse(asked.id, me);
		for (let n = 0; n < 260; n += 1) {
			clock.now += 1;
			const from = 2 + (n % 100);
			const other = t.ask(from);
			t.devices.withdraw(other.challenge, `192.168.1.${from}`, "lan");
		}
		const shown = t.devices.history();
		expect(shown.map((l) => l.id)).toContain(asked.id);
		expect(
			shown.filter((l) => l.answeredBy === null).length,
		).toBeLessThanOrEqual(20);
		expect(t.row(asked.id)).toBeDefined();
	});

	test("the list stays short, and keeps what the limits count", () => {
		const t = setup();
		const me = t.approver();
		const first = t.ask(1);
		t.devices.claimPush(first.id);
		t.approve(first.id, wrongFor(first.code), me);
		t.devices.withdraw(first.challenge, "192.168.1.1", "lan");
		// many addresses: one alone may start only a few a minute
		for (let n = 0; n < 260; n += 1) {
			clock.now += 1;
			const from = 2 + (n % 100);
			const asked = t.ask(from);
			t.devices.withdraw(asked.challenge, `192.168.1.${from}`, "lan");
		}
		const rows = t.db.select().from(loginRequest).all();
		expect(rows.length).toBeLessThanOrEqual(202);
		expect(rows.map((r) => r.id)).toContain(first.id);
		expect(t.devices.history().length).toBeLessThanOrEqual(50);
	});
});
