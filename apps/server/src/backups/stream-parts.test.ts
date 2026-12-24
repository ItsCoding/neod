import { type JobView, machineItemId } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { BackupNotes } from "./notes.js";
import { makeRig, type Rig, T0 } from "./test-rig.js";
import { backupTag, vmTag } from "./vm-restic.js";

// A streamed backup is several restic snapshots: the head the row's `snapshotId` names, and one per disk. The row keeps the disk
// snapshots, and whatever forgets the head forgets them too.

const UUID = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a02";
const DAY = 86_400_000;

let rig: Rig;
beforeEach(async () => {
	rig = await makeRig({ restic: true });
});
afterEach(() => rig.dispose());

const hex = (n: number) => n.toString(16).padStart(64, "0");

/** A row and its snapshots in the repository: the head and `parts` disk snapshots. */
function row(
	id: string,
	startedAt: number,
	head: number,
	parts: number[],
	state: "running" | "succeeded" = "succeeded",
) {
	for (const n of [head, ...parts])
		rig.restic?.repo?.snapshots.push({
			id: hex(n),
			time: startedAt,
			tags: ["neo", vmTag(UUID), backupTag(id)],
			paths: ["/vm"],
		});
	rig.backups.store.insert({
		id,
		machineUuid: UUID,
		machineName: "win11-desktop",
		mount: "nas",
		path: "restic",
		kind: "manual",
		state,
		startedAt,
		finishedAt: state === "running" ? null : startedAt,
		bytes: null,
		jobId: null,
		verifiedAt: null,
		message: null,
		consistent: null,
		firmwareEncrypted: false,
		format: "restic",
		repoDir: rig.repoDir,
		...(state === "succeeded"
			? {
					snapshotId: hex(head),
					diskSnapshots: parts.length > 0 ? parts.map(hex) : null,
				}
			: {}),
	});
}

const left = () => (rig.restic?.repo?.snapshots ?? []).map((s) => s.id).sort();

/** What the engine does when the job of a running row ends. */
const finish = (id: string, result: Record<string, unknown>) =>
	rig.backups["finish"](id, {
		state: "succeeded",
		message: null,
		result,
	} as unknown as JobView);

const result = (parts: unknown) => ({
	dir: "restic",
	snapshotId: hex(1),
	bytes: 10,
	consistent: "crash-consistent",
	firmwareEncrypted: false,
	...(parts === undefined ? {} : { parts }),
});

describe("the disk snapshots of a streamed backup", () => {
	test("a result with parts stores them on the row", () => {
		row("abcabcabcab1", T0, 1, [], "running");
		finish("abcabcabcab1", result([hex(2), hex(3)]));
		expect(rig.backups.store.get("abcabcabcab1")).toMatchObject({
			state: "succeeded",
			snapshotId: hex(1),
			diskSnapshots: [hex(2), hex(3)],
		});
	});

	test("a result without parts (the copy route) stores none", () => {
		row("abcabcabcab1", T0, 1, [], "running");
		finish("abcabcabcab1", result(undefined));
		expect(rig.backups.store.get("abcabcabcab1")?.diskSnapshots).toBeNull();
	});

	test.each([[["../etc"]], [[42]], ["abcdef01"], [{ length: 1 }]])(
		"malformed parts %j fail the row",
		(parts) => {
			row("abcabcabcab1", T0, 1, [], "running");
			finish("abcabcabcab1", result(parts));
			expect(rig.backups.store.get("abcabcabcab1")).toMatchObject({
				state: "failed",
				message: "The backup reported invalid snapshots",
				diskSnapshots: null,
			});
		},
	);

	test("delete forgets the head and the parts, and nothing of another backup", async () => {
		row("abcabcabcab1", T0, 1, [2, 3]);
		row("abcabcabcab2", T0 + DAY, 4, [5]);
		await rig.backups.delete("abcabcabcab1");
		expect(left()).toEqual([hex(4), hex(5)]);
		expect(rig.backups.store.get("abcabcabcab1")).toBeUndefined();
	});

	test("retention forgets head and parts of the rows it drops; a row without parts forgets only its head", async () => {
		rig.backups.setDefaults({
			...rig.backups.defaults(),
			retention: { daily: 1, weekly: 0, monthly: 0 },
		});
		row("abcabcabcab1", T0, 1, [2, 3]);
		row("abcabcabcab2", T0 + DAY, 4, []);
		row("abcabcabcab3", T0 + 2 * DAY, 5, [6]);
		rig.now.value = T0 + 3 * DAY;
		await rig.backups.prune(UUID, "nas");
		expect(left()).toEqual([hex(5), hex(6)]);
		expect(rig.backups.list().map((b) => b.id)).toEqual(["abcabcabcab3"]);
		const audited = rig.audit.map((a) => a.detail);
		expect(audited).toContainEqual(
			expect.objectContaining({
				backup: "abcabcabcab1",
				snapshot: hex(1),
				disks: [hex(2), hex(3)],
			}),
		);
	});
});

