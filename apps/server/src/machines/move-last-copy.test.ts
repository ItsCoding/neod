import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { b64 } from "../backups/box-test-helper.js";
import {
	type MoveRig,
	MV,
	moveRig,
	NVRAM,
	restartedRecovery,
	TPM,
} from "./move-rig.js";
import {
	onlyOnCopy,
	planStuckMove,
	settleStuckMove,
	startMove,
	startOriginalDelete,
} from "./move-start.js";
import { OriginalStore } from "./originals.js";

// The UEFI and TPM files of a machine are never deleted when they are the last copy (follow-up of PR #29). The first box keeps the
// original's files and the move only ever copies them. When that box has lost them, what is on the target (staged or in place) is all
// there is: taking the move back and going back delete nothing then.

let m: MoveRig;
afterEach(async () => {
	await m?.dispose();
});

const DISK = `${MV}-disk0.qcow2`;
const WHOLE = { nvram: NVRAM, tpm: TPM };
const FRESH = {
	nvram: NVRAM,
	tpm: [{ name: "tpm2-00.permall", data: b64("TPM-MADE-BY-A-LATER-START") }],
};
const LOST = [
	["TPM state", { nvram: NVRAM, tpm: null }],
	["UEFI variables", { nvram: null, tpm: TPM }],
] as const;

const rowOf = () => {
	const row = m.rig.machines.originals.get(m.uuid);
	if (!row) throw new Error("the move has no row");
	return row;
};
const names = async (vm: MoveRig["src"]) =>
	(await vm.volumes("neo-vms")).map((v) => v.name);
const until = async (done: () => boolean) => {
	for (let i = 0; i < 600 && !done(); i++)
		await new Promise((r) => setTimeout(r, 10));
	expect(done()).toBe(true);
};

/** The panel dies before the commit touched anything: the copy is defined, the files are staged on the target. */
async function cutBeforeCommit(
	opts: Parameters<typeof moveRig>[0] = {},
): Promise<void> {
	m = await moveRig(opts);
	m.dstHelper.hang.push({ step: "commit" });
	await m.move();
	await until(() => m.dstHelper.steps.includes(`commit:${m.uuid}`));
	expect(await m.dst.get(MV)).not.toBeNull();
	expect(rowOf().state).toBe("moving");
}
const undoing = () =>
	m.rig.machines.originals.update(m.uuid, { state: "undoing" });
const recover = () => restartedRecovery(m).recover(rowOf());

/** Nothing of the copy or of the staged files was deleted and the move is still open. */
async function nothingDeleted(): Promise<void> {
	expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
	expect(await m.dst.get(MV)).toMatchObject({ id: m.uuid });
	expect(await names(m.dst)).toContain(DISK);
	expect(await names(m.src)).toContain(DISK);
	expect(await m.src.get(MV)).toBeNull();
	expect(rowOf().state).toBe("undoing");
}

async function undone(): Promise<void> {
	expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
	expect(await m.dst.get(MV)).toBeNull();
	expect(await names(m.dst)).toEqual([]);
	expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
}

