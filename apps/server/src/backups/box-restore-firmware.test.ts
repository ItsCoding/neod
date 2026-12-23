import { existsSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { qcow2Header } from "@neo/host";
import { NeoError, type RestoreInput } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { minimalSpec } from "../../../../packages/host/src/contract/vm.contract.js";
import { addMachine } from "../agent/test-rig.js";
import { readFirmwarePending } from "../jobs/firmware-pending.js";
import {
	type BoxRig,
	b64,
	boxRig,
	NAME,
	NVRAM,
	OLD_NVRAM,
	OLD_TPM,
	TPM,
} from "./box-test-helper.js";
import { startRestore } from "./restore.js";
import { finished } from "./test-rig.js";

// What a restore leaves of the UEFI and TPM state when it does not end it itself, and what the old disks of a finished restore do over
// time (second box, phase 2, milestone 2: I-A and I-B of review-m2-fix1, I-1 and I-2 of review-m2-final). The helper of box 2 is the
// real firmware module on a folder of the test (`box-test-helper.ts`); the sweep decides by what the box says, and the helper replaces
// live files only while they hold what the restore wrote down.

let b: BoxRig;
const op = () => crypto.randomUUID();
const OLD_DISK = `${NAME}-disk0.qcow2`;
const diskOf = async (name: string) =>
	(await b.th.box.vm.get(name))?.disks.map((d) => d.volume);
const volumes = async () =>
	(await b.th.box.vm.volumes("neo-vms")).map((v) => v.name);
const restored = async () => (await volumes()).filter((n) => n.includes("-r"));

const overwriteInput = (backupId: string) =>
	({
		backupId,
		mode: "overwrite",
		confirmName: NAME,
		safetySnapshot: false,
		opId: op(),
	}) as RestoreInput;
async function overwrite(backupId: string) {
	const started = await startRestore(b.rig.backups, overwriteInput(backupId));
	return { started, view: await finished(b.rig.jobs, started.jobId) };
}
async function asNew(
	backupId: string,
	name: string,
	firmware: "restore" | "fresh" = "restore",
) {
	const started = await startRestore(b.rig.backups, {
		backupId,
		mode: "new",
		name,
		startAfter: false,
		firmware,
		opId: op(),
	} as RestoreInput);
	return { started, view: await finished(b.rig.jobs, started.jobId) };
}
const pendingOf = (jobId: string) =>
	readFirmwarePending(b.rig.jobs.dirOf(jobId));
/** The state a guest writes when it runs (new UEFI variables, a TPM key made since). */
const USED = {
	nvram: b64("NVRAM-WRITTEN-BY-THE-GUEST"),
	tpm: [{ name: "tpm2-00.permall", data: b64("TPM-KEY-MADE-SINCE") }],
};
const notices = () =>
	b.rig.backups.attention().filter((a) => a.id.startsWith("restore-firmware:"));
/** The owner runs the machine for a while: its firmware files change, and it is stopped again. */
const ownerRuns = () => {
	b.bh.running(NAME, true);
	b.bh.state.set(b.uuid, USED);
	b.bh.running(NAME, false);
};
/** The process that held the machine for the killed job is gone (a restart): its holds are gone with it. */
const restarted = () =>
	(b.rig.machines as unknown as { holds: Map<string, unknown> }).holds.clear();

/** Starts a restore over the machine and waits until it has reached the helper's `step`, which never answers (the process dies there). */
async function killedAt(backupId: string, step: "commit" | "settle") {
	b.bh.hang.push({ step });
	const started = await startRestore(b.rig.backups, overwriteInput(backupId));
	await vi.waitFor(() => expect(b.bh.steps).toContain(`${step}:${b.uuid}`));
	await b.rig.jobs.stop();
	expect(b.rig.jobs.get(started.jobId)?.state).toBe("interrupted");
	restarted();
	return started;
}

describe("a restore whose settle did not happen (review I-A a, b)", () => {
	beforeEach(async () => {
		b = await boxRig();
	});
	afterEach(() => b.dispose());

	test("the next restore finishes the earlier one first, before it copies anything (m-3), and the live state is never replayed", async () => {
		const { id } = await b.backup();
		b.bh.reject.push({
			step: "settle",
			error: new NeoError("UNAVAILABLE", "the box went away"),
		});
		const first = await overwrite(id);
		expect(first.view.state, first.view.message).toBe("succeeded");
		expect(
			(first.view.result as { warnings?: string[] }).warnings?.join(" "),
		).toMatch(/next check/);
		// the old state is still kept beside the restored one, and the job's folder says so
		expect(b.bh.kept.has(b.uuid)).toBe(true);
		expect(pendingOf(first.started.jobId)).toMatchObject({
			machine: NAME,
			overwrite: true,
		});
		// a month later: the machine's state has moved on (on the restored disks, with the restored state)
		b.bh.state.set(b.uuid, USED);
		// the box cannot settle it now: the next restore is refused at once, nothing is copied and nothing staged
		b.bh.reject.length = 0;
		b.bh.reject.push({
			step: "settle",
			error: new NeoError("UNAVAILABLE", "the box went away"),
		});
		b.bh.steps.length = 0;
		await expect(
			startRestore(b.rig.backups, overwriteInput(id)),
		).rejects.toThrow(/has not finished/);
		expect(b.bh.steps.some((s) => s.startsWith("stage"))).toBe(false);
		expect(await restored()).toHaveLength(1);
		expect(b.bh.state.get(b.uuid)).toEqual(USED);
		expect(b.bh.kept.has(b.uuid)).toBe(true);
		// the box answers again: the next restore settles the first one (the kept copy goes, the live state is not replayed), then runs
		b.bh.reject.length = 0;
		const second = await overwrite(id);
		expect(second.view.state, second.view.message).toBe("succeeded");
		expect(pendingOf(first.started.jobId)).toBeNull();
		expect(b.bh.kept.size).toBe(0);
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: NVRAM, tpm: TPM });
	});

	test("a restore as a new machine keeps nothing: no kept copy, no settle, no note (review I-A b)", async () => {
		const { id } = await b.backup();
		const { started, view } = await asNew(id, "again");
		expect(view.state, view.message).toBe("succeeded");
		const fresh = (await b.th.box.vm.get("again"))?.id as string;
		expect(b.bh.commits).toEqual([{ uuid: fresh, keep: false }]);
		expect(b.bh.kept.size).toBe(0);
		expect(b.bh.steps.filter((s) => s.startsWith("settle"))).toEqual([]);
		expect(pendingOf(started.jobId)).toBeNull();
		expect(b.bh.state.get(fresh)).toEqual({ nvram: NVRAM, tpm: TPM });
	});

	test("a restore as a new machine does not take the UEFI file of a machine that was renamed on the box", async () => {
		const { id } = await b.backup();
		// the machine was called `again` once: its definition still names the file of that name
		const real = b.th.box.vm.definitions.bind(b.th.box.vm);
		b.th.box.vm.definitions = async (name) =>
			(await real(name)).map((d) => ({
				...d,
				xml: d.xml.replace(`nvram/${NAME}_VARS`, "nvram/again_VARS"),
			}));
		const before = await volumes();
		b.bh.steps.length = 0;
		const { view } = await asNew(id, "again");
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(
			new RegExp(`belongs to a machine that is there \\(${NAME}\\)`),
		);
		expect(b.bh.steps).toEqual([]);
		expect(await volumes()).toEqual(before);
		expect(await b.th.box.vm.get("again")).toBeNull();
		b.th.box.vm.definitions = real;
		const again = await asNew(id, "again");
		expect(again.view.state, again.view.message).toBe("succeeded");
	});

	test("a UEFI machine restored with a fresh TPM is asked too: its definition names the file", async () => {
		const { id } = await b.backup();
		const real = b.th.box.vm.definitions.bind(b.th.box.vm);
		b.th.box.vm.definitions = async (name) =>
			(await real(name)).map((d) => ({
				...d,
				xml: d.xml.replace(`nvram/${NAME}_VARS`, "nvram/again_VARS"),
			}));
		const { view } = await asNew(id, "again", "fresh");
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/belongs to a machine that is there/);
	});

	test("a restore over a machine does not write the UEFI file that a renamed machine still uses", async () => {
		const { id } = await b.backup();
		const vm = b.th.box.vm;
		await addMachine(vm, "renamed");
		await b.rig.machines.refresh();
		// the machine `renamed` was once called as this one is now: its definition names that file
		const real = vm.definitions.bind(vm);
		vm.definitions = async (name) =>
			(await real(name)).map((d) => ({
				...d,
				xml: d.xml.replace("nvram/renamed_VARS", `nvram/${NAME}_VARS`),
			}));
		b.bh.state.set(b.uuid, USED);
		const before = await volumes();
		b.bh.steps.length = 0;
		const { view } = await overwrite(id);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(
			/belongs to a machine that is there \(renamed\)/,
		);
		expect(b.bh.steps).toEqual([]);
		expect(await volumes()).toEqual(before);
		expect(b.bh.state.get(b.uuid)).toEqual(USED);
	});

	test("the undo of a new machine reads a delete that lost its answer as done", async () => {
		const { id } = await b.backup();
		const vm = b.th.box.vm;
		const real = vm.deleteMachine.bind(vm);
		vm.deleteMachine = async (name, opts) => {
			vm.deleteMachine = real;
			await real(name, opts);
			throw new NeoError("UNAVAILABLE", "the box went away");
		};
		b.bh.reject.push({
			step: "commit",
			error: new NeoError("INTERNAL", "the helper refused"),
		});
		const { view } = await asNew(id, "again");
		expect(view.state).toBe("failed");
		expect(view.message).not.toMatch(/Do not start/);
		expect(await vm.get("again")).toBeNull();
	});

	// Deleting the new machine takes its UEFI and TPM files with it, and some of them may be older ones of the box: copied aside first.
	test.each([
		["keeps the files aside before it deletes it", false],
		["leaves it when the files cannot be kept aside", true],
	])("the undo of a new machine %s", async (_what, full) => {
		const { id } = await b.backup();
		b.bh.reject.push({
			step: "commit",
			error: new NeoError("INTERNAL", "the helper refused"),
		});
		if (full)
			b.bh.reject.push({
				step: "keep",
				error: new NeoError("CONFLICT", "no room to keep the files aside"),
			});
		b.bh.steps.length = 0;
		const { view } = await asNew(id, "again");
		expect(view.state).toBe("failed");
		const uuid = b.bh.steps
			.find((s) => s.startsWith("keep:"))
			?.slice("keep:".length);
		expect(uuid).toBeDefined();
		if (full)
			expect(await b.th.box.vm.get("again")).toMatchObject({ id: uuid });
		else {
			expect(await b.th.box.vm.get("again")).toBeNull();
			expect(b.bh.asideHolds(TPM[0]?.data as string, uuid)).toBe(true);
		}
	});

	// A BIOS machine with a TPM is read by the helper too, and the helper takes the UEFI file by name: when a renamed machine still
	// owns the file of that name, its variables are in the BIOS machine's backup, and a restore would write them over the file.
	test.each([
		["carries a UEFI file: refused", NVRAM, "failed", "restore"],
		["carries no UEFI file: not asked", null, "succeeded", "restore"],
		[
			"carries a UEFI file, with a fresh TPM: not asked, nothing is written",
			NVRAM,
			"succeeded",
			"fresh",
		],
	] as const)(
		"a restore as a new machine of a BIOS machine whose backup %s",
		async (_what, nvram, outcome, firmware) => {
			const vm = b.th.box.vm;
			const spec = minimalSpec(NAME, await vm.capabilities(), {
				tpm: true,
				uuid: b.uuid,
			});
			await vm.deleteMachine(NAME, { deleteDisks: false });
			await vm.define({
				...spec,
				firmware: { kind: "bios" },
				disks: spec.disks.map((d) => ({ ...d, volume: OLD_DISK })),
			});
			await addMachine(vm, "renamed");
			await b.rig.machines.refresh();
			b.bh.state.set(b.uuid, { nvram, tpm: TPM });
			const { id } = await b.backup();
			// the machine `renamed` was called `again` once: its definition still names the file of that name
			const real = vm.definitions.bind(vm);
			vm.definitions = async (name) =>
				(await real(name)).map((d) => ({
					...d,
					xml: d.xml.replace("nvram/renamed_VARS", "nvram/again_VARS"),
				}));
			b.bh.steps.length = 0;
			const { view } = await asNew(id, "again", firmware);
			expect(view.state, view.message).toBe(outcome);
			if (firmware === "fresh") expect(b.bh.steps).toEqual([]);
			if (outcome === "failed") {
				expect(view.message).toMatch(
					/belongs to a machine that is there \(renamed\)/,
				);
				expect(b.bh.steps).toEqual([]);
				expect(await vm.get("again")).toBeNull();
			}
		},
	);

	test("an overwrite asks the helper to keep the old state, and settles it", async () => {
		const { id } = await b.backup();
		const { started, view } = await overwrite(id);
		expect(view.state, view.message).toBe("succeeded");
		expect(b.bh.commits).toEqual([{ uuid: b.uuid, keep: true }]);
		expect(b.bh.steps.filter((s) => s.startsWith("settle"))).toHaveLength(1);
		expect(pendingOf(started.jobId)).toBeNull();
		expect(b.bh.kept.size).toBe(0);
	});

	test("a restore that fails before its commit only discards what it staged", async () => {
		const { id } = await b.backup();
		b.bh.reject.push({
			step: "commit",
			error: new NeoError("INTERNAL", "the helper failed"),
		});
		const { started, view } = await overwrite(id);
		expect(view.state).toBe("failed");
		// the commit was asked for, so the undo is a revert; nothing is left to find
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: OLD_NVRAM, tpm: OLD_TPM });
		expect(pendingOf(started.jobId)).toBeNull();
		expect(b.bh.staged.size).toBe(0);
		// a restore that fails before the commit was even asked for sends `discard`
		b.bh.reject.length = 0;
		b.bh.steps.length = 0;
		const real = b.th.box.vm.defineXml.bind(b.th.box.vm);
		b.th.box.vm.defineXml = async (xml, mode) => {
			if (mode === "replace")
				throw new NeoError("INTERNAL", "the definition was refused");
			return real(xml, mode);
		};
		const again = await overwrite(id);
		expect(again.view.state).toBe("failed");
		expect(b.bh.steps).toEqual([`stage:${b.uuid}`, `discard:${b.uuid}`]);
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: OLD_NVRAM, tpm: OLD_TPM });
		expect(b.bh.staged.size).toBe(0);
	});
});

