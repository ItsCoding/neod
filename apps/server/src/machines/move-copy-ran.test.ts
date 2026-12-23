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
async function cutInCommit(
	at: number,
	opts: Parameters<typeof moveRig>[0] = {},
): Promise<void> {
	m = await moveRig(opts);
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
	async function trySettle(choice: string, lost?: string): Promise<void> {
		const deps = restarted();
		const of = { uuid: m.uuid, ...(lost ? { lost } : {}) };
		const plan = await planStuckMove(deps, of);
		expect(plan.choices.map((c) => c.id)).toContain(choice);
		await settleStuckMove(deps, {
			...of,
			choice: choice as never,
			seen: plan.seen,
		});
	}
	async function settle(choice: string, lost?: string): Promise<void> {
		await trySettle(choice, lost);
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
	}
	/** Box 2 is off and does not come back. */
	const boxTwoGone = () => {
		const real = m.startDeps.box;
		m.startDeps.box = (id) => {
			const info = real(id);
			return id === m.box.id && info ? { ...info, online: false } : info;
		};
		m.box.setAway(true);
	};
	const refuseCommit = (message: string) =>
		m.dstHelper.reject.push({
			step: "commit",
			error: new NeoError("INTERNAL", message),
		});
	const ORIGINAL = { nvram: NVRAM, tpm: TPM };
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

	// F-1 of the second full review: the staged files may be the only copy of the sealed TPM keys, so only a commit that is done, or one
	// that is refused because the guest has state of its own, lets them go.
	test("a commit that fails for a passing reason: the row and the staged files stay, the owner is told, and the next try ends it", async () => {
		await cutInCommit(2);
		await m.src.deleteVolume("neo-vms", DISK);
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
		const files = m.dstHelper.kept.files(m.uuid);
		refuseCommit("no space left on the disk");
		await expect(trySettle("forget")).rejects.toThrow(
			/UEFI and TPM state of mv-1 on box 2 could not be finished \(no space left on the disk\).*Nothing that is still needed was deleted.*settle it again/,
		);
		expect(rowOf().state).toBe("moving");
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
		expect(m.dstHelper.kept.files(m.uuid)).toEqual(files);
		m.dstHelper.reject.length = 0;
		await settle("forget");
		expect(m.dstHelper.state.get(m.uuid)).toEqual(ORIGINAL);
		expect(sideFiles()).toBe(false);
	});

	test("the same with the first box gone for good, where the staged files are the only copy", async () => {
		await cutInCommit(2, { onBox2: true });
		boxTwoGone();
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
		refuseCommit("no space left on the disk");
		await expect(trySettle("forget", m.srcBox)).rejects.toThrow(
			/on box 1 could not be finished.*may be the only copy/,
		);
		expect(rowOf().state).toBe("moving");
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
		m.dstHelper.reject.length = 0;
		await settle("forget", m.srcBox);
		expect(m.dstHelper.state.get(m.uuid)).toEqual(ORIGINAL);
		expect(sideFiles()).toBe(false);
	});

	test("the first box is gone and the copy runs over a half commit: nothing is deleted until it is off and the helper has looked", async () => {
		await cutInCommit(2, { onBox2: true });
		boxTwoGone();
		await copyRuns();
		await expect(trySettle("forget", m.srcBox)).rejects.toThrow(
			/is running.*[Ss]hut mv-1 down/,
		);
		expect(rowOf().state).toBe("moving");
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
		await copyStops();
		// the guest has written state of its own: the helper says so, and that ends the move on the copy. With the original's box
		// gone, what was staged may be the only copy of the keys from before (it can have been started with an empty TPM), so it stays.
		const lines: string[] = [];
		m.startDeps.log = (line) => lines.push(line);
		await settle("forget", m.srcBox);
		expect(m.dstHelper.state.get(m.uuid)).toEqual(USED);
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
		expect(m.dstHelper.kept.has(m.uuid)).toBe(false);
		expect(lines.join("\n")).toMatch(
			/staged UEFI and TPM files of mv-1 on box 1 stay/,
		);
		// no dead end: a later stage on that box is not refused because of them
		await m.dstHelper.helper.call(
			"vm.firmware.write",
			{ name: MV, uuid: m.uuid, step: "stage", ...ORIGINAL },
			{ signal: new AbortController().signal },
		);
	});

	// Settle only: the rig calls the move stuck. With both boxes answering the recovery closes such a move itself before Settle is
	// offered, and what it does with the staged files is tested below.
	test("Settle over a running copy is refused and deletes nothing, also when the first box was set up again (no disk, no UEFI or TPM files)", async () => {
		await cutInCommit(2);
		await m.src.deleteVolume("neo-vms", DISK);
		m.srcHelper.state.set(m.uuid, { nvram: null, tpm: null }, MV);
		await copyRuns();
		await expect(trySettle("forget")).rejects.toThrow(/is running/);
		expect(rowOf().state).toBe("moving");
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
	});

	test("a power cut took the staged files and the first box still has the originals: they are staged again before the row goes", async () => {
		await cutInCommit(2);
		await m.src.deleteVolume("neo-vms", DISK);
		await m.dstHelper.helper.call(
			"vm.firmware.write",
			{ name: MV, uuid: m.uuid, step: "discard" },
			{ signal: new AbortController().signal },
		);
		expect(m.dstHelper.staged.has(m.uuid)).toBe(false);
		await settle("forget");
		expect(m.dstHelper.state.get(m.uuid)).toEqual(ORIGINAL);
		expect(sideFiles()).toBe(false);
	});

	test("no box defines the machine and it cannot be put back: the row goes, the files stay as files", async () => {
		await cutInCommit(2);
		await m.dst.retire(MV);
		await m.src.deleteVolume("neo-vms", DISK);
		await settle("forget");
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
	});

	test("the box of the copy is gone for good after a failed settle: the owner still gets out, nothing is asked of it", async () => {
		await cutInCommit(2);
		await m.src.deleteVolume("neo-vms", DISK);
		refuseCommit("the disk of box 2 is broken");
		await expect(trySettle("forget")).rejects.toThrow(/could not be finished/);
		boxTwoGone();
		const calls = m.dstHelper.steps.length;
		await settle("forget", m.dstBox);
		expect(m.dstHelper.steps).toHaveLength(calls);
		expect(m.rig.machines.isReserved(MV)).toBe(false);
	});
});

