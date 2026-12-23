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
import { onlyOnCopy, planStuckMove, settleStuckMove } from "./move-start.js";
import { OriginalStore } from "./originals.js";

// A move, an undo, a settle and a "Go back" delete no UEFI variables and no TPM state: what they remove or replace is set aside in a
// folder of neod on the box the file was on (fix round 2). Each test ends by looking for the bytes that used to be gone.

let m: MoveRig;
afterEach(async () => {
	await m?.dispose();
});

const DISK = `${MV}-disk0.qcow2`;
const GOOD = TPM[0]?.data as string;
const tpm = (data: string) => ({
	nvram: NVRAM,
	tpm: [{ name: "tpm2-00.permall", data }],
});
/** A TPM file that was lost and made anew by a start: newer by the look of it, and holding no key. */
const NEW_EMPTY = tpm(b64("A-NEW-EMPTY-TPM"));
const ON_BOX_2 = tpm(b64("TPM-WRITTEN-ON-BOX-2-SINCE"));
const failed = () => new NeoError("INTERNAL", "input/output error");
const full = () =>
	new NeoError(
		"CONFLICT",
		"neod could not keep the older UEFI and TPM files aside (ENOSPC), so nothing was changed",
	);

const rowOf = () => m.rig.machines.originals.get(m.uuid);
const names = async (vm: MoveRig["src"]) =>
	(await vm.volumes("neo-vms")).map((v) => v.name);
const logOf = (jobId: string) =>
	m.rig.jobs.logLines(jobId, 0, 500, true).lines.join("\n");

/** One pass of the recovery; what Home says after it. */
async function home(log: (line: string) => void = () => {}) {
	await m.rig.machines.refresh();
	m.startDeps.log = log;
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
	return recovery.attention();
}

/** What a restarted panel has: the same boxes, none of the claims, holds and jobs of the process that died. */
const restarted = (): typeof m.startDeps => ({
	...m.startDeps,
	jobOn: () => null,
	stuck: () => true,
	machines: Object.create(m.startDeps.machines, {
		originals: { value: new OriginalStore(m.rig.db) },
		hold: { value: async () => () => {} },
	}),
});
const planNow = () => planStuckMove(restarted(), { uuid: m.uuid });
async function settle(choice: string) {
	const deps = restarted();
	const plan = await planStuckMove(deps, { uuid: m.uuid });
	return settleStuckMove(deps, { uuid: m.uuid, choice, seen: plan.seen });
}
const keep = (box: "src" | "dst") =>
	`keep:${box === "src" ? m.srcBox : m.dstBox}`;

async function moved(opts: Parameters<typeof moveRig>[0] = {}): Promise<void> {
	m = await moveRig(opts);
	const view = await finished(m.rig.jobs, (await m.move()).jobId);
	expect(view.state, view.message).toBe("succeeded");
}
async function goBack() {
	const { jobId } = await m.moveBack();
	await m.rig.jobs.ended(jobId);
	return { jobId, view: m.rig.jobs.get(jobId) };
}

/** A move that is being taken back, the original started meanwhile, and the machine defined on box 2 by hand: both define it. */
async function bothWhileUndoing(files = NEW_EMPTY): Promise<void> {
	m = await moveRig({ running: true });
	const define = m.dst.defineXml.bind(m.dst);
	m.dst.defineXml = () => Promise.reject(failed());
	m.dstHelper.reject.push({ step: "revert", error: failed() });
	const { jobId } = await m.move();
	await m.rig.jobs.ended(jobId);
	m.dst.defineXml = define;
	m.dstHelper.reject.length = 0;
	await m.src.power(MV, "start");
	m.srcHelper.state.set(m.uuid, files);
	await m.src.power(MV, "forceOff");
	await m.dst.defineXml(rowOf()?.xml ?? "", "create");
	await m.rig.machines.refresh();
}

/**
 * I-A: a move is held up, neod puts the original back, box 1 then loses its TPM file and a start makes a new one, and the
 * move is ended, by neod itself or with "Settle this move" (`NEOD_ENDS_SUCH_A_MOVE`). The good file waits on box 2.
 */