describe("taking a move back", () => {
	test.each(LOST)(
		"the first box lost the %s and the copy has the only one staged: nothing is deleted, and it says so",
		async (what, left) => {
			await cutBeforeCommit();
			undoing();
			m.srcHelper.state.set(m.uuid, left);
			await expect(recover()).rejects.toThrow(
				new RegExp(
					`no longer has the ${what} of ${MV}.*Put the files back .* and neod tries again`,
				),
			);
			await nothingDeleted();
			// it is tried again, and refused again
			await expect(recover()).rejects.toThrow(/no longer has/);
			await nothingDeleted();
			// the files are back on the first box: the move is taken back
			m.srcHelper.state.set(m.uuid, WHOLE);
			await recover();
			await undone();
		},
	);

	test("the files are in place on the target and settled, the row still open: the copy is not deleted with them", async () => {
		await cutBeforeCommit();
		undoing();
		const signal = new AbortController().signal;
		for (const step of ["commit", "settle"] as const)
			await m.dstHelper.helper.call(
				"vm.firmware.write",
				{
					name: MV,
					uuid: m.uuid,
					step,
					...(step === "commit" ? { keep: true } : {}),
				},
				{ signal },
			);
		m.srcHelper.state.set(m.uuid, { nvram: NVRAM, tpm: null });
		await expect(recover()).rejects.toThrow(/no longer has the TPM state/);
		expect(await m.dst.get(MV)).not.toBeNull();
		expect(m.dstHelper.state.get(m.uuid)).toEqual(WHOLE);
		expect(rowOf().state).toBe("undoing");
	});

	test("the copy was never defined: the original is put back switched off, the staged files stay, and a later start does not unlock them", async () => {
		await cutBeforeCommit();
		await m.dst.retire(MV);
		await m.rig.machines.refresh();
		m.rig.db.$client.prepare("update machine_original set autostart = 1").run();
		m.srcHelper.state.set(m.uuid, { nvram: NVRAM, tpm: null });
		await expect(recover()).rejects.toThrow(/no longer has the TPM state/);
		// on one box, never on none
		expect(await m.src.get(MV)).toMatchObject({
			id: m.uuid,
			state: "stopped",
			autostart: false,
		});
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
		expect(await names(m.dst)).toContain(DISK);
		expect(m.rig.machines.originals.get(m.uuid)).not.toBeNull();
		// somebody starts it: it gets new, empty TPM files, which do not replace the ones that were copied, and that is said
		m.srcHelper.state.set(m.uuid, FRESH);
		await expect(recover()).rejects.toThrow(
			"mv-1: The TPM state was found missing or empty on box 1, and a start makes new, empty files. What was moved is on box 2 and may be the only copy: do not delete it there. Keep the recovery key of encrypted disks ready",
		);
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
		expect(await names(m.dst)).toContain(DISK);
		// the very files are back: the move is taken back, and autostart is as it was
		m.srcHelper.state.set(m.uuid, WHOLE);
		await recover();
		await undone();
		expect(await m.src.get(MV)).toMatchObject({ autostart: true });
	});

	test("a machine moved before its first boot has no files anywhere and is taken back", async () => {
		await cutBeforeCommit({ noFirmware: true });
		undoing();
		await recover();
		await undone();
	});

	test("a move that fails before anything was staged is taken back although the target holds files of an earlier machine", async () => {
		m = await moveRig({ noFirmware: true });
		m.dstHelper.state.set(m.uuid, FRESH, MV);
		m.dst.createVolume = async () => {
			throw new NeoError("CONFLICT", "box 2 is full");
		};
		const { jobId } = await m.move();
		await m.rig.jobs.ended(jobId);
		const view = m.rig.jobs.get(jobId);
		expect(view?.state).toBe("failed");
		expect(view?.message).toBe("box 2 is full");
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(await m.src.get(MV)).not.toBeNull();
		expect(m.dstHelper.state.get(m.uuid)).toEqual(FRESH);
	});

	test("a machine moved before its first boot whose copy was started from outside is taken back too: the original never had files", async () => {
		await cutBeforeCommit({ noFirmware: true });
		undoing();
		m.dstHelper.state.set(m.uuid, FRESH, MV);
		await recover();
		await undone();
	});

	test.each([
		["missing", null],
		["empty", [{ name: "tpm2-00.permall", data: "" }]],
	])(
		"the job's own undo does not start an original whose TPM file is %s, and keeps the staged copy",
		async (_what, tpm) => {
			m = await moveRig({ running: true });
			m.dstHelper.before.stage = () => {
				m.srcHelper.state.set(m.uuid, { nvram: NVRAM, tpm });
			};
			m.dst.flushPool = async () => {
				throw new Error("the disk of box 2 is failing");
			};
			const { jobId } = await m.move();
			await m.rig.jobs.ended(jobId);
			const view = m.rig.jobs.get(jobId);
			expect(view?.state).toBe("failed");
			expect(view?.message).toMatch(/no longer has the TPM state/);
			expect(await m.src.get(MV)).toMatchObject({ state: "stopped" });
			expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
			expect(m.rig.machines.originals.get(m.uuid)).not.toBeNull();
		},
	);

	test("a copy that wrote its disk since it was checked is not deleted: the move stands and the original is kept", async () => {
		await cutBeforeCommit({ noFirmware: true });
		undoing();
		await new Promise((r) => setTimeout(r, 5));
		const bytes = Buffer.alloc(1024, 9);
		const { Readable } = await import("node:stream");
		await m.dst.writeVolume(
			"neo-vms",
			DISK,
			bytes.length,
			Readable.from(bytes),
		);
		await recover();
		expect(await m.dst.get(MV)).not.toBeNull();
		expect(await names(m.dst)).toContain(DISK);
		expect(await m.src.get(MV)).toBeNull();
		expect(rowOf().state).toBe("kept");
	});
});

/** A panel that was restarted: it holds none of the claims of the job that "died". */
const restarted = (): typeof m.startDeps => ({
	...m.startDeps,
	jobOn: () => null,
	stuck: () => true,
	machines: Object.create(m.startDeps.machines, {
		originals: { value: new OriginalStore(m.rig.db) },
		hold: { value: async () => () => {} },
	}),
});

/** "Settle this move" with its one choice; returns what the dialog says. */
async function settle(): Promise<string> {
	const deps = restarted();
	const plan = await planStuckMove(deps, { uuid: m.uuid });
	expect(plan.choices).toHaveLength(1);
	const choice = plan.choices[0];
	const done = await settleStuckMove(deps, {
		uuid: m.uuid,
		choice: choice?.id as never,
		seen: plan.seen,
	});
	expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
	return done.message;
}

describe("Settle after such a refusal", () => {
	test("the original is put back and the move forgotten: the staged files stay, and the dialog says so", async () => {
		await cutBeforeCommit();
		await m.dst.retire(MV);
		await m.rig.machines.refresh();
		m.srcHelper.state.set(m.uuid, { nvram: NVRAM, tpm: null });
		await expect(recover()).rejects.toThrow(/no longer has/);
		const message = await settle();
		expect(message).toMatch(
			/Copies of the UEFI or TPM files of mv-1 stay on box 2/,
		);
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
	});

	test("the copy is kept: what was staged is put in place and nothing waits beside it", async () => {
		await cutBeforeCommit();
		undoing();
		m.srcHelper.state.set(m.uuid, { nvram: NVRAM, tpm: null });
		await expect(recover()).rejects.toThrow(/no longer has/);
		const deps = restarted();
		const plan = await planStuckMove(deps, { uuid: m.uuid });
		expect(plan.choices.map((c) => c.id)).toEqual(["keep-copy"]);
		const done = await settleStuckMove(deps, {
			uuid: m.uuid,
			choice: "keep-copy",
			seen: plan.seen,
		});
		expect(done.message).not.toMatch(/Copies of/);
		expect(m.dstHelper.state.get(m.uuid)).toEqual(WHOLE);
		expect(m.dstHelper.staged.has(m.uuid)).toBe(false);
		expect(rowOf().state).toBe("kept");
		// the copy never ran, so Home does not say it did
		expect(m.rig.machines.originals.notes()).toEqual([]);
	});
});

describe("a move the recovery takes further", () => {
	test("the list is read again before the recovery lets the machine go", async () => {
		await cutBeforeCommit();
		const seen: string[] = [];
		await restartedRecovery(m, {
			hold: async () => () => {
				seen.push("let go");
			},
			relist: async () => {
				seen.push("list read");
			},
		}).recover(rowOf());
		expect(seen).toEqual(["list read", "let go"]);
	});
});

