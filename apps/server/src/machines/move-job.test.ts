import { afterEach, describe, expect, test } from "vitest";
import { finished } from "../backups/test-rig.js";
import { type MoveRig, MV, moveRig, NVRAM, TPM } from "./move-rig.js";

// The job that moves a machine to the other box, on two mock boxes (second box, phase 2, milestone 3).

let m: MoveRig;
afterEach(() => m.dispose());

const run = async (opts: { backup?: boolean } = {}) => {
	const started = await m.move(opts);
	return finished(m.rig.jobs, started.jobId);
};
const volumes = async (vm: MoveRig["src"]) =>
	(await vm.volumes("neo-vms")).map((v) => v.name);

describe("a move that works", () => {
	test("a stopped machine: it is defined on the target with the same UUID and MAC, its firmware state is there, the original is kept", async () => {
		m = await moveRig();
		const before = await m.src.get(MV);
		const view = await run();
		expect(view.state, view.message).toBe("succeeded");
		const there = await m.dst.get(MV);
		expect(there).toMatchObject({ id: m.uuid, state: "stopped" });
		expect(there?.nics.map((n) => n.mac)).toEqual(
			before?.nics.map((n) => n.mac),
		);
		// the source has no definition and its disk is kept
		expect(await m.src.get(MV)).toBeNull();
		expect(await volumes(m.src)).toContain(`${MV}-disk0.qcow2`);
		expect(await volumes(m.dst)).toContain(`${MV}-disk0.qcow2`);
		// firmware: the target has the state, the source still has its own
		expect(m.dstHelper.state.get(m.uuid)).toMatchObject({
			nvram: NVRAM,
			tpm: TPM,
		});
		expect(m.srcHelper.state.get(m.uuid)).toMatchObject({
			nvram: NVRAM,
			tpm: TPM,
		});
		expect(m.dstHelper.kept.size).toBe(0);
		const row = m.rig.machines.originals.get(m.uuid);
		expect(row).toMatchObject({ state: "kept", name: MV });
		expect(row?.xml).toContain(m.uuid);
	});

	test("a running machine is shut down cleanly first and started on the target; the speed is remembered", async () => {
		m = await moveRig({ running: true });
		const view = await run();
		expect(view.state, view.message).toBe("succeeded");
		expect(await m.dst.get(MV)).toMatchObject({ id: m.uuid, state: "running" });
		expect(await m.src.get(MV)).toBeNull();
		expect(m.rig.machines.originals.get(m.uuid)?.startAfter).toBe(true);
		expect(m.startDeps.speed("local", m.box.id)).not.toBeNull();
	});
});