// The same rule when the first box answers: what was staged is deleted only while that box can still show the original's own files.
describe("a copy that ran, and the first box cannot show the original's UEFI and TPM files any more", () => {
	async function recoverKeepingStaged(): Promise<void> {
		const lines: string[] = [];
		m.startDeps.log = (line) => lines.push(line);
		await restartedRecovery(m).recover(rowOf());
		expect(rowOf().state).toBe("kept");
		expect(m.dstHelper.state.get(m.uuid)).toEqual(USED);
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
		expect(m.dstHelper.kept.has(m.uuid)).toBe(false);
		expect(lines.join("\n")).toMatch(
			/staged UEFI and TPM files of mv-1 on box 2 stay/,
		);
	}

	test.each(["still runs", "ran and is off again"])(
		"the files are gone and the copy %s: the recovery closes the move and keeps the staged files",
		async (how) => {
			await cutInCommit(2);
			m.srcHelper.state.set(m.uuid, { nvram: null, tpm: null }, MV);
			await copyRuns();
			if (how !== "still runs") await copyStops();
			await recoverKeepingStaged();
		},
	);

	test("a Secure Boot machine without a TPM whose UEFI file is gone: the staged one stays", async () => {
		await cutInCommit(1, {
			secureBoot: true,
			firmware: { nvram: NVRAM, tpm: null },
		});
		expect((await m.dst.get(MV))?.firmware).toBe("uefi-secure");
		m.srcHelper.state.set(m.uuid, { nvram: null, tpm: null }, MV);
		const own = { nvram: USED.nvram, tpm: null };
		m.dstHelper.state.set(m.uuid, own, MV);
		await m.dst.power(MV, "start");
		m.dstHelper.running(MV, true);
		await restartedRecovery(m).recover(rowOf());
		expect(rowOf().state).toBe("kept");
		expect(m.dstHelper.state.get(m.uuid)).toEqual(own);
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
	});

	test("only the TPM state is gone from the first box: the staged files stay", async () => {
		await cutInCommit(2, { tpm: true });
		m.srcHelper.state.set(m.uuid, { nvram: NVRAM, tpm: null }, MV);
		await copyRuns();
		await recoverKeepingStaged();
	});

	test("the first box fails to read them: the move is closed and the staged files stay", async () => {
		await cutInCommit(2);
		m.srcHelper.before.read = () => {
			throw new NeoError("INTERNAL", "the helper could not read");
		};
		await copyRuns();
		await recoverKeepingStaged();
	});

	test("the first box is away for that question: the row stays open and nothing is deleted", async () => {
		await cutInCommit(2);
		m.srcHelper.before.read = () => {
			throw new NeoError("UNAVAILABLE", "the box is away");
		};
		await copyRuns();
		await expect(restartedRecovery(m).recover(rowOf())).resolves.toBe(
			"waiting",
		);
		expect(rowOf().state).toBe("moving");
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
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
