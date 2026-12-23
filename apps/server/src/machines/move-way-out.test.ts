import type { RestoreInput } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { startRestore } from "../backups/restore.js";
import { finished } from "../backups/test-rig.js";
import { type MoveRig, MV, moveRig, restartedRecovery } from "./move-rig.js";
import { startOriginalDelete } from "./move-start.js";

// Review of fix round 1, I-2: a box that is gone for good. The button that settles a move is off until its dialog is approved, so every
// sentence names only what can be done in the state it is said in. Both values of the switch are looked at.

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
	// no box is named: the dialog of the panel sends none while it shows "this server"
	const started = await startRestore(m.rig.backups, {
		backupId,
		mode: "new",
		name: "mv-1-again",
		startAfter: false,
		opId: op(),
	} as RestoreInput);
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

const KEPT_GONE =
	"box 2 does not answer. Going back and deleting the original of mv-1 need both boxes. Nothing is deleted meanwhile. If box 2 is gone for good: restore the last backup of mv-1, if there is one, as a new machine on box 1 under another name. The original's disks stay on box 1, and the panel cannot bring the original back yet";

describe("a finished move whose box has been away for a day", () => {
	test("Home names the way that works: the last backup under another name", async () => {
		await moved();
		await lose();
		expect(await home(25 * 3_600_000)).toBe(KEPT_GONE);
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

	test("the machine came from box 2: what runs on box 1 is not affected, and no backup is to be restored", async () => {
		await moved({ onBox2: true });
		await lose();
		expect(await home(DAY)).toBe(
			"box 2 does not answer. Going back and deleting the original of mv-1 need both boxes. Nothing is deleted meanwhile. If box 2 is gone for good: mv-1 on box 1 is not affected, and the step that clears its kept original is not in the panel yet",
		);
	});

	test("with the settle button approved it is named instead", async () => {
		approved.value = true;
		await moved();
		await lose();
		const detail = await home(DAY);
		expect(detail).toMatch(/If a box is gone for good, settle the move$/);
		expect(detail).not.toMatch(/backup|not in the panel/);
	});

	test.each([false, true])(
		"starting it, going back and deleting the original name no way that does not work (approved: %s)",
		async (value) => {
			approved.value = value;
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
		},
	);
});

describe("a move that is cut when box 2 goes for good", () => {
	const lead =
		"box 2 has not answered for a day, so the move of mv-1 is not finished and nothing is deleted. If box 2 is gone for good: ";

	test("the original is off its box: the last backup under another name", async () => {
		await cutAt("commit");
		await lose();
		expect(await home(DAY)).toBe(
			`${lead}restore the last backup of mv-1, if there is one, as a new machine on box 1 under another name. The original's disks stay on box 1, and the panel cannot bring the original back yet`,
		);
	});

	test("the original is still defined on its box: nothing to restore is said", async () => {
		await cutAt("stage");
		await lose();
		expect(await home(DAY)).toBe(
			`${lead}mv-1 is still defined on box 1, and the step that ends this move is not in the panel yet`,
		);
	});

	test("the machine came from box 2: the last backup under another name on box 1", async () => {
		await cutAt("commit", { onBox2: true });
		await lose();
		expect(await home(DAY)).toBe(
			`${lead}restore the last backup of mv-1, if there is one, as a new machine on box 1 under another name. The step that ends this move is not in the panel yet`,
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

	test("a box that is off for the night is only waited for", async () => {
		await cutAt("commit");
		await lose();
		const detail = await home(8 * 3_600_000);
		expect(detail).toMatch(/neod tries again every 5 minutes/);
		expect(detail).not.toMatch(/gone for good|backup/);
	});

	test("with the settle button approved it is named instead", async () => {
		approved.value = true;
		await cutAt("commit");
		await lose();
		const detail = await home(DAY);
		expect(detail).toMatch(/If the box is gone for good, settle the move$/);
		expect(detail).not.toMatch(/backup/);
	});

	test.each([
		[false, "Wait until it is, and restore after that"],
		[true, "Wait until it is, or settle it on Home, and restore after that"],
	])(
		"restoring over it is refused and names the restore that works (approved: %s)",
		async (value, wait) => {
			approved.value = value;
			m = await moveRig();
			const backupId = await backedUp();
			await finishMoveJob();
			m.rig.machines.originals.update(m.uuid, { state: "moving" });
			await expect(restoreOver(backupId)).rejects.toMatchObject({
				message: `The move of mv-1 to another box is not finished yet. ${wait}, or restore the backup as a new machine under another name`,
			});
			await lose();
			await restoreNew(backupId);
		},
	);
});
