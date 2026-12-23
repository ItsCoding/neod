import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BoxId, RestoreInput } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { startTestHost, type TestHost } from "../agent/test-rig.js";
import { startRestore } from "./restore.js";
import { finished, makeRig, type Rig } from "./test-rig.js";

// A job kind says which boxes it works on (`JobImpl.boxes`), so that a hardware check and heavy work on the same box keep apart
// (review m-S): the guards and `activeOn` see only what a kind declares. A kind that reaches a box and forgets it is invisible to both.

const TARGET = { mount: "nas", folder: "neo-backups/vms" } as const;
const NAME = "box-vm-1";

describe("every job kind that can work on a box declares it", () => {
	test("each kind that picks the driver of a box (vmOfJob, helperOfJob, vmOn, helperOn) has boxes()", () => {
		const dir = join(import.meta.dirname, "../jobs/kinds");
		const users = readdirSync(dir)
			.filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
			.filter((f) => f !== "on-box.ts")
			.filter((f) =>
				/\b(vmOfJob|helperOfJob|vmOn|helperOn)\(/.test(
					readFileSync(join(dir, f), "utf8"),
				),
			);
		// the kinds of this milestone are among them (a rename that drops them from the list must fail here)
		expect(users).toEqual(
			expect.arrayContaining([
				"vm-backup.ts",
				"vm-restore.ts",
				"disk-export.ts",
				"machine-move.ts",
			]),
		);
		const missing = users.filter(
			(f) => !/\bboxes\s*:/.test(readFileSync(join(dir, f), "utf8")),
		);
		expect(missing).toEqual([]);
	});
});

describe("a backup and a restore of machines of box 2 declare box 2", () => {
	let th: TestHost;
	let rig: Rig;
	let seen: { kind: string; boxes: readonly BoxId[] }[];
	let box: BoxId;

	beforeEach(async () => {
		th = await startTestHost([NAME], undefined, {
			async call(op) {
				return op === "vm.firmware.read"
					? { nvram: null, tpm: null, skipped: [] }
					: { ok: true };
			},
		});
		box = th.box.id;
		rig = await makeRig({ vm: th.composite as never, boxName: () => "box 2" });
		await rig.machines.refresh();
		seen = [];
		rig.jobs.addStartGuard((kind, boxes) => {
			// the folder, verify and prune jobs only touch the share, on this server
			if (kind === "vm.backup" || kind === "vm.restore")
				seen.push({ kind, boxes });
			return null;
		});
	});
	afterEach(async () => {
		rig?.dispose();
		await th?.stop();
	});

	test("a backup started by hand, and one started by the schedule, are on box 2 for the guards and for activeOn", async () => {
		const started = await rig.backups.run({ name: NAME, target: TARGET });
		expect(seen).toEqual([{ kind: "vm.backup", boxes: [box] }]);
		// not yet finished: the job is listed as active on box 2
		expect(rig.jobs.activeOn(box).map((j) => j.id)).toContain(started.jobId);
		await finished(rig.jobs, started.jobId);
		expect(rig.jobs.activeOn(box)).toEqual([]);

		// the scheduled run takes the same way: the kind's start
		seen.length = 0;
		const uuid = (await th.box.vm.get(NAME))?.id as string;
		await rig.backups.setSchedule(
			NAME,
			{
				enabled: true,
				at: "03:00",
				days: ["thu"],
				target: TARGET,
				encryptFirmware: false,
				excludeDisks: [],
			},
			{ daily: 7, weekly: 4, monthly: 6 },
		);
		const run = await rig.backups
			.machineKind()
			.start({ kind: "machine", uuid });
		expect(seen).toEqual([{ kind: "vm.backup", boxes: [box] }]);
		await finished(rig.jobs, run);
	});

	test("a restore, as a new machine on box 2 and as one on this server, declares the box it works on", async () => {
		const first = await rig.backups.run({ name: NAME, target: TARGET });
		await finished(rig.jobs, first.jobId);
		seen.length = 0;
		for (const [name, where] of [
			["on-two", box],
			["on-one", "local"],
		] as const) {
			const started = await startRestore(rig.backups, {
				backupId: first.backupId,
				mode: "new",
				name,
				box: where,
				startAfter: false,
				opId: crypto.randomUUID(),
			} as RestoreInput);
			await finished(rig.jobs, started.jobId);
		}
		expect(seen).toEqual([
			{ kind: "vm.restore", boxes: [box] },
			{ kind: "vm.restore", boxes: [] },
		]);
	});
});
