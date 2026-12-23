import { type BoxId, NeoError } from "@neo/shared";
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
import {
	planStuckMove,
	settleStuckMove,
	startMove,
	startOriginalDelete,
} from "./move-start.js";

// A UEFI or TPM machine moves to the other box, its original is deleted (or a twin is settled), and months later it moves back
// (full review of PR #29, I-3). The first box still holds the files the deleted original left in libvirt's folders, and no machine there
// owns them. The move records what the target's files hold before it stages (`firmware_before` of the row): a commit replaces exactly
// that, and a cut or an undo puts exactly that back. Files that belong to a machine that IS defined on the target are still refused
// (`move-back.test.ts`).

let m: MoveRig;
afterEach(async () => {
	await m?.dispose();
});

type State = {
	nvram: string | null;
	tpm: { name: string; data: string }[] | null;
};
type Helper = MoveRig["h1"];

const KINDS: { kind: string; firmware: State; used: State }[] = [
	{
		kind: "UEFI",
		firmware: { nvram: NVRAM, tpm: null },
		used: { nvram: b64("NVRAM-WRITTEN-ON-THE-OTHER-BOX"), tpm: null },
	},
	{
		kind: "TPM",
		firmware: { nvram: null, tpm: TPM },
		used: {
			nvram: null,
			tpm: [
				{ name: "tpm2-00.permall", data: b64("TPM-WRITTEN-ON-THE-OTHER-BOX") },
			],
		},
	},
];
/** What the machine writes while it runs on the box it was moved to (both kinds of files). */
const USED: State = {
	nvram: b64("NVRAM-WRITTEN-ON-BOX-1"),
	tpm: [{ name: "tpm2-00.permall", data: b64("TPM-WRITTEN-ON-BOX-1") }],
};

const noSideFiles = (h: Helper) => {
	expect(h.staged.has(m.uuid)).toBe(false);
	expect(h.kept.has(m.uuid)).toBe(false);
};
const disks = async (vm: MoveRig["src"]) =>
	(await vm.volumes("neo-vms")).map((v) => v.name);
async function moveTo(to: BoxId) {
	await m.rig.machines.refresh();
	const job = await startMove(m.startDeps, { name: MV, to, backup: false });
	const view = await finished(m.rig.jobs, job.jobId);
	expect(view.state, view.message).toBe("succeeded");
}
async function deleteTheOriginal() {
	await startOriginalDelete(m.startDeps, { uuid: m.uuid });
	expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
}
/** The machine defined on both boxes (the original was defined again), settled by keeping the one on `keep`. */
async function twinSettled(keep: BoxId) {
	const row = m.rig.machines.originals.get(m.uuid);
	await m.src.defineXml(row?.xml ?? "", "create");
	m.rig.machines.originals.update(m.uuid, { state: "moving" });
	const plan = await planStuckMove(m.startDeps, { uuid: m.uuid });
	await settleStuckMove(m.startDeps, {
		uuid: m.uuid,
		choice: `keep:${keep}` as never,
		seen: plan.seen,
	});
}

describe("move there, delete the original, move back", () => {
	test.each(KINDS)("$kind", async ({ firmware, used }) => {
		m = await moveRig({ firmware });
		await moveTo(m.dstBox);
		// it runs on box 2 and writes its own state there
		m.dstHelper.state.set(m.uuid, used);
		await deleteTheOriginal();
		// what the deleted original left in libvirt's folders on box 1: no machine owns it
		expect(m.srcHelper.state.get(m.uuid)).toEqual(firmware);
		await moveTo("local");
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		expect(await m.dst.get(MV)).toBeNull();
		// the machine's state replaced the stale files, and nothing is left beside them
		expect(m.srcHelper.state.get(m.uuid)).toEqual(used);
		noSideFiles(m.srcHelper);
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "kept",
			fromBox: m.dstBox,
			toBox: "local",
		});
	});
});