describe("a move that is closed because the copy ran", () => {
	test("is told on Home until the original is gone, so that it is not deleted unseen", async () => {
		await cutBeforeCommit();
		undoing();
		m.dstHelper.state.set(m.uuid, FRESH, MV);
		await m.dst.power(MV, "start");
		m.dstHelper.running(MV, true);
		const recovery = restartedRecovery(m, { stateOf: () => "running" });
		await recovery.recover(rowOf());
		expect(rowOf().state).toBe("kept");
		await recovery.sweep();
		const told = () =>
			recovery.attention().find((a) => a.id === `machine-move-ran:${m.uuid}`);
		expect(told()?.detail).toMatch(/only then delete the original on/);
		// the original is deleted (or gone back to): nothing is left to say
		m.rig.machines.originals.remove(m.uuid);
		expect(told()).toBeUndefined();
	});
});

const moved = async (opts: Parameters<typeof moveRig>[0] = {}) => {
	m = await moveRig(opts);
	const { jobId } = await m.move();
	await m.rig.jobs.ended(jobId);
	const view = m.rig.jobs.get(jobId);
	expect(view?.state, view?.message).toBe("succeeded");
};
async function goBackJob() {
	const { jobId } = await m.moveBack();
	await m.rig.jobs.ended(jobId);
	return m.rig.jobs.get(jobId);
}
const dropFacts = () =>
	m.rig.db.$client
		.prepare("delete from setting where key = 'box.move.firmware'")
		.run();

describe("going back", () => {
	test.each(LOST)(
		"the first box lost the %s: refused before anything is touched, the copy keeps running",
		async (what, left) => {
			await moved({ running: true });
			m.srcHelper.state.set(m.uuid, left);
			const view = await goBackJob();
			expect(view?.state).toBe("failed");
			expect(view?.message).toMatch(
				new RegExp(`cannot go back.*no longer has the ${what}`),
			);
			expect(view?.message).toMatch(/delete the original and then move/);
			expect(view?.message).not.toMatch(/never started/);
			expect(await m.dst.get(MV)).toMatchObject({ state: "running" });
			expect(await names(m.dst)).toContain(DISK);
			expect(m.dstHelper.state.get(m.uuid)).toEqual(WHOLE);
			expect(rowOf().state).toBe("kept");
		},
	);

	test.each(LOST)(
		"what the refusal advises works when the first box lost the %s: delete the original, then move the machine there",
		async (_what, left) => {
			await moved();
			m.srcHelper.state.set(m.uuid, left);
			expect((await goBackJob())?.state).toBe("failed");
			await startOriginalDelete(m.startDeps, { uuid: m.uuid });
			expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
			const again = await startMove(m.startDeps, {
				name: MV,
				to: m.srcBox,
				backup: false,
			});
			await m.rig.jobs.ended(again.jobId);
			const view = m.rig.jobs.get(again.jobId);
			expect(view?.state, view?.message).toBe("succeeded");
			expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
			// the files of the copy arrived, over what was left on the first box
			expect(m.srcHelper.state.get(m.uuid)).toEqual(WHOLE);
		},
	);

	test("a going-back that is carried on after a restart is refused too and the move is kept again", async () => {
		await moved();
		m.srcHelper.state.set(m.uuid, { nvram: NVRAM, tpm: null });
		m.rig.machines.originals.update(m.uuid, { state: "going-back" });
		expect(await recover()).toBe("left");
		// Home says why, as no job does
		expect(notes()).toEqual([
			expect.stringMatching(
				/^mv-1 cannot go back: box 1 no longer has the TPM state/,
			),
		]);
		expect(await m.dst.get(MV)).not.toBeNull();
		expect(await names(m.dst)).toContain(DISK);
		expect(rowOf().state).toBe("kept");
	});

	test("a machine that never started on its first box can go back after its copy has run", async () => {
		await moved({ noFirmware: true });
		m.dstHelper.state.set(m.uuid, FRESH, MV);
		const view = await goBackJob();
		expect(view?.state, view?.message).toBe("succeeded");
		expect(await m.src.get(MV)).not.toBeNull();
		expect(await m.dst.get(MV)).toBeNull();
	});

	test("a move from before neod noted the original's files cannot be told apart, and the refusal says so", async () => {
		await moved({ noFirmware: true });
		dropFacts();
		m.dstHelper.state.set(m.uuid, FRESH, MV);
		const view = await goBackJob();
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(/never started on/);
		expect(await m.dst.get(MV)).not.toBeNull();
		expect(rowOf().state).toBe("kept");
	});
});

/** The first box answers, but reading its UEFI and TPM files fails (a failing disk). */
const unreadable = () => {
	m.srcHelper.before.read = () => {
		throw new NeoError("INTERNAL", "input/output error");
	};
};
const notes = () => m.rig.machines.originals.notes().map((n) => n.text);
const discardStaged = () =>
	m.dstHelper.helper.call(
		"vm.firmware.write",
		{ name: MV, uuid: m.uuid, step: "discard" },
		{ signal: new AbortController().signal },
	);
async function settleWith(choice: "forget" | "keep-copy" | "define-original") {
	const deps = restarted();
	const plan = await planStuckMove(deps, { uuid: m.uuid });
	expect(plan.choices.map((c) => c.id)).toEqual([choice]);
	await settleStuckMove(deps, { uuid: m.uuid, choice, seen: plan.seen });
}

