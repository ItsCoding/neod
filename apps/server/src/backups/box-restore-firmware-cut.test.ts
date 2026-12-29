import { NeoError, type RestoreInput } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	dropFirmwarePending,
	readFirmwarePending,
	writeFirmwarePending,
} from "../jobs/firmware-pending.js";
import {
	b64,
	boxHelper,
	boxRig,
	type FirmwareState,
	NAME,
	NVRAM,
	OLD_NVRAM,
	OLD_TPM,
	TARGET,
	TPM,
} from "./box-test-helper.js";
import { startRestore } from "./restore.js";
import { finished, makeRig, type Rig } from "./test-rig.js";

// Fix round 4 (review-m2-fix3 N-1, N-2): the helper is cut off at every single file operation of every step a restore and the check
// send, on box 1 and on box 2, and the check then ends in the right state, never saying that a machine "has run since" when a
// half-done step is the cause. And the owner's two choices on the Home item of a restore that neo leaves as it is.

// A case runs a whole restore for each cut: up to 28 s on a machine that does nothing else, close to the usual limit of 30 s.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/** One machine on one box, its helper being the real firmware module on a test folder (`box-test-helper.ts`). */
interface Side {
	name: string;
	uuid: string;
	box: string;
	rig: Rig;
	bh: ReturnType<typeof boxHelper>;
	vm: Rig["vm"];
	pool: string;
	oldDisk: string;
	/** Backs the machine up (its state is then BACKED) and gives it the state of OLD. */
	backup(): Promise<string>;
	dispose(): Promise<void>;
}
const OLD_DISK = `${NAME}-disk0.qcow2`;
const BACKED: FirmwareState = { nvram: NVRAM, tpm: TPM };
const OLD: FirmwareState = { nvram: OLD_NVRAM, tpm: OLD_TPM };
const USED: FirmwareState = {
	nvram: b64("NVRAM-WRITTEN-BY-THE-GUEST"),
	tpm: [{ name: "tpm2-00.permall", data: b64("TPM-KEY-MADE-SINCE") }],
};

async function box2(): Promise<Side> {
	const b = await boxRig();
	return {
		name: NAME,
		uuid: b.uuid,
		box: b.th.box.id,
		rig: b.rig,
		bh: b.bh,
		vm: b.th.box.vm as never,
		pool: "neo-vms",
		oldDisk: OLD_DISK,
		backup: async () => (await b.backup()).id,
		dispose: () => b.dispose(),
	};
}

/** Box 1: the mock host of the rig, whose helper answers `vm.firmware.*` with the real module. */
async function box1(): Promise<Side> {
	const rig = await makeRig();
	const bh = boxHelper();
	const local = rig.helper.call.bind(rig.helper) as (
		...a: unknown[]
	) => Promise<unknown>;
	rig.helper.call = ((op: string, args: unknown, ...rest: unknown[]) =>
		op.startsWith("vm.firmware.")
			? bh.helper.call(op, args, { signal: new AbortController().signal })
			: local(op, args, ...rest)) as never;
	const name = "haos";
	const detail = await rig.vm.get(name);
	const disk = detail?.disks[0];
	if (!detail || !disk?.pool || !disk.volume) throw new Error("no haos");
	bh.state.set(detail.id, BACKED, name);
	return {
		name,
		uuid: detail.id,
		box: "local",
		rig,
		bh,
		vm: rig.vm,
		pool: disk.pool,
		oldDisk: disk.volume,
		async backup() {
			const started = await rig.backups.run({ name, target: TARGET });
			const view = await finished(rig.jobs, started.jobId);
			if (view.state !== "succeeded")
				throw new Error(`the backup failed: ${view.message}`);
			bh.state.set(detail.id, OLD);
			return started.backupId;
		},
		async dispose() {
			rig.dispose();
			bh.dispose();
		},
	};
}

const SIDES = [
	["box 2", box2],
	["box 1", box1],
] as const;

let s: Side | null = null;
afterEach(async () => {
	await s?.dispose();
	s = null;
});

const overwriteInput = (side: Side, backupId: string) =>
	({
		backupId,
		mode: "overwrite",
		confirmName: side.name,
		safetySnapshot: false,
		opId: crypto.randomUUID(),
	}) as RestoreInput;
const notices = (side: Side) =>
	side.rig.backups
		.attention()
		.filter((a) => a.id.startsWith("restore-firmware:"));
const pendingOf = (side: Side, jobId: string) =>
	readFirmwarePending(side.rig.jobs.dirOf(jobId));