describe("a box that cannot be reached during the undo (review I-A c, I-1 backward)", () => {
	beforeEach(async () => {
		b = await boxRig();
	});
	afterEach(() => b.dispose());

	/** The commit is done and its answer lost; the helper then stays away longer than the job waits. The undo puts the old disks back. */
	async function revertLost(id: string) {
		b.bh.lose.push({
			step: "commit",
			times: 1,
			after: () => {
				b.bh.down.value = true;
			},
		});
		const { started, view } = await overwrite(id);
		expect(view.state).toBe("failed");
		// the owner is told not to start it (m-4)
		expect(view.message).toMatch(/Do not start/);
		expect(await diskOf(NAME)).toEqual([OLD_DISK]);
		// the old machine has the backup's state right now
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: NVRAM, tpm: TPM });
		expect(pendingOf(started.jobId)).not.toBeNull();
		return started;
	}

	test("the old definition is back, the helper was away for the revert: the note stays and the sweep puts the old state back", async () => {
		const { id } = await b.backup();
		const started = await revertLost(id);
		// the sweep cannot reach the helper either: nothing is decided, the note stays
		await b.rig.backups.recoverFirmware();
		expect(pendingOf(started.jobId)).not.toBeNull();
		b.bh.down.value = false;
		await b.rig.backups.recoverFirmware();
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: OLD_NVRAM, tpm: OLD_TPM });
		expect(b.bh.kept.size).toBe(0);
		expect(pendingOf(started.jobId)).toBeNull();
		expect(notices()).toEqual([]);
	});

	test("the owner ran the machine on its old disks with the backup's state before the sweep: nothing is put over it, every copy stays, Home says so (I-1)", async () => {
		const { id } = await b.backup();
		const started = await revertLost(id);
		b.bh.down.value = false;
		ownerRuns();
		await b.rig.backups.recoverFirmware();
		// what the guest wrote is still there, the state from before the restore is still kept, the note owns it
		expect(b.bh.state.get(b.uuid)).toEqual(USED);
		expect(b.bh.kept.has(b.uuid)).toBe(true);
		expect(pendingOf(started.jobId)).not.toBeNull();
		expect(notices()).toMatchObject([
			{
				level: "warn",
				title: `${NAME} runs with the UEFI and TPM state of a backup`,
			},
		]);
		expect(notices()[0]?.detail).toMatch(/neo changed nothing/);
		// a later pass decides the same, and changes nothing either
		await b.rig.backups.recoverFirmware();
		expect(b.bh.state.get(b.uuid)).toEqual(USED);
		expect(b.bh.kept.has(b.uuid)).toBe(true);
		// restoring again is the way out the item names: the kept copy is let go, and the restore runs
		const again = await overwrite(id);
		expect(again.view.state, again.view.message).toBe("succeeded");
		expect(pendingOf(started.jobId)).toBeNull();
		expect(b.bh.kept.size).toBe(0);
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: NVRAM, tpm: TPM });
		await b.rig.backups.recoverFirmware();
		expect(notices()).toEqual([]);
	});

	test("the whole box is away for the undo: the machine stays on the restored disks, and the earlier state is kept while its old disk is there", async () => {
		const { id } = await b.backup();
		b.bh.lose.push({
			step: "commit",
			times: 1,
			after: () => {
				b.bh.down.value = true;
				b.th.box.setAway(true);
			},
		});
		const { started, view } = await overwrite(id);
		expect(view.state).toBe("failed");
		b.bh.down.value = false;
		b.th.box.setAway(false);
		// the connection finds its way back by itself
		await vi.waitFor(() => b.th.box.driver.get(NAME), { timeout: 10_000 });
		// the undo could not move the machine off the restored disks, so it left the firmware state with them
		expect((await diskOf(NAME))?.[0]).toMatch(/-vda-r/);
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: NVRAM, tpm: TPM });
		expect(pendingOf(started.jobId)).not.toBeNull();
		await b.rig.backups.recoverFirmware();
		// the restored state stays live; the earlier one belongs to the old disk, which is still there: it stays too (review I-1)
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: NVRAM, tpm: TPM });
		expect(b.bh.kept.has(b.uuid)).toBe(true);
		expect(pendingOf(started.jobId)).not.toBeNull();
		expect(notices()).toMatchObject([
			{ title: `The earlier UEFI and TPM state of ${NAME} is kept` },
		]);
		expect(notices()[0]?.detail).toContain(OLD_DISK);
		// the owner removes the old disk (Home lists it): the next check lets the earlier state go
		await b.rig.backups.recoverOldDisks();
		await b.rig.backups.removeOldDisk(b.th.box.id, "neo-vms", OLD_DISK);
		await b.rig.backups.recoverFirmware();
		expect(b.bh.kept.size).toBe(0);
		expect(pendingOf(started.jobId)).toBeNull();
		expect(notices()).toEqual([]);
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: NVRAM, tpm: TPM });
	});
});

