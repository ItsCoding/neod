import { NeoError } from "@neo/shared";
import { afterEach, expect, test } from "vitest";
import { b64 } from "../backups/box-test-helper.js";
import { goBack } from "./move-ops.js";
import {
	type MoveRig,
	MV,
	moveRig,
	NVRAM,
	restartedRecovery,
	TPM,
} from "./move-rig.js";
import { envFor, planStuckMove, settleStuckMove } from "./move-start.js";
import { OriginalStore } from "./originals.js";

// A move that is cut at each of its steps, with the UEFI and TPM files of either box failing, followed by everything that may then act
// on it: the recovery, Settle, going back, the owner deleting the copy. After every step two things hold: what was moved is still in a
// file on one of the boxes, and the machine is defined on exactly one box or Settle offers a way there.

let m: MoveRig;
afterEach(async () => {
	await m?.dispose();
});

const CUTS = ["stage", "commit", "commit, copy gone", "settle"] as const;
const FIRST = ["whole", "gone", "empty", "new", "unreadable"] as const;
const SECOND = ["fine", "unreadable", "cannot clear"] as const;
const ORDERS = ["recovery first", "Settle first"] as const;

const ioError = () => new NeoError("INTERNAL", "input/output error");
const fail = () => {
	throw ioError();
};

function damage(first: (typeof FIRST)[number]): void {
	const tpm = (data: string) => [{ name: "tpm2-00.permall", data }];
	if (first === "gone")
		m.srcHelper.state.set(m.uuid, { nvram: NVRAM, tpm: null });
	if (first === "empty")
		m.srcHelper.state.set(m.uuid, { nvram: NVRAM, tpm: tpm("") });
	if (first === "new")
		m.srcHelper.state.set(m.uuid, { nvram: NVRAM, tpm: tpm(b64("LATER")) });
	if (first === "unreadable") m.srcHelper.before.read = fail;
}

async function cut(at: (typeof CUTS)[number]): Promise<void> {
	m = await moveRig();
	const step = at === "commit, copy gone" ? "commit" : at;
	m.dstHelper.hang.push({ step });
	await m.move();
	for (let i = 0; !m.dstHelper.steps.includes(`${step}:${m.uuid}`); i++) {
		expect(i).toBeLessThan(600);
		await new Promise((r) => setTimeout(r, 10));
	}
	if (at === "commit, copy gone") {
		await m.dst.retire(MV);
		await m.rig.machines.refresh();
	}
}

const restarted = (): typeof m.startDeps => ({
	...m.startDeps,
	jobOn: () => null,
	stuck: () => true,
	machines: Object.create(m.startDeps.machines, {
		originals: { value: new OriginalStore(m.rig.db) },
		hold: { value: async () => () => {} },
	}),
});
const row = () => m.rig.machines.originals.get(m.uuid);
/** A step may refuse or fail; what it leaves is checked. */
const attempt = (run: () => Promise<unknown>) => run().catch(() => {});

const recovery = () =>
	attempt(async () => {
		const found = row();
		if (found) await restartedRecovery(m).recover(found);
	});
const settle = () =>
	attempt(async () => {
		if (!row()) return;
		const deps = restarted();
		const plan = await planStuckMove(deps, { uuid: m.uuid });
		const choice = plan.choices[0];
		if (!choice) return;
		// box 2 drops out just after an original that is defined again
		const define = m.src.defineXml.bind(m.src);
		if (choice.id === "define-original")
			m.src.defineXml = async (xml, mode) => {
				const done = await define(xml, mode);
				m.dstHelper.down.value = true;
				return done;
			};
		try {
			await settleStuckMove(deps, {
				uuid: m.uuid,
				choice: choice.id,
				seen: plan.seen,
			});
		} finally {
			m.src.defineXml = define;
			m.dstHelper.down.value = false;
		}
	});
const back = async () => {
	const found = row();
	if (found?.state !== "kept") return;
	await goBack(envFor(m.startDeps, found), found).catch((error: unknown) => {
		// never a bare error of a disk
		expect((error as Error).message).not.toBe("input/output error");
	});
};
const deleteCopy = () =>
	attempt(async () => {
		if (!row() || !(await m.dst.get(MV))) return;
		await m.dst.power(MV, "forceOff").catch(() => {});
		await m.dst.deleteMachine(MV, { deleteDisks: true });
		await m.rig.machines.refresh();
	});

test.each(
	CUTS.flatMap((at) =>
		FIRST.flatMap((first) =>
			SECOND.flatMap((second) =>
				ORDERS.map((order) => [at, first, second, order] as const),
			),
		),
	),
)(
	"cut at %s, first box %s, box 2 %s, %s",
	async (at, first, second, order) => {
		await cut(at);
		damage(first);
		if (second === "unreadable") m.dstHelper.before.read = fail;
		if (second === "cannot clear")
			m.dstHelper.reject.push({ step: "revert", error: ioError() });
		const holds = (data: string) =>
			m.srcHelper.holds(data) || m.dstHelper.holds(data);
		const good = [NVRAM, TPM[0]?.data as string].filter(holds);
		const check = async (after: string) => {
			for (const data of good)
				expect(holds(data), `${after}: a moved file is gone`).toBe(true);
			const defined =
				Number((await m.src.get(MV)) !== null) +
				Number((await m.dst.get(MV)) !== null);
			if (defined === 1) return;
			expect(row(), `${after}: on ${defined} boxes, no row`).not.toBeNull();
			const plan = await planStuckMove(restarted(), { uuid: m.uuid });
			expect(plan.choices, `${after}: no way out`).not.toEqual([]);
		};
		const steps: [string, () => Promise<unknown>][] = [
			...(order === "Settle first" ? [["settle", settle] as const] : []),
			["recovery", recovery],
			["recovery again", recovery],
			["go back", back],
			["settle", settle],
			["go back again", back],
			// the owner deletes the copy only while the first box has everything
			...(first === "whole"
				? [
						["delete the copy", deleteCopy] as const,
						["recovery", recovery] as const,
						["go back", back] as const,
					]
				: []),
			[
				"box 2 is well again",
				async () => {
					m.dstHelper.before.read = undefined;
					m.dstHelper.reject.length = 0;
				},
			],
			["recovery", recovery],
			["settle", settle],
			["go back", back],
		] as [string, () => Promise<unknown>][];
		await check("the cut");
		for (const [name, step] of steps) {
			await step();
			await check(name);
		}
	},
	30_000,
);