/** The process that held the machine for the killed job is gone (a restart): its holds and the names it reserved go with it. */
const restarted = (side: Side) => {
	const machines = side.rig.machines as unknown as {
		holds: Map<string, unknown>;
		reserved: Map<string, unknown>;
	};
	machines.holds.clear();
	machines.reserved.clear();
};
const removeOldDisk = async (side: Side) => {
	await side.rig.backups.recoverOldDisks();
	await side.rig.backups.removeOldDisk(
		side.box as never,
		side.pool as never,
		side.oldDisk,
	);
};
/** The owner runs the machine for a while: its firmware files change, and it is stopped again. */
const ownerRuns = (side: Side) => {
	side.bh.running(side.name, true);
	side.bh.state.set(side.uuid, USED);
	side.bh.running(side.name, false);
};

/**
 * A restore over the machine whose helper dies at the `nth` file operation of `step`, and the panel with it (no answer comes, the
 * jobs are stopped, the holds are gone). `fired` is false when the step has fewer operations: then the restore just ran.
 */
async function cutJob(
	side: Side,
	input: RestoreInput,
	step: string,
	nth: number,
): Promise<{ jobId: string; fired: boolean }> {
	Object.assign(side.bh.cut, { step, at: nth, ends: "hang", fired: 0 });
	const started = await startRestore(side.rig.backups, input);
	await vi.waitFor(
		() => {
			const state = side.rig.jobs.get(started.jobId)?.state ?? "";
			expect(
				side.bh.cut.fired > 0 ||
					["succeeded", "failed", "interrupted"].includes(state),
			).toBe(true);
		},
		{ timeout: 10_000 },
	);
	const fired = side.bh.cut.fired > 0;
	side.bh.cut.at = 0;
	if (fired) {
		await side.rig.jobs.stop();
		restarted(side);
	}
	return { jobId: started.jobId, fired };
}

/** Runs `one(nth)` for nth = 1, 2, ... on a new machine each time until a run has no cut; returns how many cuts there were. */
async function forEveryCut(
	make: () => Promise<Side>,
	one: (side: Side, nth: number) => Promise<boolean>,
): Promise<number> {
	for (let nth = 1; nth < 30; nth++) {
		s = await make();
		const cut = await one(s, nth);
		await s.dispose();
		s = null;
		if (!cut) return nth - 1;
	}
	throw new Error("no end");
}

