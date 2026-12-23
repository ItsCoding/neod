import { Readable } from "node:stream";
import { type MachineState, NeoError } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { b64 } from "../backups/box-test-helper.js";
import { finished } from "../backups/test-rig.js";
import { NEOD_ENDS_SUCH_A_MOVE } from "./move-ops.js";
import {
	type MoveRig,
	type MoveRigOptions,
	MV,
	moveRig,
	NVRAM,
	restartedRecovery,
	TPM,
} from "./move-rig.js";
import { planStuckMove, settleStuckMove } from "./move-start.js";
import { OriginalStore } from "./originals.js";

// The one move neod ends by itself although the machine's files differ from the ones that were moved (the owner decided it,
// 2026-12-23): box 2 could not be cleared for a moment, the original was put back with whole files, and the owner started it before box
// 2 was well again. It is one value (`NEOD_ENDS_SUCH_A_MOVE`), and both are covered here:
//
//   true   (now) neod finishes the undo when it is certain: the files were whole when it put the original back, the machine runs there, both
//          boxes answer, and box 2 has nothing that is not a copy. It removes the copy of the disks on box 2; the UEFI and TPM files
//          there differ from the ones on box 1, so they stay, as they do with the owner's "Settle this move".
//   false  it stays a question, like every case neod is not certain of, and nothing is removed.

let m: MoveRig;
/** Undefined: the value neod runs with. */
let ends: boolean | undefined = true;
afterEach(async () => {
	ends = true;
	await m?.dispose();
});

// Whoever changes the value also changes `docs/second-box.md` ("A move neod ends by itself", "The last copy").
test("neod runs with the owner's decision: it ends such a move by itself", async () => {
	expect(NEOD_ENDS_SUCH_A_MOVE).toBe(true);
	await shortFailure();
	ends = undefined;
	await start();
	expect(await home()).toEqual([]);
	await takenBack();
});

const DISK = `${MV}-disk0.qcow2`;
const WHOLE = { nvram: NVRAM, tpm: TPM };
const tpm = (data: string) => ({
	nvram: NVRAM,
	tpm: [{ name: "tpm2-00.permall", data }],
});
/** What a start leaves: newer files than the ones that were moved. */
const STARTED = tpm(b64("TPM-WRITTEN-BY-THE-START"));
/** What a deleted original had left on box 2 before the move. */
const LEFT_BEHIND = {
	nvram: b64("NVRAM-LEFT-BY-A-DELETED-ORIGINAL"),
	tpm: [{ name: "tpm2-00.permall", data: b64("TPM-LEFT-THERE") }],
};
const failed = () => new NeoError("INTERNAL", "input/output error");

const rowOf = () => m.rig.machines.originals.get(m.uuid);
const names = async (vm: MoveRig["src"]) =>
	(await vm.volumes("neo-vms")).map((v) => v.name);

/** One pass of the recovery; what Home says after it. */
async function home(): Promise<string[]> {
	m.startDeps.endsSuchAMove = ends;
	await m.rig.machines.refresh();
	const recovery = restartedRecovery(m, {
		relist: () => m.rig.machines.refresh(),
		stateOf: (name) =>
			m.rig.machines.list().find((x) => x.name === name)?.state ?? null,
		machinesAll: async () => [
			...(await m.src.list()).map((x) => ({ ...x, box: m.srcBox })),
			...(await m.dst.list()).map((x) => ({ ...x, box: m.dstBox })),
		],
		label: (box) => m.startDeps.boxLabel(box),
	});
	await recovery.sweep();
	return recovery.attention().map((item) => item.detail);
}

async function start(
	files: {
		nvram: string;
		tpm: { name: string; data: string }[] | null;
	} = STARTED,
): Promise<void> {
	await m.src.power(MV, "start");
	m.srcHelper.state.set(m.uuid, files);
	await m.rig.machines.refresh();
}

/** Box 1 says this state of the machine (the mock makes only some of them). Returns the way back to what it really is. */
function box1Says(state: MachineState): () => void {
	const get = m.src.get.bind(m.src);
	m.src.get = async (name) => {
		const seen = await get(name);
		return seen && { ...seen, state };
	};
	return () => {
		m.src.get = get;
	};
}

/** A recovery that is kept over several passes. */
async function longRunning() {
	m.startDeps.endsSuchAMove = ends;
	await m.rig.machines.refresh();
	return restartedRecovery(m, { label: (box) => m.startDeps.boxLabel(box) });
}

