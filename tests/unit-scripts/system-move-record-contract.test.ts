import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { recordText } from "../../apps/server/src/helper/system-move-erase.js";
import {
	SOURCE_STATES,
	SystemMoveRecord,
	TARGET_STATES,
} from "../../packages/shared/src/system-move.js";
import { type Move, moveHost } from "./system-move-fixture.js";

// The record /etc/neo/system-move.json is written by the shell tool (move_record_write) and read by the helper (SystemMoveRecord); the helper
// writes it too (recordText, with the erase fields) and the shell reads it back (move_record_get). Both directions must agree.

let m: Move;
afterEach(() => m?.cleanup());

const SRC =
	"/dev/sda|NEOSSD000001|M.2 SSD|aaaa-1|512110190592|aaaaaaaa-0000-4000-8000-000000000001,aaaaaaaa-0000-4000-8000-000000000002";
const TGT =
	"/dev/nvme0n1|NEOMOVE000002|NVMe SSD|f00d0001|1024209543168|f00d0001-0000-4000-8000-000000000001,f00d0001-0000-4000-8000-000000000002,f00d0001-0000-4000-8000-000000000003";

describe("shell writes, the helper's schema reads", () => {
	const pairs: [string, string][] = [
		...SOURCE_STATES.map((s) => ["source", s] as [string, string]),
		...TARGET_STATES.map((s) => ["target", s] as [string, string]),
	];
	test.each(pairs)("%s/%s", (role, state) => {
		m = moveHost();
		const root = join(m.h.root, "contract");
		mkdirSync(root, { recursive: true });
		const r = m.call(
			`move_record_write "${root}" ${role} ${state} encrypted "${SRC}" "${TGT}" 1766300000000 1766400000000 1766900000000`,
		);
		expect(r.status, r.stderr).toBe(0);
		const text = readFileSync(join(root, "etc/neo/system-move.json"), "utf8");
		const parsed = SystemMoveRecord.safeParse(JSON.parse(text));
		expect(parsed.success, text).toBe(true);
		if (parsed.success) {
			expect(parsed.data).toMatchObject({
				role,
				state,
				mode: "encrypted",
				cutoverAt: 1766300000000,
				finishedAt: 1766400000000,
				keepUntil: 1766900000000,
			});
			expect(parsed.data.source).toMatchObject({
				path: "/dev/sda",
				serial: "NEOSSD000001",
				tableId: "aaaa-1",
				sizeBytes: 512110190592,
			});
			expect(parsed.data.target.partUuids).toHaveLength(3);
			// the erase fields are the helper's: the shell tool writes none
			expect(parsed.data.eraseStartedAt).toBeUndefined();
			expect(parsed.data.eraseDriveId).toBeUndefined();
		}
	});

	test("a record with no times yet (the pre-record of prepare) parses too", () => {
		m = moveHost();
		const root = join(m.h.root, "contract");
		mkdirSync(root, { recursive: true });
		const r = m.call(
			`move_record_write "${root}" source preparing plain "${SRC}" "/dev/nvme0n1|NEOMOVE000002|NVMe SSD||1024209543168|"`,
		);
		expect(r.status, r.stderr).toBe(0);
		const text = readFileSync(join(root, "etc/neo/system-move.json"), "utf8");
		expect(SystemMoveRecord.safeParse(JSON.parse(text)).success, text).toBe(
			true,
		);
	});
});

describe("the helper writes, the shell reads", () => {
	test("the erase fields do not disturb move_record_get, and the identities read back", () => {
		m = moveHost();
		const root = join(m.h.root, "contract");
		mkdirSync(join(root, "etc/neo"), { recursive: true });
		const record = SystemMoveRecord.parse({
			version: 1,
			role: "target",
			state: "kept",
			mode: "encrypted",
			startedAt: 1766200000000,
			cutoverAt: 1766300000000,
			finishedAt: 1766400000000,
			keepUntil: 1766900000000,
			source: {
				path: "/dev/sda",
				serial: "NEOSSD000001",
				model: "M.2 SSD",
				tableId: "aaaa-1",
				sizeBytes: 512110190592,
				partUuids: ["aaaaaaaa-0000-4000-8000-000000000001"],
			},
			target: {
				path: "/dev/nvme0n1",
				serial: "NEOMOVE000002",
				model: "NVMe SSD",
				tableId: "f00d0001",
				sizeBytes: 1024209543168,
				partUuids: ["f00d0001-0000-4000-8000-000000000001"],
			},
			eraseStartedAt: 1766950000000,
			eraseDriveId: "wwn-0x5000000000000001",
		});
		writeFileSync(join(root, "etc/neo/system-move.json"), recordText(record));
		const get = (key: string) =>
			m.call(`move_record_get "${root}/etc/neo/system-move.json" ${key}`)
				.stdout;
		expect(get("role")).toBe("target");
		expect(get("state")).toBe("kept");
		expect(get("mode")).toBe("encrypted");
		expect(get("keepUntil")).toBe("1766900000000");
		expect(get("source.serial")).toBe("NEOSSD000001");
		expect(get("source.tableId")).toBe("aaaa-1");
		expect(get("target.partUuids")).toBe(
			"f00d0001-0000-4000-8000-000000000001",
		);
		// the two keys the erase added: one key per line, readable by the same function
		expect(get("eraseStartedAt")).toBe("1766950000000");
		expect(get("eraseDriveId")).toBe("wwn-0x5000000000000001");
		// and the shell can write the same record again from what it reads (the identities survive a round trip)
		const again = m.call(
			`move_record_derive "${root}/etc/neo/system-move.json" "${root}/again" target kept 1766300000000 1766400000000 1766900000000`,
		);
		expect(again.status, again.stderr).toBe(0);
		const text = readFileSync(
			join(root, "again/etc/neo/system-move.json"),
			"utf8",
		);
		const back = SystemMoveRecord.parse(JSON.parse(text));
		expect(back.source).toEqual(record.source);
		expect(back.target).toEqual(record.target);
		// by design a rewrite by the shell starts a record of its own: the erase fields are the helper's, kept only while the helper rewrites the record
		expect(back.eraseStartedAt).toBeUndefined();
	});
});