describe("a first box that cannot read its UEFI and TPM files", () => {
	test("the recovery finishes a move whose copy is defined", async () => {
		await cutBeforeCommit();
		unreadable();
		await recover();
		expect(rowOf().state).toBe("kept");
		expect(m.dstHelper.state.get(m.uuid)).toEqual(WHOLE);
		expect(m.dstHelper.staged.has(m.uuid)).toBe(false);
		// what arrived is what was copied: nothing to warn about
		expect(notes()).toEqual([]);
	});

	test("the move job itself ends well when the reading fails after the copy was staged", async () => {
		m = await moveRig();
		m.dstHelper.before.commit = unreadable;
		const { jobId } = await m.move();
		await m.rig.jobs.ended(jobId);
		const view = m.rig.jobs.get(jobId);
		expect(view?.state, view?.message).toBe("succeeded");
		expect(rowOf().state).toBe("kept");
	});

	test("finishing where the target lost what was staged leaves a note that the files could not be compared", async () => {
		await cutBeforeCommit();
		await discardStaged();
		unreadable();
		await recover();
		expect(rowOf().state).toBe("kept");
		expect(notes()).toEqual([
			expect.stringMatching(
				/could not compare.*before you delete the original/,
			),
		]);
	});

	test("taking a move back with the copy defined is refused, and Settle keeps the copy", async () => {
		await cutBeforeCommit();
		undoing();
		unreadable();
		await expect(recover()).rejects.toThrow(/cannot read the .*TPM state/);
		await nothingDeleted();
		await settleWith("keep-copy");
		expect(m.rig.machines.originals.get(m.uuid)?.state).toBe("kept");
		expect(m.dstHelper.state.get(m.uuid)).toEqual(WHOLE);
		expect(m.dstHelper.staged.has(m.uuid)).toBe(false);
	});

	test("with no copy defined the original is put back switched off, and Settle ends the move and keeps the staged files", async () => {
		await cutBeforeCommit();
		await m.dst.retire(MV);
		await m.rig.machines.refresh();
		unreadable();
		await expect(recover()).rejects.toThrow(/cannot read the .*TPM state/);
		expect(await m.src.get(MV)).toMatchObject({ state: "stopped" });
		await settleWith("forget");
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
	});

	test("with no copy and nothing staged the move is taken back", async () => {
		await cutBeforeCommit({ noFirmware: true });
		await m.dst.retire(MV);
		await m.rig.machines.refresh();
		unreadable();
		await recover();
		await undone();
	});

	test("Settle that defines the original again keeps the staged files", async () => {
		await cutBeforeCommit();
		await m.dst.retire(MV);
		await m.rig.machines.refresh();
		unreadable();
		await settleWith("define-original");
		expect(await m.src.get(MV)).not.toBeNull();
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
	});

	test("going back is refused and the copy keeps running", async () => {
		await moved({ running: true });
		unreadable();
		const view = await goBackJob();
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(/cannot go back.*cannot read/);
		expect(await m.dst.get(MV)).toMatchObject({ state: "running" });
		expect(rowOf().state).toBe("kept");
	});

	test("a job that cannot start the original again says that it is off", async () => {
		m = await moveRig({ running: true });
		m.dstHelper.before.stage = unreadable;
		m.dstHelper.reject.push({
			step: "stage",
			error: new NeoError("INTERNAL", "box 2 cannot write"),
		});
		const { jobId } = await m.move();
		await m.rig.jobs.ended(jobId);
		const view = m.rig.jobs.get(jobId);
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(/mv-1 is off/);
		expect(await m.src.get(MV)).toMatchObject({ state: "stopped" });
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
	});
});

/** A TPM of two files, to lose one of. */
const TWO = {
	nvram: NVRAM,
	tpm: [
		...TPM,
		{ name: "tpm2-00.volatilestate", data: b64("VOLATILE-OF-BOX-2") },
	],
};
const DAMAGED = [
	[
		"an empty TPM file",
		{ nvram: NVRAM, tpm: [{ name: "tpm2-00.permall", data: "" }, TWO.tpm[1]] },
		/tpm2-00\.permall is empty/,
	],
	[
		"another TPM file",
		{ nvram: NVRAM, tpm: [...FRESH.tpm, TWO.tpm[1]] },
		/tpm2-00\.permall is not the one that was moved/,
	],
	[
		"only some TPM files",
		{ nvram: NVRAM, tpm: TPM },
		/tpm2-00\.volatilestate is missing/,
	],
	[
		"a TPM file more",
		{
			nvram: NVRAM,
			tpm: [...TWO.tpm, { name: "tpm2-00.savestate", data: b64("LATER") }],
		},
		/tpm2-00\.savestate was not there when it was moved/,
	],
	[
		"other UEFI variables",
		{ nvram: b64("VARS-OF-A-LATER-START"), tpm: TWO.tpm },
		/UEFI variables file is not the one that was moved/,
	],
] as const;
const two = () => {
	m.srcHelper.state.set(m.uuid, TWO);
};
const movedTwo = async (
	opts: Parameters<typeof moveRig>[0] = {},
	before: () => void = two,
) => {
	m = await moveRig(opts);
	before();
	const { jobId } = await m.move();
	await m.rig.jobs.ended(jobId);
	expect(m.rig.jobs.get(jobId)?.state).toBe("succeeded");
};
/** Somebody defines the original again by hand; the owner keeps the one on box 2. */
async function keepBox2() {
	await m.src.defineXml(rowOf().xml, "create");
	await m.rig.machines.refresh();
	const deps = restarted();
	const plan = await planStuckMove(deps, { uuid: m.uuid });
	const choice = `keep:${rowOf().toBox}` as never;
	expect(plan.choices.map((c) => c.id)).toContain(choice);
	await settleStuckMove(deps, { uuid: m.uuid, choice, seen: plan.seen });
	expect(rowOf().state).toBe("kept");
}