/**
 * Box 2 cannot define the copy, and cannot clear its own UEFI and TPM files for a moment: the job puts the original back, switched off,
 * and keeps the move open. Box 2 is well again afterwards.
 */
async function shortFailure(opts: MoveRigOptions = {}): Promise<void> {
	m = await moveRig({ running: true, ...opts });
	await m.src.updateHardware(MV, { autostart: true });
	await m.rig.machines.refresh();
	const define = m.dst.defineXml.bind(m.dst);
	m.dst.defineXml = () => Promise.reject(failed());
	m.dstHelper.reject.push({ step: "revert", error: failed() });
	const { jobId } = await m.move();
	await m.rig.jobs.ended(jobId);
	m.dst.defineXml = define;
	m.dstHelper.reject.length = 0;
	expect(await m.src.get(MV)).toMatchObject({ state: "stopped" });
	expect(await m.dst.get(MV)).toBeNull();
	expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
	expect(rowOf()?.state).toBe("undoing");
}

/** The same with the commit on box 2 done: the original is put back, switched off, and what was copied is in place on box 2. */
async function afterTheCommit(
	before: typeof LEFT_BEHIND | undefined,
): Promise<void> {
	m = await moveRig({ running: true });
	if (before) m.dstHelper.state.set(m.uuid, before, MV);
	await m.src.updateHardware(MV, { autostart: true });
	await m.rig.machines.refresh();
	// the last step on box 2 fails, and so does clearing it
	m.dstHelper.reject.push(
		{ step: "settle", error: failed() },
		{ step: "revert", error: failed() },
	);
	const { jobId } = await m.move();
	await m.rig.jobs.ended(jobId);
	expect(m.dstHelper.state.get(m.uuid)).toEqual(WHOLE);
	// the owner removes the definition on box 2; neod puts the original back while box 2 still fails
	await m.dst.retire(MV);
	await home();
	expect(await m.src.get(MV)).toMatchObject({ state: "stopped" });
	m.dstHelper.reject.length = 0;
}

/**
 * The move is over: the disk copy is gone, the original runs, and what was copied of the UEFI and TPM files is still on box 2, staged
 * (the commit never ran) or in place (it did).
 */
async function takenBack(
	how: "staged" | "committed" = "staged",
): Promise<void> {
	expect(rowOf()).toBeNull();
	expect(m.dstHelper.staged.has(m.uuid)).toBe(how === "staged");
	expect(m.dstHelper.kept.has(m.uuid)).toBe(false);
	expect(m.dstHelper.state.get(m.uuid)).toEqual(
		how === "staged" ? undefined : WHOLE,
	);
	expect(m.dstHelper.holds(TPM[0]?.data as string)).toBe(true);
	expect(await names(m.dst)).toEqual([]);
	expect(await names(m.src)).toContain(DISK);
	expect(await m.src.get(MV)).toMatchObject({
		state: "running",
		autostart: true,
	});
	expect(m.srcHelper.state.get(m.uuid)).toEqual(STARTED);
	expect(new OriginalStore(m.rig.db).notes()).toEqual([]);
}

/** Nothing on box 2 was deleted, the move is still open and Home still says something about it. */
async function stillAsks(said: string[]): Promise<void> {
	expect(said).not.toEqual([]);
	expect(rowOf()).not.toBeNull();
	expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
	expect(m.dstHelper.holds(TPM[0]?.data as string)).toBe(true);
	expect(await names(m.dst)).toContain(DISK);
}

