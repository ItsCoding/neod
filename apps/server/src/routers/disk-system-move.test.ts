import {
	CONFIRM_MESSAGE,
	DRIVE_CHANGED_MESSAGE,
	DRIVE_PAGE_OLD_MESSAGE,
	type Drive,
	type DriveList,
	driveLayoutDigest,
	NeoError,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { appRouter } from "./index.js";

// disk.systemMove.*: the plan is a read that needs a session; the erase of the old system disk needs the sign-in confirmation (one per
// call), the device name typed by hand and the layout digest of the drive the page showed; an API token or an Assistant run never passes;
// the helper's refusals reach the caller as they are and the call is audited, the refused ones too. It starts the job, one at a time.

const OLD: Drive = {
	id: "old-id",
	path: "/dev/sda",
	model: "Test SSD",
	vendor: null,
	serial: "NEOSSD000001",
	bus: "sata",
	sizeBytes: 512_110_190_592,
	removable: false,
	readOnly: false,
	table: "gpt",
	tableId: "aaaa-1",
	partitions: [],
	use: ["old-system"],
	changeable: false,
	lockedReason: "The old system disk: the way back until 2026-12-21",
};

const LIST: DriveList = { drives: [OLD], at: 1 };
const DIGEST = driveLayoutDigest(OLD);

interface Fake {
	calls: [string, unknown][];
	started: [string, unknown][];
	running: boolean;
	planError: Error | null;
}

let db: Db;
let confirmations = 0;
let fake: Fake;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	confirmations = 0;
	fake = { calls: [], started: [], running: false, planError: null };
});
afterEach(() => db.$client.close());

const helper = {
	call: async (op: string, args: unknown) => {
		fake.calls.push([op, args]);
		if (op === "disk.drives") return LIST;
		if (op === "system-move.erase-plan") {
			if (fake.planError) throw fake.planError;
			return {
				methods: [
					"ata-secure-erase-enhanced",
					"blkdiscard-secure",
					"zero-fill",
				],
				note: "",
			};
		}
		throw new Error(`unexpected ${op}`);
	},
};

