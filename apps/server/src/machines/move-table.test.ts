import { NeoError, type OriginalState } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { b64 } from "../backups/box-test-helper.js";
import { goBack, noteBeforeDefine } from "./move-ops.js";
import {
	type MoveRig,
	MV,
	moveRig,
	NVRAM,
	restartedRecovery,
	TPM,
} from "./move-rig.js";
import {
	type FirstBox,
	type Here,
	sayCopy,
	sayOriginal,
	wayOut,
} from "./move-says.js";
import { envFor } from "./move-start.js";

// The state table of a move that does not end by itself: where the machine is defined × what the first box still has of the UEFI and TPM
// files × whether the original has run since × which box answers. For each state: what neod may delete, what it writes down, and the one
// sentence for the owner, with the button that settles a move switched off and on. The files that were moved wait on box 2 in every row.

const approved = vi.hoisted(() => ({ value: false }));
vi.mock("@neo/shared", async (original) => ({
	...(await original<typeof import("@neo/shared")>()),
	get SETTLE_APPROVED() {
		return approved.value;
	},
}));

let m: MoveRig;
afterEach(async () => {
	approved.value = false;
	await m?.dispose();
});

const tpm = (data: string) => ({
	nvram: NVRAM,
	tpm: [{ name: "tpm2-00.permall", data }],
});
const WHOLE = { nvram: NVRAM, tpm: TPM };
/** What a start leaves: other files than the ones that were moved. */
const STARTED = tpm(b64("TPM-MADE-BY-A-LATER-START"));

const FIRST = {
	whole: () => m.srcHelper.state.set(m.uuid, WHOLE),
	missing: () => m.srcHelper.state.set(m.uuid, { nvram: NVRAM, tpm: null }),
	empty: () => m.srcHelper.state.set(m.uuid, tpm("")),
	changed: () => m.srcHelper.state.set(m.uuid, tpm(b64("OTHER"))),
	unreadable: () => {
		m.srcHelper.before.read = () => {
			throw new NeoError("INTERNAL", "input/output error");
		};
	},
} as const;
type First = keyof typeof FIRST;

const rowOf = () => m.rig.machines.originals.get(m.uuid);
const facts = () => m.rig.machines.originals.facts(m.uuid);

/** The panel died before the commit: the copy is defined on box 2 and the files wait there. */
async function cut(state: OriginalState): Promise<void> {
	m = await moveRig();
	m.dstHelper.hang.push({ step: "commit" });
	await m.move();
	await vi.waitFor(
		() => expect(m.dstHelper.steps).toContain(`commit:${m.uuid}`),
		{ timeout: 10_000 },
	);
	m.rig.machines.originals.update(m.uuid, { state });
}
/** The owner removes a definition with virsh; its files stay. */
async function removeCopy(): Promise<void> {
	await m.dst.retire(MV);
	await m.rig.machines.refresh();
}
async function defineOnBox1(): Promise<void> {
	await m.src.defineXml(rowOf()?.xml ?? "", "create");
	await m.rig.machines.refresh();
}
async function startOnBox1(): Promise<void> {
	await m.src.power(MV, "start");
	m.srcHelper.state.set(m.uuid, STARTED);
}
/** One pass of the recovery; what Home says after it. */
async function home(): Promise<string> {
	const recovery = restartedRecovery(m, {
		machinesAll: async () => [
			...(await m.src.list()).map((x) => ({ ...x, box: m.srcBox })),
			...(await m.dst.list()).map((x) => ({ ...x, box: m.dstBox })),
		],
		label: (box) => m.startDeps.boxLabel(box),
	});
	await recovery.sweep();
	return recovery.attention()[0]?.detail ?? "";
}
/** Nothing that may be the last copy was deleted, and the move is still there to say so. */
const kept = () => {
	expect(m.dstHelper.staged.has(m.uuid)).toBe(true);
	expect(m.dstHelper.holds(TPM[0]?.data as string)).toBe(true);
	expect(rowOf()).not.toBeNull();
};

const PUT_BACK = /Put the files back in \/var\/lib\/libvirt on box 1/;
const UNSURE =
	/neod cannot tell whether a start changed them or whether they were lost\. Do not copy older .* do not delete it there/;
const GONE =
	/The TPM state was found missing or empty on box 1, and a start makes new, empty files\. What was moved is on box 2 and may be the only copy: do not delete it there\. Keep the recovery key/;
const FINE = /nothing needs to be done|is not affected/;

const OPEN = ["moving", "undoing"] as const;
const each = <T extends readonly unknown[]>(rows: readonly T[]) =>
	OPEN.flatMap((state) => rows.map((row) => [state, ...row] as const));