async function ended(by: "neod" | "owner"): Promise<void> {
	m = await moveRig({ running: true });
	const define = m.dst.defineXml.bind(m.dst);
	m.dst.defineXml = () => Promise.reject(failed());
	m.dstHelper.reject.push({ step: "revert", error: failed() });
	const { jobId } = await m.move();
	await m.rig.jobs.ended(jobId);
	m.dst.defineXml = define;
	m.dstHelper.reject.length = 0;
	await m.src.power(MV, "start");
	m.srcHelper.state.set(m.uuid, NEW_EMPTY);
	m.startDeps.endsSuchAMove = by === "neod";
	if (by === "neod") expect(await home()).toEqual([]);
	else {
		expect(await home()).toHaveLength(1);
		await settle("forget");
		// the copy of the disk stays as a file, and the owner removes it before the next move
		expect(await names(m.dst)).toContain(DISK);
		await m.dst.deleteVolume("neo-vms", DISK);
	}
	expect(rowOf()).toBeNull();
	expect(m.dstHelper.holds(GOOD)).toBe(true);
	await m.src.power(MV, "forceOff");
	await m.rig.machines.refresh();
}

describe.each(["neod", "owner"] as const)(
	"after such a move was ended by the %s, the next move to box 2 loses no file (I-A)",
	(by) => {
		test("the next move succeeds: the good TPM file is set aside on box 2", async () => {
			await ended(by);
			const { jobId } = await m.move();
			const view = await finished(m.rig.jobs, jobId);
			expect(view.state, view.message).toBe("succeeded");
			expect(m.dstHelper.state.get(m.uuid)).toEqual(NEW_EMPTY);
			expect(m.dstHelper.asideHolds(GOOD, m.uuid)).toBe(true);
			expect(logOf(jobId)).toContain(
				`Older UEFI or TPM files of ${MV} were not deleted: they are kept on box 2 in `,
			);
		});

		test("the next move fails and is undone: the good TPM file is set aside on box 2", async () => {
			await ended(by);
			m.dst.defineXml = () => Promise.reject(failed());
			const { jobId } = await m.move();
			await m.rig.jobs.ended(jobId);
			expect(m.rig.jobs.get(jobId)?.state).toBe("failed");
			expect(rowOf()).toBeNull();
			expect(m.dstHelper.holds(GOOD) || m.dstHelper.asideHolds(GOOD)).toBe(
				true,
			);
			expect(m.dstHelper.asideHolds(GOOD, m.uuid)).toBe(true);
		});

		test("the move after it cannot set the file aside: nothing is replaced, the good file stays where it is", async () => {
			await ended(by);
			// Only the copy fails, inside the real helper: a helper that made none would remove the file here.
			m.dstHelper.asideBroken(true);
			const { jobId } = await m.move();
			await m.rig.jobs.ended(jobId);
			const view = m.rig.jobs.get(jobId);
			expect(view?.state).toBe("failed");
			expect(view?.message).toMatch(
				/folder for older UEFI and TPM files is not as it should be/,
			);
			expect(m.dstHelper.holds(GOOD)).toBe(true);
			expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
			// with the folder right again the move goes through, and the file is kept
			m.dstHelper.asideBroken(false);
			await home();
			await m.rig.machines.refresh();
			const again = await finished(m.rig.jobs, (await m.move()).jobId);
			expect(again.state, again.message).toBe("succeeded");
			expect(m.dstHelper.asideHolds(GOOD, m.uuid)).toBe(true);
		});
	},
);

