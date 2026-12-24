import { describe, expect, it } from "vitest";
import {
	ERASE_METHOD_TEXT,
	EraseMethod,
	SYSTEM_MOVE_RECORD_MAX_BYTES,
	SystemMoveRecord,
} from "./system-move.js";

// The text `move_record_write` of install/tools/system-move/lib.sh prints (its printf format, one key per line), with neutral values.
const BASH_RECORD = `{
  "version": 1,
  "role": "source",
  "state": "preparing",
  "mode": "encrypted",
  "startedAt": 1766300000000,
  "cutoverAt": null,
  "finishedAt": null,
  "keepUntil": null,
  "source": { "path": "/dev/sda", "serial": "NEOSSD000001", "model": "M.2 SSD", "tableId": "0a1b2c3d-0000-4000-8000-000000000001", "sizeBytes": 512110190592, "partUuids": ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"] },
  "target": { "path": "/dev/nvme0n1", "serial": "NEOMOVE000002", "model": "NVMe SSD", "tableId": "0a1b2c3d-0000-4000-8000-000000000002", "sizeBytes": 1024209543168, "partUuids": [] }
}
`;

const parse = (text: string) => SystemMoveRecord.safeParse(JSON.parse(text));

describe("SystemMoveRecord", () => {
	it("accepts what the shell tool writes", () => {
		const out = parse(BASH_RECORD);
		expect(out.success).toBe(true);
		expect(BASH_RECORD.length).toBeLessThan(SYSTEM_MOVE_RECORD_MAX_BYTES);
	});

	it("accepts a pre-record with an empty table id and no partitions yet", () => {
		const text = BASH_RECORD.replace(
			'"tableId": "0a1b2c3d-0000-4000-8000-000000000002"',
			'"tableId": ""',
		);
		expect(parse(text).success).toBe(true);
	});

	it("refuses an extra key anywhere", () => {
		const top = JSON.parse(BASH_RECORD);
		top.extra = 1;
		expect(SystemMoveRecord.safeParse(top).success).toBe(false);
		const inner = JSON.parse(BASH_RECORD);
		inner.source.extra = 1;
		expect(SystemMoveRecord.safeParse(inner).success).toBe(false);
	});

	it.each([
		["source", "kept"],
		["source", "erased"],
		["source", "trial"],
		["target", "preparing"],
		["target", "way-back"],
		["target", "superseded"],
	])("refuses the role %s with the state %s", (role, state) => {
		const record = { ...JSON.parse(BASH_RECORD), role, state };
		expect(SystemMoveRecord.safeParse(record).success).toBe(false);
	});

	it.each([
		["source", "preparing"],
		["source", "copied"],
		["source", "superseded"],
		["source", "way-back"],
		["target", "trial"],
		["target", "kept"],
		["target", "erased"],
	])("accepts the role %s with the state %s", (role, state) => {
		const record = { ...JSON.parse(BASH_RECORD), role, state };
		expect(SystemMoveRecord.safeParse(record).success).toBe(true);
	});

	it("refuses a value the writer would not write (a quote, a bracket, a newline)", () => {
		for (const bad of ['x"y', "a(b)", "line\nbreak"]) {
			const record = JSON.parse(BASH_RECORD);
			record.source.model = bad;
			expect(SystemMoveRecord.safeParse(record).success).toBe(false);
		}
	});

	it("refuses more than 8 partitions, a bad uuid, a wrong version and a negative time", () => {
		const many = JSON.parse(BASH_RECORD);
		many.target.partUuids = Array.from(
			{ length: 9 },
			() => "11111111-1111-4111-8111-111111111111",
		);
		expect(SystemMoveRecord.safeParse(many).success).toBe(false);
		const bad = JSON.parse(BASH_RECORD);
		bad.source.partUuids = ["nope"];
		expect(SystemMoveRecord.safeParse(bad).success).toBe(false);
		expect(
			SystemMoveRecord.safeParse({ ...JSON.parse(BASH_RECORD), version: 2 })
				.success,
		).toBe(false);
		expect(
			SystemMoveRecord.safeParse({ ...JSON.parse(BASH_RECORD), startedAt: -1 })
				.success,
		).toBe(false);
	});

	it("takes the erased-by-neod fields, and only with a known method", () => {
		const record = {
			...JSON.parse(BASH_RECORD),
			role: "target",
			state: "erased",
			erasedAt: 1767000000000,
			method: "nvme-format-user",
		};
		expect(SystemMoveRecord.safeParse(record).success).toBe(true);
		expect(
			SystemMoveRecord.safeParse({ ...record, method: "magic" }).success,
		).toBe(false);
	});

	it("takes the note that an erase was started (what makes a wiped disk known again), and nothing odd in it", () => {
		const record = {
			...JSON.parse(BASH_RECORD),
			role: "target",
			state: "kept",
			eraseStartedAt: 1767000000000,
			eraseDriveId: "wwn-0x5000000000000001",
		};
		expect(SystemMoveRecord.safeParse(record).success).toBe(true);
		expect(
			SystemMoveRecord.safeParse({ ...record, eraseDriveId: 'a"b' }).success,
		).toBe(false);
		expect(
			SystemMoveRecord.safeParse({ ...record, eraseStartedAt: -1 }).success,
		).toBe(false);
	});
});

describe("EraseMethod", () => {
	it("has a sentence for every method, and the last resort says what it cannot do", () => {
		for (const method of EraseMethod.options)
			expect(ERASE_METHOD_TEXT[method].length).toBeGreaterThan(5);
		expect(ERASE_METHOD_TEXT["zero-fill"]).toBe(
			"zeros only: remapped blocks may keep old data",
		);
		expect(ERASE_METHOD_TEXT["nvme-format-user"]).toBe(
			"NVMe format with user-data erase",
		);
		// neither is offered: a sanitize that fails leaves a drive refusing writes, a cut ATA erase leaves it locked
		for (const gone of [
			"nvme-sanitize",
			"ata-secure-erase",
			"ata-secure-erase-enhanced",
		])
			expect(EraseMethod.safeParse(gone).success).toBe(false);
	});
});
