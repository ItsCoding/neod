import type { KeptDefinition } from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { b64 } from "../backups/box-test-helper.js";
import { finished } from "../backups/test-rig.js";
import { type MoveRig, MV, moveRig } from "./move-rig.js";

// Second full review of PR #29, F-2: a machine that was renamed on the target (`virsh domrename`) keeps the NVRAM path of its old name.
// The files a move finds there are only a leftover when no definition on the target names them, whatever its machine is called now.

let m: MoveRig;
afterEach(async () => {
	await m?.dispose();
});

const OLD = "mv-old";
const OWNER = "11111111-2222-4333-8444-555555555555";
const FILE = `/var/lib/libvirt/qemu/nvram/${MV}_VARS.qcow2`;
const THEIRS = { nvram: b64("NVRAM-OF-THE-RENAMED-MACHINE"), tpm: null };
const LEFTOVER = `${MV}-disk0.qcow2`;

/** `mv-old` on the target, whose definitions are what `kept` makes of its own one (which names a UEFI file of its own). */
async function renamedOnTarget(
	kept: (own: string, named: string) => KeptDefinition[],
): Promise<void> {
	await m.dst.createVolume("neo-vms", "old-disk0.qcow2", 2 ** 20, "qcow2");
	const xml = (await m.src.dumpXml(MV))
		.replace(`<name>${MV}</name>`, `<name>${OLD}</name>`)
		.replace(/<uuid>[^<]+<\/uuid>/, `<uuid>${OWNER}</uuid>`)
		.replace(`${MV}_VARS.qcow2`, `${OLD}_VARS.qcow2`)
		.replaceAll(LEFTOVER, "old-disk0.qcow2")
		.replaceAll(/02:00:00:00:00:0/g, "02:00:00:00:01:0");
	await m.dst.defineXml(xml, "create");
	const own = await m.dst.dumpXml(OLD);
	const named = own.replace(/(<nvram[^>]*>)[^<]*/, `$1${FILE}`);
	expect(own).not.toContain(FILE);
	expect(named).toContain(FILE);
	const real = m.dst.definitions.bind(m.dst);
	m.dst.definitions = async (name) =>
		name === OLD ? kept(own, named) : real(name);
	await m.rig.machines.refresh();
}
const theirFile = () => m.dstHelper.state.get(m.uuid);
/** The move ended without touching the file of the other machine, and the machine is where it was. */
async function refused(jobId: string): Promise<void> {
	const view = await finished(m.rig.jobs, jobId);
	expect(view.state).toBe("failed");
	expect(view.message).toMatch(
		/UEFI or TPM files of mv-1 that belong to a machine defined there \(mv-old\)/,
	);
	expect(m.dstHelper.steps.filter((s) => !s.startsWith("revert"))).toEqual([]);
	expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
	expect(await m.dst.get(MV)).toBeNull();
	expect((await m.dst.volumes("neo-vms")).map((v) => v.name)).toEqual([
		"old-disk0.qcow2",
	]);
	expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
}

describe("the UEFI file on the target belongs to a machine that was renamed there", () => {
	test.each<
		[string, boolean, (own: string, named: string) => KeptDefinition[]]
	>([
		[
			"its definition names it (box 2)",
			false,
			(_own, named) => [{ kind: "persistent", xml: named }],
		],
		[
			"its definition names it (box 1)",
			true,
			(_own, named) => [{ kind: "persistent", xml: named }],
		],
		[
			"it runs with it",
			false,
			(own, named) => [
				{ kind: "persistent", xml: own },
				{ kind: "live", xml: named },
			],
		],
		[
			"its managed save names it",
			false,
			(own, named) => [
				{ kind: "persistent", xml: own },
				{ kind: "managed-save", xml: named },
			],
		],
		[
			"a snapshot of it names it",
			false,
			(own, named) => [
				{ kind: "persistent", xml: own },
				{
					kind: "snapshot",
					xml: `<domainsnapshot><name>s</name>${named}</domainsnapshot>`,
				},
			],
		],
	])("%s: the move is refused, the file stays", async (_what, onBox2, kept) => {
		m = await moveRig({ onBox2 });
		await renamedOnTarget(kept);
		m.dstHelper.state.set(m.uuid, THEIRS, MV);
		await refused((await m.move()).jobId);
		expect(theirFile()).toEqual(THEIRS);
	});

	test("the file is not made yet, but the definition names it: refused too (both machines would use one file)", async () => {
		m = await moveRig();
		await renamedOnTarget((_own, named) => [
			{ kind: "persistent", xml: named },
		]);
		await refused((await m.move()).jobId);
		expect(theirFile()).toBeUndefined();
	});

	test("the machine was renamed while the disks were copied: refused before the stage, the machine is back on its box", async () => {
		m = await moveRig();
		let reads = 0;
		await renamedOnTarget((own, named) => [
			{ kind: "persistent", xml: reads > 1 ? named : own },
		]);
		m.dstHelper.before.read = () => {
			reads += 1;
			if (reads === 2) m.dstHelper.state.set(m.uuid, THEIRS, MV);
		};
		await refused((await m.move()).jobId);
		expect(reads).toBeGreaterThanOrEqual(2);
		expect(theirFile()).toEqual(THEIRS);
	});

	test("a machine on the target cannot be read: it may own the files, so nothing is written", async () => {
		m = await moveRig();
		await renamedOnTarget(() => {
			throw new NeoError("INTERNAL", "libvirt answered with an error");
		});
		m.dstHelper.state.set(m.uuid, THEIRS, MV);
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/mv-old cannot be read just now/);
		expect(theirFile()).toEqual(THEIRS);
		expect(m.dstHelper.steps).toEqual([]);
	});

	test("nobody names them: a leftover is replaced as before, next to a machine of another name", async () => {
		m = await moveRig();
		await renamedOnTarget((own) => [{ kind: "persistent", xml: own }]);
		m.dstHelper.state.set(m.uuid, THEIRS, MV);
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(theirFile()).toEqual(m.srcHelper.state.get(m.uuid));
	});
});