describe("defined on neither box: the original is put back, switched off", () => {
	test.each(
		each([
			["missing", PUT_BACK, ["tpm"], ["tpm"]],
			["empty", PUT_BACK, ["tpm"], ["tpm"]],
			["changed", UNSURE, ["tpm"], []],
			["unreadable", /Do not copy older/, ["tpm", "nvram"], []],
		] as const),
	)(
		"%s, first box %s: nothing is deleted",
		async (state, first, said, lost, gone) => {
			await cut(state);
			await removeCopy();
			FIRST[first]();
			expect(await home()).toMatch(said);
			kept();
			expect(await m.src.get(MV)).toMatchObject({ state: "stopped" });
			expect(facts()).toMatchObject({ lost, gone });
		},
	);

	test.each(OPEN)("%s, first box whole: taken back", async (state) => {
		await cut(state);
		await removeCopy();
		expect(await home()).toBe("");
		expect(rowOf()).toBeNull();
		expect(m.srcHelper.state.get(m.uuid)).toEqual(WHOLE);
	});
});

describe("defined on box 1, started after neod put it back", () => {
	test.each([
		// a start hides that the files were lost: what was seen before it decides
		["missing", GONE],
		["empty", GONE],
		["changed", UNSURE],
		["unreadable", UNSURE],
	] as const)(
		"its files were %s: never called fine, the waiting files stay",
		async (first, said) => {
			await cut("moving");
			await removeCopy();
			FIRST[first]();
			await home();
			m.srcHelper.before.read = undefined;
			await startOnBox1();
			for (const power of ["running", "off"]) {
				if (power === "off") await m.src.power(MV, "forceOff");
				const detail = await home();
				expect(detail).toMatch(said);
				expect(detail).not.toMatch(FINE);
				expect(detail).not.toMatch(/put the files/i);
				kept();
			}
			approved.value = true;
			const detail = await home();
			expect(detail).toMatch(said);
			expect(detail).toMatch(/"Settle this move" on Home ends the move/);
		},
	);

	test("its files were whole when neod defined it: off, it is told as the current machine; running, the move is ended", async () => {
		await cut("moving");
		await removeCopy();
		m.dstHelper.reject.push({
			step: "revert",
			error: new NeoError("INTERNAL", "input/output error"),
		});
		expect(await home()).toMatch(/is back on box 1/);
		expect(facts()).toMatchObject({ lost: [], whole: ["tpm", "nvram"] });
		await startOnBox1();
		await m.src.power(MV, "forceOff");
		const detail = await home();
		expect(detail).toMatch(
			/If it was started there since, that is right: it is the current machine and nothing needs to be done/,
		);
		expect(detail).toMatch(
			/This notice stays until the step that ends the move is in the panel$/,
		);
		kept();
		// it runs: box 2 is still failing, so the move is tried again; then it is over
		await m.src.power(MV, "start");
		expect(await home()).toMatch(/neod tries that again/);
		kept();
		m.dstHelper.reject.length = 0;
		expect(await home()).toBe("");
		expect(rowOf()).toBeNull();
		expect(m.srcHelper.state.get(m.uuid)).toEqual(STARTED);
	});

	test("its files were changed when a Settle that was cut defined it: never called the current machine", async () => {
		await cut("moving");
		await removeCopy();
		FIRST.changed();
		const row = rowOf();
		if (!row) throw new Error("no row");
		await noteBeforeDefine(envFor(m.startDeps, row), row);
		await defineOnBox1();
		expect(facts()).toMatchObject({
			lost: ["tpm"],
			gone: [],
			whole: ["nvram"],
		});
		const detail = await home();
		expect(detail).toMatch(UNSURE);
		expect(detail).not.toMatch(FINE);
		kept();
	});
});

describe("defined on box 2 only, being taken back", () => {
	test.each([
		["missing", PUT_BACK],
		["empty", PUT_BACK],
		// other files may be newer, if somebody ran the original by hand: the advice names that condition
		["changed", /If mv-1 was never started on box 1 since the move, put/],
		["unreadable", /If mv-1 was never started on box 1 since the move, put/],
	] as const)(
		"first box %s: neither the copy nor its files are deleted",
		async (first, said) => {
			await cut("undoing");
			FIRST[first]();
			expect(await home()).toMatch(said);
			kept();
			expect(await m.dst.get(MV)).not.toBeNull();
			expect(await m.src.get(MV)).toBeNull();
		},
	);
});

