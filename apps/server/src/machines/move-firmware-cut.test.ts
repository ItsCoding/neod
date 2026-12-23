import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { b64 } from "../backups/box-test-helper.js";
import { finished } from "../backups/test-rig.js";
import {
	liveRecovery,
	type MoveRig,
	MV,
	moveRig,
	NVRAM,
	restartedRecovery,
	TPM,
} from "./move-rig.js";

// The firmware steps of a move, each cut off at every file operation of the helper (second box, phase 2, merge of milestone 2 into 3).
// The helper of box 2 is the real firmware module (`box-test-helper.ts`); its `cut` makes the helper process die at the nth file operation
// of the next call of a step. What the move has to do about it, step by step:
//
//   step      cut off, the box answers again soon     the panel dies (the job is gone)            the box stays away (the job gives up)
//   stage     the same call, run again, ends it       recovery: undo, `revert` removes the files  recovery: undo, `revert`
//   commit    the same call, run again, ends it       recovery: `finishMove` commits again        recovery: undo, `revert` puts the old state back
//   settle    the same call, run again, ends it       recovery: `finishMove` settles              recovery: undo, `revert` puts the old state back
//   revert    the same call, run again, ends it       (a pass is cut off: the next one runs it)   the next pass runs it again

let m: MoveRig;
afterEach(async () => {
	await m?.dispose();
});

const MAX_CUTS = 16;
/** What a guest writes when it runs on the target. */
const USED = {
	nvram: b64("NVRAM-WRITTEN-BY-THE-GUEST"),
	tpm: [{ name: "tpm2-00.permall", data: b64("TPM-KEY-MADE-SINCE") }],
};

const defined = async () => ({
	source: (await m.src.get(MV)) !== null,
	target: (await m.dst.get(MV)) !== null,
});
const rowOf = () => {
	const row = m.rig.machines.originals.get(m.uuid);
	if (!row) throw new Error("the move has no row");
	return row;
};
const noSideFiles = () => {
	expect(m.dstHelper.staged.has(m.uuid)).toBe(false);
	expect(m.dstHelper.kept.has(m.uuid)).toBe(false);
};
/** The original's UEFI and TPM state on its own box is never touched by a move. */
const sourceUntouched = () => {
	expect(m.srcHelper.steps).toEqual([]);
	expect(m.srcHelper.state.get(m.uuid)).toEqual({ nvram: NVRAM, tpm: TPM });
};
const armCut = (
	step: string,
	at: number,
	ends: "hang" | "away",
	awayMs: number,
) => Object.assign(m.dstHelper.cut, { step, at, ends, awayMs });
const boxBack = () => {
	m.dstHelper.down.value = false;
};
/** Waits until the cut has fired (the job is then stuck or failing) or the job has ended without it. */
async function fired(jobId: string): Promise<boolean> {
	for (let i = 0; i < 600; i++) {
		if (m.dstHelper.cut.fired > 0) return true;
		const view = m.rig.jobs.get(jobId);
		if (view && ["succeeded", "failed", "cancelled"].includes(view.state))
			return m.dstHelper.cut.fired > 0;
		await new Promise((r) => setTimeout(r, 10));
	}
	return m.dstHelper.cut.fired > 0;
}
/** A hook that makes the next call of a step fail with an error that is no answer of an away box. */
const failOnce = (step: string, then?: () => void) => {
	let done = false;
	m.dstHelper.before[step] = () => {
		if (done) return;
		done = true;
		then?.();
		throw new NeoError("INTERNAL", "injected failure");
	};
};