describe("keep the one on box 2, then go back (I-B)", () => {
	async function keptBox2(): Promise<void> {
		await bothWhileUndoing();
		await settle(keep("dst"));
		expect(rowOf()?.state).toBe("kept");
		expect(m.dstHelper.state.get(m.uuid)?.tpm).toEqual(TPM);
	}

	test("the dialog that deletes the copy names what box 1 does not have", async () => {
		await keptBox2();
		expect(await onlyOnCopy(restarted(), { uuid: m.uuid })).toMatchObject({
			kinds: ["tpm"],
			unsure: ["tpm"],
		});
	});

	test("one kind is known to be lost and of the other neod cannot tell: said apart", async () => {
		// a start on box 1 changed both; that is the original's after "keep the one on box 2"
		const nvram = b64("NVRAM-OF-BOX-1");
		await bothWhileUndoing({ ...NEW_EMPTY, nvram });
		await settle(keep("dst"));
		m.srcHelper.state.set(m.uuid, { nvram, tpm: null });
		const said = await onlyOnCopy(restarted(), { uuid: m.uuid });
		expect(said).toMatchObject({ kinds: ["tpm", "nvram"], unsure: ["nvram"] });
	});

	test("the dialog that goes back is told whether it would be refused, in the words of the refusal, and nothing is written down", async () => {
		await keptBox2();
		const ask = () => onlyOnCopy(restarted(), { uuid: m.uuid, back: true });
		expect(await ask()).toMatchObject({ kinds: ["tpm"], noWayBack: null });
		m.srcHelper.state.set(m.uuid, { nvram: NVRAM, tpm: null });
		const { noWayBack } = await ask();
		expect(noWayBack).toMatch(/^mv-1 cannot go back: box 1 no longer has/);
		expect(m.rig.machines.originals.facts(m.uuid)?.lost).toEqual([]);
		expect((await goBack()).view?.message).toBe(noWayBack);
	});

	test("go back deletes the copy, and the good TPM file is set aside on box 2", async () => {
		await keptBox2();
		const { jobId, view } = await goBack();
		expect(view?.state, view?.message).toBe("succeeded");
		expect(await m.dst.get(MV)).toBeNull();
		expect(m.dstHelper.holds(GOOD)).toBe(false);
		expect(m.dstHelper.asideHolds(GOOD, m.uuid)).toBe(true);
		expect(m.srcHelper.state.get(m.uuid)).toEqual(NEW_EMPTY);
		expect(logOf(jobId)).toContain(`they are kept on box 2 in `);
	});

	test("go back cannot set the files aside: nothing is deleted", async () => {
		await keptBox2();
		m.dstHelper.reject.push({ step: "keep", error: full() });
		const { view } = await goBack();
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(/could not keep the older UEFI and TPM/);
		expect(await m.dst.get(MV)).toMatchObject({ id: m.uuid });
		expect(await names(m.dst)).toContain(DISK);
		expect(m.dstHelper.holds(GOOD)).toBe(true);
		expect(rowOf()?.state).toBe("kept");
	});

	// m-1: the choice says "you can go back to it": that has to be true also while the moved files still wait on box 2
	test("chosen while the copy runs: go back works, and the moved files that waited are set aside", async () => {
		await bothWhileUndoing();
		await m.dst.power(MV, "start");
		m.dstHelper.running(MV, true);
		const plan = await planNow();
		expect(plan.choices.find((c) => c.id === keep("dst"))?.will).toContain(
			"you can go back to it or delete it later",
		);
		await settle(keep("dst"));
		expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
		await m.dst.power(MV, "forceOff");
		m.dstHelper.running(MV, false);
		const { view } = await goBack();
		expect(view?.state, view?.message).toBe("succeeded");
		expect(m.dstHelper.asideHolds(GOOD, m.uuid)).toBe(true);
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		expect(await m.dst.get(MV)).toBeNull();
	});

	test("box 1 has no TPM file at all: the choice does not promise what is refused", async () => {
		await bothWhileUndoing({ nvram: NVRAM, tpm: [] });
		const plan = await planNow();
		const will = plan.choices.find((c) => c.id === keep("dst"))?.will;
		expect(will).not.toContain("you can go back to it");
		expect(will).toContain(
			"you can delete it later, but not go back to it: box 1 no longer has the TPM state that was moved",
		);
		await settle(keep("dst"));
		const { view } = await goBack();
		expect(view?.state).toBe("failed");
		// m-2: each sentence once
		const said = view?.message ?? "";
		expect(said.match(/waits on box 2/g)?.length ?? 0).toBeLessThan(2);
		expect(await m.dst.get(MV)).toMatchObject({ id: m.uuid });
	});
});