describe("defined on both boxes by hand", () => {
	test.each(
		each([
			["missing", ["tpm"], GONE],
			["empty", ["tpm"], GONE],
			["changed", [], UNSURE],
		] as const),
	)(
		"%s, first box %s, then started there and the copy removed by hand: the waiting files are not deleted",
		async (state, first, gone, said) => {
			await cut(state);
			FIRST[first]();
			await defineOnBox1();
			const both = await home();
			expect(both).toMatch(/Both are the same machine/);
			// the owner has to choose one of them: the loss is said there too
			if (gone.length > 0) expect(both).toMatch(GONE);
			kept();
			expect(await m.dst.get(MV)).not.toBeNull();
			expect(facts()).toMatchObject({ lost: gone, gone });
			await startOnBox1();
			await removeCopy();
			const detail = await home();
			expect(detail).toMatch(said);
			expect(detail).not.toMatch(FINE);
			kept();
		},
	);

	test("moving, first box whole: neither is touched, and nothing is said to be lost", async () => {
		await cut("moving");
		await defineOnBox1();
		const detail = await home();
		expect(detail).toMatch(/neod starts neither while both are defined/);
		expect(detail).not.toMatch(/found missing/);
		kept();
		expect(await m.dst.get(MV)).not.toBeNull();
		expect(facts()).toMatchObject({ lost: [], gone: [] });
	});

	test("undoing, first box whole: the copy that never ran goes, the original stays with its files", async () => {
		await cut("undoing");
		await defineOnBox1();
		expect(await home()).toBe("");
		expect(rowOf()).toBeNull();
		expect(await m.dst.get(MV)).toBeNull();
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		expect(m.srcHelper.state.get(m.uuid)).toEqual(WHOLE);
	});

	test("a finished move: a refused go back writes a lost file down as well", async () => {
		m = await moveRig();
		const { jobId } = await m.move();
		await m.rig.jobs.ended(jobId);
		FIRST.missing();
		await defineOnBox1();
		const row = rowOf();
		if (!row) throw new Error("no row");
		await expect(goBack(envFor(m.startDeps, row), row)).rejects.toThrow(
			/neod deletes neither/,
		);
		expect(facts()).toMatchObject({ lost: ["tpm"], gone: ["tpm"] });
	});
});

test("a finished move whose copy was removed by hand: going back says on Home that the first box lacks the files", async () => {
	m = await moveRig();
	const { jobId } = await m.move();
	await m.rig.jobs.ended(jobId);
	await removeCopy();
	FIRST.missing();
	const row = rowOf();
	if (!row) throw new Error("no row");
	expect(await goBack(envFor(m.startDeps, row), row)).toMatchObject({
		started: false,
		told: true,
	});
	expect(await m.src.get(MV)).toMatchObject({ state: "stopped" });
	expect(m.dstHelper.holds(TPM[0]?.data as string)).toBe(true);
	expect(m.rig.machines.originals.notes()[0]?.text).toMatch(
		/A start makes new, empty files\. What is on box 2 may be the only copy: do not delete it/,
	);
});

describe("an original that never left its box: cut while copying, with the files staged on box 2", () => {
	/** The panel died while box 1 wrote its disks out: the next step would have marked the move and retired the original. */
	async function cutWhileCopying(
		opts: Parameters<typeof moveRig>[0] = {},
	): Promise<void> {
		m = await moveRig(opts);
		const flush = vi.fn(() => new Promise<never>(() => {}));
		m.src.flushPool = flush;
		await m.move();
		await vi.waitFor(() => expect(flush).toHaveBeenCalled(), {
			timeout: 10_000,
		});
		expect(rowOf()?.state).toBe("copying");
		expect(await m.src.get(MV)).not.toBeNull();
		kept();
	}

	test("it may have run: its own files count, and the copies go", async () => {
		await cutWhileCopying();
		await startOnBox1();
		expect(await home()).toBe("");
		expect(rowOf()).toBeNull();
		expect(m.srcHelper.state.get(m.uuid)).toEqual(STARTED);
		expect(m.dstHelper.staged.has(m.uuid)).toBe(false);
	});

	test("a file that was empty when it was copied is not one that was lost since", async () => {
		const empty = { name: "tpm2-00.volatilestate", data: "" };
		await cutWhileCopying({
			firmware: { nvram: NVRAM, tpm: [...TPM, empty] },
		});
		await m.src.power(MV, "start");
		m.srcHelper.state.set(m.uuid, {
			nvram: NVRAM,
			tpm: [...STARTED.tpm, empty],
		});
		expect(await home()).toBe("");
		expect(rowOf()).toBeNull();
		expect(m.dstHelper.staged.has(m.uuid)).toBe(false);
	});

	// an empty file is never the newer one
	test.each(["missing", "empty"] as const)(
		"its TPM file is %s: the good files on box 2 stay, and Home says it",
		async (first) => {
			await cutWhileCopying();
			FIRST[first]();
			// (the second look finds the move marked as being taken back)
			for (const _look of [1, 2]) {
				const detail = await home();
				expect(detail).toMatch(PUT_BACK);
				expect(detail).toMatch(`tpm2-00.permall is ${first}`);
				expect(detail).not.toMatch(FINE);
				kept();
				expect(await m.src.get(MV)).toMatchObject({ state: "stopped" });
				expect(facts()).toMatchObject({ lost: ["tpm"], gone: ["tpm"] });
			}
			FIRST.whole();
			expect(await home()).toBe("");
			expect(rowOf()).toBeNull();
		},
	);
});