describe("after Settle of a machine on two boxes", () => {
	test.each(KINDS)(
		"$kind: keep the one on box 2, delete the original, move back to box 1",
		async ({ firmware, used }) => {
			m = await moveRig({ firmware });
			await moveTo(m.dstBox);
			await twinSettled(m.dstBox);
			expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
				state: "kept",
			});
			m.dstHelper.state.set(m.uuid, used);
			await deleteTheOriginal();
			expect(m.srcHelper.state.get(m.uuid)).toEqual(firmware);
			await moveTo("local");
			expect(m.srcHelper.state.get(m.uuid)).toEqual(used);
			noSideFiles(m.srcHelper);
		},
	);

	test.each(KINDS)(
		"$kind: keep the one on box 1, then move to box 2 again (the dropped copy's files are still there)",
		async ({ firmware, used }) => {
			m = await moveRig({ firmware });
			await moveTo(m.dstBox);
			// the copy wrote its own state before it was dropped
			m.dstHelper.state.set(m.uuid, used);
			await twinSettled("local");
			expect(await m.dst.get(MV)).toBeNull();
			expect(m.dstHelper.state.get(m.uuid)).toEqual(used);
			// the settle deletes nothing: the owner removes the dropped copy's disk, as the check of the next move asks
			await m.dst.deleteVolume("neo-vms", `${MV}-disk0.qcow2`);
			await moveTo(m.dstBox);
			expect(m.dstHelper.state.get(m.uuid)).toEqual(firmware);
			noSideFiles(m.dstHelper);
		},
	);
});

