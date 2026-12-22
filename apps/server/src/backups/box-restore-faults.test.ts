import { existsSync } from "node:fs";
import { Readable } from "node:stream";
import { NeoError, type RestoreInput } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { readLeftovers } from "../jobs/leftovers.js";
import {
	type BoxRig,
	boxRig,
	NAME,
	NVRAM,
	OLD_NVRAM,
	OLD_TPM,
	TPM,
} from "./box-test-helper.js";
import { startRestore } from "./restore.js";
import { finished } from "./test-rig.js";

// A restore on box 2 with the connection lost at each step (second box, phase 2, milestone 2, review I-1 and I-5): the box is asked what is
// there instead of a flag being trusted, a firmware state that was committed is put back, and what the job made on the box goes.

let b: BoxRig;
const op = () => crypto.randomUUID();
const volumes = async () =>
	(await b.th.box.vm.volumes("neo-vms")).map((v) => v.name);
const lost = () => new NeoError("UNAVAILABLE", "the box went away");

/** Wraps a method of box 2's driver: the call is done, then its answer is lost (the connection breaks), `times` times. */
function lostAnswer<K extends keyof typeof b.th.box.vm>(
	method: K,
	times: number,
	when: (args: unknown[]) => boolean = () => true,
) {
	const target = b.th.box.vm as unknown as Record<string, unknown>;
	const real = (target[method as string] as (...a: unknown[]) => unknown).bind(
		b.th.box.vm,
	);
	let left = times;
	target[method as string] = async (...args: unknown[]) => {
		const out = await real(...args);
		if (left > 0 && when(args)) {
			left -= 1;
			throw lost();
		}
		return out;
	};
}

async function overwrite(backupId: string) {
	const started = await startRestore(b.rig.backups, {
		backupId,
		mode: "overwrite",
		confirmName: NAME,
		safetySnapshot: false,
		opId: op(),
	} as RestoreInput);
	return { started, view: await finished(b.rig.jobs, started.jobId) };
}
async function asNew(backupId: string, name: string) {
	const started = await startRestore(b.rig.backups, {
		backupId,
		mode: "new",
		name,
		startAfter: false,
		opId: op(),
	} as RestoreInput);
	return { started, view: await finished(b.rig.jobs, started.jobId) };
}
const diskOf = async (name: string) =>
	(await b.th.box.vm.get(name))?.disks.map((d) => d.volume);