describe("neod ends the move by itself when it is certain", () => {
	test("box 2 failed for a moment, the owner started the machine: the undo is finished and the notice goes", async () => {
		await shortFailure();
		await start();
		expect(await home()).toEqual([]);
		await takenBack();
		expect(await home()).toEqual([]);
	});

	test("box 2 still cannot be cleared at that moment: said, tried again, and ended when it can", async () => {
		await shortFailure();
		await start();
		m.dstHelper.reject.push({ step: "settle", error: failed() });
		const said = await home();
		expect(said[0]).toMatch(/mv-1 is on box 1, running.*neod tries that again/);
		await stillAsks(said);
		m.dstHelper.reject.length = 0;
		expect(await home()).toEqual([]);
		await takenBack();
	});

	test("removing the disk copy fails once: the next pass ends the move all the same", async () => {
		await shortFailure();
		await start();
		const remove = m.dst.deleteVolume.bind(m.dst);
		m.dst.deleteVolume = () => Promise.reject(failed());
		await home();
		expect(rowOf()).not.toBeNull();
		expect(await names(m.dst)).toContain(DISK);
		m.dst.deleteVolume = remove;
		expect(await home()).toEqual([]);
		await takenBack();
	});

	test.each([
		["nothing", undefined],
		["files of a deleted original", LEFT_BEHIND],
	] as const)(
		"the commit on box 2 was done, and box 2 had %s before: what was copied stays there",
		async (_what, before) => {
			await afterTheCommit(before);
			await start();
			expect(await home()).toEqual([]);
			await takenBack("committed");
		},
	);

	// box 2 is asked first, so nothing is looked at while it is away: "whole" was noted long before the pass that ends the move
	test("box 2 is away while box 1 loses its TPM file and a start makes a new one: the one that was moved stays on box 2", async () => {
		await shortFailure();
		const lines: string[] = [];
		m.startDeps.log = (line) => lines.push(line);
		await boxTwo("away");
		for (let pass = 0; pass < 3; pass++) await home();
		// the file is lost, and the start makes a new one that looks like any newer state
		m.srcHelper.state.set(m.uuid, { nvram: NVRAM, tpm: null });
		await start(tpm(b64("A-NEW-EMPTY-TPM")));
		await boxTwo("back");
		expect(await home()).toEqual([]);
		expect(rowOf()).toBeNull();
		expect(m.dstHelper.holds(TPM[0]?.data as string)).toBe(true);
		expect(await names(m.dst)).toEqual([]);
		expect(lines.join("\n")).toMatch(
			/What was copied of the UEFI and TPM files of mv-1 stays on box 2 \(in \/var\/lib\/libvirt\)/,
		);
		// the machine can be moved there again, and box 2 then has the newer state
		await m.src.power(MV, "forceOff");
		await m.rig.machines.refresh();
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(m.dstHelper.state.get(m.uuid)).toEqual(tpm(b64("A-NEW-EMPTY-TPM")));
	});
});

async function boxTwo(how: "away" | "back"): Promise<void> {
	m.box.setAway(how === "away");
	m.dstHelper.down.value = how === "away";
	const want = how === "away" ? "offline" : "online";
	for (let i = 0; i < 200 && m.box.connection.state.link !== want; i++)
		await new Promise((r) => setTimeout(r, 10));
	await m.composite.list();
}

describe("the same moves when neod asks instead", () => {
	const GOOD = TPM[0]?.data as string;
	const CURRENT =
		/^mv-1 on box 1 is the current machine, and nothing needs to be done\..*What was copied stays on box 2\. "Settle this move" on Home ends the move and keeps them$/;
	/** Asked, with nothing removed and nothing announced; the machine is left as it is. */
	async function asks(said: string[]): Promise<void> {
		expect(said).toEqual([expect.stringMatching(CURRENT)]);
		expect(said[0]).not.toMatch(/neod ends the move/);
		expect(rowOf()).not.toBeNull();
		expect(m.dstHelper.holds(GOOD)).toBe(true);
		expect(await names(m.dst)).toContain(DISK);
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
	}

	test("box 2 failed for a moment, the owner started the machine: asked on every pass, until the owner settles it", async () => {
		await shortFailure();
		ends = false;
		await start();
		await asks(await home());
		// box 2 failing again changes nothing: no step is tried there
		m.dstHelper.reject.push({ step: "settle", error: failed() });
		await asks(await home());
		m.dstHelper.reject.length = 0;

		const deps = {
			...m.startDeps,
			jobOn: () => null,
			stuck: () => true,
			machines: Object.create(m.startDeps.machines, {
				hold: { value: async () => () => {} },
			}),
		};
		const plan = await planStuckMove(deps, { uuid: m.uuid });
		expect(plan.choices.map((c) => c.id)).toEqual(["forget"]);
		expect(plan.choices[0]?.will).toContain(
			`Its disks on box 2 (${DISK}) stay there as files; neod deletes nothing.`,
		);
		await settleStuckMove(deps, {
			uuid: m.uuid,
			choice: "forget",
			seen: plan.seen,
		});
		expect(rowOf()).toBeNull();
		expect(await home()).toEqual([]);
		expect(m.dstHelper.holds(GOOD)).toBe(true);
		expect(await names(m.dst)).toContain(DISK);
	});

	test.each([
		["nothing", undefined],
		["files of a deleted original", LEFT_BEHIND],
	] as const)(
		"the commit on box 2 was done, and box 2 had %s before: asked",
		async (_what, before) => {
			await afterTheCommit(before);
			ends = false;
			await start();
			await asks(await home());
			await asks(await home());
		},
	);

	test("box 2 is away while box 1 loses its TPM file and a start makes a new one: asked", async () => {
		await shortFailure();
		ends = false;
		await boxTwo("away");
		for (let pass = 0; pass < 3; pass++) await home();
		m.srcHelper.state.set(m.uuid, { nvram: NVRAM, tpm: null });
		await start(tpm(b64("A-NEW-EMPTY-TPM")));
		await boxTwo("back");
		await asks(await home());
	});

	test("started and shut down again: asked, and nothing is announced for when it runs", async () => {
		await shortFailure();
		ends = false;
		await start();
		await m.src.power(MV, "forceOff");
		const said = await home();
		await stillAsks(said);
		expect(said[0]).toMatch(/it is the current machine/);
		expect(said[0]).not.toMatch(/neod ends the move/);
		await m.src.power(MV, "start");
		await asks(await home());
	});
});

