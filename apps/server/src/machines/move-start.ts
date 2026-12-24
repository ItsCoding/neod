import {
	type HelperClient,
	helperOn,
	isCompositeVm,
	type VmDriver,
	vmOn,
} from "@neo/host";
import {
	type BoxId,
	type MoveSettlePlan,
	NeoError,
	type SettleChoiceId,
} from "@neo/shared";
import { AWAY_WAIT, type AwayWait } from "../jobs/kinds/on-box.js";
import type { JobService } from "../jobs/service.js";
import { holdUntilEnded } from "./create-claims.js";
import { boxNeed } from "./guard.js";
import { type MoveDeps, moveChecks } from "./move.js";
import {
	copyLook,
	deleteOriginal,
	type MoveEnv,
	type MoveSide,
	machineThere,
	onlyOnTarget,
	whyNotBack,
} from "./move-ops.js";
import { planSettle, type SettleSubject, settleMove } from "./move-settle.js";
import type { FirmwareKind, OriginalRow } from "./originals.js";
import { type MachineService, OnBackupLayer } from "./service.js";

// Starting a move, going back and deleting an original: what is refused before anything is touched, and the hold that keeps every other
// action off the machine until the job is over.

export interface MoveStartDeps extends MoveDeps {
	machines: MoveDeps["machines"] & Pick<MachineService, "hold" | "guard">;
	jobs: Pick<JobService, "start" | "watch" | "ended">;
	/** The VM driver of the host (the composite) and box 1's helper. */
	vm: VmDriver;
	helper: HelperClient;
	boxLabel(box: BoxId): string;
	awayWait?: AwayWait;
	log(line: string): void;
	/** Whether the recovery lists the move as stuck (it cannot finish it by itself); only such a move is settled, or a machine on two boxes. */
	stuck?(uuid: string): boolean;
	/** Whether a restore of this machine has left its UEFI and TPM state unsettled (its Home item still waits): such a machine is not moved. */
	restoreOpen?(uuid: string): boolean;
	/** A going back or a deletion of the original ended: the recovery looks at once, so that Home says what is open without a wait. */
	lookAgain?(): void;
	/** See `MoveEnv.endsSuchAMove` (tests). */
	endsSuchAMove?: boolean;
}

/** The two sides of a move for the facts: the driver and the helper of each box. */
export function sidesFor(
	deps: Pick<MoveStartDeps, "vm" | "helper" | "boxLabel">,
	row: Pick<OriginalRow, "fromBox" | "toBox">,
): { from: MoveSide; to: MoveSide } {
	const side = (box: BoxId): MoveSide => ({
		box,
		vm: vmOn(deps.vm, box),
		helper: helperOn(deps.vm, deps.helper, box),
		label: deps.boxLabel(box),
	});
	return { from: side(row.fromBox), to: side(row.toBox) };
}

export function envFor(
	deps: MoveStartDeps,
	row: Pick<OriginalRow, "fromBox" | "toBox">,
): MoveEnv {
	const vm = deps.vm;
	return {
		originals: deps.machines.originals,
		...sidesFor(deps, row),
		awayWait: deps.awayWait,
		log: deps.log,
		...(deps.endsSuchAMove === undefined
			? {}
			: { endsSuchAMove: deps.endsSuchAMove }),
		...(isCompositeVm(vm)
			? {
					forgetKnown: (box: BoxId, machine: { name: string; uuid: string }) =>
						vm.forgetKnown(box, machine),
				}
			: {}),
	};
}

/** Starts the move job. The first refused check ends it with what was found and what to change. */
export async function startMove(
	deps: MoveStartDeps,
	input: { name: string; to: BoxId; backup: boolean },
): Promise<{ jobId: string }> {
	const result = await moveChecks(deps, input);
	const refused = result.checks.find((c) => !c.ok);
	if (refused)
		throw new NeoError(
			"CONFLICT",
			`${refused.text}. ${refused.fix ?? ""}`.trim().slice(0, 500),
		);
	const machine = deps.machines.list().find((m) => m.name === input.name);
	if (!machine)
		throw new NeoError("NOT_FOUND", `The machine ${input.name} does not exist`);
	const from: BoxId = machine.box ?? "local";
	// Held until the job is over: nothing else starts, changes or deletes the machine meanwhile (a start from outside the panel is
	// closed by the retire itself, see `real/libvirt.ts`).
	const release = await deps.machines.hold(input.name, "move", from);
	let unspace: () => void = () => {};
	try {
		// A restore that has not finished with the machine's UEFI and TPM state owns the files it kept: the move waits until it is settled
		// or put back (the restore's own hold is gone by now, its note is what is left).
		if (deps.restoreOpen?.(machine.id))
			throw new NeoError(
				"CONFLICT",
				`An earlier restore of ${input.name} has not finished with its UEFI and TPM state yet. Home says what it waits for; finish that first, and then move the machine`,
			);
		unspace = await deps.machines.guard.check({
			bytes: result.copyBytes,
			purpose: "create",
			...boxNeed(input.to),
		});
		const job = await deps.jobs.start("machine.move", {
			name: input.name,
			uuid: machine.id,
			from,
			to: input.to,
			backup: input.backup,
		});
		holdUntilEnded(deps.jobs as JobService, job.id, () => {
			unspace();
			release();
		});
		return { jobId: job.id };
	} catch (error) {
		unspace();
		release();
		throw error;
	}
}

