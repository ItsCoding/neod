import { Readable } from "node:stream";
import { qcow2Header } from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { b64 } from "../backups/box-test-helper.js";
import { finished } from "../backups/test-rig.js";
import {
	type MoveRig,
	MV,
	moveRig,
	NVRAM,
	restartedRecovery,
	TPM,
} from "./move-rig.js";
import {
	planStuckMove,
	settleStuckMove,
	startOriginalDelete,
} from "./move-start.js";
import { OriginalStore } from "./originals.js";

// The owner settles a move with a choice, and one of its steps fails or is cut off. The next pass of the recovery keeps to that choice:
// it finishes it when the box the owner chose has the machine and the other one does not, and asks again otherwise. It never takes the
// move further by the row's state alone, which would delete what the owner was told stays.

let m: MoveRig;
afterEach(async () => {
	await m?.dispose();
});

const DISK = `${MV}-disk0.qcow2`;
const STARTED = {
	nvram: NVRAM,
	tpm: [{ name: "tpm2-00.permall", data: b64("TPM-WRITTEN-ON-BOX-1-SINCE") }],
};
const WHOLE = { nvram: NVRAM, tpm: TPM };
const NEW_EMPTY = {
	nvram: NVRAM,
	tpm: [{ name: "tpm2-00.permall", data: b64("A-NEW-EMPTY-TPM") }],
};
const failed = () => new NeoError("INTERNAL", "input/output error");
const rowOf = () => m.rig.machines.originals.get(m.uuid);
const names = async (vm: MoveRig["src"]) =>
	(await vm.volumes("neo-vms")).map((v) => v.name);
const movedKeys = () => m.dstHelper.holds(TPM[0]?.data as string);

