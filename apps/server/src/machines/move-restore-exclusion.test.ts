import type { RestoreInput } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { startRestore } from "../backups/restore.js";
import { finished } from "../backups/test-rig.js";
import { type MoveRig, MV, moveRig, restartedRecovery } from "./move-rig.js";

// A move and a restore both act on one machine's disks, definition and UEFI and TPM files. They never work on it at the same time (the
// machine's hold, which the restore, its firmware sweep and the move's recovery all take), a restore is refused for a machine whose move
// is open, and a move for a machine whose restore has not settled its firmware state (second box, phase 2, merge of M2 into M3).

let m: MoveRig;
afterEach(async () => {
	await m?.dispose();
});

const TARGET = { mount: "nas", folder: "neo-backups/vms" } as const;
const op = () => crypto.randomUUID();
const overwriteInput = (backupId: string) =>
	({
		backupId,
		mode: "overwrite",
		confirmName: MV,
		safetySnapshot: false,
		opId: op(),
	}) as RestoreInput;
async function backup(): Promise<string> {
	const started = await m.rig.backups.run({ name: MV, target: TARGET });
	const view = await finished(m.rig.jobs, started.jobId);
	if (view.state !== "succeeded") throw new Error(view.message);
	return started.backupId;
}
/** The process that held the machine for a killed job is gone (a restart): its holds are gone with it. */
const restarted = () =>
	(m.rig.machines as unknown as { holds: Map<string, unknown> }).holds.clear();
const never = () => new Promise<void>(() => {});

/** A move that is killed at the commit on the target: the machine is defined there, the original is retired, the row says `moving`. */
async function moveKilledAtCommit(): Promise<void> {
	m.dstHelper.before.commit = never;
	await m.move();
	await vi.waitFor(() =>
		expect(m.dstHelper.steps).toContain(`stage:${m.uuid}`),
	);
	await vi.waitFor(async () => expect(await m.dst.get(MV)).not.toBeNull());
	await new Promise((r) => setTimeout(r, 50));
	// the call of the killed job stays where it is; the next commit (the recovery's) reaches the helper
	m.dstHelper.before.commit = undefined;
	restarted();
}

describe("a restore of a machine whose move is open", () => {
	test("is refused before anything is copied, and the machine is free again", async () => {
		m = await moveRig();
		const id = await backup();
		await moveKilledAtCommit();
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "moving",
		});
		const before = await m.dst.volumes("neo-vms");
		await expect(
			startRestore(m.rig.backups, overwriteInput(id)),
		).rejects.toThrow(/move of mv-1 to another box is not finished/);
		expect(await m.dst.volumes("neo-vms")).toEqual(before);
		expect(m.rig.jobs.list({ active: true, kind: "vm.restore" })).toEqual([]);
		// the hold of the refused restore is gone: the recovery can take the machine
		const release = await m.rig.machines.hold(MV, "move");
		release();
	});

	test("the same restore is allowed once the move is closed (the row is kept: the copy is the machine)", async () => {
		m = await moveRig();
		const id = await backup();
		await moveKilledAtCommit();
		await restartedRecovery(m).sweep();
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "kept",
		});
		// no refusal about the move any more (whatever else the restore needs is not what this test is about)
		const asked = await startRestore(m.rig.backups, overwriteInput(id)).catch(
			(e: Error) => e,
		);
		if (asked instanceof Error)
			expect(asked.message).not.toMatch(/move of mv-1/);
	});
});

// Between the retire and the define the machine is on neither box, and the panel's list (which follows the boxes with a delay) says so.
// "It no longer exists, restore it as a new machine" would be wrong advice then: the busy machine and the open move are asked first.
describe("a restore of a machine that a move has on neither box for the moment", () => {
	async function moveKilledBeforeDefine(): Promise<void> {
		m.box.driver.defineXml = () => new Promise<never>(() => {});
		await m.move();
		await vi.waitFor(async () => expect(await m.src.get(MV)).toBeNull());
		await m.rig.machines.refresh();
		expect(m.rig.machines.list().map((x) => x.name)).not.toContain(MV);
		restarted();
	}

	test("says that the move is not finished, not that the machine is gone", async () => {
		m = await moveRig();
		const id = await backup();
		await moveKilledBeforeDefine();
		await expect(
			startRestore(m.rig.backups, overwriteInput(id)),
		).rejects.toThrow(/move of mv-1 to another box is not finished/);
		(await m.rig.machines.hold(MV, "move"))();
	});

	test("is refused as busy while the recovery holds the machine", async () => {
		m = await moveRig();
		const id = await backup();
		await moveKilledBeforeDefine();
		const release = await m.rig.machines.hold(MV, "move");
		await expect(
			startRestore(m.rig.backups, overwriteInput(id)),
		).rejects.toThrow(/mv-1 is busy: move/);
		release();
	});
});

describe("the recovery of a move and a restore never work on one machine at the same time", () => {
	test("the recovery leaves a machine that a restore (or its sweep) holds, and takes it when it is free", async () => {
		m = await moveRig();
		await moveKilledAtCommit();
		const recovery = restartedRecovery(m, {
			hold: (name) => m.rig.machines.hold(name, "move"),
		});
		const row = m.rig.machines.originals.get(m.uuid);
		if (!row) throw new Error("no row");
		const release = await m.rig.machines.hold(MV, "restore");
		expect(await recovery.recover(row)).toBe("busy");
		// nothing was done: no firmware call of the recovery, the row as it was
		expect(m.dstHelper.steps.filter((s) => s.startsWith("commit"))).toEqual([]);
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "moving",
		});
		release();
		expect(await recovery.recover(row)).toBe("finished");
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "kept",
		});
		// the hold of the pass is let go again
		(await m.rig.machines.hold(MV, "restore"))();
	});

	test("while the recovery works on the machine, a restore of it is refused as busy", async () => {
		m = await moveRig();
		const id = await backup();
		await moveKilledAtCommit();
		const recovery = restartedRecovery(m, {
			hold: (name) => m.rig.machines.hold(name, "move"),
		});
		const row = m.rig.machines.originals.get(m.uuid);
		if (!row) throw new Error("no row");
		// the recovery is between its look at the boxes and its commit on the target
		const gate = m.dstHelper.hold("commit");
		const pass = recovery.recover(row);
		await gate.reached;
		await expect(
			startRestore(m.rig.backups, overwriteInput(id)),
		).rejects.toThrow(/busy/);
		gate.release();
		expect(await pass).toBe("finished");
	});
});

describe("a move of a machine whose restore has not settled its UEFI and TPM state", () => {
	test("is refused with the reason, and nothing is held or changed", async () => {
		m = await moveRig();
		const id = await backup();
		// a restore killed at its commit: the helper's kept files wait for the restore's note
		m.h1.hang.push({ step: "commit" });
		const started = await startRestore(m.rig.backups, overwriteInput(id));
		await vi.waitFor(() => expect(m.h1.steps).toContain(`commit:${m.uuid}`));
		await m.rig.jobs.stop();
		expect(m.rig.jobs.get(started.jobId)?.state).toBe("interrupted");
		restarted();
		expect(m.rig.backups.hasOpenFirmware(m.uuid)).toBe(true);
		await expect(m.move()).rejects.toThrow(
			/earlier restore of mv-1 has not finished with its UEFI and TPM state/,
		);
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(await m.src.get(MV)).not.toBeNull();
		expect(await m.dst.get(MV)).toBeNull();
		expect(m.dstHelper.steps).toEqual([]);
		// the hold of the refused move is gone
		(await m.rig.machines.hold(MV, "move"))();
	});
});
