import { Readable } from "node:stream";
import { qcow2Header } from "@neo/host";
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

describe("a disk that is mostly empty", () => {
	for (const onBox2 of [false, true]) {
		test(`${onBox2 ? "from box 2 to box 1" : "from box 1 to box 2"}: the empty parts are not written, and the copy is the same file`, async () => {
			m = await moveRig({ onBox2 });
			const disk = `${MV}-disk0.qcow2`;
			const MIB = 2 ** 20;
			const content = Buffer.concat([
				qcow2Header({ sizeBytes: 64 * MIB }),
				Buffer.alloc(2 * MIB, 3),
				Buffer.alloc(24 * MIB),
				Buffer.alloc(MIB, 9),
			]);
			await m.src.writeVolume(
				"neo-vms",
				disk,
				content.length,
				Readable.from(content),
			);
			const writes: number[] = [];
			const real = m.dst.writeVolume.bind(m.dst);
			m.dst.writeVolume = async (pool, name, bytes, source, opts) => {
				if (name === disk) writes.push(bytes);
				return real(pool, name, bytes, source, opts);
			};
			const view = await run();
			expect(view.state, view.message).toBe("succeeded");
			// less than the file was written (the 24 MiB of zeros were not), in more than one piece
			expect(writes.reduce((s, n) => s + n, 0)).toBeLessThan(
				content.length - 20 * MIB,
			);
			expect(writes.length).toBeGreaterThanOrEqual(2);
			const out = await m.dst.readVolume("neo-vms", disk);
			const parts: Buffer[] = [];
			for await (const c of out.stream) parts.push(c as Buffer);
			expect(Buffer.concat(parts).equals(content)).toBe(true);
		});
	}
});

describe("a cancel while the guest is still shutting down", () => {
	for (const onBox2 of [false, true])
		test(`${onBox2 ? "on box 2" : "on box 1"}: it is waited for and started again, as the dialog says`, async () => {
			m = await moveRig({ running: true, onBox2 });
			const real = m.src.power.bind(m.src);
			let asked = () => {};
			const shuttingDown = new Promise<void>((resolve) => {
				asked = resolve;
			});
			// the guest takes a moment to stop, as a real one does
			m.src.power = async (name, action) => {
				if (action !== "shutdown") return real(name, action);
				setTimeout(() => void real(name, action), 60);
				asked();
			};
			const { jobId } = await m.move();
			await shuttingDown;
			await m.rig.jobs.cancel(jobId);
			await m.rig.jobs.ended(jobId);
			// past the moment the guest would stop by itself
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect((await m.src.get(MV))?.state).toBe("running");
			expect(await m.dst.get(MV)).toBeNull();
			expect(m.rig.machines.originals.get(m.uuid)).toBeFalsy();
		});

	test("a guest that does not stop keeps running, and nothing is left of the move", async () => {
		m = await moveRig({ running: true });
		let asked = () => {};
		const shuttingDown = new Promise<void>((resolve) => {
			asked = resolve;
		});
		m.src.power = async (_name, action) => {
			if (action === "shutdown") asked();
		};
		const { jobId } = await m.move();
		await shuttingDown;
		await m.rig.jobs.cancel(jobId);
		await m.rig.jobs.ended(jobId);
		expect((await m.src.get(MV))?.state).toBe("running");
		expect(m.rig.machines.originals.get(m.uuid)).toBeFalsy();
	});
});