describe("the panel is killed in the middle of a restore (review I-A d, I-1 forward)", () => {
	beforeEach(async () => {
		b = await boxRig();
	});
	afterEach(() => b.dispose());

	test("between the define and the commit: the sweep commits, and keeps the earlier state while the old disk is there", async () => {
		const { id } = await b.backup();
		const started = await killedAt(id, "commit");
		expect((await diskOf(NAME))?.[0]).toMatch(/-vda-r/);
		expect(b.bh.staged.has(b.uuid)).toBe(true);
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: OLD_NVRAM, tpm: OLD_TPM });
		expect(pendingOf(started.jobId)).not.toBeNull();
		await b.rig.backups.recoverFirmware();
		// disks and firmware belong together again; nothing of the earlier state is deleted while its disk is there
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: NVRAM, tpm: TPM });
		expect(b.bh.staged.size).toBe(0);
		expect(b.bh.kept.has(b.uuid)).toBe(true);
		expect(pendingOf(started.jobId)).not.toBeNull();
		// the sweep that runs again changes nothing
		await b.rig.backups.recoverFirmware();
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: NVRAM, tpm: TPM });
		expect(b.bh.kept.has(b.uuid)).toBe(true);
		// the old disk goes: so does the earlier state
		await b.rig.backups.recoverOldDisks();
		await b.rig.backups.removeOldDisk(b.th.box.id, "neo-vms", OLD_DISK);
		await b.rig.backups.recoverFirmware();
		expect(b.bh.kept.size).toBe(0);
		expect(pendingOf(started.jobId)).toBeNull();
	});

	test("between the define and the commit, and the owner ran the machine before the sweep: nothing is replaced, Home says so (I-1)", async () => {
		const { id } = await b.backup();
		const started = await killedAt(id, "commit");
		ownerRuns();
		await b.rig.backups.recoverFirmware();
		// the state the guest wrote is live and untouched; the backup's state is still staged; nothing was kept or deleted
		expect(b.bh.state.get(b.uuid)).toEqual(USED);
		expect(b.bh.staged.has(b.uuid)).toBe(true);
		expect(b.bh.kept.size).toBe(0);
		expect(pendingOf(started.jobId)).not.toBeNull();
		expect(notices()).toMatchObject([
			{
				title: `${NAME} runs with the UEFI and TPM state it had before a restore`,
			},
		]);
		// restoring again finishes it
		const again = await overwrite(id);
		expect(again.view.state, again.view.message).toBe("succeeded");
		expect(pendingOf(started.jobId)).toBeNull();
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: NVRAM, tpm: TPM });
	});

	test("between the commit and the settle: the old state is kept, the sweep settles it and the machine can be restored again", async () => {
		const { id } = await b.backup();
		const started = await killedAt(id, "settle");
		expect(b.bh.kept.has(b.uuid)).toBe(true);
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: NVRAM, tpm: TPM });
		// the old disk was given up before the settle
		expect(await volumes()).not.toContain(OLD_DISK);
		// the guest has run since, on the restored disks with the restored state: settling never touches the live files
		b.bh.state.set(b.uuid, USED);
		await b.rig.backups.recoverFirmware();
		expect(b.bh.kept.size).toBe(0);
		expect(b.bh.state.get(b.uuid)).toEqual(USED);
		expect(pendingOf(started.jobId)).toBeNull();
	});

	test("between the stage and the define: the machine is on its old disks, so the sweep discards the staged state", async () => {
		const { id } = await b.backup();
		const real = b.th.box.vm.defineXml.bind(b.th.box.vm);
		let reached: () => void = () => {};
		const there = new Promise<void>((r) => {
			reached = r;
		});
		b.th.box.vm.defineXml = async (xml, mode) => {
			if (mode !== "replace") return real(xml, mode);
			reached();
			await new Promise(() => {});
			return real(xml, mode);
		};
		const started = await startRestore(b.rig.backups, overwriteInput(id));
		await there;
		await b.rig.jobs.stop();
		restarted();
		expect(b.bh.staged.has(b.uuid)).toBe(true);
		expect(await diskOf(NAME)).toEqual([OLD_DISK]);
		// also when the owner has run the machine meanwhile: only the staged copy goes
		ownerRuns();
		await b.rig.backups.recoverFirmware();
		expect(b.bh.staged.size).toBe(0);
		expect(b.bh.state.get(b.uuid)).toEqual(USED);
		expect(pendingOf(started.jobId)).toBeNull();
	});

	test("a restore that runs on the machine now is not touched by the sweep", async () => {
		const { id } = await b.backup();
		const started = await killedAt(id, "commit");
		// a newer restore of the same machine is under way (it has staged state of its own)
		const running = vi.spyOn(b.rig.jobs, "list").mockImplementation((filter) =>
			filter?.active
				? ([{ id: "newerrestore", kind: "vm.restore", target: NAME }] as never)
				: [
						{
							id: started.jobId,
							kind: "vm.restore",
							state: "interrupted",
						} as never,
					],
		);
		await b.rig.backups.recoverFirmware();
		running.mockRestore();
		expect(b.bh.staged.has(b.uuid)).toBe(true);
		expect(pendingOf(started.jobId)).not.toBeNull();
	});

	test("a note whose machine is gone touches only the files of that machine's UUID, also when another machine has its name (m-1)", async () => {
		const { id } = await b.backup();
		const started = await killedAt(id, "commit");
		b.bh.steps.length = 0;
		// the note names a machine that is not the one standing there now (it was deleted, and a machine of that name made later)
		const note = pendingOf(started.jobId);
		expect(note).not.toBeNull();
		const gone = "0c6f3a52-9d41-4a4e-8d57-3f6e7b1c2a10";
		const { writeFirmwarePending } = await import(
			"../jobs/firmware-pending.js"
		);
		writeFirmwarePending(b.rig.jobs.dirOf(started.jobId), {
			...(note as NonNullable<typeof note>),
			uuid: gone,
		});
		await b.rig.backups.recoverFirmware();
		expect(b.bh.steps).toEqual([`discard:${gone}`, `settle:${gone}`]);
		expect(pendingOf(started.jobId)).toBeNull();
		// the machine standing there keeps its live and its staged files
		expect(b.bh.staged.has(b.uuid)).toBe(true);
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: OLD_NVRAM, tpm: OLD_TPM });
	});

	test("a renamed machine is not touched, and Home says so", async () => {
		const { id } = await b.backup();
		const started = await killedAt(id, "commit");
		const note = pendingOf(started.jobId);
		const { writeFirmwarePending } = await import(
			"../jobs/firmware-pending.js"
		);
		// the note was written under the machine's earlier name
		writeFirmwarePending(b.rig.jobs.dirOf(started.jobId), {
			...(note as NonNullable<typeof note>),
			machine: "old-name",
		});
		b.bh.steps.length = 0;
		await b.rig.backups.recoverFirmware();
		expect(b.bh.steps).toEqual([]);
		expect(pendingOf(started.jobId)).not.toBeNull();
		expect(notices()[0]?.detail).toMatch(/renamed to box-vm-1/);
	});
});