// ---- the sentences alone, over every combination of the facts ----

const NAMES = { name: "win11-desktop", from: "neo-host", to: "neo-host-2" };
const BOOLS = [false, true] as const;
const LOOKS: (FirstBox & { id: First | "changed, whole before" })[] = [
	{
		id: "missing",
		says: `no longer has the UEFI variables and TPM state of ${NAMES.name} that were moved (the UEFI variables file is missing, tpm2-00.permall is missing)`,
		read: true,
		gone: ["tpm", "nvram"],
		whole: false,
		nothingNewer: true,
	},
	{
		id: "changed",
		says: `no longer has the TPM state of ${NAMES.name} that was moved (tpm2-00.permall is not the one that was moved)`,
		read: true,
		gone: [],
		whole: false,
		nothingNewer: false,
	},
	{
		id: "changed, whole before",
		says: "no longer has it",
		read: true,
		gone: [],
		whole: true,
		nothingNewer: false,
	},
	{
		id: "unreadable",
		says: `cannot read the TPM state of ${NAMES.name}`,
		read: false,
		gone: [],
		whole: false,
		nothingNewer: false,
	},
];

describe.each(BOOLS)("every sentence (approved: %s)", (value) => {
	const all = () => {
		approved.value = value;
		return LOOKS.flatMap((look) =>
			// a start after the loss: the files are there, and what was seen stays
			[look, { ...look, nothingNewer: false }].flatMap((first) => [
				...BOOLS.map((running) => ({
					first,
					running,
					text: sayOriginal({ ...NAMES, running }, first).text,
				})),
				...BOOLS.map((both) => ({
					first,
					running: false,
					text: sayCopy({ ...NAMES, both }, first),
				})),
			]),
		);
	};

	test("advises older files only where nothing newer can be", () => {
		for (const { first, running, text } of all())
			if (/put the files/i.test(text) && !/was never started/.test(text)) {
				expect(first.nothingNewer, text).toBe(true);
				expect(running, text).toBe(false);
			}
	});

	test("calls a state fine only when the files were whole before the start", () => {
		for (const { first, text } of all())
			if (FINE.test(text)) {
				expect(first.whole, text).toBe(true);
				expect(first.gone, text).toEqual([]);
			}
	});

	test("names the button only when it is there, and fits on Home with normal names", () => {
		for (const { text } of all()) {
			expect(/settle/i.test(text), text).toBe(value);
			if (!value)
				expect(
					`neod could not finish this move by itself. ${text}.`.length,
					text,
				).toBeLessThanOrEqual(500);
		}
	});
});

describe("a box that is gone for good", () => {
	const RESTORE = /restore the last backup/;
	const say = (state: OriginalState, firstGone: boolean, here: Here) =>
		wayOut({
			name: MV,
			state,
			firstGone,
			lost: firstGone ? "box 1" : "box 2",
			left: firstGone ? "box 2" : "box 1",
			here,
			gone: [],
		});
	const STATES = [
		"copying",
		"moving",
		"undoing",
		"kept",
		"going-back",
		"deleting",
	] as const;

	test.each(
		STATES.flatMap((s) => BOOLS.map((firstGone) => [s, firstGone] as const)),
	)(
		"%s, first box gone: %s: a backup is the first advice only when the machine is on no box that is left",
		(state, firstGone) => {
			expect(say(state, firstGone, "none")).toMatch(
				/^If box \d is gone for good: restore the last backup/,
			);
			expect(say(state, firstGone, "running")).not.toMatch(RESTORE);
			expect(say(state, firstGone, "off")).not.toMatch(
				/^If box \d is gone for good: restore/,
			);
			const unknown = say(state, firstGone, "unknown");
			expect(unknown).not.toMatch(/defined|affected|disks|restore/);
		},
	);

	test("a start is named only where neod allows it", () => {
		expect(say("moving", false, "off")).toMatch(/can be started there/);
		expect(say("moving", true, "off")).toMatch(/neod does not start it/);
		// the disks of an original that was being deleted may be gone
		expect(say("deleting", false, "off")).not.toMatch(/can be started/);
		expect(say("deleting", true, "off")).toBe(
			"If box 1 is gone for good: mv-1 on box 2 is not affected, and the step that clears its kept original is not in the panel yet",
		);
	});
});
