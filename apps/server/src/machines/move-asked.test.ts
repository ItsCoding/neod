import { Readable } from "node:stream";
import { qcow2Header } from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { finished } from "../backups/test-rig.js";
import type { MoveRecovery } from "./move-recovery.js";
import {
	cutGoingBack,
	type MoveRig,
	type MoveRigOptions,
	MV,
	moveRig,
	restartedRecovery,
} from "./move-rig.js";
import {
	planStuckMove,
	settleStuckMove,
	startOriginalDelete,
} from "./move-start.js";

// Going back and deleting the original destroy something, by an order the owner gave for the world they saw. They are done then or not at
// all: when a box does not answer, or a restarted neod cannot tell what happened to the copy since, nothing is shut down, started or
// deleted later. Home asks again by what neod sees, and the owner can call it off, also while the box is away.

let m: MoveRig;
let recovery: MoveRecovery;
afterEach(async () => {
	await m?.dispose();
});

const DISK = `${MV}-disk0.qcow2`;
const rowOf = () => m.rig.machines.originals.get(m.uuid);
const names = async (vm: MoveRig["src"]) =>
	(await vm.volumes("neo-vms")).map((v) => v.name);
const away = () => new NeoError("UNAVAILABLE", "box 2 is offline");

/** A move that is done; the recovery is one living object, as in neod, and "Settle" asks it whether the move is stuck. */
async function moved(opts: MoveRigOptions = {}): Promise<void> {
	m = await moveRig(opts);
	const view = await finished(m.rig.jobs, (await m.move()).jobId);
	expect(view.state, view.message).toBe("succeeded");
	restart();
}
/** Neod starts again: nothing it had in memory is left. */
function restart(): void {
	recovery = restartedRecovery(m, {
		relist: () => m.rig.machines.refresh(),
		label: (box) => m.startDeps.boxLabel(box),
		stateOf: (name) =>
			m.rig.machines.list().find((x) => x.name === name)?.state ?? null,
		offline: (box) => box === m.box.id && !isOnline(),
	});
	m.startDeps.stuck = (uuid) => recovery.isStuck(uuid);
}
const isOnline = () => m.box.connection.state.link === "online";

async function boxTwo(how: "away" | "back"): Promise<void> {
	m.box.setAway(how === "away");
	m.dstHelper.down.value = how === "away";
	for (let i = 0; i < 300 && isOnline() !== (how === "back"); i++)
		await new Promise((r) => setTimeout(r, 10));
	expect(isOnline()).toBe(how === "back");
	await m.composite.list();
}

/** One pass; the Home items after it. */
async function home() {
	await m.rig.machines.refresh();
	await recovery.sweep();
	return recovery.attention();
}
async function goBack() {
	const { jobId } = await m.moveBack();
	await m.rig.jobs.ended(jobId);
	return m.rig.jobs.get(jobId);
}
const plan = () => planStuckMove(m.startDeps, { uuid: m.uuid });
async function callOff() {
	const { seen } = await plan();
	return settleStuckMove(m.startDeps, {
		uuid: m.uuid,
		choice: "call-off",
		seen,
	});
}

/** The copy was used: its disk holds something else now. */
async function use(): Promise<void> {
	await new Promise((r) => setTimeout(r, 5));
	const bytes = Buffer.concat([
		qcow2Header({ sizeBytes: 64 * 2 ** 20 }),
		Buffer.alloc(1024, 9),
	]);
	await m.dst.writeVolume("neo-vms", DISK, bytes.length, Readable.from(bytes));
}

/** Everything that changes something on box 2, from now on. */
function watch(): string[] {
	const done: string[] = [];
	for (const vm of [m.src, m.dst])
		for (const method of [
			"power",
			"deleteMachine",
			"deleteVolume",
			"retire",
			"defineXml",
		] as const) {
			const target = vm as unknown as Record<
				string,
				(...a: unknown[]) => Promise<unknown>
			>;
			const real = target[method]?.bind(vm);
			target[method] = async (...args) => {
				done.push(`${method} ${vm === m.src ? "box 1" : "box 2"}`);
				return real?.(...args);
			};
		}
	return done;
}

/** Home asks, on every pass the same, and nothing is done on a box. */
async function asks(detail: RegExp, title = `${MV} did not go back to box 1`) {
	const done = watch();
	for (const _pass of [1, 2, 3])
		expect(await home()).toEqual([
			expect.objectContaining({
				id: `machine-move:${m.uuid}`,
				title,
				action: "settle-move",
				detail: expect.stringMatching(detail),
			}),
		]);
	expect(done).toEqual([]);
	expect(rowOf()?.state).toBe("kept");
}