describe("nothing runs twice at once (review I-2)", () => {
	beforeEach(async () => {
		b = await boxRig();
	});
	afterEach(() => b.dispose());

	test("two sweeps at once: one pass works on the note, the other joins it; the state is there once, with the backup's bytes", async () => {
		const { id } = await b.backup();
		const started = await killedAt(id, "commit");
		b.bh.steps.length = 0;
		b.bh.calls.most = 0;
		await Promise.all([
			b.rig.backups.sweepScratch(),
			b.rig.backups.sweepScratch(),
			b.rig.backups.sweepScratch(),
		]);
		// one pass, and one more for the requests that came during it (its commit finds nothing staged): never two at the same time
		expect(b.bh.calls.most).toBe(1);
		expect(b.bh.steps.filter((s) => s.startsWith("commit"))).toHaveLength(2);
		// the old state is kept (its disk is still there), the restored one is live
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: NVRAM, tpm: TPM });
		expect(b.bh.kept.has(b.uuid)).toBe(true);
		expect(b.bh.staged.size).toBe(0);
		expect(pendingOf(started.jobId)).not.toBeNull();
	});

	test("two firmware passes at once over one note: the second waits for the machine, the files are whole", async () => {
		const { id } = await b.backup();
		await killedAt(id, "commit");
		b.bh.steps.length = 0;
		b.bh.calls.most = 0;
		await Promise.all([
			b.rig.backups.recoverFirmware(),
			b.rig.backups.recoverFirmware(),
		]);
		expect(b.bh.calls.most).toBe(1);
		expect(b.bh.steps.filter((s) => s.startsWith("commit"))).toHaveLength(1);
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: NVRAM, tpm: TPM });
		expect(b.bh.kept.files(b.uuid).length).toBeGreaterThan(0);
	});

	test("a restore that starts while the sweep works on the machine is refused; a sweep while a restore starts leaves it alone", async () => {
		const { id } = await b.backup();
		const started = await killedAt(id, "commit");
		// the sweep is between its look at the box and its commit
		const gate = b.bh.hold("commit");
		const pass = b.rig.backups.recoverFirmware();
		await gate.reached;
		await expect(
			startRestore(b.rig.backups, overwriteInput(id)),
		).rejects.toThrow(/busy/);
		gate.release();
		await pass;
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: NVRAM, tpm: TPM });
		// the other way round: a restore holds the machine (it is checking the backup), the sweep does not touch its notes
		await b.rig.backups.recoverOldDisks();
		await b.rig.backups.removeOldDisk(b.th.box.id, "neo-vms", OLD_DISK);
		const release = await b.rig.machines.hold(NAME, "restore");
		b.bh.steps.length = 0;
		await b.rig.backups.recoverFirmware();
		expect(b.bh.steps).toEqual([]);
		expect(pendingOf(started.jobId)).not.toBeNull();
		release();
		await b.rig.backups.recoverFirmware();
		expect(pendingOf(started.jobId)).toBeNull();
	});
});