describe.each(SIDES)(
	"%s: the helper cut off at every file operation",
	(_, make) => {
		test("of the job's stage: the machine is on its old disks, the check removes the staged copy", async () => {
			const cuts = await forEveryCut(make, async (side, nth) => {
				const id = await side.backup();
				const { jobId, fired } = await cutJob(
					side,
					overwriteInput(side, id),
					"stage",
					nth,
				);
				if (!fired) return false;
				await side.rig.backups.recoverFirmware();
				expect(side.bh.state.get(side.uuid), `cut ${nth}`).toEqual(OLD);
				expect(side.bh.staged.size).toBe(0);
				expect(side.bh.kept.size).toBe(0);
				expect(pendingOf(side, jobId)).toBeNull();
				expect(notices(side)).toEqual([]);
				return true;
			});
			// NVRAM and one TPM file: each a leftover removed, then made
			expect(cuts).toBe(4);
		});

		test("of the job's commit: the check finishes it forward and keeps the earlier state while the old disk is there", async () => {
			const cuts = await forEveryCut(make, async (side, nth) => {
				const id = await side.backup();
				const { jobId, fired } = await cutJob(
					side,
					overwriteInput(side, id),
					"commit",
					nth,
				);
				if (!fired) return false;
				await side.rig.backups.recoverFirmware();
				expect(side.bh.state.get(side.uuid), `cut ${nth}`).toEqual(BACKED);
				expect(side.bh.staged.size).toBe(0);
				expect(side.bh.kept.has(side.uuid)).toBe(true);
				// what Home says is the kept copy, never that the machine has run
				expect(notices(side).map((n) => n.title)).toEqual([
					`The earlier UEFI and TPM state of ${side.name} is kept`,
				]);
				await removeOldDisk(side);
				await side.rig.backups.recoverFirmware();
				expect(side.bh.kept.size).toBe(0);
				expect(pendingOf(side, jobId)).toBeNull();
				expect(notices(side)).toEqual([]);
				expect(side.bh.state.get(side.uuid)).toEqual(BACKED);
				return true;
			});
			// NVRAM and one TPM file, each set aside and swapped in
			expect(cuts).toBe(4);
		});

		test("of the job's settle: the check settles it", async () => {
			const cuts = await forEveryCut(make, async (side, nth) => {
				const id = await side.backup();
				const { jobId, fired } = await cutJob(
					side,
					overwriteInput(side, id),
					"settle",
					nth,
				);
				if (!fired) return false;
				await side.rig.backups.recoverFirmware();
				expect(side.bh.state.get(side.uuid), `cut ${nth}`).toEqual(BACKED);
				expect(side.bh.kept.size).toBe(0);
				expect(pendingOf(side, jobId)).toBeNull();
				expect(notices(side)).toEqual([]);
				return true;
			});
			// the copies that are kept aside first (per kind: a folder, the file, a rename, ...), then the two files removed
			expect(cuts).toBe(10);
		});

		test("of the commit of a restore as a new machine: the check finishes it and nothing is kept", async () => {
			const cuts = await forEveryCut(make, async (side, nth) => {
				const id = await side.backup();
				const { jobId, fired } = await cutJob(
					side,
					{
						backupId: id,
						mode: "new",
						name: "again",
						startAfter: false,
						opId: crypto.randomUUID(),
					} as RestoreInput,
					"commit",
					nth,
				);
				if (!fired) return false;
				await side.rig.backups.recoverFirmware();
				const made = (await side.vm.get("again"))?.id as string;
				expect(side.bh.state.get(made), `cut ${nth}`).toEqual(BACKED);
				expect(side.bh.kept.size).toBe(0);
				expect(side.bh.staged.size).toBe(0);
				expect(pendingOf(side, jobId)).toBeNull();
				return true;
			});
			// two markers (unlink + create) and two swaps, then the markers deleted
			expect(cuts).toBe(8);
		});

		test("of the check's commit (the connection breaks): the next check finishes it", async () => {
			const cuts = await forEveryCut(make, async (side, nth) => {
				const id = await side.backup();
				// the panel dies while the job waits for its commit: the check does the commit
				side.bh.hang.push({ step: "commit" });
				const started = await startRestore(
					side.rig.backups,
					overwriteInput(side, id),
				);
				await vi.waitFor(() =>
					expect(side.bh.steps).toContain(`commit:${side.uuid}`),
				);
				await side.rig.jobs.stop();
				restarted(side);
				Object.assign(side.bh.cut, {
					step: "commit",
					at: nth,
					ends: "away",
					awayMs: 0,
					fired: 0,
				});
				await side.rig.backups.recoverFirmware();
				const fired = side.bh.cut.fired > 0;
				side.bh.cut.at = 0;
				await new Promise((r) => setTimeout(r, 5));
				await side.rig.backups.recoverFirmware();
				expect(side.bh.state.get(side.uuid), `cut ${nth}`).toEqual(BACKED);
				expect(side.bh.staged.size).toBe(0);
				expect(notices(side).map((n) => n.title)).toEqual([
					`The earlier UEFI and TPM state of ${side.name} is kept`,
				]);
				expect(pendingOf(side, started.jobId)).not.toBeNull();
				return fired;
			});
			expect(cuts).toBe(4);
		});

		test("of the check's revert (the connection breaks): the next check puts the old state back, never 'has run since'", async () => {
			const cuts = await forEveryCut(make, async (side, nth) => {
				const id = await side.backup();
				const started = await revertLost(side, id);
				Object.assign(side.bh.cut, {
					step: "revert",
					at: nth,
					ends: "away",
					awayMs: 0,
					fired: 0,
				});
				await side.rig.backups.recoverFirmware();
				const fired = side.bh.cut.fired > 0;
				side.bh.cut.at = 0;
				expect(notices(side)).toEqual([]);
				await new Promise((r) => setTimeout(r, 5));
				await side.rig.backups.recoverFirmware();
				expect(side.bh.state.get(side.uuid), `cut ${nth}`).toEqual(OLD);
				expect(side.bh.kept.size).toBe(0);
				expect(side.bh.staged.size).toBe(0);
				expect(pendingOf(side, started)).toBeNull();
				expect(notices(side)).toEqual([]);
				return fired;
			});
			// the copies that are kept aside first (per kind: a folder, the file, a rename, ...), then the two files removed
			expect(cuts).toBe(10);
		});
	},
);