describe("a restore over a machine of box 2", () => {
	beforeEach(async () => {
		b = await boxRig();
	});
	afterEach(() => b.dispose());

	test("the answer of the replacing define is lost: the box is asked, the machine is on the restored disks, the restore goes on", async () => {
		const { id } = await b.backup();
		lostAnswer("defineXml", 1);
		const { view } = await overwrite(id);
		expect(view.state, view.message).toBe("succeeded");
		expect((await diskOf(NAME))?.[0]).toMatch(/^box-vm-1-vda-r/);
		// the old disk went after the new definition was in place, and the restored firmware state is the machine's
		expect(await volumes()).not.toContain("box-vm-1-disk0.qcow2");
		expect(b.bh.state.get(b.uuid)).toMatchObject({ nvram: NVRAM, tpm: TPM });
		expect(b.bh.kept.size).toBe(0);
	});

	test("the answer of the firmware commit is lost: it is asked again, 'nothing is staged' says it was done", async () => {
		const { id } = await b.backup();
		b.bh.lose.push({ step: "commit", times: 1 });
		const { view } = await overwrite(id);
		expect(view.state, view.message).toBe("succeeded");
		expect(b.bh.state.get(b.uuid)).toMatchObject({ nvram: NVRAM, tpm: TPM });
		// settled: no copy of the old state is left in libvirt's folders
		expect(b.bh.kept.size).toBe(0);
		expect(b.bh.steps.filter((s) => s.startsWith("settle"))).toHaveLength(1);
	});

	test("the define was done, the commit then fails: the old definition, the old disks and the old firmware state are back", async () => {
		const { id } = await b.backup();
		const before = await b.th.box.vm.dumpXml(NAME);
		lostAnswer("defineXml", 1, (a) => String(a[1]) === "replace");
		b.bh.reject.push({
			step: "commit",
			error: new NeoError("INTERNAL", "the helper failed"),
		});
		const { view } = await overwrite(id);
		expect(view.state).toBe("failed");
		// the machine was switched on the box although the answer was lost: the job found out and put the old definition back
		expect(await b.th.box.vm.dumpXml(NAME)).toBe(before);
		expect(await diskOf(NAME)).toEqual(["box-vm-1-disk0.qcow2"]);
		expect((await volumes()).filter((n) => n.includes("-r"))).toEqual([]);
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: OLD_NVRAM, tpm: OLD_TPM });
		expect(b.bh.staged.size).toBe(0);
	});

	test("the commit was done and its answer lost, the box stays away for the whole wait: when it is back the undo puts the old firmware state back", async () => {
		const { id } = await b.backup();
		b.bh.lose.push({
			step: "commit",
			times: 1,
			after: () => {
				b.bh.down.value = true;
				setTimeout(() => {
					b.bh.down.value = false;
				}, 150);
			},
		});
		const { view } = await overwrite(id);
		expect(view.state).toBe("failed");
		// the TPM and UEFI state of the backup must not stay with the old machine
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: OLD_NVRAM, tpm: OLD_TPM });
		expect(await diskOf(NAME)).toEqual(["box-vm-1-disk0.qcow2"]);
		expect((await volumes()).filter((n) => n.includes("-r"))).toEqual([]);
	});

	test("the connection breaks in the middle of the upload of a disk: the half disk is removed when the box is back, the machine is untouched", async () => {
		const { id } = await b.backup();
		const before = await b.th.box.vm.dumpXml(NAME);
		const real = b.th.box.vm.writeVolume.bind(b.th.box.vm);
		let broke = false;
		b.th.box.vm.writeVolume = async (pool, name, bytes, source, opts) => {
			if (broke) return real(pool, name, bytes, source, opts);
			broke = true;
			// some of the bytes arrive, then the connection breaks
			for await (const _ of source) break;
			b.th.box.setAway(true);
			setTimeout(() => b.th.box.setAway(false), 40);
			throw lost();
		};
		const { view } = await overwrite(id);
		expect(view.state).toBe("failed");
		expect(await b.th.box.vm.dumpXml(NAME)).toBe(before);
		expect((await volumes()).filter((n) => n.includes("-r"))).toEqual([]);
		expect(b.bh.state.get(b.uuid)).toEqual({ nvram: OLD_NVRAM, tpm: OLD_TPM });
	});
});

describe("a restore as a new machine on box 2", () => {
	beforeEach(async () => {
		b = await boxRig();
	});
	afterEach(() => b.dispose());

	test("the answer of the define is lost: the box is asked, the machine is there with the job's UUID, the restore goes on", async () => {
		const { id } = await b.backup();
		lostAnswer("defineXml", 1);
		const { started, view } = await asNew(id, "again");
		expect(view.state, view.message).toBe("succeeded");
		expect(await b.th.box.vm.get("again")).not.toBeNull();
		expect(readLeftovers(b.rig.jobs.dirOf(started.jobId))).toEqual([]);
	});

	test("the define was done and its answer lost, then the restore fails: the machine is found by the box's facts and removed, with its disks", async () => {
		const { id } = await b.backup();
		lostAnswer("defineXml", 1);
		b.bh.reject.push({
			step: "commit",
			error: new NeoError("INTERNAL", "the helper failed"),
		});
		const { started, view } = await asNew(id, "again");
		expect(view.state).toBe("failed");
		expect(await b.th.box.vm.get("again")).toBeNull();
		expect(await volumes()).toEqual(["box-vm-1-disk0.qcow2"]);
		// nothing is left for the server to hold for ever (a machine without a stamp)
		expect(readLeftovers(b.rig.jobs.dirOf(started.jobId))).toEqual([]);
		expect(existsSync(b.rig.jobs.dirOf(started.jobId))).toBe(true);
	});
});
void Readable;
