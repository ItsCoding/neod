import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	SYSTEM_MOVE_RECORD_MAX_BYTES,
	type SystemMoveRecord,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	interruptedDrive,
	matchesIdentity,
	moveDate,
	moveFacts,
	readMoveRecord,
} from "./system-move.js";

const T0 = Date.UTC(2026, 11, 21, 12);
const DAY = 24 * 60 * 60 * 1000;

const ident = (
	path: string,
	serial: string,
	tableId: string,
	over: Partial<SystemMoveRecord["source"]> = {},
): SystemMoveRecord["source"] => ({
	path,
	serial,
	model: "Test SSD",
	tableId,
	sizeBytes: 512_110_190_592,
	partUuids: ["11111111-1111-4111-8111-111111111111"],
	...over,
});

const record = (over: Partial<SystemMoveRecord> = {}): SystemMoveRecord => ({
	version: 1,
	role: "source",
	state: "preparing",
	mode: "encrypted",
	startedAt: T0 - 10 * DAY,
	cutoverAt: null,
	finishedAt: null,
	keepUntil: null,
	source: ident("/dev/sda", "NEOSSD000001", "aaaa-1"),
	target: ident("/dev/nvme0n1", "NEOMOVE000002", "bbbb-2"),
	...over,
});

const drives = (swap = false) => [
	{
		id: "old-id",
		path: swap ? "/dev/sdb" : "/dev/sda",
		serial: "NEOSSD000001",
		tableId: "aaaa-1",
	},
	{
		id: "new-id",
		path: swap ? "/dev/sda" : "/dev/nvme0n1",
		serial: "NEOMOVE000002",
		tableId: "bbbb-2",
	},
	{ id: "other-id", path: "/dev/sdc", serial: "OTHER", tableId: "cccc-3" },
];

describe("readMoveRecord", () => {
	let dir: string;
	let file: string;
	const deps = () => ({ path: file, rootUid: process.getuid?.() ?? 0 });
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "neo-move-"));
		file = join(dir, "system-move.json");
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("a missing file is no record and not broken", async () => {
		expect(await readMoveRecord(deps())).toEqual({
			record: null,
			broken: false,
		});
	});

	it("reads a record", async () => {
		writeFileSync(file, `${JSON.stringify(record(), null, 2)}\n`, {
			mode: 0o644,
		});
		chmodSync(file, 0o644);
		const out = await readMoveRecord(deps());
		expect(out.broken).toBe(false);
		expect(out.record?.source.serial).toBe("NEOSSD000001");
	});

	it("text that is no JSON, or no record, is broken", async () => {
		writeFileSync(file, "{ not json", { mode: 0o644 });
		expect(await readMoveRecord(deps())).toEqual({
			record: null,
			broken: true,
		});
		writeFileSync(file, JSON.stringify({ ...record(), extra: 1 }), {
			mode: 0o644,
		});
		expect((await readMoveRecord(deps())).broken).toBe(true);
		writeFileSync(
			file,
			JSON.stringify({ ...record(), role: "source", state: "kept" }),
			{ mode: 0o644 },
		);
		expect((await readMoveRecord(deps())).broken).toBe(true);
	});

	it("more than 4 KiB is broken", async () => {
		const text = JSON.stringify({
			...record(),
			pad: "x".repeat(SYSTEM_MOVE_RECORD_MAX_BYTES),
		});
		writeFileSync(file, text, { mode: 0o644 });
		expect((await readMoveRecord(deps())).broken).toBe(true);
	});

	it("a link is broken, even to a good record", async () => {
		const real = join(dir, "real.json");
		writeFileSync(real, JSON.stringify(record()), { mode: 0o644 });
		symlinkSync(real, file);
		expect(await readMoveRecord(deps())).toEqual({
			record: null,
			broken: true,
		});
	});

	it("a file somebody else owns is broken", async () => {
		writeFileSync(file, JSON.stringify(record()), { mode: 0o644 });
		const other = (process.getuid?.() ?? 0) + 1;
		expect(await readMoveRecord({ path: file, rootUid: other })).toEqual({
			record: null,
			broken: true,
		});
	});

	it("a file that others can write is broken", async () => {
		writeFileSync(file, JSON.stringify(record()), { mode: 0o666 });
		chmodSync(file, 0o666);
		expect((await readMoveRecord(deps())).broken).toBe(true);
	});

	it("a folder where the file should be is broken", async () => {
		mkdirSync(file);
		expect((await readMoveRecord(deps())).broken).toBe(true);
	});
});

