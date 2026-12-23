import { type BoxId, type MachineDetail, NeoError } from "@neo/shared";
import { AWAY_WAIT } from "../jobs/kinds/on-box.js";
import {
	defineOriginal,
	finishMove,
	type MoveEnv,
	type MoveSide,
	machineThere,
	volumeExists,
} from "./move-ops.js";
import type { OriginalRow } from "./originals.js";

// "Settle this move": the way out of a move that cannot finish by itself (the recovery refuses to guess, a box is gone for good). It
// deletes nothing. What is on each box is looked at first and told in plain words; the action is one rule over those facts:
//
//   the machine is defined on both boxes      → nothing is done; the owner deletes the one they do not want
//   the copy is the machine (only the target) → the move is closed; the original stays as a kept original when it is complete,
//                                               otherwise the row is forgotten (the disks stay as files)
//   the original is the machine (only the first box) → the row is forgotten: the name and the disks are free again
//   neither box defines it                    → the original is defined again from the row when its definition and every disk are
//                                               there; otherwise the row is forgotten (the name is free for a restore)
//
// A box that does not answer is never guessed about: nothing is done until it answers, unless the owner says it is gone for good (it
// has to be offline), and then the other box decides alone.

export type SettleAction = "forget" | "define-original" | "keep-copy";

export interface SettlePlan {
	name: string;
	facts: string[];
	action: SettleAction | null;
	will: string | null;
	refused: string | null;
	away: { box: BoxId; label: string; canBeLost: boolean }[];
}

interface Seen {
	known: boolean;
	machine: MachineDetail | null;
	disks: { volume: string; present: boolean }[];
}

/** A short wait for a box that is away: the owner is looking at a dialog, not a job. */
const quick = (env: MoveEnv): MoveEnv => ({
	...env,
	awayWait: {
		...(env.awayWait ?? AWAY_WAIT),
		maxMs: Math.min((env.awayWait ?? AWAY_WAIT).maxMs, 3_000),
	},
});

async function look(
	env: MoveEnv,
	side: MoveSide,
	row: OriginalRow,
	volumes: readonly { pool: string; volume: string }[],
	skip: boolean,
): Promise<Seen> {
	if (skip) return { known: false, machine: null, disks: [] };
	try {
		const machine = await machineThere(env, side, row);
		const disks = [];
		for (const v of volumes)
			disks.push({
				volume: v.volume,
				present: await volumeExists(env, side, v.pool, v.volume),
			});
		return { known: true, machine, disks };
	} catch (error) {
		if (error instanceof NeoError && error.code === "UNAVAILABLE")
			return { known: false, machine: null, disks: [] };
		throw error;
	}
}

const list = (names: string[]) => names.join(", ");

function sayBox(label: string, seen: Seen, name: string, what: string): string {
	if (!seen.known) return `${label} does not answer.`;
	const machine = seen.machine
		? `${name} is defined here (${seen.machine.state}).`
		: `${name} is not defined here.`;
	if (seen.disks.length === 0)
		return `${label}: ${machine} ${what}: none noted.`;
	const there = seen.disks.filter((d) => d.present).map((d) => d.volume);
	const missing = seen.disks.filter((d) => !d.present).map((d) => d.volume);
	const disks =
		missing.length === 0
			? `${what}: ${list(there)} (all there).`
			: there.length === 0
				? `${what}: ${list(missing)} (missing).`
				: `${what}: ${list(there)} there, ${list(missing)} missing.`;
	return `${label}: ${machine} ${disks}`;
}

/**
 * What neod sees of the move and what settling does about it. Reads only. `offline` says whether a box is offline now (only such a box
 * may be called gone for good).
 */
