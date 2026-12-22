import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type MockVm, qcow2Header } from "@neo/host";
import type { RestoreInput } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { AgentHelper } from "../agent/ops.js";
import { startTestHost, type TestHost } from "../agent/test-rig.js";
import { startRestore } from "./restore.js";
import { finished, makeRig, type Rig } from "./test-rig.js";

// Restore of machines on box 2, and of backups made on one box onto the other (second box, phase 2, milestone 2): the real agent in this process behind a pipe, a mock host
// behind it, and the engine, the jobs and the restore on box 1's side exactly as they run. Box 2's helper keeps the UEFI and TPM state.

const TARGET = { mount: "nas", folder: "neo-backups/vms" } as const;
const NAME = "box-vm-1";
const _GIB = 2 ** 30;
const b64 = (text: string) => Buffer.from(text).toString("base64");
const NVRAM = b64("NVRAM-VARS-OF-BOX-2");
const TPM = [{ name: "tpm2-00.permall", data: b64("SEALED-KEYS-OF-BOX-2") }];

/** The neo-helper of box 2: the firmware state of every machine by uuid, and what was staged and committed into it. */
function boxHelper() {
	const state = new Map<
		string,
		{ nvram: string | null; tpm: { name: string; data: string }[] | null }
	>();
	const staged: Record<string, unknown>[] = [];
	const steps: string[] = [];
	const helper: AgentHelper = {
		async call(op, args) {
			const a = args as { uuid: string; step?: string } & Record<
				string,
				unknown
			>;
			if (op === "vm.firmware.read")
				return {
					...(state.get(a.uuid) ?? { nvram: null, tpm: null }),
					skipped: [],
				};
			if (op === "vm.firmware.write") {
				steps.push(`${a.step}:${a.uuid}`);
				if (a.step === "stage") staged.push(a);
				if (a.step === "commit") {
					const s = staged.at(-1) as { nvram?: string; tpm?: never[] };
					state.set(a.uuid, { nvram: s.nvram ?? null, tpm: s.tpm ?? null });
				}
				return { ok: true };
			}
			throw new Error(`unexpected ${op}`);
		},
	};
	return { helper, state, staged, steps };
}

let th: TestHost;
let rig: Rig;
let bh: ReturnType<typeof boxHelper>;
let uuid: string;

async function setup(
	opts: Parameters<typeof makeRig>[0] = {},
	poolBytes?: number,
) {
	bh = boxHelper();
	th = await startTestHost([NAME], poolBytes, bh.helper);
	uuid = (await th.box.vm.get(NAME))?.id as string;
	bh.state.set(uuid, { nvram: NVRAM, tpm: TPM });
	rig = await makeRig({
		vm: th.composite as never,
		boxName: () => "box 2",
		...opts,
	});
	// the machines service has listed box 2's machine by now
	await rig.machines.refresh();
}
afterEach(async () => {
	rig?.dispose();
	await th?.stop();
});

const folderOf = (path: string) => join(rig.base, "mnt", "nas", path);
async function backup(over: Record<string, unknown> = {}) {
	const started = await rig.backups.run({
		name: NAME,
		target: TARGET,
		...over,
	});
	const view = await finished(rig.jobs, started.jobId);
	return {
		id: started.backupId,
		view,
		dir: folderOf(rig.backups.get(started.backupId).path),
	};
}
const poolNames = async (vm: MockVm) =>
	(await vm.volumes("neo-vms")).map((v) => v.name);
const _sha = (path: string) =>
	createHash("sha256").update(readFileSync(path)).digest("hex");