/** The original of a machine by the name of the machine that lives on the other box now. */
export function originalOf(
	deps: Pick<MoveStartDeps, "machines">,
	name: string,
): OriginalRow {
	const row = deps.machines.originals.byName(name);
	if (!row)
		throw new NeoError("NOT_FOUND", `${name} has no original to go back to`);
	return row;
}

/** Both boxes of a kept original must be online (going back and deleting look at both). */
function bothOnline(deps: MoveStartDeps, row: OriginalRow): void {
	for (const box of [row.fromBox, row.toBox]) {
		const info = deps.box(box);
		if (!info?.online)
			throw new NeoError(
				"UNAVAILABLE",
				`${info?.name ?? deps.boxLabel(box)} is offline`,
			);
	}
}

export async function startMoveBack(
	deps: MoveStartDeps,
	input: { name: string },
): Promise<{ jobId: string }> {
	const row = originalOf(deps, input.name);
	if (row.state !== "kept")
		throw new NeoError(
			"CONFLICT",
			`The move of ${input.name} is not finished, so it cannot go back yet`,
		);
	bothOnline(deps, row);
	const job = deps.jobs;
	const release = await deps.machines.hold(input.name, "move");
	try {
		const started = await job.start("machine.moveback", {
			name: input.name,
			uuid: row.uuid,
		});
		holdUntilEnded(deps.jobs as JobService, started.id, () => {
			release();
			deps.lookAgain?.();
		});
		return { jobId: started.id };
	} catch (error) {
		release();
		throw error;
	}
}

/** Deletes the original of a moved machine: its disks, once nothing holds them. */
export async function startOriginalDelete(
	deps: MoveStartDeps,
	input: { uuid: string },
): Promise<void> {
	const row = deps.machines.originals.get(input.uuid);
	if (!row) throw new NeoError("NOT_FOUND", "That original is not there");
	if (row.state !== "kept")
		throw new NeoError(
			"CONFLICT",
			`The move of ${row.name} is not finished, so its original cannot be deleted yet`,
		);
	const info = deps.box(row.fromBox);
	if (!info?.online)
		throw new NeoError(
			"UNAVAILABLE",
			`${info?.name ?? deps.boxLabel(row.fromBox)} is offline`,
		);
	// the box the copy is on must answer too: the original is deleted only when the copy is seen to be there
	const to = deps.box(row.toBox);
	if (!to?.online)
		throw new NeoError(
			"UNAVAILABLE",
			`${to?.name ?? deps.boxLabel(row.toBox)} is offline, so it cannot be checked that the copy is there. The original is kept`,
		);
	// Nobody else acts on this move meanwhile (going back, the recovery); the machine is held against the other actions of the panel.
	const release = deps.machines.originals.claim(row.uuid);
	if (!release)
		throw new NeoError(
			"CONFLICT",
			`Something else is working on the move of ${row.name} right now`,
		);
	try {
		const held = await deps.machines.hold(row.name, "move");
		try {
			// read again under the claim: the move may have gone back since the check above
			const fresh = deps.machines.originals.get(row.uuid);
			if (fresh?.state !== "kept")
				throw new NeoError(
					"CONFLICT",
					`The move of ${row.name} changed, so its original is not deleted`,
				);
			await deleteOriginal(envFor(deps, fresh), fresh);
		} finally {
			held();
		}
	} finally {
		release();
		deps.lookAgain?.();
	}
}

// ---- settling a move that cannot finish by itself ----

const offlineOf =
	(deps: MoveStartDeps) =>
	(box: BoxId): boolean =>
		box !== "local" && !deps.box(box)?.online;

/**
 * What is settled for a uuid: the move of the row, or else a machine that two boxes list with this UUID (box 1 first). NOT_FOUND when
 * neither is there.
 */