describe("a going back that a box did not answer for is not done later", () => {
	/** Neod was restarted in the middle, and box 2 does not answer. */
	async function waiting(opts: MoveRigOptions = {}): Promise<void> {
		await moved(opts);
		if (opts.running) await m.dst.power(MV, "forceOff");
		await cutGoingBack(m);
		restart();
		await boxTwo("away");
		await asks(
			/^You asked to go back to box 1, and box 2 did not answer\. neod does not do it later by itself\. A box does not answer now, .* deletes nothing\. "Settle this move" calls it off$/,
		);
	}

	test("the copy was started again meanwhile: Home says that it runs and is newer, and nothing is touched", async () => {
		await waiting({ running: true });
		await m.dst.power(MV, "start");
		await use();
		await boxTwo("back");
		await asks(
			/Now mv-1 runs on box 2 and was used since you asked\. Its disks there were written since the move, so it is newer than the original\. "Go back" in Machines deletes the one on box 2; "Settle this move" keeps it there$/,
		);
		expect(await m.dst.get(MV)).toMatchObject({ state: "running" });
	});

	test("it was started and switched off again meanwhile: the same", async () => {
		await waiting({ running: true });
		await m.dst.power(MV, "start");
		await use();
		await m.dst.power(MV, "forceOff");
		await boxTwo("back");
		await asks(
			/Now mv-1 is on box 2, switched off and was used since you asked\. Its disks there were written since the move, so it is newer/,
		);
		expect(await names(m.dst)).toContain(DISK);
	});

	test("nobody touched it: asked all the same, and going back works when the owner asks for it", async () => {
		await waiting();
		await boxTwo("back");
		await asks(
			/Now mv-1 is on box 2, switched off\. Its disks on box 2 were not written since the move\./,
		);
		const view = await goBack();
		expect(view?.state, view?.message).toBe("succeeded");
		expect(await home()).toEqual([]);
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		expect(await m.dst.get(MV)).toBeNull();
	});

	test("neod starts again while it asks: it goes on asking", async () => {
		await waiting();
		restart();
		await boxTwo("back");
		restart();
		await asks(/^You asked to go back to box 1, and box 2 did not answer/);
	});

	test("called off while the box is away, without calling it gone: Home is quiet, also when it is back", async () => {
		await waiting();
		const seen = await plan();
		expect(seen.choices).toEqual([
			{
				id: "call-off",
				label: "Keep it on box 2",
				will: "mv-1 does not go back: box 2 does not answer, and the copy was there when neod last looked. Its original stays on box 1. Nothing is started, stopped or deleted, now or later. Nothing is asked of box 2 for that. You can ask again when both boxes answer.",
			},
		]);
		// "gone for good" is still there, as before
		expect(seen.away).toEqual([
			expect.objectContaining({ label: "box 2", canBeLost: true }),
		]);
		const done = watch();
		await callOff();
		expect(recovery.attention()).toEqual([]);
		expect(rowOf()?.state).toBe("kept");
		await boxTwo("back");
		expect(await home()).toEqual([]);
		expect(done).toEqual([]);
		expect(await m.dst.get(MV)).toMatchObject({ id: m.uuid });
	});

	test("called off when the box is back: the copy stays, and the owner can still go back later", async () => {
		await waiting();
		await boxTwo("back");
		await home();
		const seen = await plan();
		expect(seen.choices.map((c) => [c.id, c.label])).toEqual([
			["call-off", "Keep it on box 2"],
		]);
		expect(seen.choices[0]?.will).toMatch(
			/You can still go back to the original or delete it\.$/,
		);
		await callOff();
		expect(await home()).toEqual([]);
		expect(await m.dst.get(MV)).toMatchObject({ id: m.uuid });
		expect((await goBack())?.state).toBe("succeeded");
	});

	test("the box goes away in the middle of the job: the job says so, and nothing is done later", async () => {
		await moved({ running: true });
		m.dst.deleteMachine = () => Promise.reject(away());
		const view = await goBack();
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(
			/^mv-1 did not go back: .*neod does not do it later by itself: look at Home, and ask again when both boxes answer$/,
		);
		await asks(/Now mv-1 is on box 2, switched off\./);
	});

	test("box 2 is away for a moment during the job and the copy is started meanwhile: it is not deleted", async () => {
		await moved();
		const real = m.dst.deleteMachine.bind(m.dst);
		let calls = 0;
		m.dst.deleteMachine = async (name, opts) => {
			if (calls++ > 0) return real(name, opts);
			await m.dst.power(MV, "start");
			await use();
			await m.dst.power(MV, "forceOff");
			throw away();
		};
		const view = await goBack();
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(
			/^mv-1 cannot go back: mv-1 was started or written to on box 2 in the meantime, so neod does not delete it\. Nothing was deleted/,
		);
		expect(calls).toBe(1);
		expect(await names(m.dst)).toContain(DISK);
		expect(rowOf()?.state).toBe("kept");
	});
});