// The owner's choice is a row beside the backup: it has to hold, or let go of, every snapshot of it.
describe("a streamed backup and what the owner chose for it", () => {
	const scheduled = (
		id: string,
		startedAt: number,
		head: number,
		part: number,
	) => {
		row(id, startedAt, head, [part]);
		rig.backups.store.update(id, { kind: "scheduled" });
	};

	test("a kept one keeps head and parts, a dropped one loses all of them and its note", async () => {
		rig.backups.setDefaults({
			...rig.backups.defaults(),
			retention: { daily: 1, weekly: 0, monthly: 0 },
		});
		scheduled("abcabcabcab1", T0, 1, 2);
		scheduled("abcabcabcab2", T0 + DAY, 3, 4);
		scheduled("abcabcabcab3", T0 + 2 * DAY, 5, 6);
		const notes = new BackupNotes(rig.db);
		const item = machineItemId(UUID);
		notes.set("abcabcabcab1", item, { note: null, keep: "forever" }, T0);
		notes.set("abcabcabcab2", item, { note: "old", keep: "auto" }, T0);
		rig.now.value = T0 + 3 * DAY;
		await rig.backups.prune(UUID, "nas");
		expect(left()).toEqual([hex(1), hex(2), hex(5), hex(6)]);
		expect([...notes.all().keys()]).toEqual(["abcabcabcab1"]);
		expect(rig.backups.store.get("abcabcabcab1")?.diskSnapshots).toEqual([
			hex(2),
		]);
	});

	test("the copy before an update stays 30 days with its parts, outside the schedule's rule", async () => {
		rig.backups.setDefaults({
			...rig.backups.defaults(),
			retention: { daily: 1, weekly: 0, monthly: 0 },
		});
		row("abcabcabcab1", T0, 1, [2]);
		scheduled("abcabcabcab2", T0 + DAY, 3, 4);
		new BackupNotes(rig.db).set(
			"abcabcabcab1",
			machineItemId(UUID),
			{ note: null, keep: "30d" },
			T0,
		);
		rig.now.value = T0 + 29 * DAY;
		await rig.backups.prune(UUID, "nas");
		expect(left()).toEqual([hex(1), hex(2), hex(3), hex(4)]);
		rig.now.value = T0 + 31 * DAY;
		await rig.backups.prune(UUID, "nas");
		expect(left()).toEqual([hex(3), hex(4)]);
	});
});

// A crash or a power cut in the middle of a streamed backup leaves disk snapshots without a head. Nothing can restore them.
describe("the disk snapshots of a backup that did not finish", () => {
	const seed = (n: number, backup: string, part: "disk" | "head", time = T0) =>
		rig.restic?.repo?.snapshots.push({
			id: hex(n),
			time,
			tags: ["neo", vmTag(UUID), backupTag(backup), `part:${part}`],
			paths: ["/vm"],
		});
	const failedRow = (id: string, lost: boolean) => {
		row(id, T0, 90, [], "running");
		rig.restic?.repo?.snapshots.splice(-1);
		rig.backups["failRow"](id, "The backup failed", lost);
	};
	const item = () =>
		rig.backups.attention().find((i) => i.id === "vm-backup-snapshots-unowned")
			?.title;

	test.each([true, false])(
		"are forgotten after the grace (row lost: %s), and Home says nothing",
		async (lost) => {
			failedRow("abcabcabcab1", lost);
			seed(1, "abcabcabcab1", "disk");
			seed(2, "abcabcabcab1", "disk");
			rig.now.value = T0 + 60_000;
			await rig.backups.prune(UUID, "nas");
			expect(left()).toEqual([hex(1), hex(2)]);
			rig.now.value = T0 + DAY;
			await rig.backups.prune(UUID, "nas");
			expect(left()).toEqual([]);
			expect(item()).toBeUndefined();
		},
	);

	test("with a head in the repository they stay as before, counted as one backup", async () => {
		failedRow("abcabcabcab1", true);
		seed(1, "abcabcabcab1", "disk");
		seed(2, "abcabcabcab1", "disk");
		seed(3, "abcabcabcab1", "head");
		rig.now.value = T0 + DAY;
		await rig.backups.prune(UUID, "nas");
		expect(left()).toEqual([hex(1), hex(2), hex(3)]);
		expect(item()).toBe("1 VM backup in the repository has no entry in neod");
	});

	test("of a backup neod has no row of are never forgotten", async () => {
		seed(1, "abcabcabcab1", "disk");
		rig.now.value = T0 + DAY;
		await rig.backups.prune(UUID, "nas");
		expect(left()).toEqual([hex(1)]);
		expect(item()).toBe("1 VM backup in the repository has no entry in neod");
	});
});