describe("files of the first box that are not the ones that were moved", () => {
	test.each(DAMAGED)(
		"%s: going back is refused and says what differs, the copy keeps running",
		async (_what, left, said) => {
			await movedTwo({ running: true });
			m.srcHelper.state.set(m.uuid, left as never);
			const view = await goBackJob();
			expect(view?.state).toBe("failed");
			expect(view?.message).toMatch(/cannot go back.*that (was|were) moved/);
			expect(view?.message).toMatch(said);
			expect(await m.dst.get(MV)).toMatchObject({ state: "running" });
			expect(m.dstHelper.state.get(m.uuid)).toEqual(TWO);
		},
	);

	test.each(DAMAGED)(
		"%s: taking the move back deletes nothing",
		async (_what, left, said) => {
			m = await moveRig();
			two();
			m.dstHelper.hang.push({ step: "commit" });
			await m.move();
			await until(() => m.dstHelper.steps.includes(`commit:${m.uuid}`));
			undoing();
			m.srcHelper.state.set(m.uuid, left as never);
			await expect(recover()).rejects.toThrow(said);
			await nothingDeleted();
		},
	);

	test("finishing a move does not stage them over what was copied", async () => {
		await cutBeforeCommit();
		await discardStaged();
		m.srcHelper.state.set(m.uuid, FRESH);
		await recover();
		expect(rowOf().state).toBe("kept");
		expect(m.dstHelper.state.get(m.uuid)).toBeUndefined();
		expect(notes()).toHaveLength(1);
	});

	test("Settle that defines the original again keeps the staged files", async () => {
		await cutBeforeCommit();
		await m.dst.retire(MV);
		await m.rig.machines.refresh();
		m.srcHelper.state.set(m.uuid, FRESH);
		await settleWith("define-original");
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
	});

	test("files the target held before the move that are the original's own are not deleted either", async () => {
		await movedTwo({}, () => m.dstHelper.state.set(m.uuid, WHOLE, MV));
		m.srcHelper.state.set(m.uuid, FRESH);
		const view = await goBackJob();
		expect(view?.state).toBe("failed");
		expect(await m.dst.get(MV)).not.toBeNull();
	});

	test("an original that is defined again and has run keeps the rule of before: the move is taken back", async () => {
		m = await moveRig({ running: true });
		m.dstHelper.before.stage = () => {
			m.srcHelper.state.set(m.uuid, FRESH);
		};
		m.dst.flushPool = async () => {
			throw new Error("the disk of box 2 is failing");
		};
		const { jobId } = await m.move();
		await m.rig.jobs.ended(jobId);
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
		expect(await m.dst.get(MV)).toBeNull();
	});

	test("a move without the record of what was moved keeps the rule of before", async () => {
		await moved();
		dropFacts();
		m.srcHelper.state.set(m.uuid, FRESH);
		const view = await goBackJob();
		expect(view?.state, view?.message).toBe("succeeded");
	});

	test("defined on both boxes and box 2 kept: the original may have run, going back is not refused for that", async () => {
		await moved();
		m.srcHelper.state.set(m.uuid, FRESH);
		await keepBox2();
		const view = await goBackJob();
		expect(view?.state, view?.message).toBe("succeeded");
		expect(m.srcHelper.state.get(m.uuid)).toEqual(FRESH);
	});

	test("defined on both boxes and box 2 kept: files that were found lost stay lost", async () => {
		await moved();
		m.srcHelper.state.set(m.uuid, FRESH);
		expect((await goBackJob())?.state).toBe("failed");
		await keepBox2();
		expect((await goBackJob())?.state).toBe("failed");
		expect(await m.dst.get(MV)).not.toBeNull();
	});
});

/** The disk of the copy is written to from outside, without the machine running. */
async function touch(): Promise<void> {
	await new Promise((r) => setTimeout(r, 5));
	const { Readable } = await import("node:stream");
	const bytes = Buffer.alloc(1024, 9);
	await m.dst.writeVolume("neo-vms", DISK, bytes.length, Readable.from(bytes));
}

describe("a copy that is off but was written to", () => {
	test("gets what waits put in place, and Home says it is off and to check it", async () => {
		await cutBeforeCommit({ running: true });
		undoing();
		await touch();
		const recovery = restartedRecovery(m, { stateOf: () => "stopped" });
		await recovery.recover(rowOf());
		expect(rowOf().state).toBe("kept");
		expect(m.dstHelper.staged.has(m.uuid)).toBe(false);
		expect(m.dstHelper.state.get(m.uuid)).toEqual(WHOLE);
		expect(notes()).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/written to.*delete the original/),
				expect.stringMatching(/defined and stopped on box 2/),
			]),
		);
	});

	test("the move job says that the machine stays on box 2", async () => {
		m = await moveRig();
		m.dstHelper.before.commit = async () => {
			m.dstHelper.before.commit = undefined;
			await touch();
			throw new NeoError("INTERNAL", "box 2 cannot write");
		};
		const { jobId } = await m.move();
		await m.rig.jobs.ended(jobId);
		const view = m.rig.jobs.get(jobId);
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(/mv-1 stays on box 2.*original is kept/);
		expect(rowOf().state).toBe("kept");
		expect(m.dstHelper.state.get(m.uuid)).toEqual(WHOLE);
	});
});

describe("what the refusals say", () => {
	test("when what was copied only waits beside the copy, going back does not advise a move", async () => {
		await moved();
		// what was copied still waits beside the files of the copy (the move was closed on what the copy had written)
		await m.dstHelper.helper.call(
			"vm.firmware.write",
			{ name: MV, uuid: m.uuid, step: "stage", tpm: TPM },
			{ signal: new AbortController().signal },
		);
		m.srcHelper.state.set(m.uuid, FRESH);
		m.dstHelper.state.set(m.uuid, TWO, MV);
		const view = await goBackJob();
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(
			/\.neo-new.*a move or a restore.*keeps them aside/,
		);
		expect(view?.message).not.toMatch(/then move it there/);
	});

	test("a job message that is too long keeps the advice and cuts the error", async () => {
		m = await moveRig({ running: true });
		m.dstHelper.before.stage = () => {
			m.srcHelper.state.set(m.uuid, { nvram: NVRAM, tpm: null });
		};
		m.src.flushPool = async () => {
			throw new Error("x".repeat(200));
		};
		const { jobId } = await m.move();
		await m.rig.jobs.ended(jobId);
		// the end of the message, where what to do stands
		expect(m.rig.jobs.get(jobId)?.message).toMatch(
			/Put the files back.*and neod tries again\. "Settle this move" on Home ends the move and keeps the files$/,
		);
	});
});