describe.each([
	{ way: "from box 1 to box 2", onBox2: false, first: "box 1", other: "box 2" },
	{ way: "from box 2 to box 1", onBox2: true, first: "box 2", other: "box 1" },
])(
	"moved $way: the copy is deleted and box 2 goes away before the original is back",
	({ onBox2, first, other }) => {
		const TITLE = `${MV} did not go back to ${first}`;
		const MAY =
			/The copy on box \d was being deleted or is gone, so mv-1 may be on neither box\. /;

		async function deletedThenAway(): Promise<void> {
			await moved({ onBox2 });
			const real = m.dst.deleteMachine.bind(m.dst);
			m.dst.deleteMachine = async (name, opts) => {
				await real(name, opts);
				await boxTwo("away");
			};
			expect((await goBack())?.state).toBe("failed");
			m.dst.deleteMachine = real;
			expect(await m.dst.get(MV)).toBeNull();
		}
		/** No choice says that a copy is kept, and calling it off is not accepted. */
		async function noCallOff(): Promise<void> {
			const { choices, refused, seen } = await plan();
			expect(choices).toEqual([]);
			expect(refused).toMatch(
				/on neither box, and there is no copy to keep\. .*when both boxes answer, "Go back" in Machines brings it back if all its disks are still there/,
			);
			await expect(
				settleStuckMove(m.startDeps, {
					uuid: m.uuid,
					choice: "call-off",
					seen,
				}),
			).rejects.toMatchObject({ code: "CONFLICT" });
		}
		async function toTheEnd(): Promise<void> {
			await boxTwo("back");
			await asks(
				new RegExp(
					`mv-1 is on neither box\\. Its original is kept on ${first}, and "Go back" in Machines brings it back$`,
				),
				TITLE,
			);
			expect((await plan()).choices.map((c) => c.id)).toEqual([
				"define-original",
				"forget",
			]);
			const view = await goBack();
			expect(view?.state, view?.message).toBe("succeeded");
			expect(await home()).toEqual([]);
			expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		}

		test(`"Keep it on ${other}" is not offered, and Home asks until the machine is back`, async () => {
			await deletedThenAway();
			await asks(MAY, TITLE);
			await noCallOff();
			await toTheEnd();
		});

		test("the same after a restart of neod", async () => {
			await deletedThenAway();
			restart();
			await asks(MAY, TITLE);
			await noCallOff();
			restart();
			await toTheEnd();
		});

		test("neod dies after the deletion, and box 2 is not there yet when it starts again", async () => {
			await deletedThenAway();
			// as the row was in that moment
			m.rig.machines.originals.setFacts(m.uuid, { asked: null });
			m.rig.machines.originals.update(m.uuid, { state: "going-back" });
			restart();
			await asks(MAY, TITLE);
			await noCallOff();
			await toTheEnd();
		});
	},
);