describe("each firmware step cut off at every file operation, the box back soon: the same call, run again, ends it", () => {
	test.each(["stage", "commit", "settle"])("%s", async (step) => {
		let reached = 0;
		for (let n = 1; n <= MAX_CUTS; n++) {
			m = await moveRig();
			armCut(step, n, "away", 30);
			const job = await m.move();
			const view = await finished(m.rig.jobs, job.jobId);
			const cut = m.dstHelper.cut.fired > 0;
			if (cut) {
				reached += 1;
				expect(view.state, `cut ${n}: ${view.message}`).toBe("succeeded");
				expect(await defined(), `cut ${n}`).toEqual({
					source: false,
					target: true,
				});
				expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
					state: "kept",
				});
				expect(m.dstHelper.state.get(m.uuid), `cut ${n}`).toEqual({
					nvram: NVRAM,
					tpm: TPM,
				});
				noSideFiles();
				sourceUntouched();
			}
			await m.dispose();
			if (!cut) break;
		}
		// stage writes 2 files, commit moves 2 old and 2 new, settle removes the markers: every step has several file operations
		expect(reached).toBeGreaterThanOrEqual(2);
	});

	test("revert (after a failed commit)", async () => {
		let reached = 0;
		for (let n = 1; n <= MAX_CUTS; n++) {
			m = await moveRig();
			failOnce("commit");
			armCut("revert", n, "away", 30);
			const job = await m.move();
			const view = await finished(m.rig.jobs, job.jobId);
			const cut = m.dstHelper.cut.fired > 0;
			if (cut) {
				reached += 1;
				expect(view.state, `cut ${n}`).toBe("failed");
				// undone: the machine is on its box, nothing of the move is left on the target
				expect(await defined(), `cut ${n}`).toEqual({
					source: true,
					target: false,
				});
				expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
				expect(m.dstHelper.state.get(m.uuid)).toBeUndefined();
				noSideFiles();
				sourceUntouched();
			}
			await m.dispose();
			if (!cut) break;
		}
		expect(reached).toBeGreaterThanOrEqual(1);
	});
});

describe("the panel dies at every file operation of a firmware step: the recovery decides by what the box says", () => {
	test("stage: the move is undone, `revert` removes the staged files", async () => {
		let reached = 0;
		for (let n = 1; n <= MAX_CUTS; n++) {
			m = await moveRig();
			armCut("stage", n, "hang", 0);
			const job = await m.move();
			const cut = await fired(job.jobId);
			if (cut) {
				reached += 1;
				await restartedRecovery(m).sweep();
				expect(await defined(), `cut ${n}`).toEqual({
					source: true,
					target: false,
				});
				expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
				expect(m.dstHelper.state.get(m.uuid)).toBeUndefined();
				noSideFiles();
				sourceUntouched();
			}
			await m.dispose();
			if (!cut) break;
		}
		expect(reached).toBeGreaterThanOrEqual(2);
	});

	test.each(["commit", "settle"])(
		"%s: the move is finished, `commit` runs again and `settle` ends it",
		async (step) => {
			let reached = 0;
			for (let n = 1; n <= MAX_CUTS; n++) {
				m = await moveRig();
				armCut(step, n, "hang", 0);
				const job = await m.move();
				const cut = await fired(job.jobId);
				if (cut) {
					reached += 1;
					await restartedRecovery(m).sweep();
					expect(await defined(), `cut ${n}`).toEqual({
						source: false,
						target: true,
					});
					expect(
						m.rig.machines.originals.get(m.uuid),
						`cut ${n}`,
					).toMatchObject({ state: "kept" });
					expect(m.dstHelper.state.get(m.uuid), `cut ${n}`).toEqual({
						nvram: NVRAM,
						tpm: TPM,
					});
					noSideFiles();
					sourceUntouched();
				}
				await m.dispose();
				if (!cut) break;
			}
			expect(reached).toBeGreaterThanOrEqual(2);
		},
	);
});

