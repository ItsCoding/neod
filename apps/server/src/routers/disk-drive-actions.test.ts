import { createMockHelper } from "@neo/host";
import {
	CONFIRM_MESSAGE,
	DRIVE_CHANGED_MESSAGE,
	driveLayoutDigest,
	NeoError,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { listDrives } from "../disk/drives.js";
import { appRouter } from "./index.js";

// disk.drive.*: mount, unmount and eject need a session; format and partition need the sign-in confirmation (one per call) and the
// device name typed by hand; every call is audited; the helper's refusals reach the caller as they are. Every call carries the layout
// digest of the drive the page showed (`expect`); a drive that is another medium now is refused.

type Helper = Parameters<typeof listDrives>[0];

let db: Db;
let confirmations = 0;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	confirmations = 0;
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
			auth: {
				isActive: () => true,
				consumeCritical: () => {
					if (confirmations <= 0)
						throw new NeoError("FORBIDDEN", CONFIRM_MESSAGE);
					confirmations -= 1;
				},
			},
			config: { features: [] },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
		...over,
	}) as unknown as Context;

const caller = (helper: Helper, over: Partial<Context> = {}) =>
	appRouter.createCaller(ctx(helper, over));

const STICK = "SanDisk_Ultra_Fit-4C530001231221108292-31914983424";
const SPARE = "ST4000VN006-3CW104-ZW60A1B2-4000787030016";
const SYSTEM = "wwn-eui.0025385b21412345";
const mock = () => createMockHelper({ usbStick: true });

/** What the page would send as `expect`: the digest of the drive as the helper lists it now. */
const seen = async (helper: Helper, id: string): Promise<string> => {
	const drive = (await listDrives(helper)).drives.find((d) => d.id === id);
	return drive ? driveLayoutDigest(drive) : "0".repeat(32);
};
const NONE = "0".repeat(32);

const audits = () =>
	db.select().from(audit).all() as {
		action: string;
		target: string | null;
		detail: unknown;
	}[];

