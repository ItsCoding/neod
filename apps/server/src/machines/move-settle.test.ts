import { afterEach, describe, expect, test } from "vitest";
import { finished } from "../backups/test-rig.js";
import {
	liveRecovery,
	type MoveRig,
	MV,
	moveRig,
	restartedRecovery,
} from "./move-rig.js";
import { planStuckMove, settleStuckMove } from "./move-start.js";
import { OriginalStore } from "./originals.js";

// Review of fix round 1, N-2: a move that cannot finish by itself ends in "Settle this move". It shows what is on which box, brings the
// original back from the row where that is safe, releases the name and the disks only when nothing can start twice, deletes nothing, and
// otherwise says what the owner can do. Each state of the review (definition lost, no disks in the row, original disk gone with the copy
// complete) and the states around them are settled here.

let m: MoveRig;
afterEach(() => m.dispose());

const DISK = `${MV}-disk0.qcow2`;
const names = async (vm: MoveRig["src"]) =>
	(await vm.volumes("neo-vms")).map((v) => v.name);
const panelSide = (rig: MoveRig) =>
	rig.dst === rig.local ? rig.dst : rig.box.driver;

function gate() {
	let open: () => void = () => {};
	const opened = new Promise<void>((r) => {
		open = r;
	});
	let arrived: () => void = () => {};
	const reached = new Promise<void>((r) => {
		arrived = r;
	});
	return {
		hold: async () => {
			arrived();
			await opened;
		},
		open,
		reached,
	};
}

function at(vm: object, method: string, hook: () => Promise<void>): void {
	const target = vm as Record<string, (...a: unknown[]) => Promise<unknown>>;
	const real = target[method]?.bind(vm) as (
		...a: unknown[]
	) => Promise<unknown>;
	let seen = 0;
	target[method] = async (...args: unknown[]) => {
		if (seen++ === 0) await hook();
		return real(...args);
	};
}

const moved = async () => {
	m = await moveRig();
	const view = await finished(m.rig.jobs, (await m.move()).jobId);
	expect(view.state, view.message).toBe("succeeded");
};

/** The move parked between the retire and the define: the original is retired, the copy is not defined. */
async function parked() {
	m = await moveRig();
	const g = gate();
	at(panelSide(m), "defineXml", g.hold);
	await m.move();
	await g.reached;
	return g;
}

/** What a restarted panel has: the same boxes, none of the claims of the process that died. */
const restarted = (): typeof m.startDeps => ({
	...m.startDeps,
	machines: Object.create(m.startDeps.machines, {
		originals: { value: new OriginalStore(m.rig.db) },
	}),
});

const plan = (deps = m.startDeps) => planStuckMove(deps, { uuid: m.uuid });
const settle = (deps = m.startDeps) => settleStuckMove(deps, { uuid: m.uuid });

/** Nothing was deleted: every disk file is where it was, and the machine of the copy (when there is one) is there. */
async function filesStay(expected: { src: string[]; dst: string[] }) {
	expect(await names(m.src)).toEqual(expected.src);
	expect(await names(m.dst)).toEqual(expected.dst);
}

describe("the three stuck states of the review, and what settling does about them", () => {
	test("the definition was lost: the row is forgotten, the name is free, no file is touched", async () => {
		const g = await parked();
		m.rig.machines.originals.update(m.uuid, { xml: "", state: "copying" });
		const recovery = restartedRecovery(m);
		await recovery.sweep();
		// the recovery refuses to guess and says where to go
		const item = recovery.attention()[0];
		expect(item).toMatchObject({
			id: `machine-move:${m.uuid}`,
			action: "settle-move",
		});
		expect(item?.detail).toMatch(/Settle this move/);

		const seen = await plan(restarted());
		expect(seen.facts.join(" ")).toMatch(/box 1: mv-1 is not defined here/);
		expect(seen.facts.join(" ")).toMatch(/box 2: mv-1 is not defined here/);
		expect(seen.will).toMatch(/Settling forgets the move/);
		expect(seen.will).toMatch(/restore from a backup/);
		const done = await settle(restarted());
		expect(done.message).toBe(seen.will);
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		// the name is free and the disks are free (a new machine may use them); nothing was deleted
		expect(m.rig.machines.isReserved(MV)).toBe(false);
		expect(m.rig.machines.originals.isKept("local", "neo-vms", DISK)).toBe(
			false,
		);
		await filesStay({ src: [DISK], dst: [DISK] });
		g.open();
	});

	test("the row lists no disks: the original is not put back on a guess, the row is forgotten, nothing is deleted", async () => {
		const g = await parked();
		m.rig.machines.originals.update(m.uuid, { volumes: [] });
		const recovery = restartedRecovery(m);
		await recovery.sweep();
		expect(recovery.attention()[0]?.action).toBe("settle-move");
		const seen = await plan(restarted());
		expect(seen.will).toMatch(/cannot put the original back from what it kept/);
		await settle(restarted());
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		await filesStay({ src: [DISK], dst: [DISK] });
		g.open();
	});

	test("the original's disk is gone and the copy is complete: the copy is the machine, the row is forgotten, nothing is deleted", async () => {
		await moved();
		await m.src.deleteVolume("neo-vms", DISK);
		m.rig.machines.originals.update(m.uuid, { state: "undoing" });
		const recovery = restartedRecovery(m);
		await recovery.sweep();
		expect(recovery.attention()[0]?.detail).toMatch(/may be the only one/);
		expect(recovery.attention()[0]?.action).toBe("settle-move");
		const seen = await plan();
		expect(seen.facts.join(" ")).toMatch(
			/Disks of the original: mv-1-disk0.qcow2 \(missing\)/,
		);
		expect(seen.will).toMatch(/The copy on box 2 is the machine/);
		await settle();
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(await m.dst.get(MV)).toMatchObject({ id: m.uuid });
		await filesStay({ src: [], dst: [DISK] });
	});
});

