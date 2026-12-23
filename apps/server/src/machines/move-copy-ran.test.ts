import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { b64 } from "../backups/box-test-helper.js";
import { finished } from "../backups/test-rig.js";
import {
	type MoveRig,
	MV,
	moveRig,
	NVRAM,
	restartedRecovery,
	TPM,
} from "./move-rig.js";
import { planStuckMove, settleStuckMove } from "./move-start.js";
import { OriginalStore } from "./originals.js";

// A copy that ran while its move was still open (full review of PR #29, I-1 and I-2). neod refuses to start it (`machines.power`, see
// `routers/machines-move.test.ts`), but libvirt or somebody at the box may have. Its UEFI and TPM state is its own then: no commit can end
// over it and no revert may replace it. The move is closed, the original is kept, and nothing of a stage or a commit is left beside the
// live files (nobody would ever look at it, and the next move or restore to that box would be refused because of it).

let m: MoveRig;
afterEach(async () => {
	await m?.dispose();
});

const USED = {
	nvram: b64("NVRAM-WRITTEN-BY-THE-GUEST"),
	tpm: [{ name: "tpm2-00.permall", data: b64("TPM-KEY-MADE-SINCE") }],
};
const rowOf = () => {
	const row = m.rig.machines.originals.get(m.uuid);
	if (!row) throw new Error("the move has no row");
	return row;
};
const sideFiles = () =>
	m.dstHelper.staged.has(m.uuid) || m.dstHelper.kept.has(m.uuid);

/** The panel dies while the commit is under way: a half commit on the target, the row says `moving`. */
async function cutInCommit(at: number): Promise<void> {
	m = await moveRig();
	Object.assign(m.dstHelper.cut, { step: "commit", at, ends: "hang" });
	await m.move();
	for (let i = 0; i < 600 && m.dstHelper.cut.fired === 0; i++)
		await new Promise((r) => setTimeout(r, 10));
	expect(m.dstHelper.cut.fired).toBe(1);
	expect(await m.dst.get(MV)).not.toBeNull();
	expect(rowOf().state).toBe("moving");
	expect(sideFiles()).toBe(true);
}
/** The copy boots on its box and writes its own state. */
async function copyRuns(): Promise<void> {
	m.dstHelper.state.set(m.uuid, USED, MV);
	await m.dst.power(MV, "start");
	m.dstHelper.running(MV, true);
}
async function copyStops(): Promise<void> {
	await m.dst.power(MV, "forceOff");
	m.dstHelper.running(MV, false);
}
/** The move is closed on the copy, with the guest's own state and nothing beside it. */
async function closedOnTheCopy(): Promise<void> {
	expect(rowOf().state).toBe("kept");
	expect(await m.src.get(MV)).toBeNull();
	expect(await m.dst.get(MV)).toMatchObject({ id: m.uuid });
	expect(m.dstHelper.state.get(m.uuid)).toEqual(USED);
	expect(sideFiles()).toBe(false);
	// the original's own state was never touched
	expect(m.srcHelper.state.get(m.uuid)).toEqual({ nvram: NVRAM, tpm: TPM });
}

describe("a move that was cut off in its commit, and the copy ran before the recovery came", () => {
	test.each([1, 2, 3, 4])(
		"cut %i: the copy ran and is off again; the recovery closes the move",
		async (at) => {
			await cutInCommit(at);
			await copyRuns();
			await copyStops();
			await restartedRecovery(m).recover(rowOf());
			await closedOnTheCopy();
		},
	);

	test("the copy still runs: the move is closed too, and the machine keeps its autostart", async () => {
		await cutInCommit(2);
		m.rig.machines.originals.update(m.uuid, { state: "moving" });
		m.rig.db.$client.prepare("update machine_original set autostart = 1").run();
		await copyRuns();
		await restartedRecovery(m).recover(rowOf());
		await closedOnTheCopy();
		expect(await m.dst.get(MV)).toMatchObject({
			state: "running",
			autostart: true,
		});
	});

	test("a box that refuses the clean-up: the row stays open, and the next pass closes it", async () => {
		await cutInCommit(2);
		await copyRuns();
		m.dstHelper.reject.push({
			step: "discard",
			error: new NeoError("INTERNAL", "the helper refused"),
		});
		const recovery = restartedRecovery(m);
		await expect(recovery.recover(rowOf())).rejects.toThrow(/refused/);
		expect(rowOf().state).toBe("moving");
		m.dstHelper.reject.length = 0;
		await recovery.recover(rowOf());
		await closedOnTheCopy();
	});
});

