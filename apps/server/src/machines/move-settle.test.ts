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

/** What a restarted panel has: the same boxes, none of the claims, holds and jobs of the process that died. */
const restarted = (): typeof m.startDeps => ({
	...m.startDeps,
	jobOn: () => null,
	machines: Object.create(m.startDeps.machines, {
		originals: { value: new OriginalStore(m.rig.db) },
		hold: { value: async () => () => {} },
	}),
});

/** The recovery has listed the move as stuck (only such a move is settled, see M-4). */
const stuckToo = (deps = m.startDeps): typeof m.startDeps => {
	deps.stuck = () => true;
	return deps;
};

const plan = (deps = m.startDeps, lost?: string) =>
	planStuckMove(deps, { uuid: m.uuid, ...(lost ? { lost } : {}) });
/** Settles by the plan the owner reads now: its first choice (or `choice`) and its digest. */
async function settle(
	deps = m.startDeps,
	o: { choice?: string; lost?: string } = {},
) {
	const seen = await plan(deps, o.lost);
	const choice = o.choice ?? seen.choices[0]?.id ?? "forget";
	return settleStuckMove(deps, {
		uuid: m.uuid,
		...(o.lost ? { lost: o.lost } : {}),
		choice,
		seen: seen.seen,
	});
}
const willOf = (p: { choices: { will: string }[] }) =>
	p.choices.map((c) => c.will).join(" | ");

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
		expect(item?.detail).toMatch(
			/^The definition of mv-1 was not kept\. neod deleted nothing: .*"Settle this move" shows what is on each box and what can be done, and deletes nothing$/,
		);
		const deps = { ...restarted(), stuck: (u: string) => recovery.isStuck(u) };

		const seen = await plan(deps);
		expect(seen.facts.join(" ")).toMatch(/box 1: mv-1 is not defined here/);
		expect(seen.facts.join(" ")).toMatch(/box 2: mv-1 is not defined here/);
		expect(willOf(seen)).toMatch(/Settling forgets the move/);
		expect(willOf(seen)).toMatch(/restore from a backup/);
		const done = await settle(deps);
		// what was staged stays on box 2, and the answer says so
		expect(done.message).toBe(
			`${willOf(seen)} Copies of the UEFI or TPM files of mv-1 stay on box 2 and may be the only ones. neod does not delete them: a later move or restore of mv-1 to that box keeps them aside there (docs/second-box.md says how to put them back).`,
		);
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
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
		const deps = { ...restarted(), stuck: (u: string) => recovery.isStuck(u) };
		const seen = await plan(deps);
		expect(willOf(seen)).toMatch(
			/cannot put the original back from what it kept/,
		);
		await settle(deps);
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
		m.startDeps.stuck = (u) => recovery.isStuck(u);
		const seen = await plan();
		expect(seen.facts.join(" ")).toMatch(
			/Disks of the original: mv-1-disk0.qcow2 \(missing\)/,
		);
		expect(willOf(seen)).toMatch(/The copy on box 2 is the machine/);
		await settle();
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(await m.dst.get(MV)).toMatchObject({ id: m.uuid });
		await filesStay({ src: [], dst: [DISK] });
	});
});

