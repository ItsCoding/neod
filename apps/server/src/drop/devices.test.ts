import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { deviceNameFromUserAgent } from "./devices.js";
import { type DropHarness, makeDrop } from "./test-support.js";

let h: DropHarness;
beforeEach(() => {
	h = makeDrop();
	h.liveSessions.add("s1").add("s2").add("s3");
});
afterEach(() => h.cleanup());

const IPHONE =
	"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";
const MAC =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15";
const WINDOWS =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130 Safari/537.36";
const ANDROID =
	"Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/130 Mobile Safari/537.36";

describe("default names", () => {
	test.each([
		[IPHONE, "iPhone"],
		[MAC, "Mac"],
		[WINDOWS, "Windows PC"],
		[ANDROID, "Android"],
		["Mozilla/5.0 (X11; Linux x86_64) Firefox/130", "Browser"],
		["", "Browser"],
	])("%s", (ua, name) => {
		expect(deviceNameFromUserAgent(ua)).toBe(name);
	});

	test("a second device of the same kind gets a number", () => {
		expect(h.devices.touch("s1", IPHONE).name).toBe("iPhone");
		expect(h.devices.touch("s2", IPHONE).name).toBe("iPhone 2");
		expect(h.devices.touch("s3", IPHONE).name).toBe("iPhone 3");
	});
});

describe("touch", () => {
	test("makes a device on first use and moves its last-seen time after that", () => {
		const first = h.devices.touch("s1", MAC);
		expect(first).toMatchObject({
			name: "Mac",
			createdAt: h.now.value,
			lastSeenAt: h.now.value,
		});
		h.now.value += 5000;
		const again = h.devices.touch("s1", WINDOWS);
		expect(again.id).toBe(first.id);
		expect(again.name).toBe("Mac");
		expect(again.lastSeenAt).toBe(h.now.value);
	});
});

describe("rename", () => {
	test("accepts 1 to 40 characters and refuses the rest", () => {
		const device = h.devices.touch("s1", MAC);
		expect(h.devices.rename(device.id, "  Desk  ").name).toBe("Desk");
		expect(h.devices.list()[0]?.name).toBe("Desk");
		expect(h.devices.rename(device.id, "x".repeat(40)).name).toHaveLength(40);
		for (const bad of ["", "   ", "x".repeat(41)]) {
			expect(() => h.devices.rename(device.id, bad)).toThrow(/1 to 40/);
		}
		expect(() => h.devices.rename("nope", "Name")).toThrow(/No such device/);
	});

	test("tells the others that the devices changed", () => {
		const device = h.devices.touch("s1", MAC);
		let changes = 0;
		h.events.on("devices", () => changes++);
		h.devices.rename(device.id, "Renamed");
		expect(changes).toBe(1);
	});
});

describe("list", () => {
	test("is newest first and leaves out devices whose session is gone", () => {
		h.devices.touch("s1", MAC);
		h.now.value += 1000;
		h.devices.touch("s2", IPHONE);
		expect(h.devices.list().map((d) => d.name)).toEqual(["iPhone", "Mac"]);
		h.liveSessions.delete("s2");
		expect(h.devices.list().map((d) => d.name)).toEqual(["Mac"]);
	});
});

describe("sendTo", () => {
	test("emits for the target device only, naming the sender", () => {
		const from = h.devices.touch("s1", MAC);
		const to = h.devices.touch("s2", IPHONE);
		h.devices.touch("s3", WINDOWS);
		const events: unknown[] = [];
		h.events.on("device.sendTo", (e) => events.push(e));
		const view = h.db.$client; // the item must exist
		void view;
		h.db.$client
			.prepare(
				"insert into drop_item (id, kind, name, size, origin_by, created_at, kept) values ('i1', 'text', 't', 1, 'owner', 1, 1)",
			)
			.run();
		h.devices.sendTo("s1", to.id, "i1");
		expect(events).toEqual([
			{
				deviceId: to.id,
				itemId: "i1",
				from: { deviceId: from.id, name: "Mac" },
			},
		]);
	});

	test("refuses this device, an unknown or revoked device and an unknown item", () => {
		const from = h.devices.touch("s1", MAC);
		const to = h.devices.touch("s2", IPHONE);
		h.db.$client
			.prepare(
				"insert into drop_item (id, kind, name, size, origin_by, created_at, kept) values ('i1', 'text', 't', 1, 'owner', 1, 1)",
			)
			.run();
		expect(() => h.devices.sendTo("s1", from.id, "i1")).toThrow(/this device/);
		expect(() => h.devices.sendTo("s1", "nope", "i1")).toThrow(
			/No such device/,
		);
		expect(() => h.devices.sendTo("s1", to.id, "nope")).toThrow(/No such item/);
		expect(() => h.devices.sendTo("unknown-session", to.id, "i1")).toThrow(
			/not known/,
		);
		h.liveSessions.delete("s2");
		expect(() => h.devices.sendTo("s1", to.id, "i1")).toThrow(/No such device/);
	});
});
