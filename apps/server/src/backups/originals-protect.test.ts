import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type BoxRig, boxRig, NAME, TARGET } from "./box-test-helper.js";
import { finished } from "./test-rig.js";

// The original of a machine that was moved to another box is held by no definition. Every deleter that takes "no machine holds it" for
// "free" has to ask the originals first (second box, phase 2, milestone 3; review-m2 point 4).

let b: BoxRig;
const MIB = 2 ** 20;
const names = async () =>
	(await b.th.box.vm.volumes("neo-vms")).map((v) => v.name);

/** A volume on box 2 that looks like the scratch copy of a finished backup job, and is in fact the disk of a kept original. */
async function scratchLookalike(): Promise<string> {
	const started = await b.rig.backups.run({ name: NAME, target: TARGET });
	const view = await finished(b.rig.jobs, started.jobId);
	expect(view.state, view.message).toBe("succeeded");
	// a machine named like a scratch copy, restored with its disk named after the target: the sharpest case
	const volume = `neo-backup-${started.jobId}-vda.qcow2`;
	await b.th.box.vm.createVolume("neo-vms", volume, 8 * MIB, "qcow2");
	return volume;
}

const keep = (volume: string) =>
	b.rig.machines.originals.begin({
		uuid: crypto.randomUUID(),
		name: "neo-backup-lookalike",
		fromBox: b.th.box.id,
		toBox: "local",
		volumes: [{ pool: "neo-vms", volume, bytes: 8 * MIB }],
		bytes: 8 * MIB,
		jobId: null,
		startAfter: false,
		autostart: false,
		state: "kept",
	});

beforeEach(async () => {
	b = await boxRig();
});
afterEach(() => b.dispose());

describe("a kept original is never swept away", () => {
	test("the scratch sweep removes a lookalike that nobody keeps, and leaves the one that an original keeps", async () => {
		const volume = await scratchLookalike();
		const row = keep(volume);
		expect(await b.rig.backups.sweepScratch()).toEqual([]);
		expect(await names()).toContain(volume);
		// proof that the original was what saved it: without the row the same sweep removes it
		b.rig.machines.originals.remove(row.uuid);
		expect(await b.rig.backups.sweepScratch()).toEqual([volume]);
		expect(await names()).not.toContain(volume);
	});

	test("the list of old disks neither removes a kept original nor offers to", async () => {
		const volume = await scratchLookalike();
		keep(volume);
		await b.rig.backups.recordOldDisks(
			b.th.box.id,
			{ name: "neo-backup-lookalike", uuid: crypto.randomUUID() },
			[{ pool: "neo-vms", volume, why: "it was in use" }],
		);
		await b.rig.backups.sweepOldDisks();
		expect(await names()).toContain(volume);
		expect(b.rig.backups.oldDisks()).toHaveLength(1);
		await expect(
			b.rig.backups.removeOldDisk(b.th.box.id, "neo-vms", volume),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await names()).toContain(volume);
	});

	test("the name of a kept original stays reserved for a new machine", () => {
		expect(b.rig.machines.isReserved("neo-backup-lookalike")).toBe(false);
		keep("x-vda.qcow2");
		expect(b.rig.machines.isReserved("neo-backup-lookalike")).toBe(true);
	});
});