describe("the other states", () => {
	test("both boxes define the machine: the owner chooses the one to keep, and neither is started meanwhile", async () => {
		await moved();
		const row = m.rig.machines.originals.get(m.uuid);
		await m.src.defineXml(row?.xml ?? "", "create");
		m.rig.machines.originals.update(m.uuid, { state: "moving" });
		const seen = await plan();
		expect(seen.choices.map((c) => c.id)).toEqual([
			"keep:local",
			`keep:${m.dstBox}`,
		]);
		expect(seen.choices[0]?.will).toMatch(
			/On box 2, neod removes its definition/,
		);
		expect(seen.choices[0]?.will).toMatch(/neod deletes nothing/);
		// the composite refuses a start of either while both are defined (I-1), by name and on each box
		await expect(m.composite.power(MV, "start")).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/starts neither/),
		});
		await expect(
			m.composite.on("local").power(MV, "start"),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			m.composite.on(m.dstBox).power(MV, "start"),
		).rejects.toMatchObject({ code: "CONFLICT" });
		// and a delete by name, which would reach one of them by chance
		await expect(
			m.composite.deleteMachine(MV, { deleteDisks: true }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect((await m.src.get(MV))?.state).toBe("stopped");
		expect((await m.dst.get(MV))?.state).toBe("stopped");
	});

	test("the advice for both boxes can be followed: keep the one on box 1, the copy's definition goes, every disk stays, box 1's starts", async () => {
		await moved();
		const row = m.rig.machines.originals.get(m.uuid);
		await m.src.defineXml(row?.xml ?? "", "create");
		m.rig.machines.originals.update(m.uuid, { state: "moving" });
		await m.dst.power(MV, "start");
		const seen = await plan();
		// the copy runs: it is said, and it is shut down the normal way first
		expect(seen.facts[1]).toMatch(/it runs here/);
		expect(seen.choices[0]?.will).toMatch(/shuts mv-1 down the normal way/);
		await settle(m.startDeps, { choice: "keep:local" });
		expect(await m.dst.get(MV)).toBeNull();
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		await filesStay({ src: [DISK], dst: [DISK] });
		await m.composite.list();
		await m.composite.power(MV, "start");
		expect((await m.src.get(MV))?.state).toBe("running");
	});

	test("the advice for both boxes can be followed: keep the one on box 2, box 1's definition goes and stays the kept original", async () => {
		await moved();
		const row = m.rig.machines.originals.get(m.uuid);
		await m.src.defineXml(row?.xml ?? "", "create");
		m.rig.machines.originals.update(m.uuid, { state: "moving" });
		const seen = await plan();
		expect(seen.choices[1]?.will).toMatch(/becomes the kept original/);
		await settle(m.startDeps, { choice: `keep:${m.dstBox}` });
		expect(await m.src.get(MV)).toBeNull();
		expect(await m.dst.get(MV)).toMatchObject({ id: m.uuid });
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "kept",
		});
		await filesStay({ src: [DISK], dst: [DISK] });
		await m.composite.list();
		await m.composite.power(MV, "start");
		expect((await m.dst.get(MV))?.state).toBe("running");
	});

	test("a finished move: keeping the one on box 2 leaves the autostart the owner switched off there", async () => {
		m = await moveRig();
		await m.src.updateHardware(MV, { autostart: true });
		await finished(m.rig.jobs, (await m.move()).jobId);
		await m.dst.updateHardware(MV, { autostart: false });
		const row = m.rig.machines.originals.get(m.uuid);
		expect(row?.state).toBe("kept");
		await m.src.defineXml(row?.xml ?? "", "create");
		await settle(m.startDeps, { choice: `keep:${m.dstBox}` });
		expect(await m.dst.get(MV)).toMatchObject({ autostart: false });
		expect(m.rig.machines.originals.get(m.uuid)?.state).toBe("kept");
	});

	/** A move that was over long ago, whose original was being deleted when that failed; the copy's autostart was switched off since. */
	async function stuckDeletion(): Promise<void> {
		m = await moveRig();
		await m.src.updateHardware(MV, { autostart: true });
		await finished(m.rig.jobs, (await m.move()).jobId);
		await m.dst.updateHardware(MV, { autostart: false });
		m.rig.machines.originals.update(m.uuid, { state: "deleting" });
		stuckToo();
	}

	test.each([
		["a disk is gone already", "forget", null],
		["every disk is still there", "keep-copy", "kept"],
	])(
		"a failed deletion of the original, %s: settling takes no firmware step and leaves the copy's autostart off",
		async (_how, choice, after) => {
			await stuckDeletion();
			if (choice === "forget") await m.src.deleteVolume("neo-vms", DISK);
			const calls = m.dstHelper.steps.length;
			await settle(m.startDeps, { choice });
			expect(await m.dst.get(MV)).toMatchObject({ autostart: false });
			expect(m.dstHelper.steps).toHaveLength(calls);
			expect(m.rig.machines.originals.get(m.uuid)?.state ?? null).toBe(after);
		},
	);

	test("the machine is on no box and the original is complete: it is defined again from the row and not started", async () => {
		await moved();
		stuckToo();
		await m.dst.deleteMachine(MV, { deleteDisks: true });
		await m.composite.list();
		const seen = await plan();
		expect(willOf(seen)).toMatch(
			/defines it there again from the saved definition/,
		);
		expect(willOf(seen)).toMatch(/It is not started/);
		await settle();
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(await m.src.get(MV)).toMatchObject({
			id: m.uuid,
			state: "stopped",
		});
	});

	test("the copy is the machine and the original is complete: the move is closed and the original stays kept", async () => {
		await moved();
		stuckToo();
		m.rig.machines.originals.update(m.uuid, { state: "undoing" });
		const seen = await plan();
		expect(willOf(seen)).toMatch(/stays on box 1 as a kept original/);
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
		stuckToo();
		offline();
		const seen = await plan();
		expect(seen.choices).toEqual([]);
		expect(seen.refused).toMatch(/box 2 does not answer/);
		expect(seen.away).toEqual([
			{ box: m.dstBox, label: "box 2", canBeLost: true },
		]);
		await expect(settle()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(m.rig.machines.originals.get(m.uuid)).not.toBeNull();
	});

	test("a box that is gone for good: the original is defined again on box 1, with what the owner risks said first", async () => {
		await moved();
		stuckToo();
		offline();
		const seen = await plan(m.startDeps, m.dstBox);
		expect(seen.facts[1]).toMatch(/gone for good/);
		expect(willOf(seen)).toMatch(/defines it there again/);
		expect(seen.warning).toMatch(/neod cannot look at box 2/);
		await settle(m.startDeps, { lost: m.dstBox });
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		expect(await names(m.src)).toEqual([DISK]);
	});

	test("the original that is defined again after 'gone for good' does not start by itself, and the plan says so (I-4)", async () => {
		m = await moveRig();
		await m.src.updateHardware(MV, { autostart: true });
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(m.rig.machines.originals.get(m.uuid)?.autostart).toBe(true);
		stuckToo();
		offline();
		const seen = await plan(m.startDeps, m.dstBox);
		expect(willOf(seen)).toMatch(
			/It is not started and does not start by itself, because it may still run on box 2; switch autostart on again once you know that box 2 is gone\./,
		);
		await settle(m.startDeps, { lost: m.dstBox });
		expect(await m.src.get(MV)).toMatchObject({
			id: m.uuid,
			state: "stopped",
			autostart: false,
		});
	});

	test("the original that is defined again while box 2 answers and has no copy keeps its autostart", async () => {
		m = await moveRig();
		await m.src.updateHardware(MV, { autostart: true });
		await finished(m.rig.jobs, (await m.move()).jobId);
		stuckToo();
		await m.dst.deleteMachine(MV, { deleteDisks: true });
		await m.composite.list();
		expect(willOf(await plan())).not.toMatch(/start by itself/);
		await settle();
		expect(await m.src.get(MV)).toMatchObject({
			state: "stopped",
			autostart: true,
		});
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

	test("a finished move whose box has been away for a day is told on Home with the way out (the box can be removed after it is settled)", async () => {
		await moved();
		offline();
		const recovery = liveRecovery(m, () => {}, {
			offline: (box) => box === m.dstBox,
			awayMs: () => 25 * 3_600_000,
		});
		await recovery.sweep();
		const item = recovery.attention()[0];
		expect(item).toMatchObject({
			id: `machine-move:${m.uuid}`,
			action: "settle-move",
		});
		expect(item?.detail).toMatch(
			/box 2 does not answer.*If a box is gone for good, settle the move$/,
		);
		expect(recovery.isStuck(m.uuid)).toBe(true);
		// the box is back: the item goes
		const back = liveRecovery(m);
		await back.sweep();
		expect(back.attention()).toEqual([]);
	});

	test("a box that is off for the night: the item is calm, has no button, and the move is not settled (M-7, M-4)", async () => {
		await moved();
		offline();
		const recovery = liveRecovery(m, () => {}, {
			offline: (box) => box === m.dstBox,
			awayMs: () => 8 * 3_600_000,
		});
		await recovery.sweep();
		const item = recovery.attention()[0];
		expect(item?.id).toBe(`machine-move:${m.uuid}`);
		expect(item?.action).toBeUndefined();
		expect(item?.detail).toMatch(
			/Nothing needs doing; if the box stays away for a day, Home offers to settle the move$/,
		);
		m.startDeps.stuck = (u) => recovery.isStuck(u);
		const seen = await plan(m.startDeps, m.dstBox);
		expect(seen.choices).toEqual([]);
		expect(seen.refused).toMatch(/nothing to settle now/);
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "kept",
		});
	});
});

