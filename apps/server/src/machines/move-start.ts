import {
	type HelperClient,
	helperOn,
	isCompositeVm,
	type VmDriver,
	vmOn,
} from "@neo/host";
import { type BoxId, type MoveSettlePlan, NeoError } from "@neo/shared";
import type { AwayWait } from "../jobs/kinds/on-box.js";
import type { JobService } from "../jobs/service.js";
import { holdUntilEnded } from "./create-claims.js";
import { boxNeed } from "./guard.js";
import { type MoveDeps, moveChecks } from "./move.js";
import { deleteOriginal, type MoveEnv, type MoveSide } from "./move-ops.js";
import { planSettle, settleMove } from "./move-settle.js";
import type { OriginalRow } from "./originals.js";
import type { MachineService } from "./service.js";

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
		...(isCompositeVm(vm)
			? { forgetKnown: (box: BoxId, name: string) => vm.forgetKnown(box, name) }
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
	const release = await deps.machines.hold(input.name, "move");
	let unspace: () => void = () => {};
	try {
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
		holdUntilEnded(deps.jobs as JobService, started.id, release);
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
	}
}

// ---- settling a move that cannot finish by itself ----

const offlineOf =
	(deps: MoveStartDeps) =>
	(box: BoxId): boolean =>
		box !== "local" && !deps.box(box)?.online;

function stuckRow(deps: MoveStartDeps, uuid: string): OriginalRow {
	const row = deps.machines.originals.get(uuid);
	if (!row) throw new NeoError("NOT_FOUND", "That move is not there any more");
	return row;
}

/** What neod sees of a move that is stuck and what settling it would do (reads only). */
export async function planStuckMove(
	deps: MoveStartDeps,
	input: { uuid: string; lost?: BoxId },
): Promise<MoveSettlePlan> {
	const row = stuckRow(deps, input.uuid);
	const plan = await planSettle(envFor(deps, row), row, {
		lost: input.lost,
		offline: offlineOf(deps),
	});
	return {
		name: plan.name,
		facts: plan.facts,
		will: plan.will,
		refused: plan.refused,
		away: plan.away,
	};
}

/**
 * Settles a stuck move (see `move-settle.ts`): deletes nothing, acts only when no other party of this process acts on the move, and
 * decides by what the boxes say now.
 */
export async function settleStuckMove(
	deps: MoveStartDeps,
	input: { uuid: string; lost?: BoxId },
): Promise<{ message: string }> {
	const first = stuckRow(deps, input.uuid);
	const release = deps.machines.originals.claim(first.uuid);
	if (!release)
		throw new NeoError(
			"CONFLICT",
			`Something else is working on the move of ${first.name} right now`,
		);
	try {
		const row = stuckRow(deps, input.uuid);
		return await settleMove(envFor(deps, row), row, {
			lost: input.lost,
			offline: offlineOf(deps),
		});
	} finally {
		release();
	}
}