describe("a finished move whose machine no box defines", () => {
	const item = async () => (await home())[0];

	test("Home says so until a box has it, also while box 2 is away and after a restart", async () => {
		await moved();
		await m.dst.deleteMachine(MV, { deleteDisks: true });
		await asks(
			/^mv-1 is on neither box\. Its original is kept on box 1, and "Go back" in Machines brings it back$/,
			`${MV} is on neither box`,
		);
		await boxTwo("away");
		// nobody looked at the original just now: nothing is promised about it
		await asks(
			/may be on neither box\. .*"Go back" in Machines then brings the original back if all its disks are still there$/,
			`${MV} may be on neither box`,
		);
		restart();
		await asks(/may be on neither box/, `${MV} may be on neither box`);
		await boxTwo("back");
		await asks(/^mv-1 is on neither box/, `${MV} is on neither box`);
		expect((await goBack())?.state).toBe("succeeded");
		expect(await home()).toEqual([]);
	});

	test("a delete of the original is refused without a promise about its disks", async () => {
		await moved();
		await m.dst.deleteMachine(MV, { deleteDisks: true });
		await expect(
			startOriginalDelete(m.startDeps, { uuid: m.uuid }),
		).rejects.toThrow(
			/is the only copy and is kept\. Go back to it if all its disks are still there, or keep it$/,
		);
	});

	test("the original is not complete either: no promise that going back works", async () => {
		await moved();
		await m.dst.deleteMachine(MV, { deleteDisks: true });
		await m.src.deleteVolume("neo-vms", DISK);
		expect((await item())?.detail).toMatch(
			/^mv-1 is on neither box, and not every disk of its original is on box 1 any more, so neod cannot bring it back\. "Settle this move" shows what is there$/,
		);
	});

	// a pool that is off, or one volume in it that cannot be read: the box answers, the list of its disks does not
	test("the disks cannot be listed: Home still says that the machine is on neither box", async () => {
		await moved();
		await m.dst.deleteMachine(MV, { deleteDisks: true });
		m.src.volumes = () =>
			Promise.reject(new NeoError("INTERNAL", "the pool is not active"));
		const lines: string[] = [];
		m.startDeps.log = (line) => lines.push(line);
		expect((await item())?.detail).toMatch(
			/^mv-1 is on neither box\. Its original is kept on box 1, but neod cannot list the disks right now, so it cannot say whether "Go back" can bring it back\. Check the machine storage on both computers; neod looks again by itself$/,
		);
		// what was wrong is not swallowed
		expect(lines).toContain(
			"the disks of mv-1 cannot be listed: the pool is not active",
		);
	});

	test("a machine that is where it was moved to is not told", async () => {
		await moved();
		expect(await home()).toEqual([]);
	});
});

test("the copy writes into a further disk (a snapshot): neod does not say that its disks were not written", async () => {
	await moved();
	await cutGoingBack(m);
	await m.dst.createVolume("neo-vms", `${MV}-disk0.safety`, 2 ** 20, "qcow2");
	const get = m.dst.get.bind(m.dst);
	m.dst.get = async (name) => {
		const found = await get(name);
		return (
			found && {
				...found,
				disks: found.disks.map((d) => ({ ...d, volume: `${MV}-disk0.safety` })),
			}
		);
	};
	restart();
	await asks(/neod cannot tell which one is newer/);
});

test("Home asks as soon as the job has ended, without a further look", async () => {
	await moved();
	m.startDeps.lookAgain = () => void recovery.sweep();
	m.dst.deleteMachine = () => Promise.reject(away());
	expect((await goBack())?.state).toBe("failed");
	await expect
		.poll(() => recovery.attention().map((i) => i.title))
		.toEqual([`${MV} did not go back to box 1`]);
});

describe("going back never deletes a copy that was started at the last moment", () => {
	async function refusedAndRuns(): Promise<void> {
		const view = await goBack();
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(/Nothing was deleted, it stays on box 2/);
		expect(await m.dst.get(MV)).toMatchObject({ state: "running" });
		expect(await names(m.dst)).toContain(DISK);
		expect(rowOf()?.state).toBe("kept");
	}

	test("started while the look at its disks waited for the box", async () => {
		await moved();
		const real = m.dst.volumes.bind(m.dst);
		let blip = false;
		m.dst.volumes = async (...args) => {
			if (!blip && m.rig.machines.originals.facts(m.uuid)?.copyOff) {
				blip = true;
				await m.dst.power(MV, "start");
				throw away();
			}
			return real(...args);
		};
		const done = watch();
		await refusedAndRuns();
		expect(blip).toBe(true);
		expect(done.filter((d) => d.startsWith("delete"))).toEqual([]);
	});

	test("started between the look and the deletion", async () => {
		await moved();
		const real = m.dst.deleteMachine.bind(m.dst);
		m.dst.deleteMachine = async (name, opts) => {
			await m.dst.power(MV, "start");
			return real(name, opts);
		};
		await refusedAndRuns();
	});
});

test("a disk without a machine that was written since neod looked is not deleted", async () => {
	await moved();
	await m.dst.retire(MV);
	const real = m.dst.volumes.bind(m.dst);
	let used = false;
	m.dst.volumes = async (...args) => {
		const seen = await real(...args);
		if (!used && m.rig.machines.originals.facts(m.uuid)?.copyOff) {
			used = true;
			await use();
		}
		return seen;
	};
	const view = await goBack();
	expect(used).toBe(true);
	expect(view?.state).toBe("failed");
	expect(view?.message).toMatch(/was written to on box 2 in the meantime/);
	expect(await names(m.dst)).toContain(DISK);
	await asks(/written since the move: "Go back" deletes it/);
	expect(await names(m.dst)).toContain(DISK);
});

