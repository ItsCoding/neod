import type { RestoreInput } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { startRestore } from "../backups/restore.js";
import { finished } from "../backups/test-rig.js";
import { type MoveRig, MV, moveRig, restartedRecovery } from "./move-rig.js";
import { startOriginalDelete } from "./move-start.js";

// Review of fix round 1, I-2: a box that is gone for good. Home offers to settle the move, and what else is said or offered in that
// state works in it.

let m: MoveRig;
afterEach(async () => {
	await m?.dispose();
});

const DAY = 24 * 3_600_000;
const DISK = `${MV}-disk0.qcow2`;
const op = () => crypto.randomUUID();

const moved = async (opts: Parameters<typeof moveRig>[0] = {}) => {
	m = await moveRig(opts);
	await finishMoveJob();
};
async function finishMoveJob() {
	const { jobId } = await m.move();
	const view = await finished(m.rig.jobs, jobId);
	expect(view.state, view.message).toBe("succeeded");
}
/** A backup of the machine as the owner made it before the move. */
async function backedUp(): Promise<string> {
	const made = await m.rig.backups.run(
		{ name: MV, target: { mount: "nas", folder: "neo-backups/vms" } },
		"manual",
	);
	expect((await finished(m.rig.jobs, made.jobId)).state).toBe("succeeded");
	return made.backupId;
}
/** A move that stops for good at a step of the firmware helper of the box it goes to (a panel that died). */
async function cutAt(
	step: "stage" | "commit",
	opts: Parameters<typeof moveRig>[0] = {},
) {
	m = await moveRig(opts);
	m.dstHelper.hang.push({ step });
	await m.move();
	await vi.waitFor(
		() => expect(m.dstHelper.steps).toContain(`${step}:${m.uuid}`),
		{ timeout: 10_000 },
	);
}
/** Box 2 is gone: its connection, the panel's word for it, and the list is read. */
async function lose() {
	const real = m.startDeps.box;
	m.startDeps.box = (id) => {
		const info = real(id);
		return id === m.box.id && info ? { ...info, online: false } : info;
	};
	m.box.setAway(true);
	await m.rig.machines.refresh();
}
/** What Home says about the move when box 2 has been away this long. */
async function home(awayMs: number): Promise<string> {
	const recovery = restartedRecovery(m, {
		offline: (box) => box === m.box.id,
		awayMs: () => awayMs,
		label: (box) => m.startDeps.boxLabel(box),
	});
	await recovery.sweep();
	return recovery.attention()[0]?.detail ?? "";
}
const restoreNew = async (backupId: string) => {
	// no box is named: a caller that names none is told where the machine goes
	const started = await startRestore(m.rig.backups, {
		backupId,
		mode: "new",
		name: "mv-1-again",
		startAfter: false,
		opId: op(),
	} as RestoreInput);
	expect(started.box).toBe("local");
	const view = await finished(m.rig.jobs, started.jobId);
	expect(view.state, view.message).toBe("succeeded");
};
const restoreOver = (backupId: string) =>
	startRestore(m.rig.backups, {
		backupId,
		mode: "overwrite",
		confirmName: MV,
		safetySnapshot: false,
		opId: op(),
	} as never);

describe("a finished move whose box has been away for a day", () => {
	test("Home offers to settle it", async () => {
		await moved();
		await lose();
		expect(await home(25 * 3_600_000)).toBe(
			"box 2 does not answer. mv-1 was moved from box 1 to box 2 and its original is kept; going back or deleting it needs both boxes. If a box is gone for good, settle the move",
		);
	});

	test("that way works: the backup comes back on box 1, and the original stays as it is", async () => {
		m = await moveRig();
		const backupId = await backedUp();
		await finishMoveJob();
		await lose();
		await restoreNew(backupId);
		expect(await m.local.get("mv-1-again")).not.toBeNull();
		expect((await m.local.volumes("neo-vms")).map((v) => v.name)).toContain(
			DISK,
		);
		expect(m.rig.machines.originals.get(m.uuid)?.state).toBe("kept");
	});

	test("a restore that names the box that is away is refused, not made on this server", async () => {
		m = await moveRig();
		const backupId = await backedUp();
		await finishMoveJob();
		await lose();
		await expect(
			startRestore(m.rig.backups, {
				backupId,
				mode: "new",
				name: "mv-1-again",
				box: m.box.id,
				startAfter: false,
				opId: op(),
			} as RestoreInput),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(await m.local.get("mv-1-again")).toBeNull();
	});

	test("starting it, going back and deleting the original name no way that does not work", async () => {
		await moved();
		await lose();
		const said = async (work: () => Promise<unknown>) =>
			work().then(
				() => "done",
				(error: unknown) => (error as Error).message,
			);
		const start = await said(() => m.rig.machines.power(MV, "start", op()));
		const back = await said(() => m.moveBack());
		const remove = await said(() =>
			startOriginalDelete(m.startDeps, { uuid: m.uuid }),
		);
		expect(back).toBe("box 2 is offline");
		expect(remove).toBe(
			"box 2 is offline, so it cannot be checked that the copy is there. The original is kept",
		);
		expect(start).not.toBe("done");
		expect(start).not.toMatch(/settle|go back|delete/i);
		expect(m.rig.machines.originals.get(m.uuid)?.state).toBe("kept");
	});
});

describe("a move that is cut when box 2 goes for good", () => {
	test("Home offers to settle it, and the copy is not started from the panel meanwhile", async () => {
		await cutAt("commit", { onBox2: true });
		await lose();
		expect(await home(DAY)).toBe(
			"A box is away. neod finishes the move when both boxes answer and decides nothing on a guess. mv-1 is defined on at most one of them meanwhile. If the box is gone for good, settle the move",
		);
		// and the copy on box 1 is not started: the refusal points to Home, which says what can be done
		await expect(
			// (asked without the panel's action: here the job that was cut still holds the machine)
			m.rig.machines.assertMoveOver({ id: m.uuid, name: MV }, "start"),
		).rejects.toMatchObject({
			message: expect.stringMatching(
				/neod finishes the move by itself once both boxes answer; Home says what can be done meanwhile$/,
			),
		});
	});

	test("restoring over it is refused and names the restore that works", async () => {
		m = await moveRig();
		const backupId = await backedUp();
		await finishMoveJob();
		m.rig.machines.originals.update(m.uuid, { state: "moving" });
		await expect(restoreOver(backupId)).rejects.toMatchObject({
			message:
				"The move of mv-1 to another box is not finished yet. Wait until it is, or settle it on Home, and restore after that, or restore the backup as a new machine under another name",
		});
		await lose();
		await restoreNew(backupId);
	});
});