export async function planSettle(
	envFull: MoveEnv,
	row: OriginalRow,
	opts: { lost?: BoxId | null; offline(box: BoxId): boolean },
): Promise<SettlePlan> {
	const env = quick(envFull);
	const lost = opts.lost ?? null;
	if (lost !== null && lost !== row.fromBox && lost !== row.toBox)
		throw new NeoError("INVALID", "That box has nothing to do with this move");
	if (lost !== null && !opts.offline(lost))
		throw new NeoError(
			"CONFLICT",
			`${lost === row.fromBox ? env.from.label : env.to.label} is online, so it is not treated as gone`,
		);
	const from = await look(
		env,
		env.from,
		row,
		row.volumes,
		lost === row.fromBox,
	);
	const to = await look(
		env,
		env.to,
		row,
		row.targetCreated.length > 0 ? row.targetCreated : row.volumes,
		lost === row.toBox,
	);
	const away = (
		[
			[env.from, from],
			[env.to, to],
		] as const
	)
		.filter(([side, seen]) => !seen.known && side.box !== lost)
		.map(([side]) => ({
			box: side.box,
			label: side.label,
			canBeLost: opts.offline(side.box),
		}));
	const facts = [
		lost === row.fromBox
			? `${env.from.label} is treated as gone for good.`
			: sayBox(env.from.label, from, row.name, "Disks of the original"),
		lost === row.toBox
			? `${env.to.label} is treated as gone for good.`
			: sayBox(env.to.label, to, row.name, "Disks of the copy"),
	];
	const base = { name: row.name, facts, away };
	if (away.length > 0)
		return {
			...base,
			action: null,
			will: null,
			refused: `${away.map((a) => a.label).join(" and ")} does not answer. neod cannot tell what is there and does not guess: nothing is done until it answers${away.some((a) => a.canBeLost) ? ". If it is gone for good, say so and neod decides from the other box alone" : ""}`,
		};
	const F = from.known ? from.machine !== null : null;
	const T = to.known ? to.machine !== null : null;
	const complete =
		from.known &&
		row.volumes.length > 0 &&
		from.disks.every((d) => d.present) &&
		row.xml !== "";
	const copyDisks = to.disks.filter((d) => d.present).map((d) => d.volume);
	const originalDisks = from.disks
		.filter((d) => d.present)
		.map((d) => d.volume);
	const stay = (label: string, files: string[]) =>
		files.length > 0
			? ` Its disks on ${label} (${list(files)}) stay there as files; neod deletes nothing.`
			: "";
	const go = (action: SettleAction, will: string): SettlePlan => ({
		...base,
		action,
		will,
		refused: null,
	});
	const no = (refused: string): SettlePlan => ({
		...base,
		action: null,
		will: null,
		refused,
	});

	if (F && T)
		return no(
			`${row.name} is defined on both ${env.from.label} and ${env.to.label}. neod does not choose between them: delete the one you do not want in Machines (on its box), then settle again`,
		);
	if (T) {
		if (F === false && complete)
			return go(
				"keep-copy",
				`The copy on ${env.to.label} is the machine. Settling closes the move: the original stays on ${env.from.label} as a kept original, and you can still go back to it or delete it. Nothing is deleted.`,
			);
		return go(
			"forget",
			`The copy on ${env.to.label} is the machine. Settling forgets the move so that ${row.name} is no longer reserved on ${env.from.label}.${stay(env.from.label, originalDisks)}`,
		);
	}
	if (F)
		return go(
			"forget",
			`${row.name} is defined on ${env.from.label} and nothing else is. Settling forgets the move: the name and the disks are free again.${stay(env.to.label, copyDisks)}`,
		);
	if (F === false) {
		if (complete)
			return go(
				"define-original",
				`${row.name} is on no box, and its definition and every disk of the original are on ${env.from.label}. Settling defines it there again from the saved definition, and forgets the move. It is not started. Nothing is deleted.${stay(env.to.label, copyDisks)}${lost === row.toBox ? ` If ${env.to.label} ever comes back, it still holds a copy: delete that copy there before you start ${row.name}.` : ""}`,
			);
		return go(
			"forget",
			`${row.name} is on no box, and neod cannot put the original back from what it kept. Settling forgets the move so that the name is free again, for example for a restore from a backup. Nothing is deleted.${stay(env.from.label, originalDisks)}${stay(env.to.label, copyDisks)}`,
		);
	}
	return no(
		`${row.name} is on no box that answers: ${env.from.label} is gone, and ${env.to.label} has no machine of that name. Nothing is done`,
	);
}

/**
 * Settles the move by the plan. The caller holds the claim of the move. Everything is looked at again here, so a change since the owner
 * read the plan is seen. Returns what was done in plain words.
 */
export async function settleMove(
	env: MoveEnv,
	row: OriginalRow,
	opts: { lost?: BoxId | null; offline(box: BoxId): boolean },
): Promise<{ message: string }> {
	const plan = await planSettle(env, row, opts);
	if (!plan.action || !plan.will)
		throw new NeoError(
			"CONFLICT",
			plan.refused ?? "Nothing can be settled now",
		);
	// A box that is gone for good no longer holds the name of the machine in the panel's last list of it (that list would refuse the name
	// on box 1); nothing is asked of it and nothing is deleted there.
	if (opts.lost && opts.lost === row.toBox)
		env.forgetKnown?.(opts.lost, row.name);
	if (plan.action === "define-original") {
		await defineOriginal(env, row);
		env.originals.remove(row.uuid);
	} else if (plan.action === "keep-copy") {
		try {
			await finishMove(env, row);
		} catch (error) {
			// the copy is the machine whatever its firmware says; the row is closed
			env.log(
				`the state of ${row.name} on ${env.to.label} could not be completed: ${error instanceof Error ? error.message : "?"}`,
			);
			env.originals.update(row.uuid, { state: "kept" });
		}
	} else env.originals.remove(row.uuid);
	env.originals.dropNote(row.uuid);
	return { message: plan.will };
}