describe("restore: which box", () => {
	beforeEach(() => setup());

	const op = () => crypto.randomUUID();
	async function restore(input: Record<string, unknown>) {
		const started = await startRestore(rig.backups, input as RestoreInput);
		return { started, view: await finished(rig.jobs, started.jobId) };
	}

	test("a backup of a machine on box 2 comes back as a new machine on box 1, and on box 2", async () => {
		const { id } = await backup();
		const onOne = await restore({
			backupId: id,
			mode: "new",
			name: "back-on-one",
			box: "local",
			startAfter: false,
			opId: op(),
		});
		expect(onOne.view.state, onOne.view.message).toBe("succeeded");
		expect(await th.local.get("back-on-one")).not.toBeNull();
		expect(await th.box.vm.get("back-on-one")).toBeNull();
		const onTwo = await restore({
			backupId: id,
			mode: "new",
			name: "back-on-two",
			box: th.box.id,
			startAfter: false,
			opId: op(),
		});
		expect(onTwo.view.state, onTwo.view.message).toBe("succeeded");
		const made = await th.box.vm.get("back-on-two");
		expect(made?.disks.map((d) => d.volume)).toEqual(["back-on-two-vda.qcow2"]);
		expect(await poolNames(th.box.vm)).toContain("back-on-two-vda.qcow2");
		expect(await poolNames(th.local as MockVm)).not.toContain(
			"back-on-two-vda.qcow2",
		);
		expect(await th.local.get("back-on-two")).toBeNull();
		// the firmware state went to box 2's helper, committed
		expect(bh.steps.filter((s) => s.startsWith("commit"))).toHaveLength(1);
		expect(bh.state.get(made?.id as string)).toMatchObject({ nvram: NVRAM });
	});

	test("without a box the restore goes where the machine of the backup lives now", async () => {
		const { id } = await backup();
		const { view } = await restore({
			backupId: id,
			mode: "new",
			name: "same-box",
			startAfter: false,
			opId: op(),
		});
		expect(view.state, view.message).toBe("succeeded");
		expect(await th.box.vm.get("same-box")).not.toBeNull();
		expect(await th.local.get("same-box")).toBeNull();
	});

	test("a machine is only replaced on the box it is on", async () => {
		const { id } = await backup();
		await expect(
			startRestore(rig.backups, {
				backupId: id,
				mode: "overwrite",
				confirmName: NAME,
				box: "local",
				safetySnapshot: false,
				opId: op(),
			} as RestoreInput),
		).rejects.toMatchObject({ code: "INVALID" });
		// on its own box it works, and nothing else is touched
		const before = (await th.box.vm.list()).map((m) => m.name).sort();
		const { view } = await restore({
			backupId: id,
			mode: "overwrite",
			confirmName: NAME,
			safetySnapshot: false,
			opId: op(),
		});
		expect(view.state, view.message).toBe("succeeded");
		expect((await th.box.vm.list()).map((m) => m.name).sort()).toEqual(before);
		expect(await th.local.get(NAME)).toBeNull();
	});

	test("a name that the other box has is refused, also for a restore on this one", async () => {
		const { id } = await backup();
		await expect(
			startRestore(rig.backups, {
				backupId: id,
				mode: "new",
				name: NAME,
				box: "local",
				startAfter: false,
				opId: op(),
			} as RestoreInput),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("a restore that fails leaves the old machine as it was (box 2 refuses the definition)", async () => {
		const { id } = await backup();
		const before = await th.box.vm.dumpXml(NAME);
		const real = th.box.vm.defineXml.bind(th.box.vm);
		th.box.vm.defineXml = async (xml, mode) => {
			if (mode === "replace") throw new Error("box 2 cannot define it");
			return await real(xml, mode);
		};
		const { view } = await restore({
			backupId: id,
			mode: "overwrite",
			confirmName: NAME,
			safetySnapshot: false,
			opId: op(),
		});
		expect(view.state).toBe("failed");
		th.box.vm.defineXml = real;
		expect(await th.box.vm.dumpXml(NAME)).toBe(before);
		// the volumes the restore had made are gone again
		expect(
			(await poolNames(th.box.vm)).filter((n) => /-r[0-9a-f]{6}\./.test(n)),
		).toEqual([]);
	});
});

describe("an old disk that a restore has to leave behind", () => {
	beforeEach(() => setup());
	const op = () => crypto.randomUUID();

	test("is remembered and shown, is not removed while a machine holds it, and goes when nothing does", async () => {
		const { id } = await backup();
		// another machine on box 2 stands on the old disk: its overlay names it as the base
		const old = `${NAME}-disk0.qcow2`;
		const head = qcow2Header({ backing: old, backingFormat: "qcow2" });
		await th.box.vm.createVolume("neo-vms", "child.qcow2", 1 << 20, "qcow2");
		await th.box.vm.writeVolume(
			"neo-vms",
			"child.qcow2",
			head.length,
			(await import("node:stream")).Readable.from([head]),
		);
		const { minimalSpec } = await import(
			"../../../../packages/host/src/contract/vm.contract.js"
		);
		const spec = minimalSpec("child", await th.box.vm.capabilities());
		await th.box.vm.define({
			...spec,
			disks: spec.disks.map((d) => ({
				...d,
				volume: "child.qcow2",
				format: "qcow2",
			})),
		});
		const started = await startRestore(rig.backups, {
			backupId: id,
			mode: "overwrite",
			confirmName: NAME,
			safetySnapshot: false,
			opId: op(),
		} as RestoreInput);
		const view = await finished(rig.jobs, started.jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(JSON.stringify(view.result)).toContain(old);
		// the job's end is seen by the server a moment later
		await new Promise((r) => setTimeout(r, 100));
		const listed = rig.backups.oldDisks();
		expect(listed).toHaveLength(1);
		expect(listed[0]).toMatchObject({
			box: th.box.id,
			volume: old,
			machine: NAME,
		});
		expect(
			rig.backups.attention().some((a) => a.id.startsWith("old-disk:")),
		).toBe(true);
		expect(await poolNames(th.box.vm)).toContain(old);
		// held: neither the owner's removal nor the sweep takes it
		await expect(
			rig.backups.removeOldDisk(th.box.id, "neo-vms", old),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await rig.backups.sweepOldDisks();
		expect(await poolNames(th.box.vm)).toContain(old);
		// the holder goes: the next sweep removes the disk and the item is gone
		await th.box.vm.deleteMachine("child", { deleteDisks: true });
		await rig.backups.sweepOldDisks();
		expect(await poolNames(th.box.vm)).not.toContain(old);
		expect(rig.backups.oldDisks()).toEqual([]);
		expect(
			rig.backups.attention().some((a) => a.id.startsWith("old-disk:")),
		).toBe(false);
	});
});