// ---- fix round 3 ----

/** Box 2 goes offline (its connection and the panel's word for it), and comes back. */
function goOffline() {
	const real = m.startDeps.box;
	m.startDeps.box = (id) => {
		const info = real(id);
		return id === m.box.id && info ? { ...info, online: false } : info;
	};
	m.box.setAway(true);
	return async () => {
		m.startDeps.box = real;
		m.box.setAway(false);
		for (let i = 0; i < 200 && m.box.connection.state.link !== "online"; i++)
			await new Promise((r) => setTimeout(r, 10));
		await m.composite.list();
	};
}

describe("I-1: a box called gone for good comes back with the copy", () => {
	test("the copy is noticed by its UUID, neither is started, Home says it runs there first, and settling it works", async () => {
		await moved();
		stuckToo();
		const back = goOffline();
		await settle(m.startDeps, { lost: m.dstBox });
		expect(await m.src.get(MV)).toMatchObject({
			id: m.uuid,
			state: "stopped",
		});
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		// box 2 comes back; its copy was never touched, and it started there by itself meanwhile
		await back();
		await m.dst.power(MV, "start");
		await m.composite.list();
		// one entry per box in the driver's list, not merged
		const listed = (await m.composite.list()).filter((x) => x.id === m.uuid);
		expect(listed.map((x) => x.box).sort()).toEqual(["local", m.dstBox].sort());
		// no start of either: by name, and on each box
		await expect(m.composite.power(MV, "start")).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/^mv-1 runs on box-2\. .*starts neither/),
		});
		await expect(
			m.composite.on("local").power(MV, "start"),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect((await m.src.get(MV))?.state).toBe("stopped");
		// Home: the machine on two boxes, that it runs on box 2 said first, with "Settle"
		const recovery = liveRecovery(m, () => {}, {
			machinesAll: () => m.composite.list(),
			label: m.startDeps.boxLabel,
		});
		await recovery.sweep();
		const item = recovery.attention()[0];
		expect(item).toMatchObject({
			id: `machine-move:${m.uuid}`,
			level: "error",
			action: "settle-move",
			title: "mv-1 is defined on box 1 and box 2",
		});
		expect(item?.detail).toMatch(
			/^It runs on box 2\. .*Settle it: choose the one to keep/,
		);
		// the advice can be followed without a move row: keep the one on box 2 (it runs on), box 1's definition goes
		const seen = await plan();
		expect(seen.facts[1]).toMatch(/it runs here/);
		expect(seen.choices.map((c) => c.id)).toEqual([
			"keep:local",
			`keep:${m.dstBox}`,
		]);
		await settle(m.startDeps, { choice: `keep:${m.dstBox}` });
		expect(await m.src.get(MV)).toBeNull();
		expect((await m.dst.get(MV))?.state).toBe("running");
		await filesStay({ src: [DISK], dst: [DISK] });
		await recovery.sweep();
		expect(recovery.attention()).toEqual([]);
	});

	test("keep the one on box 1: the running copy on box 2 is shut down the normal way, then undefined; nothing is deleted", async () => {
		await moved();
		stuckToo();
		const back = goOffline();
		await settle(m.startDeps, { lost: m.dstBox });
		await back();
		await m.dst.power(MV, "start");
		await m.composite.list();
		await settle(m.startDeps, { choice: "keep:local" });
		expect(await m.dst.get(MV)).toBeNull();
		await filesStay({ src: [DISK], dst: [DISK] });
		await m.composite.list();
		await m.composite.power(MV, "start");
		expect((await m.src.get(MV))?.state).toBe("running");
	});

	test("box 2 is still away with the copy in its last list: box 1's is not started, and calling box 2 gone forgets that list", async () => {
		await moved();
		const row = m.rig.machines.originals.get(m.uuid);
		// box 1 got its definition back by some other way (a restore, by hand) while box 2 is away with the copy
		await m.composite.list();
		const back = goOffline();
		await m.composite.list();
		m.rig.machines.originals.remove(m.uuid);
		await m.local.defineXml(row?.xml ?? "", "create");
		await expect(
			m.composite.on("local").power(MV, "start"),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const seen = await plan(m.startDeps, m.dstBox);
		expect(seen.choices.map((c) => c.id)).toEqual(["forget-known"]);
		expect(seen.warning).toMatch(/neod cannot look at box 2/);
		await settle(m.startDeps, { lost: m.dstBox });
		await m.composite.on("local").power(MV, "start");
		expect((await m.src.get(MV))?.state).toBe("running");
		await back();
	});
});