/** The commit is done and its answer lost; the helper then stays away longer than the job waits. The undo puts the old disks back. */
async function revertLost(side: Side, id: string): Promise<string> {
	side.bh.lose.push({
		step: "commit",
		times: 1,
		after: () => {
			side.bh.down.value = true;
		},
	});
	const started = await startRestore(
		side.rig.backups,
		overwriteInput(side, id),
	);
	const view = await finished(side.rig.jobs, started.jobId);
	expect(view.state).toBe("failed");
	expect(view.message).toMatch(/Do not start/);
	expect(side.bh.state.get(side.uuid)).toEqual(BACKED);
	side.bh.down.value = false;
	return started.jobId;
}

describe("box 2 loses power at every file operation of the job's commit and is back while the job waits", () => {
	test("the job finishes the restore by itself", async () => {
		const cuts = await forEveryCut(box2, async (side, nth) => {
			const id = await side.backup();
			Object.assign(side.bh.cut, {
				step: "commit",
				at: nth,
				ends: "away",
				awayMs: 20,
				fired: 0,
			});
			const started = await startRestore(
				side.rig.backups,
				overwriteInput(side, id),
			);
			const view = await finished(side.rig.jobs, started.jobId);
			expect(view.state, `cut ${nth}: ${view.message}`).toBe("succeeded");
			expect(side.bh.state.get(side.uuid)).toEqual(BACKED);
			expect(side.bh.kept.size).toBe(0);
			expect(pendingOf(side, started.jobId)).toBeNull();
			return side.bh.cut.fired > 0;
		});
		expect(cuts).toBe(4);
	});
});