describe("the other states", () => {
	test("both boxes define the machine: nothing is done, and the text says what to delete", async () => {
		await moved();
		const row = m.rig.machines.originals.get(m.uuid);
		await m.src.defineXml(row?.xml ?? "", "create");
		m.rig.machines.originals.update(m.uuid, { state: "moving" });
		const seen = await plan();
		expect(seen.will).toBeNull();
		expect(seen.refused).toMatch(/defined on both box 1 and box 2/);
		await expect(settle()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(m.rig.machines.originals.get(m.uuid)).not.toBeNull();
		expect(await m.src.get(MV)).not.toBeNull();
		expect(await m.dst.get(MV)).not.toBeNull();
	});

	test("the advice for both boxes works: once the copy is deleted, settling forgets the move and the original runs from its box", async () => {
		await moved();
		const row = m.rig.machines.originals.get(m.uuid);
		await m.src.defineXml(row?.xml ?? "", "create");
		m.rig.machines.originals.update(m.uuid, { state: "moving" });
		// "delete the one you do not want": the copy on box 2, with its disks, through the machine service as the owner would
		await m.rig.machines.refresh();
		await m.dst.deleteMachine(MV, { deleteDisks: true });
		await m.composite.list();
		const seen = await plan();
		expect(seen.will).toMatch(/is defined on box 1 and nothing else is/);
		await settle();
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		expect(await names(m.src)).toEqual([DISK]);
	});

	test("the machine is on no box and the original is complete: it is defined again from the row and not started", async () => {
		await moved();
		await m.dst.deleteMachine(MV, { deleteDisks: true });
		await m.composite.list();
		const seen = await plan();
		expect(seen.will).toMatch(
			/defines it there again from the saved definition/,
		);
		expect(seen.will).toMatch(/It is not started/);
		await settle();
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(await m.src.get(MV)).toMatchObject({
			id: m.uuid,
			state: "stopped",
		});
	});

	test("the copy is the machine and the original is complete: the move is closed and the original stays kept", async () => {
		await moved();
		m.rig.machines.originals.update(m.uuid, { state: "undoing" });
		const seen = await plan();
		expect(seen.will).toMatch(/stays on box 1 as a kept original/);
		await settle();
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "kept",
		});
		await filesStay({ src: [DISK], dst: [DISK] });
		expect(await m.dst.get(MV)).toMatchObject({ id: m.uuid });
	});

	test("a move that another party of this process acts on is not settled", async () => {
		await moved();
		const claim = m.rig.machines.originals.claim(m.uuid);
		await expect(settle()).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/Something else is working/),
		});
		claim?.();
		expect(m.rig.machines.originals.get(m.uuid)).not.toBeNull();
	});

	test("a move that is not there is NOT_FOUND", async () => {
		await moved();
		await expect(
			planStuckMove(m.startDeps, {
				uuid: "11111111-2222-4333-8444-555555555555",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("a box that does not answer", () => {
	const offline = () => {
		const real = m.startDeps.box;
		m.startDeps.box = (id) => {
			const info = real(id);
			return id === m.dstBox && info ? { ...info, online: false } : info;
		};
		m.box.setAway(true);
	};

	test("nothing is done on a guess, and the owner is told that a box that is offline can be called gone", async () => {
		await moved();
		offline();
		const seen = await plan();
		expect(seen.will).toBeNull();
		expect(seen.refused).toMatch(/box 2 does not answer/);
		expect(seen.away).toEqual([
			{ box: m.dstBox, label: "box 2", canBeLost: true },
		]);
		await expect(settle()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(m.rig.machines.originals.get(m.uuid)).not.toBeNull();
	});

	test("a box that is gone for good: the original is defined again on box 1, with the warning about the copy", async () => {
		await moved();
		offline();
		const seen = await planStuckMove(m.startDeps, {
			uuid: m.uuid,
			lost: m.dstBox,
		});
		expect(seen.facts[1]).toMatch(/gone for good/);
		expect(seen.will).toMatch(/defines it there again/);
		expect(seen.will).toMatch(/delete that copy there before you start/);
		await settleStuckMove(m.startDeps, { uuid: m.uuid, lost: m.dstBox });
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		expect(await names(m.src)).toEqual([DISK]);
	});

	test("a box that answers is not called gone", async () => {
		await moved();
		await expect(
			planStuckMove(m.startDeps, { uuid: m.uuid, lost: m.dstBox }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/is online/),
		});
	});

	test("a finished move whose box does not answer is told on Home with the way out (the box can be removed after it is settled)", async () => {
		await moved();
		offline();
		const recovery = liveRecovery(m, () => {}, {
			offline: (box) => box === m.dstBox,
		});
		await recovery.sweep();
		const item = recovery.attention()[0];
		expect(item).toMatchObject({
			id: `machine-move:${m.uuid}`,
			action: "settle-move",
		});
		expect(item?.detail).toMatch(/box 2 does not answer/);
		// the box is back: the item goes
		const back = liveRecovery(m);
		await back.sweep();
		expect(back.attention()).toEqual([]);
	});
});