describe("I-2: what the owner risks with a box gone for good, for each plan, and nothing claimed that neod did not check", () => {
	const risk = (p: { warning: string | null }) => {
		expect(p.warning).toMatch(/neod cannot look at box 2/);
		expect(p.warning).toMatch(/may still be running there/);
		expect(p.warning).toMatch(/starts neither and asks you on Home/);
	};
	const noClaim = (p: { choices: { will: string }[] }) =>
		expect(willOf(p)).not.toMatch(/nothing else is/);

	test("define-original (the copy's box is gone, the original complete)", async () => {
		await moved();
		stuckToo();
		goOffline();
		const p = await plan(m.startDeps, m.dstBox);
		expect(p.choices[0]?.id).toBe("define-original");
		risk(p);
		noClaim(p);
	});

	test("forget, the original defined on box 1 (the copy's box is gone)", async () => {
		await moved();
		stuckToo();
		const row = m.rig.machines.originals.get(m.uuid);
		await m.composite.list();
		goOffline();
		m.composite.forgetKnown(m.dstBox, { name: MV, uuid: m.uuid });
		await m.local.defineXml(row?.xml ?? "", "create");
		const p = await plan(m.startDeps, m.dstBox);
		expect(p.choices[0]?.id).toBe("forget");
		expect(willOf(p)).toMatch(/neod cannot look at box 2/);
		risk(p);
		noClaim(p);
	});

	test("forget, the original cannot be put back (the copy's box is gone)", async () => {
		await moved();
		stuckToo();
		m.rig.machines.originals.update(m.uuid, { volumes: [] });
		goOffline();
		const p = await plan(m.startDeps, m.dstBox);
		expect(p.choices[0]?.id).toBe("forget");
		risk(p);
		noClaim(p);
	});

	test("the first box is gone (the machine came from box 2), the copy is on box 1", async () => {
		m = await moveRig({ onBox2: true });
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state, view.message).toBe("succeeded");
		stuckToo();
		goOffline();
		const p = await plan(m.startDeps, m.srcBox);
		expect(p.choices[0]?.id).toBe("forget");
		expect(p.warning).toMatch(/neod cannot look at box 2/);
		expect(p.warning).toMatch(/Anything that is only on box 2 is not on box 1/);
		noClaim(p);
	});
});