describe.each(SIDES)(
	"%s: the owner's choice on the Home item (N-2)",
	(_, make) => {
		test("ran on its old disks with the backup's state: Put the old state back gives back the state from before; then nothing is left", async () => {
			s = await make();
			const id = await s.backup();
			const jobId = await revertLost(s, id);
			ownerRuns(s);
			await s.rig.backups.recoverFirmware();
			expect(notices(s)).toMatchObject([
				{
					title: `${s.name} runs with the UEFI and TPM state of a backup`,
					action: {
						kind: "restore-firmware",
						jobId,
						machine: s.name,
						back: true,
					},
				},
			]);
			// the typed name must match, and the machine must be stopped
			await expect(
				s.rig.backups.chooseFirmware({
					jobId,
					choice: "back",
					confirmName: "other",
				}),
			).rejects.toMatchObject({ code: "INVALID" });
			s.bh.running(s.name, true);
			await expect(
				s.rig.backups.chooseFirmware({
					jobId,
					choice: "back",
					confirmName: s.name,
				}),
			).rejects.toThrow(/started before neo had finished/);
			s.bh.running(s.name, false);
			expect(s.bh.state.get(s.uuid)).toEqual(USED);
			await s.rig.backups.chooseFirmware({
				jobId,
				choice: "back",
				confirmName: s.name,
			});
			expect(s.bh.state.get(s.uuid)).toEqual(OLD);
			expect(s.bh.kept.size).toBe(0);
			expect(s.bh.staged.size).toBe(0);
			expect(pendingOf(s, jobId)).toBeNull();
			expect(notices(s)).toEqual([]);
			// the machine's hold is given back
			const release = await s.rig.machines.hold(s.name, "restore");
			release();
		});

		test("ran on its old disks with the backup's state: Leave it as it is keeps what the guest wrote and lets the kept copy go", async () => {
			s = await make();
			const id = await s.backup();
			const jobId = await revertLost(s, id);
			ownerRuns(s);
			await s.rig.backups.recoverFirmware();
			await s.rig.backups.chooseFirmware({
				jobId,
				choice: "leave",
				confirmName: s.name,
			});
			expect(s.bh.state.get(s.uuid)).toEqual(USED);
			expect(s.bh.kept.size).toBe(0);
			expect(pendingOf(s, jobId)).toBeNull();
			expect(notices(s)).toEqual([]);
			await s.rig.backups.recoverFirmware();
			expect(notices(s)).toEqual([]);
			// a second click finds nothing left to decide
			await expect(
				s.rig.backups.chooseFirmware({
					jobId,
					choice: "leave",
					confirmName: s.name,
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
		});

		test("ran on the restored disks with its earlier state: only Leave it as it is fits, and it keeps what the guest wrote", async () => {
			s = await make();
			const id = await s.backup();
			s.bh.hang.push({ step: "commit" });
			const started = await startRestore(s.rig.backups, overwriteInput(s, id));
			await vi.waitFor(() =>
				expect(s?.bh.steps).toContain(`commit:${s?.uuid}`),
			);
			await s.rig.jobs.stop();
			restarted(s);
			ownerRuns(s);
			await s.rig.backups.recoverFirmware();
			expect(notices(s)).toMatchObject([
				{ action: { kind: "restore-firmware", back: false } },
			]);
			await expect(
				s.rig.backups.chooseFirmware({
					jobId: started.jobId,
					choice: "back",
					confirmName: s.name,
				}),
			).rejects.toThrow(/does not fit/);
			await s.rig.backups.chooseFirmware({
				jobId: started.jobId,
				choice: "leave",
				confirmName: s.name,
			});
			expect(s.bh.state.get(s.uuid)).toEqual(USED);
			expect(s.bh.staged.size).toBe(0);
			expect(s.bh.kept.size).toBe(0);
			expect(pendingOf(s, started.jobId)).toBeNull();
			expect(notices(s)).toEqual([]);
		});

		test("a choice looks at the facts again first: what neo can finish by itself now is finished, not changed by the choice", async () => {
			s = await make();
			const id = await s.backup();
			const jobId = await revertLost(s, id);
			ownerRuns(s);
			await s.rig.backups.recoverFirmware();
			expect(notices(s)).toHaveLength(1);
			// meanwhile the owner restored the guest's firmware files to what the restore wrote (say, from a snapshot)
			s.bh.state.set(s.uuid, BACKED);
			await s.rig.backups.chooseFirmware({
				jobId,
				choice: "leave",
				confirmName: s.name,
			});
			// the facts say: on the old disks, and the files are the restore's: the old state goes back, as the check would do
			expect(s.bh.state.get(s.uuid)).toEqual(OLD);
			expect(pendingOf(s, jobId)).toBeNull();
		});
	},
);

describe("box 2: an error the check keeps hitting", () => {
	test("becomes a Home item with the owner's choice on the second look, and a restore is not refused for ever", async () => {
		s = await box2();
		const id = await s.backup();
		s.bh.hang.push({ step: "commit" });
		const started = await startRestore(s.rig.backups, overwriteInput(s, id));
		await vi.waitFor(() => expect(s?.bh.steps).toContain(`commit:${s?.uuid}`));
		await s.rig.jobs.stop();
		restarted(s);
		s.bh.reject.push({
			step: "commit",
			error: new NeoError("INTERNAL", "Input/output error"),
		});
		await s.rig.backups.recoverFirmware();
		expect(notices(s)).toEqual([]);
		await s.rig.backups.recoverFirmware();
		expect(notices(s)).toMatchObject([
			{
				title: `neo could not finish the UEFI and TPM state of ${s.name}`,
				action: { kind: "restore-firmware", back: false },
			},
		]);
		expect(notices(s)[0]?.detail).not.toMatch(/has run/);
		// the error itself is in the log, not on Home
		expect(notices(s)[0]?.detail).not.toMatch(/Input\/output/);
		await s.rig.backups.chooseFirmware({
			jobId: started.jobId,
			choice: "leave",
			confirmName: s.name,
		});
		expect(pendingOf(s, started.jobId)).toBeNull();
		expect(s.bh.staged.size).toBe(0);
		expect(s.bh.state.get(s.uuid)).toEqual(OLD);
	});
});

describe("box 2: smaller points of the review", () => {
	test("a Home item does not outlive its note when the note goes while a pass waits for the machine (m-C)", async () => {
		s = await box2();
		const id = await s.backup();
		const jobId = await revertLost(s, id);
		ownerRuns(s);
		await s.rig.backups.recoverFirmware();
		expect(notices(s)).toHaveLength(1);
		// the next pass finds the machine busy, and meanwhile the note is let go (a restore of it, the owner's choice)
		const side = s;
		vi.spyOn(side.rig.machines, "hold").mockImplementationOnce(async () => {
			dropFirmwarePending(side.rig.jobs.dirOf(jobId));
			throw new NeoError("CONFLICT", `${side.name} is busy: restore`);
		});
		await s.rig.backups.recoverFirmware();
		expect(notices(s)).toEqual([]);
	});

	test("old disks that are no pool volumes: a machine off the restored disks gets its old state back, no Home item (m-D)", async () => {
		s = await box2();
		const id = await s.backup();
		const jobId = await revertLost(s, id);
		const note = pendingOf(s, jobId);
		writeFirmwarePending(s.rig.jobs.dirOf(jobId), {
			...(note as NonNullable<typeof note>),
			oldVolumes: [],
		});
		await s.rig.backups.recoverFirmware();
		expect(s.bh.state.get(s.uuid)).toEqual(OLD);
		expect(pendingOf(s, jobId)).toBeNull();
		expect(notices(s)).toEqual([]);
	});
});