test("taking a move back: the copy is started between the look and the deletion: it is not deleted", async () => {
	m = await moveRig();
	restart();
	m.dstHelper.reject.push({
		step: "commit",
		error: new NeoError("INTERNAL", "input/output error"),
	});
	const real = m.dst.deleteMachine.bind(m.dst);
	m.dst.deleteMachine = async (name, opts) => {
		await m.dst.power(MV, "start");
		return real(name, opts);
	};
	const view = await finished(m.rig.jobs, (await m.move()).jobId);
	expect(view.state).toBe("failed");
	expect(await m.dst.get(MV)).toMatchObject({ state: "running" });
	expect(await names(m.dst)).toContain(DISK);
});

test("taking a move back: box 2 is away for a moment and the copy is started meanwhile: it is not deleted", async () => {
	m = await moveRig();
	restart();
	m.dstHelper.reject.push({
		step: "commit",
		error: new NeoError("INTERNAL", "input/output error"),
	});
	const real = m.dst.deleteMachine.bind(m.dst);
	let calls = 0;
	m.dst.deleteMachine = async (name, opts) => {
		if (calls++ > 0) return real(name, opts);
		await m.dst.power(MV, "start");
		await use();
		await m.dst.power(MV, "forceOff");
		throw away();
	};
	const view = await finished(m.rig.jobs, (await m.move()).jobId);
	expect(view.state).toBe("failed");
	expect(calls).toBe(1);
	expect(await names(m.dst)).toContain(DISK);
	m.dstHelper.reject.length = 0;
	// the copy has run, so the move stands
	expect(await home()).toEqual([
		expect.objectContaining({
			detail: expect.stringMatching(
				/^mv-1 was started or written to on box 2 before its move was finished, so the move stands/,
			),
		}),
	]);
	expect(rowOf()?.state).toBe("kept");
	expect(await names(m.dst)).toContain(DISK);
});

describe("neod starts again in the middle of a going back and both boxes answer", () => {
	test("the copy is off and as it was: it goes on", async () => {
		await moved();
		await cutGoingBack(m);
		restart();
		expect(await home()).toEqual([]);
		expect(rowOf()).toBeNull();
		expect(await m.dst.get(MV)).toBeNull();
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
	});

	test("the copy runs: asked", async () => {
		await moved({ running: true });
		m.rig.machines.originals.update(m.uuid, { state: "going-back" });
		restart();
		await asks(
			/^You asked to go back to box 1, and mv-1 ran on box 2 when neod was started again\. .*Now mv-1 runs on box 2/,
		);
		expect(await m.dst.get(MV)).toMatchObject({ state: "running" });
	});

	test("it was started and switched off since: asked", async () => {
		await moved();
		await cutGoingBack(m);
		await use();
		restart();
		await asks(/cannot rule out that the copy was used since/);
	});

	test("neod did not see it off before: it cannot tell, and asks", async () => {
		await moved();
		m.rig.machines.originals.update(m.uuid, { state: "going-back" });
		restart();
		await asks(/cannot rule out that the copy was used since/);
	});

	test("the copy is gone but its disk was written since: the disk stays, and the owner is asked", async () => {
		await moved();
		await cutGoingBack(m);
		await m.dst.retire(MV);
		await use();
		restart();
		await asks(
			/mv-1 is on neither box\. Its original is kept on box 1, and "Go back" in Machines brings it back\. On box 2 its disk mv-1-disk0\.qcow2 is left, written since the move: "Go back" deletes it, "Settle this move" keeps it$/,
		);
		expect(await names(m.dst)).toContain(DISK);
	});
});

describe("a helper that is slow on a box that answers is not a box that is away", () => {
	const slow = () =>
		new NeoError("UNAVAILABLE", "neo-helper did not answer in time");

	test("going back", async () => {
		await moved();
		await cutGoingBack(m);
		restart();
		m.dstHelper.reject.push({ step: "keep", error: slow() });
		await asks(
			/and a step took too long although both boxes answer \(neo-helper did not answer in time\)\. .*Now mv-1 is on box 2, switched off/,
		);
	});

	test("taking a move back", async () => {
		await moved();
		m.rig.machines.originals.update(m.uuid, { state: "undoing" });
		restart();
		m.dstHelper.reject.push({ step: "keep", error: slow() });
		const [item] = await home();
		expect(item?.detail).toMatch(
			/^mv-1: a step took too long although both boxes answer \(neo-helper did not answer in time\)\. neod tries that again/,
		);
		expect(item?.detail).not.toMatch(/box is away/);
	});
});