describe("Minors of the review of fix round 2", () => {
	test("M-1: a plan that changed since the owner read it is refused, nothing is done; a choice it does not offer too", async () => {
		await moved();
		stuckToo();
		await m.dst.deleteMachine(MV, { deleteDisks: false });
		await m.composite.list();
		const read = await plan();
		expect(read.choices[0]?.id).toBe("define-original");
		// the copy's disk on box 2 is gone now: the same choice, but not the picture that was read
		await m.dst.deleteVolume("neo-vms", DISK);
		await expect(
			settleStuckMove(m.startDeps, {
				uuid: m.uuid,
				choice: "define-original",
				seen: read.seen,
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/changed since you looked/),
		});
		expect(m.rig.machines.originals.get(m.uuid)).not.toBeNull();
		expect(await m.src.get(MV)).toBeNull();
		const now = await plan();
		await expect(
			settleStuckMove(m.startDeps, {
				uuid: m.uuid,
				choice: "keep-copy",
				seen: now.seen,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(m.rig.machines.originals.get(m.uuid)).not.toBeNull();
	});

	test("M-2: what a lost box last listed is put back when the settle fails", async () => {
		await moved();
		stuckToo();
		await m.composite.list();
		const back = goOffline();
		await m.composite.list();
		expect(m.composite.known(m.dstBox).map((x) => x.name)).toContain(MV);
		const read = await plan(m.startDeps, m.dstBox);
		// the define on box 1 fails
		const real = m.local.defineXml.bind(m.local);
		m.local.defineXml = async () => {
			throw new Error("the disk is not there");
		};
		await expect(
			settleStuckMove(m.startDeps, {
				uuid: m.uuid,
				lost: m.dstBox,
				choice: "define-original",
				seen: read.seen,
			}),
		).rejects.toThrow(/the disk is not there/);
		m.local.defineXml = real;
		expect(m.composite.known(m.dstBox).map((x) => x.name)).toContain(MV);
		expect(m.rig.machines.originals.get(m.uuid)).not.toBeNull();
		await back();
	});

	test("M-4: a move the recovery does not list as stuck is not settled; a machine that is held is not either", async () => {
		await moved();
		m.rig.machines.originals.update(m.uuid, { state: "moving" });
		const p = await plan();
		expect(p.choices).toEqual([]);
		expect(p.refused).toMatch(/still taking the move of mv-1 further/);
		await expect(
			settleStuckMove(m.startDeps, {
				uuid: m.uuid,
				choice: "keep-copy",
				seen: p.seen,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "moving",
		});
		stuckToo();
		const held = await m.rig.machines.hold(MV, "hardware");
		await expect(settle()).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/Something else is working/),
		});
		held();
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "moving",
		});
	});

	test("M-8: the off-after-move note survives while its box is offline and the machine is not listed", async () => {
		await moved();
		m.rig.machines.originals.addNote({
			uuid: m.uuid,
			name: MV,
			box: m.dstBox,
			text: "mv-1 ran before the move.",
		});
		const away = liveRecovery(m, () => {}, {
			stateOf: () => null,
			offline: (box) => box === m.dstBox,
		});
		await away.sweep();
		expect(m.rig.machines.originals.notes()).toHaveLength(1);
		// the box answers and has no such machine: the note goes
		const answers = liveRecovery(m, () => {}, {
			stateOf: () => null,
			offline: () => false,
		});
		await answers.sweep();
		expect(m.rig.machines.originals.notes()).toHaveLength(0);
	});
});