describe("mount, unmount and eject", () => {
	test("need a session", async () => {
		await expect(
			caller(mock(), { session: null } as never).disk.drive.eject({
				driveId: STICK,
				expect: NONE,
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("mount a partition, see the drive locked, unmount it, eject it; every step audited", async () => {
		const helper = mock();
		const c = caller(helper);
		const one = (partition: string) => async () => ({
			partition,
			driveId: STICK,
			expect: await seen(helper, STICK),
		});
		const sdc1 = one("/dev/sdc1");
		const mounted = await c.disk.drive.mount(await sdc1());
		expect(mounted.mountPoint).toBe("/media/neo/TRAVEL");
		const during = (await c.disk.drives()).drives.find(
			(d) => d.path === "/dev/sdc",
		);
		expect(during?.partitions[0]?.mountpoints).toEqual(["/media/neo/TRAVEL"]);
		expect(during?.changeable).toBe(false);
		await expect(c.disk.drive.mount(await sdc1())).rejects.toMatchObject({
			message: expect.stringMatching(/already mounted/),
		});
		await c.disk.drive.unmount(await sdc1());
		await c.disk.drive.mount(await sdc1());
		expect(
			await c.disk.drive.eject({
				driveId: STICK,
				expect: await seen(helper, STICK),
			}),
		).toEqual({
			poweredOff: true,
		});
		expect(
			(await c.disk.drives()).drives.some((d) => d.path === "/dev/sdc"),
		).toBe(false);
		expect(audits().map((a) => a.action)).toEqual([
			"disk.drive.mount",
			"disk.drive.mount.refused",
			"disk.drive.unmount",
			"disk.drive.mount",
			"disk.drive.eject",
		]);
	});

	test("the helper refuses an internal drive and the refusal is audited with its reason", async () => {
		const helper = mock();
		const c = caller(helper);
		await expect(
			c.disk.drive.mount({
				partition: "/dev/sdb1",
				driveId: SPARE,
				expect: await seen(helper, SPARE),
			}),
		).rejects.toMatchObject({ message: expect.stringMatching(/removable/) });
		await expect(
			c.disk.drive.eject({
				driveId: SYSTEM,
				expect: await seen(helper, SYSTEM),
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
		});
		const [first] = audits();
		expect(first).toMatchObject({
			action: "disk.drive.mount.refused",
			target: "/dev/sdb1",
		});
	});

	test("a drive that is another medium than the page showed is refused, with a clear message, and audited", async () => {
		const helper = mock();
		const c = caller(helper);
		const wrong = "1".repeat(32);
		await expect(
			c.disk.drive.mount({
				partition: "/dev/sdc1",
				driveId: STICK,
				expect: wrong,
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: DRIVE_CHANGED_MESSAGE,
		});
		await expect(
			c.disk.drive.eject({ driveId: STICK, expect: wrong }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: DRIVE_CHANGED_MESSAGE,
		});
		expect(
			(await c.disk.drives()).drives.some((d) => d.path === "/dev/sdc"),
		).toBe(true);
		expect(audits().map((a) => a.action)).toEqual([
			"disk.drive.mount.refused",
			"disk.drive.eject.refused",
		]);
	});

	test("a page from before the update sends no digest: it is told to reload the page, not 'Invalid input', and no confirmation is spent", async () => {
		const helper = mock();
		const c = caller(helper);
		confirmations = 2;
		const calls: [string, () => Promise<unknown>][] = [
			[
				"mount",
				() =>
					c.disk.drive.mount({
						partition: "/dev/sdc1",
						driveId: STICK,
					} as never),
			],
			[
				"unmount",
				() =>
					c.disk.drive.unmount({
						partition: "/dev/sdc1",
						driveId: STICK,
					} as never),
			],
			["eject", () => c.disk.drive.eject({ driveId: STICK } as never)],
			[
				"format",
				() =>
					c.disk.drive.format({
						target: "/dev/sdc1",
						driveId: STICK,
						fs: "ext4",
						label: "",
						confirm: "erase sdc",
					} as never),
			],
			[
				"partition",
				() =>
					c.disk.drive.partition({
						driveId: STICK,
						table: "gpt",
						parts: [{ sizeBytes: "rest", fs: "ext4", label: "" }],
						confirm: "erase sdc",
					} as never),
			],
		];
		for (const [name, call] of calls)
			await expect(call(), name).rejects.toMatchObject({
				message: expect.stringMatching(/Reload the page/),
			});
		expect(confirmations).toBe(2);
		// a malformed digest or another bad value is still an ordinary input error
		await expect(
			c.disk.drive.eject({ driveId: STICK, expect: "nope" } as never),
		).rejects.toMatchObject({ message: expect.not.stringMatching(/Reload/) });
		expect(
			(await c.disk.drives()).drives.some((d) => d.path === "/dev/sdc"),
		).toBe(true);
	});

	test("a path that is not a device and a drive id that is not one are refused before the helper", async () => {
		let calls = 0;
		const real = mock();
		const helper = {
			available: real.available,
			call: async (...a: Parameters<Helper["call"]>) => {
				calls += 1;
				return real.call(...a);
			},
		} as unknown as Helper;
		const c = caller(helper);
		await expect(
			c.disk.drive.mount({
				partition: "/etc/passwd",
				driveId: STICK,
				expect: NONE,
			}),
		).rejects.toBeTruthy();
		await expect(
			c.disk.drive.eject({ driveId: "../x", expect: NONE }),
		).rejects.toBeTruthy();
		expect(calls).toBe(0);
	});
});

describe("format and partition", () => {
	/** The arguments of a format of the stick as the page sends them: with the digest of the stick as it is now. */
	const format = async (helper: Helper) => ({
		target: "/dev/sdc",
		driveId: STICK,
		expect: await seen(helper, STICK),
		fs: "ext4" as const,
		label: "backup",
		confirm: "erase sdc",
	});
	const partition = async (helper: Helper) => ({
		driveId: STICK,
		expect: await seen(helper, STICK),
		table: "gpt" as const,
		parts: [
			{ sizeBytes: 10 * 2 ** 30, fs: "ext4" as const, label: "files" },
			{ sizeBytes: "rest" as const, fs: "exfat" as const, label: "SHARE" },
		],
		confirm: "erase sdc",
	});

	test("need the sign-in confirmation, one for each call", async () => {
		const helper = mock();
		const c = caller(helper);
		await expect(
			c.disk.drive.format(await format(helper)),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: CONFIRM_MESSAGE,
		});
		await expect(
			c.disk.drive.partition(await partition(helper)),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: CONFIRM_MESSAGE,
		});
		confirmations = 1;
		await expect(c.disk.drive.format(await format(helper))).resolves.toEqual({
			ok: true,
		});
		await expect(
			c.disk.drive.format(await format(helper)),
		).rejects.toMatchObject({
			message: CONFIRM_MESSAGE,
		});
		confirmations = 1;
		const made = await c.disk.drive.partition(await partition(helper));
		expect(made.partitions.map((p) => [p.path, p.fs, p.label])).toEqual([
			["/dev/sdc1", "ext4", "files"],
			["/dev/sdc2", "exfat", "SHARE"],
		]);
		const stick = (await c.disk.drives()).drives.find(
			(d) => d.path === "/dev/sdc",
		);
		expect(stick?.partitions.map((p) => p.fsType)).toEqual(["ext4", "exfat"]);
		expect(stick?.table).toBe("gpt");
	});

	test("an API token session and an Assistant run never pass", async () => {
		confirmations = 5;
		const helper = mock();
		const token = caller(helper, { apiToken: { id: "t", name: "x" } } as never);
		await expect(
			token.disk.drive.format(await format(helper)),
		).rejects.toMatchObject({
			message: CONFIRM_MESSAGE,
		});
		const run = caller(helper, { assistant: { chatId: "c" } } as never);
		await expect(
			run.disk.drive.format(await format(helper)),
		).rejects.toMatchObject({
			message: CONFIRM_MESSAGE,
		});
	});

	test("the typed phrase must be the drive's, and a typo does not spend the confirmation", async () => {
		const helper = mock();
		const c = caller(helper);
		const args = await format(helper);
		confirmations = 1;
		for (const confirm of ["sdb", "SDC", "/dev/sdc1", "", "sdc "]) {
			await expect(
				c.disk.drive.format({ ...args, confirm }),
			).rejects.toBeTruthy();
		}
		expect(confirmations).toBe(1);
		await expect(
			c.disk.drive.format({ ...args, confirm: "erase sdc" }),
		).resolves.toEqual({ ok: true });
	});

	test("a wrong phrase for a format or a partition is audited, without what was typed", async () => {
		const helper = mock();
		const c = caller(helper);
		confirmations = 1;
		const args = await format(helper);
		await expect(
			c.disk.drive.format({ ...args, confirm: "typed by hand" }),
		).rejects.toBeTruthy();
		const parts = await partition(helper);
		await expect(
			c.disk.drive.partition({ ...parts, confirm: "typed by hand" }),
		).rejects.toBeTruthy();
		expect(audits().map((a) => [a.action, a.target])).toEqual([
			["disk.drive.format.refused", args.target],
			["disk.drive.partition.refused", parts.driveId],
		]);
		expect(JSON.stringify(audits())).not.toContain("typed by hand");
		expect(confirmations).toBe(1);
	});

	test("a drive that is gone is not found, before the confirmation is spent", async () => {
		const helper = mock();
		const c = caller(helper);
		confirmations = 1;
		await expect(
			c.disk.drive.format({ ...(await format(helper)), driveId: "nothing-1" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(confirmations).toBe(1);
	});

	test("a medium that is not the one the page showed is refused before the confirmation is spent (a swapped card of the same size)", async () => {
		const helper = mock();
		const c = caller(helper);
		const args = await format(helper);
		confirmations = 2;
		await expect(
			c.disk.drive.format({ ...args, expect: "f".repeat(32) }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: DRIVE_CHANGED_MESSAGE,
		});
		await expect(
			c.disk.drive.partition({
				...(await partition(helper)),
				expect: "f".repeat(32),
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: DRIVE_CHANGED_MESSAGE,
		});
		expect(confirmations).toBe(2);
		// the stick was not touched: it still has its exFAT partition
		const stick = (await c.disk.drives()).drives.find(
			(d) => d.path === "/dev/sdc",
		);
		expect(stick?.partitions.map((p) => p.fsType)).toEqual(["exfat"]);
		// the digest of what it is now goes through (to the confirmation, which is not there)
		confirmations = 0;
		await expect(c.disk.drive.format(args)).rejects.toMatchObject({
			message: CONFIRM_MESSAGE,
		});
	});

	test("the helper refuses the system disk and a mounted drive, and the refusal is audited", async () => {
		const helper = mock();
		const c = caller(helper);
		confirmations = 2;
		await expect(
			c.disk.drive.format({
				target: "/dev/nvme0n1",
				driveId: SYSTEM,
				expect: await seen(helper, SYSTEM),
				fs: "ext4",
				label: "",
				confirm: "erase nvme0n1",
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/Holds the system/),
		});
		await c.disk.drive.mount({
			partition: "/dev/sdc1",
			driveId: STICK,
			expect: await seen(helper, STICK),
		});
		await expect(
			c.disk.drive.format(await format(helper)),
		).rejects.toMatchObject({
			message: expect.stringMatching(/mounted/),
		});
		expect(audits().map((a) => a.action)).toEqual([
			"disk.drive.format.refused",
			"disk.drive.mount",
			"disk.drive.format.refused",
		]);
	});

	test("the label must fit its file system (and have no dot on FAT32), and only ext4, exFAT and FAT32 exist", async () => {
		const helper = mock();
		const c = caller(helper);
		const args = await format(helper);
		confirmations = 4;
		await expect(
			c.disk.drive.format({ ...args, fs: "vfat", label: "x".repeat(12) }),
		).rejects.toBeTruthy();
		await expect(
			c.disk.drive.format({ ...args, fs: "vfat", label: "MY.DISK" }),
		).rejects.toBeTruthy();
		await expect(
			c.disk.drive.format({ ...args, fs: "ntfs" as never }),
		).rejects.toBeTruthy();
		await expect(
			c.disk.drive.format({ ...args, label: "a\nb" }),
		).rejects.toBeTruthy();
		expect(confirmations).toBe(4);
	});

	test("a file system whose tool is missing is refused with the package to install", async () => {
		const helper = createMockHelper({ usbStick: true, driveFormats: ["ext4"] });
		const c = caller(helper);
		confirmations = 1;
		await expect(
			c.disk.drive.format({ ...(await format(helper)), fs: "exfat" }),
		).rejects.toMatchObject({ message: expect.stringMatching(/exfatprogs/) });
		const list = await c.disk.drives();
		expect(list.formats).toEqual(["ext4"]);
	});
});