describe("a deletion of the original that was cut off", () => {
	const TITLE = `The original of ${MV} is not deleted`;

	test("the copy is gone when neod goes on: the original stays, it may be the only one", async () => {
		await moved();
		m.rig.machines.originals.update(m.uuid, { state: "deleting" });
		await m.dst.deleteMachine(MV, { deleteDisks: true });
		restart();
		await asks(
			/^You asked to delete the original on box 1, and the copy on box 2 was gone when neod went on with it\. .*mv-1 is on neither box\. Its original is kept on box 1, and "Go back" in Machines brings it back$/,
			TITLE,
		);
		expect(await names(m.src)).toContain(DISK);
		// and it can be gone back to
		const view = await goBack();
		expect(view?.state, view?.message).toBe("succeeded");
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
	});

	test("box 2 does not answer: not deleted, also not when it is back; called off without it", async () => {
		await moved();
		m.rig.machines.originals.update(m.uuid, { state: "deleting" });
		restart();
		await boxTwo("away");
		await asks(/^You asked to delete the original on box 1, and box 2/, TITLE);
		const { choices } = await plan();
		expect(choices.map((c) => [c.id, c.label])).toEqual([
			["call-off", "Keep the original"],
		]);
		await boxTwo("back");
		await asks(
			/mv-1 is on box 2\. To delete the original, choose that again in Machines; "Settle this move" keeps it$/,
			TITLE,
		);
		await callOff();
		expect(await home()).toEqual([]);
		expect(await names(m.src)).toContain(DISK);
		await startOriginalDelete(m.startDeps, { uuid: m.uuid });
		expect(await names(m.src)).toEqual([]);
	});
});

test("a going back that was refused after a restart can be called off on Home too", async () => {
	await moved();
	await cutGoingBack(m);
	m.dstHelper.asideBroken(true);
	restart();
	await asks(/^mv-1 cannot go back: .*It is switched off there$/);
	await callOff();
	expect(await home()).toEqual([]);
	expect(rowOf()?.state).toBe("kept");
});

// an I/O error pauses a machine, and switching it off is what one does then: its disk is no better for it
describe("neod saw the original in trouble while its move was open", () => {
	/** Box 2 fails for a moment, the original is put back and started; its UEFI and TPM files stay the moved ones. */
	async function back(): Promise<void> {
		m = await moveRig({ running: true });
		const define = m.dst.defineXml.bind(m.dst);
		m.dst.defineXml = () =>
			Promise.reject(new NeoError("INTERNAL", "input/output error"));
		m.dstHelper.reject.push({
			step: "revert",
			error: new NeoError("INTERNAL", "input/output error"),
		});
		const { jobId } = await m.move();
		await m.rig.jobs.ended(jobId);
		m.dst.defineXml = define;
		m.dstHelper.reject.length = 0;
		await m.src.power(MV, "start");
		restart();
	}

	async function onlyWhenItRuns(): Promise<void> {
		for (const _pass of [1, 2]) {
			const [item] = await home();
			expect(item?.detail).toMatch(
				/^mv-1 is switched off on box 1, and neod saw it there before in the state "paused" and cannot rule out an error of its disk\. So neod keeps the copy of its disks on box 2\. When mv-1 runs on box 1 again, neod ends the move and removes that copy\./,
			);
			expect(await names(m.dst)).toContain(DISK);
		}
		await m.src.power(MV, "start");
		expect(await home()).toEqual([]);
		expect(rowOf()).toBeNull();
		expect(await names(m.dst)).toEqual([]);
	}

	test("paused, then forced off: the copy stays until the original runs", async () => {
		await back();
		await m.src.power(MV, "pause");
		await home();
		await m.src.power(MV, "forceOff");
		restart();
		await onlyWhenItRuns();
	});

	test("seen while box 2 did not answer: the same", async () => {
		await back();
		await m.src.power(MV, "pause");
		await boxTwo("away");
		await home();
		await m.src.power(MV, "forceOff");
		await boxTwo("back");
		await onlyWhenItRuns();
	});
});