// ---- I-B ----

/** Another machine on box 2 stands on the old disk of NAME (its overlay names it as the base): the restore cannot delete it. */
async function holdTheOldDisk(): Promise<void> {
	const head = qcow2Header({ backing: OLD_DISK, backingFormat: "qcow2" });
	await b.th.box.vm.createVolume("neo-vms", "child.qcow2", 1 << 20, "qcow2");
	await b.th.box.vm.writeVolume(
		"neo-vms",
		"child.qcow2",
		head.length,
		Readable.from([head]),
	);
	const { minimalSpec } = await import(
		"../../../../packages/host/src/contract/vm.contract.js"
	);
	const spec = minimalSpec("child", await b.th.box.vm.capabilities());
	await b.th.box.vm.define({
		...spec,
		disks: spec.disks.map((d) => ({
			...d,
			volume: "child.qcow2",
			format: "qcow2",
		})),
	});
}

describe("the old disks of a finished restore are recorded once (review I-B)", () => {
	beforeEach(async () => {
		b = await boxRig();
	});
	afterEach(() => b.dispose());

	test("a volume of the same name that turns up months later is not an old disk and is never removed by a sweep", async () => {
		const { id } = await b.backup();
		await holdTheOldDisk();
		const { started, view } = await overwrite(id);
		expect(view.state, view.message).toBe("succeeded");
		await vi.waitFor(() => expect(b.rig.backups.oldDisks()).toHaveLength(1));
		// the owner removes the machine that held it; the sweep removes the old disk and the list is empty
		await b.th.box.vm.deleteMachine("child", { deleteDisks: true });
		await b.rig.backups.sweepOldDisks();
		expect(b.rig.backups.oldDisks()).toEqual([]);
		expect(await volumes()).not.toContain(OLD_DISK);
		expect(
			existsSync(join(b.rig.jobs.dirOf(started.jobId), "old-disks.recorded")),
		).toBe(true);
		// a machine of the same name is made later, and its owner deletes it but keeps its disk
		await b.th.box.vm.createVolume("neo-vms", OLD_DISK, 1 << 20, "qcow2");
		await b.rig.backups.sweepScratch();
		await b.rig.backups.sweepScratch();
		expect(b.rig.backups.oldDisks()).toEqual([]);
		expect(await volumes()).toContain(OLD_DISK);
	});

	test("the sweep alone records a restore nobody saw end, once", async () => {
		const { id } = await b.backup();
		await holdTheOldDisk();
		const { started } = await overwrite(id);
		await vi.waitFor(() => expect(b.rig.backups.oldDisks()).toHaveLength(1));
		// nobody saw it end (the process was down): no mark, no list
		const { rmSync } = await import("node:fs");
		rmSync(join(b.rig.jobs.dirOf(started.jobId), "old-disks.recorded"));
		const { writeOldDisks } = await import("./engine-state.js");
		writeOldDisks(b.rig.db, [], 0);
		await b.rig.backups.recoverOldDisks();
		expect(b.rig.backups.oldDisks()).toMatchObject([
			{ volume: OLD_DISK, machine: NAME },
		]);
		// removed meanwhile: a later pass does not bring it back
		writeOldDisks(b.rig.db, [], 0);
		await b.rig.backups.recoverOldDisks();
		expect(b.rig.backups.oldDisks()).toEqual([]);
	});

	test("a disk of another pool, and a disk the machine of that name stands on, is not recorded", async () => {
		const uuid = b.uuid;
		const box = b.th.box.id;
		await b.rig.backups.recordOldDisks(box, { name: NAME, uuid }, [
			{ pool: "neo-iso", volume: "some.iso", why: "x" },
			{ pool: "other-pool", volume: "disk.qcow2", why: "x" },
			// the machine NAME stands on this volume now: it is its disk, not an old one
			{ pool: "neo-vms", volume: OLD_DISK, why: "x" },
		]);
		expect(b.rig.backups.oldDisks()).toEqual([]);
	});

	test("an entry of another pool is neither removed nor asked about", async () => {
		const { writeOldDisks } = await import("./engine-state.js");
		writeOldDisks(
			b.rig.db,
			[
				{
					box: b.th.box.id,
					pool: "neo-iso",
					volume: "some.iso",
					machine: NAME,
					machineUuid: b.uuid,
					why: "x",
					since: 1,
					capacityBytes: null,
				},
			],
			1,
		);
		await b.rig.backups.sweepOldDisks();
		expect(b.rig.backups.oldDisks()).toHaveLength(1);
		await expect(
			b.rig.backups.removeOldDisk(b.th.box.id, "neo-iso", "some.iso"),
		).rejects.toThrow(/machine pool/);
	});
});
