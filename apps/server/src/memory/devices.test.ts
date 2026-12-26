import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTokenService } from "../api-tokens/service.js";
import { apiToken, memoryDevice, memoryInstallation } from "../db/schema.js";
import { CODE_MS, createDevices } from "./devices.js";
import { connectionsOf, installationHash } from "./installation.js";
import { makeStorage, type StorageHarness } from "./test-support.js";

let h: StorageHarness;
beforeEach(async () => {
	h = await makeStorage();
});
afterEach(async () => {
	await h.cleanup();
});

const make = () => {
	const tokens = createTokenService(h.db, h.clock);
	return {
		tokens,
		devices: createDevices({ db: h.db, tokens, clock: h.clock }),
	};
};

describe("the code of 'Add a computer'", () => {
	test("is good once, for ten minutes, however it is typed", () => {
		const { devices } = make();
		const invite = devices.invite();
		// 26 of 31 characters: more than 128 bits
		expect(invite.code).toMatch(/^[2-9A-HJ-NP-Z]{26}$/);
		expect(CODE_MS).toBe(600_000);
		expect(invite.expiresAt).toBe(h.now.value + CODE_MS);
		expect(devices.redeem("AAAA-AAAA")).toBe(false);
		// looking does not use it up
		expect(devices.open(invite.code)).toBe(true);
		expect(devices.open(invite.code)).toBe(true);
		expect(devices.open("AAAA-AAAA")).toBe(false);
		expect(devices.redeem(` ${invite.code.toLowerCase()} `)).toBe(true);
		expect(devices.open(invite.code)).toBe(false);
		expect(devices.redeem(invite.code)).toBe(false);
		const late = devices.invite();
		h.now.value += CODE_MS + 1;
		expect(devices.open(late.code)).toBe(false);
		expect(devices.redeem(late.code)).toBe(false);
	});

	test("only a few are open at once; the oldest goes", () => {
		const { devices } = make();
		const codes = Array.from({ length: 11 }, () => devices.invite().code);
		expect(devices.redeem(codes[0] as string)).toBe(false);
		expect(devices.redeem(codes[10] as string)).toBe(true);
	});
});

describe("computers", () => {
	test("each gets its own memory-device token, of which only the hash is kept", () => {
		const { devices, tokens } = make();
		const a = devices.connect({ name: "laptop", platform: "darwin" });
		const b = devices.connect({ name: "laptop", platform: "linux" });
		expect(a.token).not.toBe(b.token);
		const row = tokens.authenticate(a.token);
		expect(row).toMatchObject({
			kind: "memory-device",
			name: `memory:${a.device}`,
			ceiling: "read",
			allowShell: false,
			expiresAt: null,
		});
		expect(devices.of(row?.id ?? "")).toMatchObject({
			id: a.device,
			name: "laptop",
			platform: "darwin",
		});
		expect(JSON.stringify(h.db.select().from(apiToken).all())).not.toContain(
			a.token,
		);
		expect(h.db.$client.serialize().includes(a.token)).toBe(false);
	});

	test("removing access ends the token and keeps the row for its sessions", () => {
		const { devices, tokens } = make();
		const a = devices.connect({ name: "laptop", platform: "linux" });
		const id = tokens.authenticate(a.token)?.id ?? "";
		expect(devices.active(a.device)).toBe(true);
		expect(devices.remove(a.device)).toBe(true);
		expect(devices.remove(a.device)).toBe(false);
		expect(tokens.authenticate(a.token)).toBeNull();
		expect(devices.of(id)).toBeNull();
		expect(devices.active(a.device)).toBe(false);
		expect(
			h.db
				.select()
				.from(memoryDevice)
				.where(eq(memoryDevice.id, a.device))
				.get()?.revokedAt,
		).toBe(h.now.value);
	});

	test("remembers when it was seen and what it says still waits", () => {
		const { devices, tokens } = make();
		const a = devices.connect({ name: "laptop", platform: "linux" });
		const id = tokens.authenticate(a.token)?.id ?? "";
		devices.seen(a.device, 12);
		expect(devices.of(id)).toMatchObject({
			lastSeenAt: h.now.value,
			waiting: 12,
		});
		h.now.value += 1000;
		devices.seen(a.device);
		expect(devices.of(id)).toMatchObject({
			lastSeenAt: h.now.value,
			waiting: 12,
		});
		devices.seen(a.device, 0);
		expect(devices.of(id)?.waiting).toBe(0);
	});

	test("keeps of every installation id a connection said only the hash", () => {
		const { devices } = make();
		const id = "0123456789abcdef0123456789abcdef";
		const a = devices.connect({
			name: "laptop",
			platform: "linux",
			installation: id,
		});
		// connected before computers said it
		const b = devices.connect({ name: "laptop", platform: "linux" });
		const links = (device: string) => [...connectionsOf(h.db, device)].sort();
		expect(links(b.device)).toEqual([b.device]);
		devices.installed(b.device, id);
		// a second id, of the plugin's own store say, takes nothing away
		devices.installed(b.device, "f".repeat(32));
		expect(links(b.device)).toEqual([a.device, b.device].sort());
		const kept = h.db.select().from(memoryInstallation).all();
		expect(kept.map((row) => row.installation).sort()).toEqual(
			[
				installationHash(id),
				installationHash(id),
				installationHash("f".repeat(32)),
			].sort(),
		);
		expect(JSON.stringify(kept)).not.toContain(id);
	});

	test("are linked as one by the owner, who can take that back", () => {
		const { devices } = make();
		const a = devices.connect({ name: "laptop", platform: "linux" });
		const b = devices.connect({ name: "laptop", platform: "linux" });
		devices.remove(a.device);
		devices.same(b.device, a.device);
		expect(connectionsOf(h.db, a.device).size).toBe(2);
		// a removed access stays removed
		expect(devices.active(a.device)).toBe(false);
		// whichever way round it was said
		devices.notSame(a.device, b.device);
		expect(connectionsOf(h.db, a.device).size).toBe(1);
		expect(() => devices.same(b.device, b.device)).toThrow(
			"Choose another computer",
		);
		expect(() => devices.same(b.device, randomUUID())).toThrow(
			"No such computer",
		);
	});
});