describe("a deletion that neod orders sets the files aside first", () => {
	test("go back: what the copy wrote since the move is kept on box 2", async () => {
		await moved();
		m.dstHelper.state.set(m.uuid, ON_BOX_2);
		const { view } = await goBack();
		expect(view?.state, view?.message).toBe("succeeded");
		expect(m.dstHelper.holds(ON_BOX_2.tpm[0]?.data as string)).toBe(false);
		expect(
			m.dstHelper.asideHolds(ON_BOX_2.tpm[0]?.data as string, m.uuid),
		).toBe(true);
		expect(m.dstHelper.asideHolds(NVRAM, m.uuid)).toBe(true);
	});

	test("go back says where the files are kept", async () => {
		await moved();
		const { view } = await goBack();
		expect(view?.result).toMatchObject({
			kept: expect.stringContaining(m.uuid),
		});
	});

	test("go back of a machine that runs, and the files cannot be set aside: it is not shut down for nothing", async () => {
		await moved({ running: true });
		m.dstHelper.asideBroken(true);
		const powers: string[] = [];
		const power = m.dst.power.bind(m.dst);
		m.dst.power = async (name, action) => {
			powers.push(action);
			return power(name, action);
		};
		const { view } = await goBack();
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(
			/^mv-1 cannot go back: .*not as it should be.*Nothing was deleted, it stays on box 2$/,
		);
		expect(powers).toEqual([]);
		expect(await m.dst.get(MV)).toMatchObject({ state: "running" });
		expect(rowOf()?.state).toBe("kept");
		m.dstHelper.asideBroken(false);
		expect((await goBack()).view?.state).toBe("succeeded");
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
	});

	test("what the machine writes until it is off is kept too", async () => {
		await moved({ running: true });
		const last = ON_BOX_2.tpm[0]?.data as string;
		const power = m.dst.power.bind(m.dst);
		m.dst.power = async (name, action) => {
			if (action === "shutdown") m.dstHelper.state.set(m.uuid, ON_BOX_2);
			return power(name, action);
		};
		const { view } = await goBack();
		expect(view?.state, view?.message).toBe("succeeded");
		expect(m.dstHelper.asideHolds(last, m.uuid)).toBe(true);
		expect(m.dstHelper.asideHolds(GOOD, m.uuid)).toBe(true);
	});

	describe("a go back that was cut off by a restart of neod", () => {
		const cutOff = () =>
			m.rig.machines.originals.update(m.uuid, { state: "going-back" });

		test("refused: Home says that it did not go back, and why, until it is asked for again", async () => {
			await moved();
			cutOff();
			m.dstHelper.asideBroken(true);
			for (const _pass of [1, 2, 3])
				expect(await home()).toEqual([
					expect.objectContaining({
						title: `${MV} did not go back to box 1`,
						detail: expect.stringMatching(
							/^mv-1 cannot go back: .*Nothing was deleted, it stays on box 2\. It is switched off there$/,
						),
					}),
				]);
			expect(rowOf()?.state).toBe("kept");
			expect(await m.dst.get(MV)).toMatchObject({ id: m.uuid });
			m.dstHelper.asideBroken(false);
			expect((await goBack()).view?.state).toBe("succeeded");
			expect(await home()).toEqual([]);
		});

		test("a box goes away in the middle: it waits, Home says so on every pass, and it goes back when the box answers", async () => {
			await moved({ running: true });
			// box 2 answers the first looks, and is away when its files are to be kept
			await m.dst.power(MV, "forceOff");
			cutOff();
			m.dstHelper.reject.push({
				step: "keep",
				error: new NeoError("UNAVAILABLE", "box 2 is offline"),
			});
			for (const _pass of [1, 2]) {
				expect(await home()).toEqual([
					expect.objectContaining({
						title: `The move of ${MV} is not finished`,
						action: "settle-move",
						detail: expect.stringMatching(
							/^A box is away\. mv-1 goes back to box 1 when both boxes answer: the copy on box 2 is deleted then/,
						),
					}),
				]);
				expect(rowOf()?.state).toBe("going-back");
				expect(await names(m.dst)).toContain(DISK);
			}
			m.dstHelper.reject.length = 0;
			expect(await home()).toEqual([
				expect.objectContaining({ title: `${MV} is off after a move` }),
			]);
			expect(rowOf()).toBeNull();
			expect(await m.dst.get(MV)).toBeNull();
			expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		});

		test("carried on: Home says where the older files are, with the machine that stays off", async () => {
			await moved({ running: true });
			await m.dst.power(MV, "forceOff");
			cutOff();
			expect(await home()).toEqual([
				expect.objectContaining({
					title: `${MV} is off after a move`,
					detail: expect.stringMatching(
						/Older UEFI and TPM files are kept on box 2 in .*kept/,
					),
				}),
			]);
		});
	});

	// defined on box 2 and then the commit fails: the job takes the move back, and that deletes the copy with its files
	test("undo: the copy defined on box 2 is deleted, its files are copied aside before", async () => {
		m = await moveRig();
		m.dstHelper.reject.push({ step: "commit", error: failed() });
		const { jobId } = await m.move();
		await m.rig.jobs.ended(jobId);
		expect(rowOf()).toBeNull();
		expect(await m.dst.get(MV)).toBeNull();
		expect(await m.src.get(MV)).not.toBeNull();
		expect(m.dstHelper.steps).toContain(`keep:${m.uuid}`);
		expect(m.dstHelper.asideHolds(GOOD, m.uuid)).toBe(true);
	});

	test("undo cannot set the files aside: the copy stays, nothing of it is deleted", async () => {
		m = await moveRig();
		m.dstHelper.reject.push(
			{ step: "commit", error: failed() },
			{ step: "keep", error: full() },
		);
		const { jobId } = await m.move();
		await m.rig.jobs.ended(jobId);
		expect(m.rig.jobs.get(jobId)?.state).toBe("failed");
		expect(await m.dst.get(MV)).toMatchObject({ id: m.uuid });
		expect(await names(m.dst)).toContain(DISK);
		expect(rowOf()).not.toBeNull();
		// the next pass, with room again, takes the move back
		m.dstHelper.reject.length = 0;
		await home();
		expect(await m.dst.get(MV)).toBeNull();
		expect(await m.src.get(MV)).not.toBeNull();
	});
});