const ctx = (over: Partial<Context> = {}): Context =>
	({
		session: { id: "s1", ownerId: "owner-1" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: {
			jobs: {
				list: () => (fake.running ? [{ id: "j0" }] : []),
				start: async (kind: string, params: unknown) => {
					fake.started.push([kind, params]);
					return { id: "abc123def456" };
				},
			},
		},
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

const caller = (over: Partial<Context> = {}) =>
	appRouter.createCaller(ctx(over));

const INPUT = {
	driveId: "old-id",
	serial: "NEOSSD000001",
	tableId: "aaaa-1",
	expect: DIGEST,
	confirm: "sda",
};

const audits = () =>
	db.select().from(audit).all() as {
		action: string;
		target: string | null;
		detail: unknown;
	}[];

describe("disk.systemMove.plan", () => {
	test("needs a session", async () => {
		await expect(
			caller({ session: null } as never).disk.systemMove.plan({
				driveId: "old-id",
				serial: "NEOSSD000001",
				tableId: "aaaa-1",
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("asks the helper with the three names and returns the methods in order", async () => {
		const plan = await caller().disk.systemMove.plan({
			driveId: "old-id",
			serial: "NEOSSD000001",
			tableId: "aaaa-1",
		});
		expect(plan.methods[0]).toBe("ata-secure-erase-enhanced");
		expect(fake.calls).toEqual([
			[
				"system-move.erase-plan",
				{ driveId: "old-id", serial: "NEOSSD000001", tableId: "aaaa-1" },
			],
		]);
	});

	test("takes no other key", async () => {
		await expect(
			caller().disk.systemMove.plan({
				driveId: "old-id",
				serial: "NEOSSD000001",
				tableId: "aaaa-1",
				path: "/dev/sda",
			} as never),
		).rejects.toBeTruthy();
	});

	test("a refusal of the helper is the answer", async () => {
		fake.planError = new NeoError(
			"CONFLICT",
			"The old system disk is the way back until 2026-12-28",
		);
		await expect(
			caller().disk.systemMove.plan({
				driveId: "old-id",
				serial: "NEOSSD000001",
				tableId: "aaaa-1",
			}),
		).rejects.toMatchObject({ code: "CONFLICT", message: /way back until/ });
	});
});

describe("disk.systemMove.erase", () => {
	test("needs a session", async () => {
		await expect(
			caller({ session: null } as never).disk.systemMove.erase(INPUT),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		expect(fake.started).toEqual([]);
	});

	test("needs the sign-in confirmation, one for each call, and starts nothing without it", async () => {
		const c = caller();
		await expect(c.disk.systemMove.erase(INPUT)).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: CONFIRM_MESSAGE,
		});
		expect(fake.started).toEqual([]);
		confirmations = 1;
		await expect(c.disk.systemMove.erase(INPUT)).resolves.toEqual({
			jobId: "abc123def456",
		});
		await expect(c.disk.systemMove.erase(INPUT)).rejects.toMatchObject({
			message: CONFIRM_MESSAGE,
		});
		expect(fake.started).toHaveLength(1);
	});

	test("an API token session and an Assistant run never pass", async () => {
		confirmations = 5;
		await expect(
			caller({
				apiToken: { id: "t", name: "x" },
			} as never).disk.systemMove.erase(INPUT),
		).rejects.toMatchObject({ message: CONFIRM_MESSAGE });
		await expect(
			caller({ assistant: { chatId: "c" } } as never).disk.systemMove.erase(
				INPUT,
			),
		).rejects.toMatchObject({ message: CONFIRM_MESSAGE });
		expect(fake.started).toEqual([]);
	});

	test("the typed device name must be the drive's, and a typo does not spend the confirmation", async () => {
		confirmations = 1;
		for (const confirm of ["sdb", "SDA", "/dev/sda", "", "sda "]) {
			await expect(
				caller().disk.systemMove.erase({ ...INPUT, confirm }),
			).rejects.toBeTruthy();
		}
		expect(confirmations).toBe(1);
		expect(fake.started).toEqual([]);
	});

	test("a page from before the update sends no digest and is told to reload; another medium is refused", async () => {
		confirmations = 1;
		const { expect: _gone, ...old } = INPUT;
		await expect(
			caller().disk.systemMove.erase(old as never),
		).rejects.toMatchObject({ message: DRIVE_PAGE_OLD_MESSAGE });
		await expect(
			caller().disk.systemMove.erase({ ...INPUT, expect: "1".repeat(32) }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: DRIVE_CHANGED_MESSAGE,
		});
		expect(confirmations).toBe(1);
	});

	test("a drive that is gone is not found, before the confirmation is spent", async () => {
		confirmations = 1;
		await expect(
			caller().disk.systemMove.erase({ ...INPUT, driveId: "nothing-1" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(confirmations).toBe(1);
	});

	test("starts the job with exactly the three names and audits it with the serial", async () => {
		confirmations = 1;
		await caller().disk.systemMove.erase(INPUT);
		expect(fake.started).toEqual([
			[
				"system-move.erase",
				{ driveId: "old-id", serial: "NEOSSD000001", tableId: "aaaa-1" },
			],
		]);
		expect(audits()).toMatchObject([
			{
				action: "disk.systemMove.erase",
				target: "old-id",
				detail: { serial: "NEOSSD000001" },
			},
		]);
	});

	test("a refusal of the helper (the way back has not ended) starts no job and is audited with its reason", async () => {
		confirmations = 1;
		fake.planError = new NeoError(
			"CONFLICT",
			"The old system disk is the way back until 2026-12-28",
		);
		await expect(caller().disk.systemMove.erase(INPUT)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(fake.started).toEqual([]);
		expect(audits()).toMatchObject([
			{
				action: "disk.systemMove.erase.refused",
				detail: { reason: expect.stringMatching(/way back until/) },
			},
		]);
	});

	test("an erase that runs already is refused", async () => {
		confirmations = 1;
		fake.running = true;
		await expect(caller().disk.systemMove.erase(INPUT)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/being erased already/),
		});
		expect(fake.started).toEqual([]);
	});
});