describe("what the dialog that deletes the copy is told", () => {
	test("which state only the copy holds, without writing anything down", async () => {
		await moved();
		const ask = () => onlyOnCopy(m.startDeps, { uuid: m.uuid });
		expect((await ask()).kinds).toEqual([]);
		m.srcHelper.state.set(m.uuid, { nvram: NVRAM, tpm: null });
		expect(await ask()).toMatchObject({ kinds: ["tpm"], compared: true });
		expect(m.rig.machines.originals.facts(m.uuid)?.lost).toEqual([]);
		expect(
			(await onlyOnCopy(m.startDeps, { uuid: "no-original" })).kinds,
		).toEqual([]);
	});
});

/** Box 2 answers, but reading its own UEFI and TPM files fails. */
const unreadableTarget = () => {
	m.dstHelper.before.read = () => {
		throw new NeoError("INTERNAL", "input/output error");
	};
};
const revertFails = () =>
	m.dstHelper.reject.push({
		step: "revert",
		error: new NeoError("INTERNAL", "input/output error"),
	});
const noCopy = async () => {
	await m.dst.retire(MV);
	await m.rig.machines.refresh();
};

describe("box 2 cannot read its own UEFI and TPM files", () => {
	test("going back says so and how to get there, and works once the copy is deleted", async () => {
		await moved({ running: true });
		unreadableTarget();
		const view = await goBackJob();
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(
			/box 2 cannot read its own UEFI and TPM files of mv-1.*[Dd]elete mv-1 on box 2.*then go back/,
		);
		expect(await m.dst.get(MV)).toMatchObject({ state: "running" });
		expect(rowOf().state).toBe("kept");
		await m.dst.power(MV, "forceOff");
		await m.dst.deleteMachine(MV, { deleteDisks: true });
		await m.rig.machines.refresh();
		const again = await goBackJob();
		expect(again?.state, again?.message).toBe("succeeded");
		expect(await m.src.get(MV)).not.toBeNull();
		expect(m.srcHelper.state.get(m.uuid)).toEqual(WHOLE);
	});

	test("with a damaged first box going back does not advise deleting the copy", async () => {
		await moved();
		unreadableTarget();
		m.srcHelper.state.set(m.uuid, FRESH);
		const view = await goBackJob();
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(/no longer has the TPM state/);
		expect(view?.message).toMatch(/box 2 cannot read/);
		expect(view?.message).not.toMatch(/[Dd]elete mv-1 on box 2/);
		expect(await m.dst.get(MV)).not.toBeNull();
	});

	test("a move cut before the copy was defined brings the machine back by itself", async () => {
		await cutBeforeCommit();
		await noCopy();
		unreadableTarget();
		await recover();
		await undone();
	});

	test("and also when box 2 cannot clear them: the machine is back, the rest is tried again", async () => {
		await cutBeforeCommit();
		await noCopy();
		unreadableTarget();
		revertFails();
		await expect(recover()).rejects.toThrow(
			/mv-1 is back on box 1.*box 2 could not clear/,
		);
		expect(await m.src.get(MV)).toMatchObject({ state: "stopped" });
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
		m.dstHelper.reject.length = 0;
		m.dstHelper.before.read = undefined;
		await recover();
		await undone();
	});

	test("the machine that was put back early does not lose the waiting files to a later damage", async () => {
		await cutBeforeCommit();
		await noCopy();
		revertFails();
		await expect(recover()).rejects.toThrow(/is back on box 1/);
		m.dstHelper.reject.length = 0;
		m.srcHelper.state.set(m.uuid, FRESH);
		await expect(recover()).rejects.toThrow(
			/its files there are not the ones that were moved/,
		);
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
	});

	test("a copy that was started is closed", async () => {
		await cutBeforeCommit();
		unreadableTarget();
		await m.dst.power(MV, "start");
		m.dstHelper.running(MV, true);
		await restartedRecovery(m, { stateOf: () => "running" }).recover(rowOf());
		expect(rowOf().state).toBe("kept");
	});

	test("a copy that is defined and cannot be taken back names the way out", async () => {
		await cutBeforeCommit();
		undoing();
		revertFails();
		await expect(recover()).rejects.toThrow(
			/box 2 could not clear.*[Dd]elete mv-1 on box 2/,
		);
		expect(await m.dst.get(MV)).not.toBeNull();
		await m.dst.deleteMachine(MV, { deleteDisks: true });
		await m.rig.machines.refresh();
		m.dstHelper.reject.length = 0;
		await recover();
		await undone();
	});
});

describe("a Settle that is cut after it defined the original again", () => {
	test.each([
		["an empty", "", /does not start it.*Put the files back/],
		[
			"another",
			b64("TPM-MADE-BY-A-LATER-START"),
			/neod cannot tell whether a start changed them or whether they were lost/,
		],
	] as const)(
		"with %s TPM file on the first box the next recovery does not delete the waiting files",
		async (_what, data, said) => {
			await cutBeforeCommit();
			await noCopy();
			m.srcHelper.state.set(m.uuid, {
				nvram: NVRAM,
				tpm: [{ name: "tpm2-00.permall", data }],
			});
			// box 2 goes away just after the original is defined
			const define = m.src.defineXml.bind(m.src);
			m.src.defineXml = async (xml, mode) => {
				const done = await define(xml, mode);
				m.dstHelper.down.value = true;
				return done;
			};
			await expect(settleWith("define-original")).rejects.toThrow();
			expect(await m.src.get(MV)).not.toBeNull();
			m.src.defineXml = define;
			m.dstHelper.down.value = false;
			await expect(recover()).rejects.toThrow(said);
			expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
			expect(m.rig.machines.originals.get(m.uuid)).not.toBeNull();
		},
	);

	test("with a first box that cannot be read at that moment: the files wait until it shows them again", async () => {
		await cutBeforeCommit();
		await noCopy();
		unreadable();
		const define = m.src.defineXml.bind(m.src);
		m.src.defineXml = async (xml, mode) => {
			const done = await define(xml, mode);
			m.dstHelper.down.value = true;
			return done;
		};
		await expect(settleWith("define-original")).rejects.toThrow();
		m.src.defineXml = define;
		m.dstHelper.down.value = false;
		m.srcHelper.before.read = undefined;
		m.srcHelper.state.set(m.uuid, FRESH);
		await expect(recover()).rejects.toThrow(
			/its files there are not the ones that were moved/,
		);
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
	});
});