describe("matchesIdentity", () => {
	it("needs the serial and the table id to match", () => {
		const id = ident("/dev/sda", "S1", "T1");
		expect(matchesIdentity({ serial: "S1", tableId: "T1" }, id)).toBe(true);
		expect(matchesIdentity({ serial: "S1", tableId: "T2" }, id)).toBe(false);
		expect(matchesIdentity({ serial: "S2", tableId: "T1" }, id)).toBe(false);
		expect(matchesIdentity({ serial: null, tableId: null }, id)).toBe(false);
	});
	it("an empty table id in the record matches on the serial alone", () => {
		const id = ident("/dev/sda", "S1", "");
		expect(matchesIdentity({ serial: "S1", tableId: "anything" }, id)).toBe(
			true,
		);
		expect(matchesIdentity({ serial: "S2", tableId: null }, id)).toBe(false);
	});
	it("an identity with neither matches nothing", () => {
		const id = ident("/dev/sda", "", "");
		expect(matchesIdentity({ serial: "", tableId: "" }, id)).toBe(false);
	});
});

describe("moveFacts", () => {
	it("no record: nothing", () => {
		const f = moveFacts(null, false, drives(), T0);
		expect(f.keptDisks).toEqual([]);
		expect(f.moveTargetDisks).toEqual([]);
		expect(f.moveRecordBroken).toBe(false);
		expect(f.systemMove).toBeNull();
	});

	it("a broken record locks by the flag and says so", () => {
		const f = moveFacts(null, true, drives(), T0);
		expect(f.moveRecordBroken).toBe(true);
		expect(f.systemMove).toMatchObject({ broken: true, canErase: false });
	});

	it("a record that names a disk by nothing is as bad as a broken one", () => {
		const f = moveFacts(
			record({ target: ident("/dev/nvme0n1", "", "") }),
			false,
			drives(),
			T0,
		);
		expect(f.moveRecordBroken).toBe(true);
	});

	it.each(["preparing", "copied", "superseded"] as const)(
		"source/%s: the new disk is being prepared, the old one is the system",
		(state) => {
			const f = moveFacts(record({ state }), false, drives(), T0);
			expect(f.moveTargetDisks).toEqual(["/dev/nvme0n1"]);
			expect(f.keptDisks).toEqual([]);
			expect(f.moveTargetReason).toBe("Being prepared as the new system disk");
			expect(f.systemMove).toMatchObject({
				role: "source",
				state,
				oldDriveId: "old-id",
				newDriveId: "new-id",
				canErase: false,
			});
		},
	);

	it("source/way-back: the new disk holds a newer copy, with the date of the move", () => {
		const f = moveFacts(
			record({ state: "way-back", cutoverAt: T0 - 3 * DAY }),
			false,
			drives(),
			T0,
		);
		expect(f.moveTargetDisks).toEqual(["/dev/nvme0n1"]);
		expect(f.moveTargetReason).toBe(
			`Holds a newer copy of the system (moved ${moveDate(T0 - 3 * DAY)})`,
		);
	});

	it("target/trial: the old disk is kept, with no date yet", () => {
		const f = moveFacts(
			record({ role: "target", state: "trial", cutoverAt: T0 - DAY }),
			false,
			drives(),
			T0,
		);
		expect(f.keptDisks).toEqual(["/dev/sda"]);
		expect(f.keptReason).toBe(
			"The old system disk: the way back while the move is not finished",
		);
		expect(f.systemMove?.canErase).toBe(false);
	});

	it("target/kept: the old disk is kept until the date, canErase flips at keepUntil exactly", () => {
		const keepUntil = T0 + 2 * DAY;
		const kept = record({
			role: "target",
			state: "kept",
			cutoverAt: T0 - 5 * DAY,
			finishedAt: T0 - 5 * DAY,
			keepUntil,
		});
		const before = moveFacts(kept, false, drives(), keepUntil - 1);
		expect(before.keptDisks).toEqual(["/dev/sda"]);
		expect(before.keptReason).toBe(
			`The old system disk: the way back until ${moveDate(keepUntil)}`,
		);
		expect(before.systemMove?.canErase).toBe(false);
		const at = moveFacts(kept, false, drives(), keepUntil);
		expect(at.systemMove?.canErase).toBe(true);
		expect(at.keptDisks).toEqual(["/dev/sda"]);
	});

	it("canErase needs the old disk to be plugged in", () => {
		const kept = record({
			role: "target",
			state: "kept",
			keepUntil: T0 - 1,
		});
		const without = drives().filter((d) => d.id !== "old-id");
		const f = moveFacts(kept, false, without, T0);
		expect(f.systemMove).toMatchObject({ canErase: false, oldDriveId: null });
		expect(f.keptDisks).toEqual([]);
	});

	it("target/erased: nothing is locked any more, and the method is told", () => {
		const f = moveFacts(
			record({
				role: "target",
				state: "erased",
				keepUntil: T0 - DAY,
				method: "zero-fill",
			}),
			false,
			drives(),
			T0,
		);
		expect(f.keptDisks).toEqual([]);
		expect(f.moveTargetDisks).toEqual([]);
		expect(f.systemMove).toMatchObject({
			canErase: false,
			method: "zero-fill",
		});
	});

	it("disks are found by serial and table id even when /dev names swapped", () => {
		const f = moveFacts(
			record({ role: "target", state: "kept", keepUntil: T0 - 1 }),
			false,
			drives(true),
			T0,
		);
		expect(f.keptDisks).toEqual(["/dev/sdb"]);
		expect(f.systemMove?.oldDriveId).toBe("old-id");
	});

	describe("a blank disk after a started erase (N1)", () => {
		const started = (over: Partial<SystemMoveRecord> = {}) =>
			record({
				role: "target",
				state: "kept",
				keepUntil: T0 - 1,
				eraseStartedAt: T0 - DAY,
				eraseDriveId: "old-id",
				...over,
			});
		const blank = (over: Record<string, unknown> = {}) => ({
			id: "old-id",
			path: "/dev/sdb",
			serial: "NEOSSD000001",
			tableId: null,
			model: "Test SSD",
			sizeBytes: 512_110_190_592,
			table: null,
			partitions: [],
			use: [],
			...over,
		});
		const others = drives().filter((d) => d.id !== "old-id");

		it("is the old disk again: kept, locked, canErase, found by serial although the table id is gone", () => {
			const f = moveFacts(started(), false, [blank(), ...others], T0);
			expect(f.keptDisks).toEqual(["/dev/sdb"]);
			expect(f.systemMove).toMatchObject({
				canErase: true,
				oldDriveId: "old-id",
			});
		});

		it.each([
			[
				"the record does not say an erase was started",
				{},
				{ eraseStartedAt: undefined },
			],
			["the record has no drive id", {}, { eraseDriveId: undefined }],
			["another serial", { serial: "OTHER" }, {}],
			["no serial", { serial: null }, {}],
			["another size", { sizeBytes: 1 }, {}],
			["another model", { model: "Other SSD" }, {}],
			["another drive id (another WWN)", { id: "wwn-0x1" }, {}],
			["a partition table", { table: "gpt", tableId: "zzzz-9" }, {}],
			["a table id only", { tableId: "zzzz-9" }, {}],
			["a partition", { partitions: [{} as never] }, {}],
			["a use (mounted, system, held)", { use: ["mounted"] }, {}],
			["a missing size (not asked for)", { sizeBytes: undefined }, {}],
		])("is not the old disk when %s", (_name, drive, rec) => {
			const f = moveFacts(
				started(rec as Partial<SystemMoveRecord>),
				false,
				[blank(drive), ...others],
				T0,
			);
			expect(f.keptDisks).toEqual([]);
			expect(f.systemMove).toMatchObject({
				canErase: false,
				oldDriveId: null,
			});
		});

		it("two identical blank disks (the same serial, no WWN, the same id but for the /dev suffix) are neither the old disk", () => {
			const twin = blank({ id: "old-id-sdc", path: "/dev/sdc" });
			// the id of the second one differs in the suffix only: the record's id names the first one, so only the first qualifies by id...
			expect(
				moveFacts(started(), false, [blank(), twin, ...others], T0).keptDisks,
			).toEqual(["/dev/sdb"]);
			// ...but two with the very same id (the bridge hides even that) cannot be told apart: neither is taken
			const same = blank({ path: "/dev/sdc" });
			const f = moveFacts(started(), false, [blank(), same, ...others], T0);
			expect(f.keptDisks).toEqual([]);
			expect(f.systemMove).toMatchObject({ canErase: false, oldDriveId: null });
			expect(interruptedDrive(started(), [blank(), same])).toBeUndefined();
			expect(interruptedDrive(started(), [blank()])?.path).toBe("/dev/sdb");
		});

		it("only for the target's kept record", () => {
			for (const rec of [
				{ role: "target", state: "trial", keepUntil: null },
				{ role: "target", state: "erased" },
				{ role: "source", state: "way-back" },
			] as Partial<SystemMoveRecord>[]) {
				const f = moveFacts(started(rec), false, [blank(), ...others], T0);
				expect(f.systemMove?.canErase).toBe(false);
				expect(f.keptDisks).toEqual([]);
			}
		});

		it("the model is compared as the record can hold it (its writer drops other characters)", () => {
			const f = moveFacts(
				started({
					source: ident("/dev/sda", "NEOSSD000001", "aaaa-1", {
						model: "Test SSD",
					}),
				}),
				false,
				[blank({ model: "Test (SSD)" }), ...others],
				T0,
			);
			expect(f.systemMove?.oldDriveId).toBe("old-id");
		});
	});

	it("a disk with the old serial but another table id is not the old disk", () => {
		const other = [
			{ id: "x", path: "/dev/sda", serial: "NEOSSD000001", tableId: "zzzz-9" },
		];
		const f = moveFacts(
			record({ role: "target", state: "kept", keepUntil: T0 - 1 }),
			false,
			other,
			T0,
		);
		expect(f.keptDisks).toEqual([]);
		expect(f.systemMove?.canErase).toBe(false);
	});
});