// A backup's layer lies in front of box 1's disks only, and only box 1's definition names it: while box 2 defines the machine too, the
// panel's list names box 2 for it, so whatever looks for the layer has to ask box 1.
describe("a machine on the layer of a backup, defined on both boxes", () => {
	const RUN = "abc123def456";
	const LAYERED = /still runs on the working layer of a backup/;
	/** The move is done, the original is defined on box 1 again and runs there, a backup left its layer, and box 2 was listed last. */
	async function layeredOnBox1() {
		await moved();
		const row = m.rig.machines.originals.get(m.uuid);
		await m.src.defineXml(row?.xml ?? "", "create");
		await m.src.power(MV, "start");
		const disk = (await m.src.get(MV))?.disks.find((d) => d.volume === DISK);
		await m.src.beginBackupSnapshot(MV, RUN, [disk?.target as string]);
		await m.rig.machines.refresh();
		stuckToo();
	}
	const onBox1 = async () => ({
		state: (await m.src.get(MV))?.state,
		layers: (await m.src.backupOverlays()).length,
	});

	test("it is not taken for a move: the layer is looked for on box 1, not by the name", async () => {
		await layeredOnBox1();
		await expect(m.rig.machines.hold(MV, "move")).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(LAYERED),
		});
	});

	// box 2 has a machine of that name too: the refusal must not read as if it were about that one
	test("the refusal says which computer's machine is on the layer", async () => {
		await layeredOnBox1();
		await expect(m.rig.machines.hold(MV, "move")).rejects.toMatchObject({
			message: expect.stringMatching(
				/^mv-1 on this server still runs on the working layer of a backup/,
			),
		});
	});

	test("keeping the one on box 2 does not take box 1's apart: it keeps running, with its definition and its layer", async () => {
		await layeredOnBox1();
		await expect(
			settle(m.startDeps, { choice: `keep:${m.dstBox}` }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(LAYERED),
		});
		expect(await onBox1()).toEqual({ state: "running", layers: 1 });
		expect(await m.dst.get(MV)).not.toBeNull();
	});

	test("the recovery of layers merges it on box 1", async () => {
		await layeredOnBox1();
		await m.rig.backups.recoverOverlays();
		expect(await onBox1()).toEqual({ state: "running", layers: 0 });
		expect((await m.src.get(MV))?.disks.map((d) => d.volume)).toContain(DISK);
	});
});