const EMPTIED = {
	nvram: NVRAM,
	tpm: [{ name: "tpm2-00.permall", data: "" }],
};
const defineByHand = async () => {
	await m.src.defineXml(rowOf().xml, "create");
	await m.rig.machines.refresh();
};

describe("a definition of the original by hand beside the copy", () => {
	test.each([
		["empty", EMPTIED],
		["gone", { nvram: NVRAM, tpm: null }],
	] as const)(
		"box 2 kept while the original's TPM file is %s: going back stays refused",
		async (_what, left) => {
			await moved();
			m.srcHelper.state.set(m.uuid, left);
			await keepBox2();
			const view = await goBackJob();
			expect(view?.state).toBe("failed");
			expect(await m.dst.get(MV)).not.toBeNull();
		},
	);

	test("going back while both boxes define the machine is refused when the files differ", async () => {
		await moved();
		m.srcHelper.state.set(m.uuid, EMPTIED);
		await defineByHand();
		const view = await goBackJob();
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(
			/defined on box 1 too: if it ran there since the move, settle it on Home first, then go back/,
		);
		expect(await m.dst.get(MV)).not.toBeNull();
		expect(rowOf().state).toBe("kept");
	});

	test("an original that ran beside the copy: settle it, then going back works", async () => {
		await moved();
		await defineByHand();
		m.srcHelper.state.set(m.uuid, FRESH);
		expect((await goBackJob())?.state).toBe("failed");
		await m.src.retire(MV);
		await m.rig.machines.refresh();
		await keepBox2();
		const view = await goBackJob();
		expect(view?.state, view?.message).toBe("succeeded");
		expect(m.srcHelper.state.get(m.uuid)).toEqual(FRESH);
	});

	test("the dialog that deletes the copy is told when the files differ, also then", async () => {
		await moved();
		m.srcHelper.state.set(m.uuid, FRESH);
		await defineByHand();
		expect((await onlyOnCopy(m.startDeps, { uuid: m.uuid })).kinds).toEqual([
			"tpm",
		]);
	});
});

describe("a helper that never answers on a box that otherwise does", () => {
	const silent = (helper: MoveRig["srcHelper"], text: string) => {
		helper.before.read = () => {
			throw new NeoError("UNAVAILABLE", text);
		};
	};
	const LATE = "neo-helper did not answer in time";

	test("on the first box it counts as files that cannot be read, so the move can still be finished", async () => {
		await cutBeforeCommit();
		silent(m.srcHelper, LATE);
		await recover();
		expect(rowOf().state).toBe("kept");
	});

	test("and taking the move back is refused with that sentence", async () => {
		await cutBeforeCommit();
		undoing();
		silent(m.srcHelper, LATE);
		await expect(recover()).rejects.toThrow(/cannot read the .*TPM state/);
		await nothingDeleted();
	});

	test("on box 2 going back says that box 2 cannot read its files", async () => {
		await moved();
		silent(m.dstHelper, LATE);
		const view = await goBackJob();
		expect(view?.message).toMatch(/box 2 cannot read its own UEFI and TPM/);
	});

	test("a helper that is not running is still waited for", async () => {
		await cutBeforeCommit();
		silent(m.srcHelper, "neo-helper is not running");
		expect(await recover()).toBe("waiting");
		expect(rowOf().state).toBe("moving");
	});
});

describe("taking a move back where the files cannot be trusted or the helper is silent", () => {
	test("the original was defined by hand with a damaged TPM file: the copy and the staged files are not deleted", async () => {
		await cutBeforeCommit();
		undoing();
		m.srcHelper.state.set(m.uuid, EMPTIED);
		await defineByHand();
		const recovery = restartedRecovery(m);
		await expect(recovery.recover(rowOf())).rejects.toThrow(
			/may be the only copy/,
		);
		// Home says all of it; both define it, so no file is to be copied anywhere
		const detail = recovery.attention()[0]?.detail;
		expect(detail).toMatch(
			/mv-1 is defined on box 1 too: "Settle this move" on Home lets you choose the one to keep/,
		);
		expect(detail).not.toMatch(/Put the files back/i);
		// an empty file is written down whoever defined the original: a start there would hide it
		expect(m.rig.machines.originals.facts(m.uuid)).toMatchObject({
			lost: ["tpm"],
			gone: ["tpm"],
		});
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
		expect(await m.dst.get(MV)).toMatchObject({ id: m.uuid });
		expect(await names(m.dst)).toContain(DISK);
		expect(rowOf().state).toBe("undoing");
	});

	test("box 2 answers but its helper times out on every call: the original is put back, the move stays open", async () => {
		await cutBeforeCommit();
		await m.dst.retire(MV);
		await m.rig.machines.refresh();
		undoing();
		const late = () => {
			throw new NeoError("UNAVAILABLE", "neo-helper did not answer in time");
		};
		m.dstHelper.before.read = late;
		m.dstHelper.before.revert = late;
		await expect(recover()).rejects.toThrow(/is back on box 1, switched off/);
		expect(await m.src.get(MV)).toMatchObject({
			id: m.uuid,
			state: "stopped",
		});
		expect(rowOf().state).toBe("undoing");
	});
});

