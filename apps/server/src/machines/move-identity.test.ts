import { afterEach, describe, expect, test } from "vitest";
import { minimalSpec } from "../../../../packages/host/src/contract/vm.contract.js";
import { finished } from "../backups/test-rig.js";
import { type MoveRig, MV, moveRig } from "./move-rig.js";

// Review of fix round 1, N-1: what box 2 sends has to be what box 1 knows. The name, the UUID and the exact set of disks of the
// definition equal the move's row and the volumes this move copied; a disk another machine holds is refused. Checked on box 1 before
// every define: before the move touches anything, at the switch over, and on what the retire sends back.

let m: MoveRig;
afterEach(() => m.dispose());

const DISK = `${MV}-disk0.qcow2`;
const OTHER = "other-disk0.qcow2";
const MIB = 2 ** 20;
const names = async (vm: MoveRig["src"]) =>
	(await vm.volumes("neo-vms")).map((v) => v.name);
const diskElements = /<disk [^>]*device='disk'[\s\S]*?<\/disk>/g;

/** Another machine of box 1 with its own disk: the one a lying box 2 points the moved machine at. */
async function addOther(): Promise<void> {
	const caps = await m.local.capabilities();
	await m.local.createVolume("neo-vms", OTHER, 64 * MIB, "qcow2");
	const spec = minimalSpec("other", caps);
	await m.local.define({
		...spec,
		disks: spec.disks.map((d) => ({ ...d, volume: OTHER })),
	});
}

type Edit = (xml: string) => string;
const variants: Record<string, Edit> = {
	"scenario A: another name, the UUID of the machine, the disk of another machine":
		(xml) =>
			xml
				.replace(`<name>${MV}</name>`, "<name>other-name</name>")
				.replaceAll(DISK, OTHER),
	"scenario B: the name of the machine, another UUID": (xml) =>
		xml.replace(
			/<uuid>[^<]*<\/uuid>/,
			"<uuid>11111111-2222-4333-8444-555555555555</uuid>",
		),
	"another name only": (xml) =>
		xml.replace(`<name>${MV}</name>`, "<name>other-name</name>"),
	"an extra disk of another machine": (xml) =>
		xml.replace(
			"</devices>",
			`<disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='/var/lib/libvirt/images/neo-vms/${OTHER}'/><target dev='vdb' bus='virtio'/></disk></devices>`,
		),
	"a disk missing": (xml) => xml.replace(diskElements, ""),
	"a disk swapped for the disk of another machine": (xml) =>
		xml.replaceAll(DISK, OTHER),
};

/** The machine definition `dumpXml` of box 2 is made to answer from call number `from` on. */
function lieDump(rig: MoveRig, from: number, edit: Edit): void {
	const real = rig.src.dumpXml.bind(rig.src);
	let seen = 0;
	rig.src.dumpXml = async (name) => {
		const out = await real(name);
		return seen++ >= from ? edit(out) : out;
	};
}

/** Nothing of the machine is on box 1 (box 1 has its own other machine only), and it is defined on box 2 as before. */
async function expectUntouched(opts: { running?: boolean } = {}) {
	expect((await m.local.list()).map((x) => x.name)).toEqual(["other"]);
	expect(await names(m.dst)).toEqual([OTHER]);
	expect(await m.src.get(MV)).toMatchObject({
		id: m.uuid,
		...(opts.running ? { state: "running" } : {}),
	});
	expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
}

describe("N-1: a definition from box 2 is this move's machine and its disks", () => {
	test.each(Object.entries(variants))(
		"before the move touches anything: %s",
		async (_label, edit) => {
			m = await moveRig({ onBox2: true, running: true });
			await addOther();
			// call 0 is the check of the move; the job's own look is the second
			lieDump(m, 1, edit);
			const view = await finished(m.rig.jobs, (await m.move()).jobId);
			expect(view.state).toBe("failed");
			expect(view.message).toMatch(
				/not this move's|does not accept|not the disks/,
			);
			await expectUntouched({ running: true });
		},
	);

	test.each(Object.entries(variants))(
		"at the switch over, before the original is given up: %s",
		async (_label, edit) => {
			m = await moveRig({ onBox2: true });
			await addOther();
			let retired = 0;
			const real = m.src.retire.bind(m.src);
			m.src.retire = async (name) => {
				retired++;
				return real(name);
			};
			lieDump(m, 2, edit);
			const view = await finished(m.rig.jobs, (await m.move()).jobId);
			expect(view.state).toBe("failed");
			expect(view.message).toMatch(/not this move's|does not accept/);
			expect(retired).toBe(0);
			await expectUntouched();
		},
	);

	test.each(Object.entries(variants))(
		"on what the retire sends back: %s (the original is restored on box 2, nothing is defined on box 1)",
		async (_label, edit) => {
			m = await moveRig({ onBox2: true });
			await addOther();
			const real = m.src.retire.bind(m.src);
			m.src.retire = async (name) => {
				const out = await real(name);
				return { xml: edit(out.xml) };
			};
			const view = await finished(m.rig.jobs, (await m.move()).jobId);
			expect(view.state).toBe("failed");
			expect(view.message).toMatch(/not this move's|does not accept/);
			await expectUntouched();
		},
	);

	test("a disk that a machine of box 1 holds is refused, whatever the definition says about it", async () => {
		m = await moveRig({ onBox2: true });
		await addOther();
		// the definition is honest about its own disk; box 1 has a machine on a volume of the same name appearing after the copy
		const real = m.dst.createVolume.bind(m.dst);
		m.dst.createVolume = async (pool, name, ...rest) => {
			const out = await real(pool, name, ...rest);
			if (name === DISK) {
				const caps = await m.local.capabilities();
				const spec = minimalSpec("squatter", caps);
				await m.local.define({
					...spec,
					disks: spec.disks.map((d) => ({ ...d, volume: DISK })),
				});
			}
			return out;
		};
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/belongs to squatter|not this move's/);
		expect(await m.local.get(MV)).toBeNull();
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
	});

	test("an honest definition passes (the same checks do not refuse the machine itself)", async () => {
		m = await moveRig({ onBox2: true });
		await addOther();
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(await m.local.get(MV)).toMatchObject({ id: m.uuid });
	});
});