/** One pass of the recovery; what Home says after it, and whether it offers "Settle". */
async function home(): Promise<{ text: string; settle: boolean }> {
	await m.rig.machines.refresh();
	const recovery = restartedRecovery(m, {
		relist: () => m.rig.machines.refresh(),
		machinesAll: async () => [
			...(await m.src.list()).map((x) => ({ ...x, box: m.srcBox })),
			...(await m.dst.list()).map((x) => ({ ...x, box: m.dstBox })),
		],
		label: (box) => m.startDeps.boxLabel(box),
	});
	await recovery.sweep();
	const item = recovery.attention()[0];
	return {
		text: item?.detail ?? "",
		settle: item?.action === "settle-move",
	};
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

/** Settles by the plan the owner reads now. */
async function settle(
	choice: string,
	deps = m.startDeps,
): Promise<{ message: string }> {
	deps.stuck = () => true;
	const plan = await planStuckMove(deps, { uuid: m.uuid });
	return settleStuckMove(deps, {
		uuid: m.uuid,
		choice,
		seen: plan.seen,
	});
}
const keep = (box: "src" | "dst") =>
	`keep:${box === "src" ? m.srcBox : m.dstBox}`;

/** The disk of the copy holds something newer than what was copied: it ran there. */
async function copyRan(): Promise<void> {
	await new Promise((r) => setTimeout(r, 5));
	const bytes = Buffer.concat([
		qcow2Header({ sizeBytes: 64 * 2 ** 20 }),
		Buffer.alloc(1024, 9),
	]);
	await m.dst.writeVolume("neo-vms", DISK, bytes.length, Readable.from(bytes));
}

/**
 * A move that is being taken back (box 2 could not define the copy and could not be cleared), the original started meanwhile, and
 * somebody defined the machine on box 2 by hand: both define it, the staged files of the move wait on box 2.
 */
async function bothWhileUndoing(
	files: typeof STARTED = STARTED,
): Promise<void> {
	m = await moveRig({ running: true });
	const define = m.dst.defineXml.bind(m.dst);
	m.dst.defineXml = () => Promise.reject(failed());
	m.dstHelper.reject.push({ step: "revert", error: failed() });
	const { jobId } = await m.move();
	await m.rig.jobs.ended(jobId);
	m.dst.defineXml = define;
	m.dstHelper.reject.length = 0;
	expect(rowOf()?.state).toBe("undoing");
	await m.src.power(MV, "start");
	m.srcHelper.state.set(m.uuid, files);
	await m.src.power(MV, "forceOff");
	await m.dst.defineXml(rowOf()?.xml ?? "", "create");
	await m.rig.machines.refresh();
}

/** A move that succeeded: the original is kept, box 2 has the machine. */
async function moved(): Promise<void> {
	m = await moveRig();
	const view = await finished(m.rig.jobs, (await m.move()).jobId);
	expect(view.state, view.message).toBe("succeeded");
}

async function defineOnBox1(): Promise<void> {
	await m.src.defineXml(rowOf()?.xml ?? "", "create");
	await m.rig.machines.refresh();
}

/** The next call of `method` on a box fails: with the call done (its answer lost) or not done at all. */
function failOnce(vm: object, method: string, done: boolean): void {
	const target = vm as Record<string, (...a: unknown[]) => Promise<unknown>>;
	const real = target[method] as (...a: unknown[]) => Promise<unknown>;
	target[method] = async (...args: unknown[]) => {
		target[method] = real;
		if (done) await real.apply(vm, args);
		throw failed();
	};
}

/** The machine is box 2's and nothing of box 2 was deleted. */
async function keptOnTwo(): Promise<void> {
	expect(await m.dst.get(MV)).toMatchObject({ id: m.uuid });
	expect(await m.src.get(MV)).toBeNull();
	expect(await names(m.src)).toContain(DISK);
	expect(await names(m.dst)).toContain(DISK);
	expect(movedKeys()).toBe(true);
}

/** The machine is box 1's, and box 2 still has its disk and the copied keys as files. */
async function keptOnOne(): Promise<void> {
	expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
	expect(await m.dst.get(MV)).toBeNull();
	expect(await names(m.src)).toContain(DISK);
	expect(await names(m.dst)).toContain(DISK);
}

describe("keep the one on box 2, and a step fails", () => {
	test.each(["commit", "settle"])(
		"%s on box 2 fails once: the next pass finishes the move there",
		async (step) => {
			await bothWhileUndoing();
			m.dstHelper.reject.push({ step, error: failed() });
			await expect(settle(keep("dst"))).rejects.toThrow(
				/could not be finished/,
			);
			m.dstHelper.reject.length = 0;
			expect((await home()).settle).toBe(false);
			await keptOnTwo();
			expect(rowOf()?.state).toBe("kept");
		},
	);

	test("box 2 drops out after box 1's definition is gone: nothing is decided until it is back, then the move is finished", async () => {
		await bothWhileUndoing();
		const retire = m.src.retire.bind(m.src);
		m.src.retire = async (name) => {
			const retired = await retire(name);
			m.dstHelper.down.value = true;
			return retired;
		};
		await expect(settle(keep("dst"))).rejects.toThrow();
		expect((await home()).text).toMatch(/A box is away/);
		m.dstHelper.down.value = false;
		await home();
		await keptOnTwo();
	});

	test("the answer of the retire is lost: the next pass finishes the move on box 2", async () => {
		await bothWhileUndoing();
		failOnce(m.src, "retire", true);
		await expect(settle(keep("dst"))).rejects.toThrow(/input\/output/);
		await home();
		await keptOnTwo();
		expect(rowOf()?.state).toBe("kept");
	});

	test("the retire is not done: both still define it, nothing is deleted, and the owner can choose the other one", async () => {
		await bothWhileUndoing();
		failOnce(m.src, "retire", false);
		await expect(settle(keep("dst"))).rejects.toThrow(/input\/output/);
		const said = await home();
		expect(said.text).toMatch(/defined/);
		expect(await m.src.get(MV)).not.toBeNull();
		expect(await m.dst.get(MV)).not.toBeNull();
		await settle(keep("src"));
		expect(rowOf()).toBeNull();
		await keptOnOne();
	});

	test("the original was being deleted: its disks are not deleted after all", async () => {
		await moved();
		await defineOnBox1();
		m.rig.machines.originals.update(m.uuid, { state: "deleting" });
		failOnce(m.src, "retire", true);
		await expect(settle(keep("dst"))).rejects.toThrow(/input\/output/);
		await home();
		await keptOnTwo();
		expect(rowOf()?.state).toBe("kept");
	});

	test("the move was going back: the copy is not deleted after all", async () => {
		await moved();
		await defineOnBox1();
		m.rig.machines.originals.update(m.uuid, { state: "going-back" });
		failOnce(m.src, "retire", true);
		await expect(settle(keep("dst"))).rejects.toThrow(/input\/output/);
		await home();
		await keptOnTwo();
		expect(rowOf()?.state).toBe("kept");
	});

	test("close the move (only box 2 defines it) and the commit fails: the next pass closes it, the copy stays", async () => {
		await moved();
		m.rig.machines.originals.update(m.uuid, { state: "undoing" });
		m.dstHelper.reject.push({ step: "commit", error: failed() });
		await expect(settle("keep-copy")).rejects.toThrow(/could not be finished/);
		m.dstHelper.reject.length = 0;
		await home();
		await keptOnTwo();
		expect(rowOf()?.state).toBe("kept");
	});
});

describe("keep the one on box 1, and a step fails", () => {
	// (the staged files are only discarded where box 1 still has the moved ones)
	test.each([
		["discard", "ran"],
		["settle", "ran"],
		["discard", "never ran"],
		["settle", "never ran"],
	])(
		"%s on box 2 fails once, the copy %s: the next pass forgets the move and box 2's disk stays",
		async (step, ran) => {
			await bothWhileUndoing(WHOLE);
			if (ran === "ran") await copyRan();
			m.dstHelper.reject.push({ step, error: failed() });
			await expect(settle(keep("src"))).rejects.toThrow(
				/could not be finished/,
			);
			m.dstHelper.reject.length = 0;
			expect(await home()).toEqual({ text: "", settle: false });
			expect(rowOf()).toBeNull();
			await keptOnOne();
		},
	);

	// with other files on box 1 the move is not ended without the owner: what waits on box 2 may be needed, and they never heard of it
	test("box 1 has other files and `settle` fails: the next pass asks, the disk and the waiting files stay", async () => {
		await bothWhileUndoing();
		await copyRan();
		m.dstHelper.reject.push({ step: "settle", error: failed() });
		await expect(settle(keep("src"))).rejects.toThrow(/could not be finished/);
		m.dstHelper.reject.length = 0;
		for (const _pass of [1, 2]) {
			const said = await home();
			expect(said.text).toMatch(/What was copied stays on box 2/);
			expect(said.settle).toBe(true);
			expect(rowOf()).not.toBeNull();
			await keptOnOne();
			expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
		}
		const done = await settle("forget");
		expect(done.message).toMatch(/stay on box 2 and may be the only ones/);
		expect(rowOf()).toBeNull();
		await keptOnOne();
		expect(movedKeys()).toBe(true);
	});

	test("the answer of box 2's retire is lost: the next pass forgets the move and box 2's disk stays", async () => {
		await bothWhileUndoing(WHOLE);
		failOnce(m.dst, "retire", true);
		await expect(settle(keep("src"))).rejects.toThrow();
		await home();
		expect(rowOf()).toBeNull();
		await keptOnOne();
	});

	test("on a move that was finished long ago: the row does not stay behind", async () => {
		await moved();
		await defineOnBox1();
		failOnce(m.dst, "retire", true);
		await expect(settle(keep("src"))).rejects.toThrow();
		await home();
		expect(rowOf()).toBeNull();
		await keptOnOne();
	});
});

describe("set it up on box 1 again (on neither box), and a step fails", () => {
	async function onNeither(): Promise<void> {
		await moved();
		await m.dst.retire(MV);
		m.rig.machines.originals.update(m.uuid, { state: "moving" });
		await m.rig.machines.refresh();
	}

	test("the define fails: the next pass asks again and deletes nothing", async () => {
		await onNeither();
		failOnce(m.src, "defineXml", false);
		await expect(settle("define-original")).rejects.toThrow(/input\/output/);
		const said = await home();
		expect(said).toEqual({
			text: `You chose to have ${MV} on box 1, and it is not defined there, so neod does nothing by itself. "Settle this move" shows what is where and deletes nothing`,
			settle: true,
		});
		expect(await m.src.get(MV)).toBeNull();
		expect(await names(m.dst)).toContain(DISK);
		await settle("define-original");
		expect(rowOf()).toBeNull();
		await keptOnOne();
	});

	test.each(["discard", "settle"])(
		"it is defined and %s on box 2 fails: the next pass forgets the move, box 2's disk stays",
		async (step) => {
			await onNeither();
			m.dstHelper.reject.push({ step, error: failed() });
			await expect(settle("define-original")).rejects.toThrow(
				/could not be finished/,
			);
			m.dstHelper.reject.length = 0;
			await home();
			expect(rowOf()).toBeNull();
			await keptOnOne();
		},
	);
});

describe("what the owner does later is newer than the choice", () => {
	test("delete the original after a settle that changed nothing: a cut deletion is carried on", async () => {
		await moved();
		await defineOnBox1();
		failOnce(m.src, "retire", false);
		await expect(settle(keep("dst"))).rejects.toThrow(/input\/output/);
		await m.src.retire(MV);
		await m.rig.machines.refresh();
		failOnce(m.src, "deleteVolume", false);
		await expect(
			startOriginalDelete(m.startDeps, { uuid: m.uuid }),
		).rejects.toThrow(/input\/output/);
		expect(rowOf()?.state).toBe("deleting");
		await home();
		expect(rowOf()).toBeNull();
		expect(await names(m.src)).toEqual([]);
	});
});

// I-4: Home says that a copy is kept only where neod looked and found it.
describe("what Home says when a move cannot be taken further", () => {
	test("the copy is deleted and the original cannot be defined: no copy is spoken of", async () => {
		await moved();
		m.rig.machines.originals.update(m.uuid, { state: "going-back" });
		m.src.defineXml = () => Promise.reject(new Error("no bridge br0"));
		const said = await home();
		expect(await names(m.dst)).toEqual([]);
		expect(said).toEqual({
			text: `no bridge br0. "Settle this move" shows what is where and deletes nothing`,
			settle: true,
		});
	});

	test("the original's disk is gone: only the copy is said to be kept", async () => {
		await moved();
		await m.src.deleteVolume("neo-vms", DISK);
		m.rig.machines.originals.update(m.uuid, { state: "undoing" });
		expect((await home()).text).toBe(
			`The disk ${DISK} of ${MV} is not on box 1, so the copy on box 2 may be the only one and is kept. "Settle this move" shows what is where and deletes nothing`,
		);
	});
});

// m-2: "it ran" is said only of a copy that ran.
describe("a move that is closed over other files on box 2", () => {
	const check = () =>
		m.rig.machines.originals.notes().find((n) => n.kind === "ran")?.text;

	test("the copy never ran: said as other files, not as a run", async () => {
		await bothWhileUndoing();
		await settle(keep("dst"));
		expect(check()).toBe(
			`${MV} has other UEFI or TPM files on box 2 than the original, so neod leaves them as they are and the move stands. Check that it starts and unlocks its disks as before, and only then delete the original on box 1`,
		);
	});

	test("the copy's disk was written: said as started or written to", async () => {
		await bothWhileUndoing();
		await copyRan();
		await settle(keep("dst"));
		expect(check()).toMatch(
			/^mv-1 was started or written to on box 2 before its move was finished/,
		);
	});
});

// I-3: a disk written since it was checked holds what is nowhere else, also when nothing defines the copy any more.
describe("the copy wrote its disk and its definition was removed by hand", () => {
	/** The panel dies at the commit on box 2; the copy is started some other way, writes, and its definition is removed. */
	async function ranAndRemoved(): Promise<void> {
		m = await moveRig();
		m.dstHelper.hang.push({ step: "commit" });
		await m.move();
		for (let i = 0; i < 600; i++) {
			if (m.dstHelper.steps.includes(`commit:${m.uuid}`)) break;
			await new Promise((r) => setTimeout(r, 10));
		}
		await copyRan();
		await m.dst.retire(MV);
	}
	const written = () =>
		`The disk ${DISK} on box 2 was written since it was copied, so it may hold newer data than the one on box 1`;

	test("the move is not taken back over it: the original is defined, the disk stays, and Home asks", async () => {
		await ranAndRemoved();
		for (const _pass of [1, 2]) {
			const said = await home();
			expect(said).toEqual({
				text: `${MV}: nothing was deleted. ${written()}. ${MV} is back on box 1, switched off. "Settle this move" on Home ends the move and keeps that disk on box 2 as a file`,
				settle: true,
			});
			expect(await m.src.get(MV)).toMatchObject({
				state: "stopped",
				autostart: false,
			});
			expect(await names(m.dst)).toEqual([DISK]);
			expect(movedKeys()).toBe(true);
			expect(rowOf()).not.toBeNull();
		}
		await settle("forget", restarted());
		expect(rowOf()).toBeNull();
		expect(await names(m.dst)).toEqual([DISK]);
	});

	test("started on box 1 meanwhile: neod does not end that by itself, the disk stays", async () => {
		await ranAndRemoved();
		await home();
		await m.src.power(MV, "start");
		m.srcHelper.state.set(m.uuid, STARTED);
		const said = await home();
		expect(said.text).toMatch(/What was copied stays on box 2/);
		expect(said.settle).toBe(true);
		expect(await names(m.dst)).toEqual([DISK]);
		expect(movedKeys()).toBe(true);
		expect(rowOf()).not.toBeNull();
	});
});

// The three together: the files of box 1 were lost and made anew (I-1), both define the machine and a step of the settle fails (I-2),
// and the copy has written its disk (I-3).
describe("together", () => {
	const away = async (how: boolean) => {
		m.box.setAway(how);
		m.dstHelper.down.value = how;
		const want = how ? "offline" : "online";
		for (let i = 0; i < 200 && m.box.connection.state.link !== want; i++)
			await new Promise((r) => setTimeout(r, 10));
		await m.composite.list();
	};

	// the copy was started by hand before the moved files were put in place: it runs with files of its own, the moved ones still wait
	test("keep box 2 while it runs: the moved files that wait there are not discarded", async () => {
		await bothWhileUndoing(NEW_EMPTY);
		await m.dst.power(MV, "start");
		m.dstHelper.running(MV, true);
		await settle(keep("dst"));
		await home();
		await keptOnTwo();
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
	});

	// "keep box 2" noted box 1's new files for the original's and then did not go through: what waits on box 2 is still what was moved
	test("keep box 2 does not retire, then keep box 1: the moved files that wait on box 2 stay, and it is said", async () => {
		await bothWhileUndoing(NEW_EMPTY);
		failOnce(m.src, "retire", false);
		await expect(settle(keep("dst"))).rejects.toThrow(/input\/output/);
		const done = await settle(keep("src"));
		expect(done.message).toMatch(/stay on box 2 and may be the only ones/);
		await keptOnOne();
		expect(movedKeys()).toBe(true);
	});

	test.each(["settle", "the answer of the retire"])(
		"keep box 1, %s fails, box 2 away for a pass: its disk and the moved keys stay",
		async (step) => {
			await bothWhileUndoing(NEW_EMPTY);
			await copyRan();
			const disk = (await m.dst.volumes("neo-vms")).find(
				(v) => v.name === DISK,
			)?.mtime;
			if (step === "settle") m.dstHelper.reject.push({ step, error: failed() });
			else failOnce(m.dst, "retire", true);
			await expect(settle(keep("src"))).rejects.toThrow();
			m.dstHelper.reject.length = 0;
			await away(true);
			expect((await home()).text).toMatch(/A box is away/);
			await away(false);
			await home();
			expect((await home()).settle).toBe(true);
			expect(rowOf()).not.toBeNull();
			await keptOnOne();
			expect(movedKeys()).toBe(true);
			expect(
				(await m.dst.volumes("neo-vms")).find((v) => v.name === DISK)?.mtime,
			).toBe(disk);
		},
	);

	test.each(["commit", "settle"])(
		"keep box 2, %s fails, box 2 away for a pass: the machine, its disk and the moved keys stay there",
		async (step) => {
			await bothWhileUndoing(NEW_EMPTY);
			await copyRan();
			m.dstHelper.reject.push({ step, error: failed() });
			await expect(settle(keep("dst"))).rejects.toThrow(
				/could not be finished/,
			);
			m.dstHelper.reject.length = 0;
			await away(true);
			await home();
			await away(false);
			await home();
			await home();
			await keptOnTwo();
			expect(rowOf()?.state).toBe("kept");
		},
	);
});
