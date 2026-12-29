import type { DropItemView } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { dropSend } from "../db/schema.js";
import { roomItemOf } from "./rooms.js";
import { type DropHarness, makeDrop } from "./test-support.js";

// What Drop remembers of "send to one device": waiting until that device says it got the item, then arrived.

let h: DropHarness;
beforeEach(() => {
	h = makeDrop();
	h.liveSessions.add("mac").add("phone");
});
afterEach(() => h.cleanup());

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)";

async function setUp() {
	const mac = h.devices.touch("mac", MAC);
	const phone = h.devices.touch("phone", IPHONE);
	const item = await h.items.addText("for the phone", {
		by: "owner",
		deviceId: mac.id,
	});
	return { mac, phone, item };
}

const sendsOf = (id: string) => h.items.get(id)?.sends;
const listed = (id: string) =>
	h.items.list({ limit: 10 }).items.find((i) => i.id === id);

describe("a send", () => {
	test("is waiting, and the item says for which device", async () => {
		const { phone, item } = await setUp();
		h.devices.sendTo("mac", phone.id, item.id);
		const waiting = [
			{
				deviceId: phone.id,
				deviceName: "iPhone",
				sentAt: h.now.value,
				arrivedAt: null,
			},
		];
		expect(sendsOf(item.id)).toEqual(waiting);
		expect(listed(item.id)?.sends).toEqual(waiting);
	});

	test("an item nobody sent says nothing", async () => {
		const { item } = await setUp();
		expect(sendsOf(item.id)).toBeUndefined();
		expect(listed(item.id)).not.toHaveProperty("sends");
	});

	test("has arrived when the target device says so, once", async () => {
		const { phone, item } = await setUp();
		h.devices.sendTo("mac", phone.id, item.id);
		h.now.value += 5000;
		expect(h.devices.arrived("phone", item.id)).toBe(true);
		const at = h.now.value;
		h.now.value += 5000;
		expect(h.devices.arrived("phone", item.id)).toBe(false);
		expect(sendsOf(item.id)?.[0]?.arrivedAt).toBe(at);
	});

	test("no other session can say it arrived", async () => {
		const { phone, item } = await setUp();
		h.devices.sendTo("mac", phone.id, item.id);
		expect(h.devices.arrived("mac", item.id)).toBe(false);
		expect(h.devices.arrived("unknown", item.id)).toBe(false);
		expect(sendsOf(item.id)?.[0]?.arrivedAt).toBeNull();
	});

	test("sent again, it is waiting again", async () => {
		const { phone, item } = await setUp();
		h.devices.sendTo("mac", phone.id, item.id);
		h.devices.arrived("phone", item.id);
		h.now.value += 5000;
		h.devices.sendTo("mac", phone.id, item.id);
		expect(sendsOf(item.id)).toEqual([
			{
				deviceId: phone.id,
				deviceName: "iPhone",
				sentAt: h.now.value,
				arrivedAt: null,
			},
		]);
	});

	test("carries the name the device has now", async () => {
		const { phone, item } = await setUp();
		h.devices.sendTo("mac", phone.id, item.id);
		h.devices.rename(phone.id, "Pocket");
		expect(sendsOf(item.id)?.[0]?.deviceName).toBe("Pocket");
	});

	test("that can no longer arrive is left out; one that arrived stays", async () => {
		const { phone, item } = await setUp();
		h.devices.sendTo("mac", phone.id, item.id);
		h.liveSessions.delete("phone");
		expect(sendsOf(item.id)).toBeUndefined();
		h.liveSessions.add("phone");
		h.devices.arrived("phone", item.id);
		h.liveSessions.delete("phone");
		expect(sendsOf(item.id)?.[0]).toMatchObject({ deviceName: "iPhone" });
	});

	test("goes with its item", async () => {
		const { phone, item } = await setUp();
		h.devices.sendTo("mac", phone.id, item.id);
		await h.items.remove(item.id);
		expect(h.db.select().from(dropSend).all()).toEqual([]);
	});

	test("is not part of what a room shows", async () => {
		const { phone, item } = await setUp();
		h.devices.sendTo("mac", phone.id, item.id);
		expect(roomItemOf(h.items.get(item.id) as DropItemView)).not.toHaveProperty(
			"sends",
		);
	});
});

describe("telling the panel", () => {
	test("that a room's item was sent or arrived says nothing to the room", async () => {
		const { mac } = await setUp();
		const item = await h.items.addText("in the room", {
			by: "owner",
			deviceId: mac.id,
			roomId: "r1",
		});
		const room: unknown[] = [];
		const panel: string[] = [];
		h.events.on("room.item", (...args) => room.push(args));
		h.events.on("item.panel", (view) => panel.push(view.id));
		h.items.announce(item.id);
		expect(panel).toEqual([item.id]);
		expect(room).toEqual([]);
	});
});

describe("what is waiting for a device", () => {
	test("is every send it has not said it got, oldest first, with who sent it", async () => {
		const { mac, phone, item } = await setUp();
		const second = await h.items.addText("second", {
			by: "owner",
			deviceId: mac.id,
		});
		h.devices.sendTo("mac", phone.id, item.id);
		h.now.value += 1000;
		h.devices.sendTo("mac", phone.id, second.id);
		const from = { deviceId: mac.id, name: "Mac" };
		expect(h.devices.pendingFor("phone")).toEqual([
			{ itemId: item.id, from },
			{ itemId: second.id, from },
		]);
		h.devices.arrived("phone", item.id);
		expect(h.devices.pendingFor("phone")).toEqual([
			{ itemId: second.id, from },
		]);
		expect(h.devices.pendingFor("mac")).toEqual([]);
		expect(h.devices.pendingFor("unknown")).toEqual([]);
	});
});

describe("open", () => {
	const open = () =>
		Object.fromEntries(h.devices.list().map((d) => [d.name, d.open]));

	test("says which devices have neod open, until the last of their pages is gone", async () => {
		await setUp();
		let announced = 0;
		h.events.on("devices", () => announced++);
		expect(open()).toEqual({ Mac: false, iPhone: false });
		const first = h.devices.attach("phone");
		const second = h.devices.attach("phone");
		expect(open()).toEqual({ Mac: false, iPhone: true });
		expect(announced).toBe(1);
		first();
		first();
		expect(open()).toEqual({ Mac: false, iPhone: true });
		second();
		expect(open()).toEqual({ Mac: false, iPhone: false });
		expect(announced).toBe(2);
	});
});