describe("a move that is being taken back, and the copy runs", () => {
	test("the undo leaves the machine on the target and nothing beside its files; a failure keeps the row open", async () => {
		await cutInCommit(2);
		m.rig.machines.originals.update(m.uuid, { state: "undoing" });
		await copyRuns();
		m.dstHelper.reject.push({
			step: "settle",
			error: new NeoError("INTERNAL", "the helper refused"),
		});
		const recovery = restartedRecovery(m);
		await expect(recovery.recover(rowOf())).rejects.toThrow(/refused/);
		expect(rowOf().state).toBe("undoing");
		m.dstHelper.reject.length = 0;
		await recovery.recover(rowOf());
		await closedOnTheCopy();
	});
});

describe("Settle that forgets an open move", () => {
	const restarted = (): typeof m.startDeps => ({
		...m.startDeps,
		jobOn: () => null,
		stuck: () => true,
		machines: Object.create(m.startDeps.machines, {
			originals: { value: new OriginalStore(m.rig.db) },
			hold: { value: async () => () => {} },
		}),
	});
	async function settle(choice: string): Promise<void> {
		const deps = restarted();
		const plan = await planStuckMove(deps, { uuid: m.uuid });
		expect(plan.choices.map((c) => c.id)).toContain(choice);
		await settleStuckMove(deps, {
			uuid: m.uuid,
			choice: choice as never,
			seen: plan.seen,
		});
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
	}
	const DISK = `${MV}-disk0.qcow2`;

	test("the copy is the machine and the original's disk is gone: the half commit is finished before the row goes (m-2)", async () => {
		await cutInCommit(2);
		await m.src.deleteVolume("neo-vms", DISK);
		await settle("forget");
		expect(m.dstHelper.state.get(m.uuid)).toEqual({ nvram: NVRAM, tpm: TPM });
		expect(sideFiles()).toBe(false);
	});

	test("the same after the copy ran: its own state stays, nothing is left beside it", async () => {
		await cutInCommit(2);
		await m.src.deleteVolume("neo-vms", DISK);
		await copyRuns();
		await copyStops();
		await settle("forget");
		expect(m.dstHelper.state.get(m.uuid)).toEqual(USED);
		expect(sideFiles()).toBe(false);
	});

	test("both boxes define the machine and box 1's is kept: the dropped copy leaves no half commit", async () => {
		await cutInCommit(2);
		await m.src.defineXml(rowOf().xml, "create");
		await settle("keep:local");
		expect(sideFiles()).toBe(false);
		expect(await m.dst.get(MV)).toBeNull();
	});
});

test("a finished move is not touched by any of this", async () => {
	m = await moveRig();
	const view = await finished(m.rig.jobs, (await m.move()).jobId);
	expect(view.state, view.message).toBe("succeeded");
	expect(rowOf()).toMatchObject({ state: "kept", firmwareBefore: {} });
	expect(m.dstHelper.state.get(m.uuid)).toEqual({ nvram: NVRAM, tpm: TPM });
});

describe("staged files that a power cut of the target took from a cut-off commit", () => {
	// `revert`: nothing at all is left there; `discard`: only the staged files are gone, what the commit did stays
	test.each([
		["revert", 1],
		["discard", 1],
		["discard", 2],
		["discard", 3],
		["discard", 4],
	])(
		"%s after cut %i: the recovery stages the original's state again, in full",
		async (step, at) => {
			await cutInCommit(at);
			await m.dstHelper.helper.call(
				"vm.firmware.write",
				{ name: MV, uuid: m.uuid, step },
				{ signal: new AbortController().signal },
			);
			expect(m.dstHelper.staged.has(m.uuid)).toBe(false);
			await restartedRecovery(m).recover(rowOf());
			expect(rowOf().state).toBe("kept");
			expect(m.dstHelper.state.get(m.uuid)).toEqual({
				nvram: NVRAM,
				tpm: TPM,
			});
			expect(sideFiles()).toBe(false);
		},
	);
});
