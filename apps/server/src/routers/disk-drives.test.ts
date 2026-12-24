import { createMockHelper } from "@neo/host";
import { ListedDriveList, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { listDrives } from "../disk/drives.js";
import { driveKey } from "../diskuse/contract.js";
import { eligibility, NO_FACTS } from "../helper/drive-eligibility.js";
import { appRouter } from "./index.js";

// disk.drives: the router passes the helper's list through after checking it again; only a signed-in owner may ask.

type Helper = Parameters<typeof listDrives>[0];

let db: Db;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
});
afterEach(() => db.$client.close());

const ctx = (helper: Helper, over: Partial<Context> = {}): Context =>
	({
		session: { id: "s1", ownerId: "owner-1" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: {},
		deps: {
			db,
			host: { helper },
			clock: () => 1,
			auth: { isActive: () => true },
			config: { features: [] },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
		...over,
	}) as unknown as Context;

const caller = (helper: Helper, over: Partial<Context> = {}) =>
	appRouter.createCaller(ctx(helper, over));

describe("disk.drives", () => {
	test("needs a session", async () => {
		await expect(
			caller(createMockHelper({ usbStick: false }), {
				session: null,
			} as never).disk.drives(),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("lists the drives of the mock host; the USB stick is there only when it is plugged in", async () => {
		const without = await caller(
			createMockHelper({ usbStick: false }),
		).disk.drives();
		expect(without.drives.map((d) => d.path)).toEqual([
			"/dev/nvme0n1",
			"/dev/sda",
			"/dev/sdb",
		]);
		const withStick = await caller(
			createMockHelper({ usbStick: true }),
		).disk.drives();
		expect(withStick.drives.map((d) => [d.path, d.bus, d.removable])).toEqual([
			["/dev/nvme0n1", "nvme", false],
			["/dev/sda", "sata", false],
			["/dev/sdb", "sata", false],
			["/dev/sdc", "usb", true],
		]);
		expect(ListedDriveList.safeParse(withStick).success).toBe(true);
	});

	// the page joins a drive to its health by this, never by its device name: two drives may swap names
	test("each drive carries the key its health is kept under", async () => {
		const { drives } = await caller(
			createMockHelper({ usbStick: false }),
		).disk.drives();
		expect(drives.map((d) => d.key)).toEqual(
			drives.map((d) => driveKey("local", d.id)),
		);
	});

	test("the mock drives carry what the rule of eligibility gives for them", async () => {
		const { drives } = await caller(
			createMockHelper({ usbStick: true }),
		).disk.drives();
		for (const drive of drives)
			expect(
				{ changeable: drive.changeable, lockedReason: drive.lockedReason },
				drive.path,
			).toEqual(eligibility(drive, NO_FACTS));
		expect(drives.find((d) => d.path === "/dev/nvme0n1")).toMatchObject({
			changeable: false,
			lockedReason: "Holds the system",
		});
		expect(drives.find((d) => d.path === "/dev/sdb")?.changeable).toBe(true);
	});

	test("an answer that is not a list of drives is refused", async () => {
		const helper = {
			available: async () => true,
			call: async () => ({ drives: [{ path: "/dev/sda" }], at: 1 }),
		} as unknown as Helper;
		await expect(caller(helper).disk.drives()).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});

	test("a helper that is not running says so", async () => {
		await expect(
			caller(createMockHelper({ running: false })).disk.drives(),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	});

	test("reads that arrive together share one call of the helper", async () => {
		let calls = 0;
		const real = createMockHelper({ usbStick: false });
		const helper = {
			available: real.available,
			call: async (...args: Parameters<Helper["call"]>) => {
				calls += 1;
				await new Promise((r) => setTimeout(r, 10));
				return real.call(...args);
			},
		} as unknown as Helper;
		await Promise.all([
			listDrives(helper),
			listDrives(helper),
			listDrives(helper),
		]);
		expect(calls).toBe(1);
		await listDrives(helper);
		expect(calls).toBe(2);
	});

	test("a failed read does not stay: the next one asks again", async () => {
		let fail = true;
		const real = createMockHelper();
		const helper = {
			available: real.available,
			call: async (...args: Parameters<Helper["call"]>) => {
				if (fail)
					throw new NeoError("UNAVAILABLE", "lsblk could not list the drives");
				return real.call(...args);
			},
		} as unknown as Helper;
		await expect(listDrives(helper)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		fail = false;
		await expect(listDrives(helper)).resolves.toMatchObject({
			drives: expect.any(Array),
		});
	});
});