describe("Settle keeps the one on box 1 while files that box 1 does not have are in place on box 2", () => {
	/** The move is done, the original is defined again by hand, and its start made a new TPM file. */
	async function both(): Promise<void> {
		await moved();
		await m.src.defineXml(rowOf()?.xml ?? "", "create");
		await m.src.power(MV, "start");
		m.srcHelper.state.set(m.uuid, NEW_EMPTY);
		await m.src.power(MV, "forceOff");
		await m.rig.machines.refresh();
	}

	test("the answer says that the copies may be the only ones", async () => {
		await both();
		const done = await settle(keep("src"));
		expect(done.message).toContain(
			"Copies of the UEFI or TPM files of mv-1 stay on box 2 and may be the only ones",
		);
		expect(rowOf()).toBeNull();
		expect(m.dstHelper.holds(GOOD)).toBe(true);
	});

	test("nothing to say when box 1 has the same files", async () => {
		await moved();
		await m.src.defineXml(rowOf()?.xml ?? "", "create");
		await m.rig.machines.refresh();
		const done = await settle(keep("src"));
		expect(done.message).not.toContain("may be the only ones");
	});
});

// m-3: a choice on a finished move that cannot be carried out is said on Home, with the button
describe("a choice on a finished move that neod cannot carry out", () => {
	test("Home says so, under a title that is true, and offers Settle", async () => {
		await moved();
		await m.src.defineXml(rowOf()?.xml ?? "", "create");
		await m.rig.machines.refresh();
		const retire = m.src.retire.bind(m.src);
		m.src.retire = () => Promise.reject(failed());
		await expect(settle(keep("dst"))).rejects.toThrow();
		m.src.retire = retire;
		// the owner removes the machine from box 2 by hand: only box 1 defines it, and box 2 was chosen
		await m.dst.retire(MV);
		for (const _pass of [1, 2]) {
			const items = await home();
			expect(items).toEqual([
				expect.objectContaining({
					title: `The choice for ${MV} is not carried out`,
					detail: expect.stringContaining(
						`You chose to have ${MV} on box 2, and it is not defined there`,
					),
					action: "settle-move",
				}),
			]);
		}
	});
});