test("a move that ends before the switch and finds a file gone: the job says that the machine stays off, and what to do", async () => {
	m = await moveRig({ running: true });
	m.dstHelper.before.stage = () => {
		m.srcHelper.state.set(m.uuid, { nvram: NVRAM, tpm: null });
		throw new NeoError("INTERNAL", "box 2 cannot write");
	};
	const { jobId } = await m.move();
	await m.rig.jobs.ended(jobId);
	expect(m.rig.jobs.get(jobId)?.message).toMatch(
		/mv-1 is off:.*a start would make new, empty files\. Restore its last backup, or start it if new, empty files are all right/,
	);
});

// Review of fix round 1, I-1: a notice must never tell the owner to copy older UEFI or TPM files over newer ones.
describe("the original was put back and has been started since", () => {
	const said = () =>
		recover().then(
			() => "",
			(error: unknown) => (error as Error).message,
		);
	/** Cut before the commit, no copy defined, box 2 cannot clear its files: the original goes back, the move stays open. */
	async function putBack() {
		await cutBeforeCommit();
		await noCopy();
		revertFails();
		await expect(recover()).rejects.toThrow(/is back on box 1/);
	}

	test("it runs, neod asks: told as the current machine on every pass, nothing is deleted and nothing is to be copied over its files", async () => {
		await putBack();
		m.startDeps.endsSuchAMove = false;
		await m.src.power(MV, "start");
		m.srcHelper.state.set(m.uuid, FRESH);
		for (const _pass of [1, 2]) {
			const message = await said();
			expect(message).toMatch(
				/^mv-1 on box 1 is the current machine, and nothing needs to be done\..*do not copy older UEFI or TPM files over them\. What was copied stays on box 2\. "Settle this move" on Home ends the move and keeps them$/,
			);
			expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
			expect(await names(m.dst)).toContain(DISK);
		}
	});

	test("it runs, neod ends it: the move is ended when box 2 can be cleared, and nothing is ever to be copied over its files", async () => {
		await putBack();
		m.startDeps.endsSuchAMove = true;
		await m.src.power(MV, "start");
		m.srcHelper.state.set(m.uuid, FRESH);
		// (a move that neod ends by itself only clears what a commit set aside: that is the step box 2 still fails)
		m.dstHelper.reject.push({
			step: "settle",
			error: new NeoError("INTERNAL", "input/output error"),
		});
		const recovery = restartedRecovery(m, { stateOf: () => "running" });
		await expect(recovery.recover(rowOf())).rejects.toThrow(
			/mv-1 is on box 1, running\. box 2 could not clear its own UEFI and TPM files.*neod tries that again/,
		);
		const detail = recovery.attention()[0]?.detail ?? "";
		expect(detail).not.toMatch(/Put the files back|Do not start/i);
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
		// box 2 is well again: the machine is whole and runs, so there is nothing left to ask
		m.dstHelper.reject.length = 0;
		await recovery.recover(rowOf());
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		// the files on box 1 differ from the copied ones, which therefore stay
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
		expect(m.srcHelper.state.get(m.uuid)).toEqual(FRESH);
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
		expect(recovery.attention()).toEqual([]);
	});

	test.each([
		[
			true,
			" When it runs again, neod ends the move and removes the copy of its disks.",
		],
		[false, ""],
	])(
		"it is off again (neod ends such a move: %s): the same, said as far as neod knows it",
		async (ends, announced) => {
			await putBack();
			m.startDeps.endsSuchAMove = ends;
			m.srcHelper.state.set(m.uuid, FRESH);
			const message = await said();
			expect(message).toBe(
				`mv-1 is defined on box 1, and its files there are not the ones that were moved. If it was started there since, that is right: it is the current machine and nothing needs to be done. Do not copy older UEFI or TPM files over its files. What was copied stays on box 2.${announced} "Settle this move" on Home ends the move and keeps them`,
			);
			expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
		},
	);

	test.each([
		["missing", { nvram: NVRAM, tpm: null }],
		["empty", { nvram: NVRAM, tpm: [{ name: "tpm2-00.permall", data: "" }] }],
	])(
		"a TPM file that is %s was not started: putting it back is still advised",
		async (_what, left) => {
			await putBack();
			m.srcHelper.state.set(m.uuid, left);
			expect(await said()).toMatch(/does not start it.*Put the files back/);
			expect(await said()).toMatch(/does not start it.*Put the files back/);
			expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
		},
	);

	test("files that cannot be read may be newer: nothing is to be copied over them", async () => {
		await putBack();
		m.srcHelper.before.read = () => {
			throw new NeoError("INTERNAL", "input/output error");
		};
		const message = await said();
		expect(message).toMatch(
			/cannot read the .* of mv-1.*Do not copy older UEFI or TPM files over its files/,
		);
		expect(message).not.toMatch(/Put the files back/);
	});

	test("box 2 cannot clear its files while the original runs: not said to be switched off", async () => {
		await putBack();
		await m.src.power(MV, "start");
		const message = await said();
		expect(message).toMatch(/^mv-1 is on box 1, running\./);
		expect(message).not.toMatch(/switched off/);
	});
});

// Review of fix round 1, m-3: advice that cannot be followed while both boxes define the machine, and nothing written down then.
describe("taking a move back while both boxes define the machine", () => {
	test("box 2 cannot clear its files: deleting it on box 2 is not advised", async () => {
		await cutBeforeCommit();
		undoing();
		await defineByHand();
		revertFails();
		const message = await recover().then(
			() => "",
			(error: unknown) => (error as Error).message,
		);
		expect(message).toMatch(
			/box 2 could not clear.*box 1 defines mv-1 too: settle it on Home first/,
		);
		expect(message).not.toMatch(/[Dd]elete mv-1 on box 2/);
		expect(await m.dst.get(MV)).not.toBeNull();
	});
});