describe("in every other case it stays a question", () => {
	test("the machine does not run: started and shut down again", async () => {
		await shortFailure();
		await start();
		await m.src.power(MV, "forceOff");
		const said = await home();
		await stillAsks(said);
		// what will happen is said before it happens
		expect(said[0]).toMatch(
			/What was copied stays on box 2\. When it runs again, neod ends the move and removes the copy of its disks\. "Settle this move" on Home ends the move and keeps them$/,
		);
		// the next pass while it runs ends it
		await m.src.power(MV, "start");
		expect(await home()).toEqual([]);
		await takenBack();
	});

	// an error of its disk pauses a machine: the copy on box 2 may be the only good one then
	test("the machine is paused: nothing is deleted, Home says what neod waits for, and it ends when it runs again", async () => {
		await shortFailure();
		await start();
		await m.src.power(MV, "pause");
		for (const _pass of [1, 2]) {
			const said = await home();
			await stillAsks(said);
			expect(said).toEqual([
				expect.stringMatching(
					/^mv-1 on box 1 is the current machine, but it does not run there now \(paused\)\. .*When it runs again, neod ends the move and removes the copy of its disks\. "Settle this move" on Home ends the move and keeps them$/,
				),
			]);
			expect(said[0]).not.toMatch(/nothing needs to be done/);
		}
		await m.src.power(MV, "resume");
		expect(await home()).toEqual([]);
		await takenBack();
	});

	// (a state neod does not know yet is no "running" either)
	test.each([
		"crashed",
		"suspended",
		"stopping",
		"a new state" as MachineState,
	] as const)("the machine is %s: nothing is deleted", async (state) => {
		await shortFailure();
		await start();
		const really = box1Says(state);
		const said = await home();
		await stillAsks(said);
		expect(said[0]).toContain(`it does not run there now (${state})`);
		expect(said[0]).toMatch(/When it runs again, neod ends the move/);
		really();
		expect(await home()).toEqual([]);
		await takenBack();
	});

	test("box 1 does not say its state: nothing is deleted", async () => {
		await shortFailure();
		await start();
		const get = m.src.get.bind(m.src);
		m.src.get = () => Promise.reject(failed());
		const said = await home();
		m.src.get = get;
		await stillAsks(said);
	});

	test("it is paused while neod looks at box 2: the state counts that it has at the end", async () => {
		await shortFailure();
		await start();
		const volumes = m.dst.volumes.bind(m.dst);
		m.dst.volumes = async (...args) => {
			if ((await m.src.get(MV))?.state === "running")
				await m.src.power(MV, "pause");
			return volumes(...args);
		};
		const said = await home();
		m.dst.volumes = volumes;
		await stillAsks(said);
		expect(said[0]).toMatch(/does not run there now \(paused\)/);
	});

	// the same with nothing that differs: a machine whose files a start did not change
	test.each(["paused", "crashed"] as const)(
		"its UEFI and TPM files are the moved ones and it is %s: the disks on box 2 stay until that is over",
		async (state) => {
			await shortFailure();
			await start(WHOLE);
			const really = box1Says(state);
			const said = await home();
			await stillAsks(said);
			expect(said).toEqual([
				expect.stringMatching(
					/does not run there now \((paused|crashed)\)\. So neod keeps the copy of its disks on box 2\. When mv-1 runs on box 1 again, neod ends the move and removes that copy\./,
				),
			]);
			really();
			expect(await home()).toEqual([]);
			expect(rowOf()).toBeNull();
			expect(await names(m.dst)).toEqual([]);
			expect(await m.src.get(MV)).toMatchObject({ state: "running" });
		},
	);

	test("Home has one item for it, the same one on every pass", async () => {
		await shortFailure();
		await start();
		await m.src.power(MV, "pause");
		const recovery = await longRunning();
		await recovery.sweep();
		const first = recovery.attention();
		expect(first).toHaveLength(1);
		expect(first[0]).toMatchObject({
			id: `machine-move:${m.uuid}`,
			action: "settle-move",
		});
		await recovery.sweep();
		await recovery.sweep();
		expect(recovery.attention()).toEqual(first);
	});

	test("box 2 does not answer", async () => {
		await shortFailure();
		await start();
		m.dstHelper.down.value = true;
		const said = await home();
		m.dstHelper.down.value = false;
		await stillAsks(said);
	});

	test("box 2 cannot read its own files: what is there cannot be told", async () => {
		await shortFailure();
		await start();
		m.dstHelper.before.read = () => {
			throw failed();
		};
		const said = await home();
		m.dstHelper.before.read = undefined;
		await stillAsks(said);
	});

	test("box 2 defines the machine as well", async () => {
		await shortFailure();
		await start();
		await m.dst.defineXml(rowOf()?.xml ?? "", "create");
		await stillAsks(await home());
		expect(await m.dst.get(MV)).not.toBeNull();
	});

	test("box 2 holds UEFI or TPM files that are not the copies: the copy has run there", async () => {
		await shortFailure();
		await start();
		m.dstHelper.state.set(m.uuid, tpm(b64("WRITTEN-ON-BOX-2")));
		expect(await home()).not.toEqual([]);
		expect(rowOf()).not.toBeNull();
		expect(m.dstHelper.holds(b64("WRITTEN-ON-BOX-2"))).toBe(true);
		expect(await names(m.dst)).toContain(DISK);
	});

	test("a disk of the copy was written since it was checked", async () => {
		await shortFailure();
		await start();
		await new Promise((r) => setTimeout(r, 5));
		const bytes = Buffer.alloc(1024, 9);
		await m.dst.writeVolume(
			"neo-vms",
			DISK,
			bytes.length,
			Readable.from(bytes),
		);
		const said = await home();
		await stillAsks(said);
		// neod will not end this one, also when it runs: nothing of the kind is announced
		await m.src.power(MV, "forceOff");
		for (const line of [...said, ...(await home())])
			expect(line).not.toMatch(/neod ends the move/);
	});

	test.each([
		["missing", { nvram: NVRAM, tpm: null }],
		["empty", tpm("")],
	] as const)(
		"a file of the machine that runs is %s now",
		async (_what, files) => {
			await shortFailure();
			await start(files);
			await stillAsks(await home());
		},
	);

	// the look at what box 2 has asks only about those kinds, so this one is not written down as lost by it
	test("a file is missing now of which box 2 has no copy any more", async () => {
		await shortFailure();
		const who = { name: MV, uuid: m.uuid };
		await m.dstHelper.helper.call(
			"vm.firmware.write",
			{ ...who, step: "discard" },
			{ signal: new AbortController().signal },
		);
		await m.dstHelper.helper.call(
			"vm.firmware.write",
			{ ...who, step: "stage", nvram: NVRAM },
			{ signal: new AbortController().signal },
		);
		await start({ nvram: b64("NVRAM-WRITTEN-BY-THE-START"), tpm: null });
		expect(await home()).not.toEqual([]);
		expect(rowOf()).not.toBeNull();
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
		expect(await names(m.dst)).toContain(DISK);
	});

	test("a file was found missing before the start: what the start made is new, not newer", async () => {
		await shortFailure();
		m.srcHelper.state.set(m.uuid, { nvram: NVRAM, tpm: null });
		await home();
		await start();
		await stillAsks(await home());
	});

	test("the first box cannot read its files", async () => {
		await shortFailure();
		await start();
		m.srcHelper.before.read = () => {
			throw failed();
		};
		const said = await home();
		m.srcHelper.before.read = undefined;
		await stillAsks(said);
	});

	test("neod never saw the files whole: the owner defined the original by hand", async () => {
		m = await moveRig();
		m.dstHelper.hang.push({ step: "commit" });
		await m.move();
		for (let i = 0; i < 600; i++) {
			if (m.dstHelper.steps.includes(`commit:${m.uuid}`)) break;
			await new Promise((r) => setTimeout(r, 10));
		}
		m.rig.machines.originals.update(m.uuid, { state: "undoing" });
		await m.dst.retire(MV);
		m.srcHelper.state.set(m.uuid, STARTED);
		await m.src.defineXml(rowOf()?.xml ?? "", "create");
		await m.src.power(MV, "start");
		await stillAsks(await home());
	});
});