describe("the box stays away after a cut: the undo puts the old state back, and nothing keeps files without an owner", () => {
	test.each(["commit", "settle"])(
		"%s cut off, the job gives up: the row stays, and when the box is back the recovery reverts and defines the original",
		async (step) => {
			let reached = 0;
			for (let n = 1; n <= MAX_CUTS; n++) {
				m = await moveRig();
				armCut(step, n, "away", 1500);
				const job = await m.move();
				const view = await finished(m.rig.jobs, job.jobId);
				const cut = m.dstHelper.cut.fired > 0;
				if (cut) {
					reached += 1;
					expect(view.state, `cut ${n}`).toBe("failed");
					// the row owns what the commit kept: it is still there, and the copy is not deleted before its state is put back
					expect(
						m.rig.machines.originals.get(m.uuid),
						`cut ${n}`,
					).not.toBeNull();
					boxBack();
					await liveRecovery(m).sweep();
					expect(await defined(), `cut ${n}`).toEqual({
						source: true,
						target: false,
					});
					expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
					// A settle that was cut off has deleted the markers of files that were not there before: those live files belong to
					// the machine on the target, and libvirt takes them with it when the undo deletes the machine (`undefine --nvram
					// --tpm`; the mock driver has no files of its own to take). Only a commit's state is put back by the helper.
					if (step === "commit")
						expect(m.dstHelper.state.get(m.uuid)).toBeUndefined();
					noSideFiles();
					sourceUntouched();
				}
				await m.dispose();
				if (!cut) break;
			}
			expect(reached).toBeGreaterThanOrEqual(2);
		},
	);

	test("the revert is cut off too: the next pass runs it again from where it stopped", async () => {
		let reached = 0;
		for (let n = 1; n <= MAX_CUTS; n++) {
			m = await moveRig();
			// a commit cut off after it set the first old file aside (the kept file is what a revert has to put back)
			armCut("commit", 5, "away", 1500);
			const job = await m.move();
			await finished(m.rig.jobs, job.jobId);
			expect(m.dstHelper.cut.fired).toBe(1);
			expect(
				m.dstHelper.kept.has(m.uuid) || m.dstHelper.staged.has(m.uuid),
			).toBe(true);
			boxBack();
			armCut("revert", n, "away", 1500);
			const recovery = liveRecovery(m);
			await recovery.sweep();
			const cut = m.dstHelper.cut.fired > 1;
			if (cut) {
				reached += 1;
				// the first pass could not end it: the row stays, the copy is not deleted
				expect(m.rig.machines.originals.get(m.uuid), `cut ${n}`).not.toBeNull();
				boxBack();
				await recovery.sweep();
			}
			expect(await defined(), `cut ${n}`).toEqual({
				source: true,
				target: false,
			});
			expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
			expect(m.dstHelper.state.get(m.uuid)).toBeUndefined();
			noSideFiles();
			sourceUntouched();
			await m.dispose();
			if (!cut) break;
		}
		expect(reached).toBeGreaterThanOrEqual(1);
	});
});

describe("a failure after a complete commit", () => {
	test("settle fails for good: the undo's revert puts the old state back (expect = what the commit wrote, was = nothing)", async () => {
		m = await moveRig();
		failOnce("settle");
		const job = await m.move();
		const view = await finished(m.rig.jobs, job.jobId);
		expect(view.state).toBe("failed");
		expect(await defined()).toEqual({ source: true, target: false });
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(m.dstHelper.state.get(m.uuid)).toBeUndefined();
		noSideFiles();
		sourceUntouched();
	});

	test("the copy has run since its state was written: a revert would replace the guest's state, so the move stands and the original is kept", async () => {
		m = await moveRig();
		failOnce("settle", () => m.dstHelper.state.set(m.uuid, USED, MV));
		const job = await m.move();
		const view = await finished(m.rig.jobs, job.jobId);
		expect(view.state).toBe("failed");
		// nothing of the guest's was replaced or deleted; the machine is on the target, the original is kept, the row is closed
		expect(await defined()).toEqual({ source: false, target: true });
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "kept",
		});
		expect(m.dstHelper.state.get(m.uuid)).toEqual(USED);
		// I-2: what the commit kept beside the guest's files goes too (nothing would ever look at it again)
		noSideFiles();
	});

	test("a settle that is not answered keeps the row: the recovery runs it, and only then is the move closed", async () => {
		m = await moveRig();
		// the panel dies after the commit; the box refuses the first settle of the recovery
		armCut("settle", 1, "hang", 0);
		const job = await m.move();
		expect(await fired(job.jobId)).toBe(true);
		expect(m.dstHelper.kept.has(m.uuid)).toBe(true);
		const recovery = restartedRecovery(m);
		m.dstHelper.reject.push({
			step: "settle",
			error: new NeoError("INTERNAL", "the helper refused"),
		});
		await expect(recovery.recover(rowOf())).rejects.toThrow(/refused/);
		m.dstHelper.reject.length = 0;
		// not closed: the row owns the kept files
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "moving",
		});
		expect(m.dstHelper.kept.has(m.uuid)).toBe(true);
		await recovery.recover(rowOf());
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "kept",
		});
		noSideFiles();
		expect(m.dstHelper.state.get(m.uuid)).toEqual({ nvram: NVRAM, tpm: TPM });
	});
});