// Review of settle fix round 6, m-3 and m-4: a warning on Home has a way to end.
describe("a copy that is deleted after the move", () => {
	test("m-3: deleted on purpose: the move can be forgotten, and the original's disk stays", async () => {
		await moved();
		await m.dst.retire(MV);
		stuckToo();
		const seen = await plan();
		expect(seen.choices.map((c) => c.id)).toEqual([
			"define-original",
			"forget",
		]);
		// the row is the only place that keeps the definition: the text says that it goes
		expect(seen.choices[1]?.will).toBe(
			`For a machine you deleted on purpose. Settling forgets the move, so that Home stops asking and the name is free again. neod also drops the saved definition of the original: "Go back" is over, and neod cannot bring the machine back. Only its files stay, on box 1 (${DISK}) and on box 2 (${DISK}). If you may want the machine, choose "Define it on box 1".`,
		);
		await settle(m.startDeps, { choice: "forget" });
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(await m.src.get(MV).catch(() => null)).toBeNull();
		expect(await names(m.src)).toEqual([DISK]);
	});

	// forgetting drops the only saved definition: offered for a finished move with both boxes in sight and nowhere else
	test.each([
		["the copy's box is called gone, where it may still run", "kept", true],
		["the move is still open", "copying", false],
	] as const)("m-3: no forgetting while %s", async (_, state, gone) => {
		await moved();
		m.rig.machines.originals.update(m.uuid, { state });
		await m.dst.retire(MV);
		stuckToo();
		if (gone) goOffline();
		const seen = await plan(m.startDeps, gone ? m.dstBox : undefined);
		expect(seen.choices.map((c) => c.id)).toEqual(["define-original"]);
	});

	test.each([
		["its original kept", "kept"],
		["its move still open", "copying"],
	] as const)(
		"m-4: came from box 2, which is gone for good, %s: the move can be forgotten",
		async (_, state) => {
			m = await moveRig({ onBox2: true });
			const view = await finished(m.rig.jobs, (await m.move()).jobId);
			expect(view.state, view.message).toBe("succeeded");
			m.rig.machines.originals.update(m.uuid, { state });
			await m.dst.retire(MV);
			stuckToo();
			goOffline();
			const seen = await plan(m.startDeps, m.srcBox);
			expect(seen.choices.map((c) => c.id)).toEqual(["forget"]);
			expect(seen.warning).toMatch(/neod cannot look at box 2/);
			expect(willOf(seen)).toContain(
				'neod also drops the saved definition of the original: "Go back" is over, and neod cannot define the machine again, also if box 2 comes back. Only its files stay',
			);
			expect(willOf(seen)).not.toContain("Nothing is deleted");
			await settle(m.startDeps, { lost: m.srcBox });
			expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
			expect(await names(m.dst)).toEqual([DISK]);
		},
	);
});