// The move back goes to box 2 here (the machine started there), so that box 2's helper can be cut off as in `move-firmware-cut.test.ts`.
describe("a cut at each firmware step of the move back", () => {
	const MAX_CUTS = 16;
	/** What the deleted original left on box 2: the move back must replace exactly this, and an undo must put exactly this back. */
	const RECORDED: State = { nvram: NVRAM, tpm: TPM };

	async function thereAndDeleted() {
		m = await moveRig({ onBox2: true });
		await moveTo("local");
		m.h1.state.set(m.uuid, USED);
		await deleteTheOriginal();
		expect(m.h2.state.get(m.uuid)).toEqual(RECORDED);
		await m.rig.machines.refresh();
	}
	const moveBack = () =>
		startMove(m.startDeps, { name: MV, to: m.box.id, backup: false });
	const armCut = (
		step: string,
		at: number,
		ends: "hang" | "away",
		awayMs: number,
	) => Object.assign(m.h2.cut, { step, at, ends, awayMs });
	const onBox = async () => ({
		one: (await m.local.get(MV)) !== null,
		two: (await m.box.driver.get(MV)) !== null,
	});
	async function fired(jobId: string): Promise<boolean> {
		for (let i = 0; i < 600; i++) {
			if (m.h2.cut.fired > 0) return true;
			const view = m.rig.jobs.get(jobId);
			if (view && ["succeeded", "failed", "cancelled"].includes(view.state))
				return m.h2.cut.fired > 0;
			await new Promise((r) => setTimeout(r, 10));
		}
		return m.h2.cut.fired > 0;
	}

	test.each(["stage", "commit", "settle"])(
		"%s cut off, box 2 back soon: the same call ends it, box 2 holds the machine's state",
		async (step) => {
			let reached = 0;
			for (let n = 1; n <= MAX_CUTS; n++) {
				await thereAndDeleted();
				armCut(step, n, "away", 30);
				const view = await finished(m.rig.jobs, (await moveBack()).jobId);
				const cut = m.h2.cut.fired > 0;
				if (cut) {
					reached += 1;
					expect(view.state, `cut ${n}: ${view.message}`).toBe("succeeded");
					expect(await onBox(), `cut ${n}`).toEqual({ one: false, two: true });
					expect(m.h2.state.get(m.uuid), `cut ${n}`).toEqual(USED);
					noSideFiles(m.h2);
				}
				await m.dispose();
				if (!cut) break;
			}
			expect(reached).toBeGreaterThanOrEqual(2);
		},
	);

	test.each(["stage", "commit"])(
		"%s cut off, box 2 stays away and the job gives up: the undo puts exactly the recorded state back",
		async (step) => {
			let reached = 0;
			for (let n = 1; n <= MAX_CUTS; n++) {
				await thereAndDeleted();
				armCut(step, n, "away", 1500);
				const view = await finished(m.rig.jobs, (await moveBack()).jobId);
				const cut = m.h2.cut.fired > 0;
				if (cut) {
					reached += 1;
					expect(view.state, `cut ${n}`).toBe("failed");
					m.h2.down.value = false;
					await liveRecovery(m).sweep();
					expect(await onBox(), `cut ${n}`).toEqual({ one: true, two: false });
					expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
					expect(m.h2.state.get(m.uuid), `cut ${n}`).toEqual(RECORDED);
					noSideFiles(m.h2);
					// the copy is only retired here (its files are not its own), so its disk has to go by itself; the original's stays
					expect(await disks(m.src), `cut ${n}`).toEqual([]);
					expect(await disks(m.dst), `cut ${n}`).toEqual([`${MV}-disk0.qcow2`]);
					expect(m.h1.state.get(m.uuid)).toEqual(USED);
				}
				await m.dispose();
				if (!cut) break;
			}
			expect(reached).toBeGreaterThanOrEqual(2);
		},
	);

	test("settle cut off, box 2 stays away and the job gives up: the undo leaves no side files and the machine on box 1", async () => {
		// `settle` deletes the kept old state by design: what it deleted before the cut cannot be put back (see the report)
		let reached = 0;
		for (let n = 1; n <= MAX_CUTS; n++) {
			await thereAndDeleted();
			armCut("settle", n, "away", 1500);
			const view = await finished(m.rig.jobs, (await moveBack()).jobId);
			const cut = m.h2.cut.fired > 0;
			if (cut) {
				reached += 1;
				expect(view.state, `cut ${n}`).toBe("failed");
				m.h2.down.value = false;
				await liveRecovery(m).sweep();
				expect(await onBox(), `cut ${n}`).toEqual({ one: true, two: false });
				expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
				noSideFiles(m.h2);
				expect(m.h1.state.get(m.uuid)).toEqual(USED);
			}
			await m.dispose();
			if (!cut) break;
		}
		expect(reached).toBeGreaterThanOrEqual(1);
	});

	test("stage: the panel dies, the recovery undoes and the recorded state is there", async () => {
		let reached = 0;
		for (let n = 1; n <= MAX_CUTS; n++) {
			await thereAndDeleted();
			armCut("stage", n, "hang", 0);
			const cut = await fired((await moveBack()).jobId);
			if (cut) {
				reached += 1;
				await restartedRecovery(m).sweep();
				expect(await onBox(), `cut ${n}`).toEqual({ one: true, two: false });
				expect(m.h2.state.get(m.uuid), `cut ${n}`).toEqual(RECORDED);
				noSideFiles(m.h2);
			}
			await m.dispose();
			if (!cut) break;
		}
		expect(reached).toBeGreaterThanOrEqual(2);
	});

	test.each(["commit", "settle"])(
		"%s: the panel dies, the recovery finishes the move over the recorded state",
		async (step) => {
			let reached = 0;
			for (let n = 1; n <= MAX_CUTS; n++) {
				await thereAndDeleted();
				armCut(step, n, "hang", 0);
				const cut = await fired((await moveBack()).jobId);
				if (cut) {
					reached += 1;
					await restartedRecovery(m).sweep();
					expect(await onBox(), `cut ${n}`).toEqual({ one: false, two: true });
					expect(
						m.rig.machines.originals.get(m.uuid),
						`cut ${n}`,
					).toMatchObject({
						state: "kept",
					});
					expect(m.h2.state.get(m.uuid), `cut ${n}`).toEqual(USED);
					noSideFiles(m.h2);
				}
				await m.dispose();
				if (!cut) break;
			}
			expect(reached).toBeGreaterThanOrEqual(2);
		},
	);

	test("revert (after a failed commit), cut off and run again: exactly the recorded state", async () => {
		let reached = 0;
		for (let n = 1; n <= MAX_CUTS; n++) {
			await thereAndDeleted();
			let failed = false;
			m.h2.before.commit = () => {
				if (failed) return;
				failed = true;
				throw new NeoError("INTERNAL", "injected failure");
			};
			armCut("revert", n, "away", 30);
			const view = await finished(m.rig.jobs, (await moveBack()).jobId);
			const cut = m.h2.cut.fired > 0;
			if (cut) {
				reached += 1;
				expect(view.state, `cut ${n}`).toBe("failed");
				expect(await onBox(), `cut ${n}`).toEqual({ one: true, two: false });
				expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
				expect(m.h2.state.get(m.uuid), `cut ${n}`).toEqual(RECORDED);
				noSideFiles(m.h2);
			}
			await m.dispose();
			if (!cut) break;
		}
		expect(reached).toBeGreaterThanOrEqual(1);
	});
});