export async function settleSubject(
	deps: MoveStartDeps,
	uuid: string,
): Promise<SettleSubject> {
	const row = deps.machines.originals.get(uuid);
	if (row)
		return {
			uuid,
			name: row.name,
			fromBox: row.fromBox,
			toBox: row.toBox,
			row,
		};
	const listed = (await deps.vm.list()).filter((m) => m.id === uuid);
	const boxes = [...new Set(listed.map((m) => m.box ?? "local"))].sort(
		(a, b) => (a === "local" ? -1 : b === "local" ? 1 : a.localeCompare(b)),
	);
	const [fromBox, toBox] = boxes;
	if (!fromBox || !toBox)
		throw new NeoError(
			"NOT_FOUND",
			"That move is not there any more, and no two boxes define this machine",
		);
	const name =
		listed.find((m) => (m.box ?? "local") === fromBox)?.name ??
		listed[0]?.name ??
		uuid;
	return { uuid, name, fromBox, toBox, row: null };
}

/**
 * What only the copy of a moved machine holds, because the first box no longer has what was moved from it: said in the dialog that
 * deletes the copy (the owner may) and in the one that goes back. Nothing for a machine without a kept original. A box that does not
 * answer is an error, not "nothing". Reads only.
 */
export async function onlyOnCopy(
	deps: MoveStartDeps,
	input: { uuid: string; back?: boolean },
): Promise<OnlyOnCopy> {
	const row = deps.machines.originals.get(input.uuid);
	if (row?.state !== "kept")
		return {
			kinds: [],
			unsure: [],
			noWayBack: null,
			disks: [],
			written: false,
		};
	const full = envFor(deps, row);
	const awayWait = { ...(full.awayWait ?? AWAY_WAIT), maxMs: 3_000 };
	const env = { ...full, awayWait };
	const only = await onlyOnTarget(env, row, { note: false });
	const look = input.back
		? await copyLook(env, row, await machineThere(env, env.to, row))
		: null;
	return {
		kinds: only?.kinds ?? [],
		unsure: only?.unsure ?? [],
		noWayBack: input.back ? await whyNotBack(env, row) : null,
		disks: look?.disks ?? [],
		written: look?.age === "newer",
	};
}

export interface OnlyOnCopy {
	kinds: FirmwareKind[];
	/** The ones of `kinds` of which neod cannot tell whether the first box has them; it was seen to lack the others. */
	unsure: FirmwareKind[];
	/** With `back`: why going back would be refused now. */
	noWayBack: string | null;
	/** With `back`: the disks on the box of the copy, which going back deletes, and whether one was written since the move. */
	disks: string[];
	written: boolean;
}

/** What neod sees of a stuck move (or a machine on two boxes) and what settling it would do (reads only). */
export async function planStuckMove(
	deps: MoveStartDeps,
	input: { uuid: string; lost?: BoxId },
): Promise<MoveSettlePlan> {
	const subject = await settleSubject(deps, input.uuid);
	const plan = await planSettle(envFor(deps, subject), subject, {
		lost: input.lost,
		offline: offlineOf(deps),
		stuck: deps.stuck?.(input.uuid) ?? false,
	});
	return {
		name: plan.name,
		facts: plan.facts,
		choices: plan.choices,
		warning: plan.warning,
		refused: plan.refused,
		away: plan.away,
		seen: plan.seen,
	};
}

/**
 * Settles by the plan the owner read (see `move-settle.ts`): deletes nothing, acts only when no other party of this process acts on the
 * move or the machine (the claim of the move, the hold of the machine, no job on it), and decides by what the boxes say now.
 */
export async function settleStuckMove(
	deps: MoveStartDeps,
	input: { uuid: string; lost?: BoxId; choice: SettleChoiceId; seen: string },
): Promise<{ message: string; name: string }> {
	const first = await settleSubject(deps, input.uuid);
	const busy = () =>
		new NeoError(
			"CONFLICT",
			`Something else is working on ${first.row ? "the move of " : ""}${first.name} right now`,
		);
	if (deps.jobOn(first.name)) throw busy();
	const release = deps.machines.originals.claim(first.uuid);
	if (!release) throw busy();
	try {
		// a backup's layer is said as it is: nothing is working on the machine then, and it stays so while the merge fails
		const held = await deps.machines
			.hold(first.name, "move")
			.catch((error: unknown) => {
				throw error instanceof OnBackupLayer ? error : busy();
			});
		try {
			// read again under the claim: a job or the recovery may have changed it since
			const subject = await settleSubject(deps, input.uuid);
			const done = await settleMove(envFor(deps, subject), subject, {
				lost: input.lost,
				offline: offlineOf(deps),
				stuck: deps.stuck?.(input.uuid) ?? false,
				choice: input.choice,
				seen: input.seen,
			});
			return { ...done, name: subject.name };
		} finally {
			held();
		}
	} finally {
		release();
	}
}
