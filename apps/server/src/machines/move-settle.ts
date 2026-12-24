import { createHash } from "node:crypto";
import {
	type BoxId,
	type MachineDetail,
	NeoError,
	type SettleChoiceId,
} from "@neo/shared";
import { AWAY_WAIT } from "../jobs/kinds/on-box.js";
import {
	commitFirmware,
	defineOriginal,
	finishMove,
	firmwareChanged,
	goBackRefused,
	keepStaged,
	type MoveEnv,
	type MoveSide,
	machineThere,
	noteBeforeDefine,
	noteKeptOriginal,
	onlyOnTarget,
	onSide,
	shutDownClean,
	stagedFilesStay,
	tidyFirmware,
	volumeExists,
} from "./move-ops.js";
import { whatOf } from "./move-says.js";
import type { FirmwareKind, OriginalRow } from "./originals.js";

// "Settle": the way out of a move that cannot finish by itself (the recovery refuses to guess, a box is gone for good), and of a machine
// that is defined on two boxes at once. It deletes nothing. What is on each box is looked at first and told in plain words; what it may
// do is one rule over those facts:
//
//   the machine is defined on both boxes      → the owner chooses the one to keep; the other's definition is removed (it is shut down
//                                               first, the normal way, if it runs); its disks, UEFI and TPM files stay as files
//   the copy is the machine (only the target) → the move is closed; the original stays as a kept original when it is complete,
//                                               otherwise the row is forgotten (the disks stay as files)
//   the original is the machine (only the first box) → the row is forgotten: the name and the disks are free again
//   the owner asked to go back (or to delete the original) and it was not done → that is called off; nothing else changes, and no box has
//                                               to answer for it
//   neither box defines it                    → the original is defined again from the row when its definition and every disk are
//                                               there; otherwise the row is forgotten (the name is free for a restore)
//
// A box that does not answer is never guessed about: nothing is done until it answers, unless the owner says it is gone for good (it
// has to be offline), and then the other box decides alone. What that box last listed of the machine is forgotten (and put back when the
// settle fails). If the box comes back with the machine, the machine is defined on two boxes: neither is started (the composite driver
// refuses) and Home asks which one to keep, which is the first rule again. So "gone for good" needs no record of its own.
//
// The owner settles by the plan they read: the choice must be one of the plan's and the plan's digest (`seen`) must be the same when it
// is looked at again under the claim; otherwise nothing is done and the new plan is shown.

export interface SettleChoice {
	id: SettleChoiceId;
	label: string;
	will: string;
	/** The box the machine is on once this is done (not said to the owner; none for a machine that is on neither box). */
	keeps?: BoxId;
}

export interface SettlePlan {
	name: string;
	facts: string[];
	choices: SettleChoice[];
	warning: string | null;
	refused: string | null;
	away: { box: BoxId; label: string; canBeLost: boolean }[];
	seen: string;
}

/** What is settled: a move (its row) or a machine that two boxes define and no move names (`row` null). */
export interface SettleSubject {
	uuid: string;
	name: string;
	fromBox: BoxId;
	toBox: BoxId;
	row: OriginalRow | null;
}

export interface SettleOptions {
	lost?: BoxId | null;
	offline(box: BoxId): boolean;
	/** The recovery lists the move as stuck (it cannot finish it by itself). A move that is not stuck is only settled when two boxes define it. */
	stuck: boolean;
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
	who: { name: string; uuid: string },
	volumes: readonly { pool: string; volume: string }[],
	skip: boolean,
): Promise<Seen> {
	if (skip) return { known: false, machine: null, disks: [] };
	try {
		const machine = await machineThere(env, side, who);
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

/** Why "Go back" is not offered later for a kept original that lacks what was moved (said where going back would be promised). */
const noWayBack = (label: string, kinds: readonly FirmwareKind[]) =>
	`you can delete it later, but not go back to it: ${label} no longer has the ${whatOf(kinds)} that ${kinds.includes("nvram") ? "were" : "was"} moved`;

function sayBox(
	label: string,
	seen: Seen,
	name: string,
	what: string | null,
): string {
	if (!seen.known) return `${label} does not answer.`;
	const machine = seen.machine
		? `${name} is defined here (${seen.machine.state === "stopped" ? "stopped" : `${seen.machine.state}: it runs here`}).`
		: `${name} is not defined here.`;
	if (what === null) return `${label}: ${machine}`;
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

const digest = (parts: unknown): string =>
	createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);

/** What the owner risks when a box is called gone for good: shown before the choice, whatever the plan is. */
export function lostWarning(name: string, lost: string, other: string): string {
	return `neod cannot look at ${lost}. If ${lost} is only unreachable, ${name} may still be running there, and it may start there by itself when ${lost} starts. If ${lost} comes back, ${name} is defined on both boxes: neod then starts neither and asks you on Home which one to keep. Anything that is only on ${lost} is not on ${other}.`;
}

/**
 * What neod sees and what settling may do about it. Reads only. `offline` says whether a box is offline now (only such a box may be
 * called gone for good).
 */
export async function planSettle(
	envFull: MoveEnv,
	subject: SettleSubject,
	opts: SettleOptions,
): Promise<SettlePlan> {
	const env = quick(envFull);
	const { row, name } = subject;
	const lost = opts.lost ?? null;
	if (lost !== null && lost !== subject.fromBox && lost !== subject.toBox)
		throw new NeoError("INVALID", "That box has nothing to do with this move");
	if (lost !== null && !opts.offline(lost))
		throw new NeoError(
			"CONFLICT",
			`${lost === subject.fromBox ? env.from.label : env.to.label} is online, so it is not treated as gone`,
		);
	const lostLabel =
		lost === null
			? null
			: lost === subject.fromBox
				? env.from.label
				: env.to.label;
	const otherLabel = lost === subject.fromBox ? env.to.label : env.from.label;
	const from = await look(
		env,
		env.from,
		subject,
		row?.volumes ?? [],
		lost === subject.fromBox,
	);
	const to = await look(
		env,
		env.to,
		subject,
		row ? (row.targetCreated.length > 0 ? row.targetCreated : row.volumes) : [],
		lost === subject.toBox,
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
		lost === subject.fromBox
			? `${env.from.label} is treated as gone for good.`
			: sayBox(
					env.from.label,
					from,
					name,
					row ? "Disks of the original" : null,
				),
		lost === subject.toBox
			? `${env.to.label} is treated as gone for good.`
			: sayBox(env.to.label, to, name, row ? "Disks of the copy" : null),
	];
	const warning =
		lostLabel !== null ? lostWarning(name, lostLabel, otherLabel) : null;
	const make = (
		choices: SettleChoice[],
		refused: string | null,
	): SettlePlan => ({
		name,
		facts,
		choices,
		warning: choices.length > 0 ? warning : null,
		refused,
		away,
		seen: digest([facts, choices.map((c) => [c.id, c.will]), warning, refused]),
	});
	const one = (id: SettleChoiceId, will: string, keeps?: BoxId) =>
		make([{ id, label: "Settle this move", will, keeps }], null);
	const no = (refused: string) => make([], refused);

	// Nothing is under way for such a request, so calling it off asks nothing of a box.
	const facts0 = row?.state === "kept" ? env.originals.facts(row.uuid) : null;
	const refusedBack =
		row?.state === "kept" &&
		env.originals.notes().some((n) => n.kind === "back" && n.uuid === row.uuid);
	const request = refusedBack ? "back" : facts0?.asked?.what;
	const callOff = (more: string, seen: boolean): SettlePlan =>
		make(
			[
				{
					id: "call-off",
					label:
						request === "delete"
							? "Keep the original"
							: `Keep it on ${env.to.label}`,
					will: `${request === "delete" ? `The original on ${env.from.label} is not deleted: what is there of it stays` : `${name} does not go back: ${seen ? `the one on ${env.to.label} stays as it is` : `${env.to.label} does not answer, and the copy was there when neod last looked`}. Its original stays on ${env.from.label}`}. Nothing is started, stopped or deleted, now or later. ${more}`,
				},
			],
			null,
		);
	// (only while the copy can be counted on: with no copy the machine would be on neither box, and nobody would say so)
	const hasCopy = to.known ? to.machine !== null : facts0?.copyGone !== true;
	if (request && lost === null && away.length > 0 && hasCopy)
		return callOff(
			`Nothing is asked of ${away.map((a) => a.label).join(" and ")} for that. You can ask again when both boxes answer.`,
			to.known,
		);
	if (request && lost === null && away.length > 0)
		return no(
			`${away.map((a) => a.label).join(" and ")} does not answer. The copy of ${name} on ${env.to.label} ${to.known ? "is gone" : "was being deleted or is gone"}, so ${name} ${to.known && from.known && !from.machine ? "is" : "may be"} on neither box, and there is no copy to keep. Its original is kept on ${env.from.label}: when both boxes answer, "Go back" in Machines brings it back if all its disks are still there${away.some((a) => a.canBeLost) ? ". If the box is gone for good, say so and neod decides from the other box alone" : ""}`,
		);

	if (away.length > 0) {
		const silent = away.filter((a) => !a.canBeLost).map((a) => a.label);
		return no(
			`${away.map((a) => a.label).join(" and ")} does not answer. neod cannot tell what is there and does not guess: nothing is done until it answers${away.some((a) => a.canBeLost) ? ". If it is gone for good, say so and neod decides from the other box alone" : ""}${silent.length > 0 ? `. ${list(silent)} is online but does not answer about its machines; a box that is offline can be called gone for good` : ""}`,
		);
	}
	const F = from.known ? from.machine !== null : null;
	const T = to.known ? to.machine !== null : null;

	// ---- defined on both boxes: the owner chooses ----
	if (F && T && from.machine && to.machine) {
		// dropping the first box's takes what it has for the original's: whether going back to it works is looked at, not promised
		const refused =
			row && complete(row, from) ? await goBackRefused(env, row, true) : [];
		const keep = (
			k: MoveSide,
			d: MoveSide,
			dropped: MachineDetail,
			kept: MachineDetail,
		): SettleChoice => {
			const runs = dropped.state !== "stopped";
			const files = d === env.from ? from.disks : to.disks;
			const disks = files.filter((f) => f.present).map((f) => f.volume);
			const rowText = !row
				? ""
				: d.box === row.fromBox
					? complete(row, from)
						? ` The one on ${d.label} becomes the kept original of the move: ${refused.length > 0 ? noWayBack(d.label, refused) : "you can go back to it or delete it later"}.`
						: " The move is forgotten."
					: " The move is forgotten.";
			return {
				id: `keep:${k.box}` as SettleChoiceId,
				keeps: k.box,
				label: `Keep the one on ${k.label}`,
				will: `${name} stays on ${k.label}${kept.state !== "stopped" ? " and goes on running there" : ""}. On ${d.label}, neod ${runs ? `shuts ${name} down the normal way first (it waits up to 3 minutes and never forces it off; if it does not stop, nothing changes) and then ` : ""}removes its definition. Its disks${disks.length > 0 ? ` (${list(disks)})` : ""}, UEFI and TPM files stay on ${d.label} as files; neod deletes nothing. Anything written only on ${d.label} is not in the one on ${k.label}.${rowText}`,
			};
		};
		return make(
			[
				keep(env.from, env.to, to.machine, from.machine),
				keep(env.to, env.from, from.machine, to.machine),
			],
			null,
		);
	}

	// ---- no move names it: only "defined on two boxes", or a box gone for good whose last list still holds it ----
	if (!row) {
		if (lost !== null && (F || T))
			return one(
				"forget-known",
				`neod forgets what ${lostLabel} last listed of ${name}, so the one on ${otherLabel} can be started again. Nothing is asked of ${lostLabel}, and nothing is deleted.`,
			);
		return no(
			`${name} is not defined on two boxes any more; there is nothing to settle`,
		);
	}

	if (!opts.stuck)
		return no(
			`neod is still taking the move of ${name} further by itself, so there is nothing to settle now. Home says so when it cannot`,
		);

	const whole = complete(row, from);
	const copyDisks = to.disks.filter((d) => d.present).map((d) => d.volume);
	const originalDisks = from.disks
		.filter((d) => d.present)
		.map((d) => d.volume);
	const stay = (label: string, files: string[]) =>
		files.length > 0
			? ` Its disks on ${label} (${list(files)}) stay there as files; neod deletes nothing.`
			: "";

	if (T) {
		if (request && lost === null && F === false) {
			const refused = whole ? await goBackRefused(env, row, false) : [];
			return callOff(
				!whole
					? `The original on ${env.from.label} is not complete, so neod cannot go back to it.`
					: refused.length > 0
						? `The original stays kept: ${noWayBack(env.from.label, refused)}.`
						: "You can still go back to the original or delete it.",
				true,
			);
		}
		if (F === false && whole) {
			const refused = await goBackRefused(env, row, false);
			return one(
				"keep-copy",
				`The copy on ${env.to.label} is the machine. Settling closes the move: the original stays on ${env.from.label} as a kept original${refused.length > 0 ? `: ${noWayBack(env.from.label, refused)}` : ", and you can still go back to it or delete it"}. Nothing is deleted.`,
				row.toBox,
			);
		}
		return one(
			"forget",
			`The copy on ${env.to.label} is the machine. Settling forgets the move so that ${name} is no longer reserved on ${env.from.label}.${stay(env.from.label, originalDisks)}`,
			row.toBox,
		);
	}
	if (F)
		return one(
			"forget",
			`${name} is defined on ${env.from.label}${lostLabel ? `, and neod cannot look at ${lostLabel}` : " and nothing else is"}. Settling forgets the move: the name and the disks are free again.${stay(env.to.label, copyDisks)}`,
			row.fromBox,
		);
	if (F === false) {
		if (whole) {
			const will = `${name} is on no box that neod can look at, and its definition and every disk of the original are on ${env.from.label}. Settling defines it there again from the saved definition, and forgets the move. It is not started${lostLabel === null ? "" : ` and does not start by itself, because it may still run on ${lostLabel}${row.autostart ? `; switch autostart on again once you know that ${lostLabel} is gone` : ""}`}. Nothing is deleted.${stay(env.to.label, copyDisks)}`;
			if (lost !== null || row.state !== "kept")
				return one("define-original", will, row.fromBox);
			// a finished move whose machine may have been deleted on purpose: the owner can also just be done with it. The row is
			// the only place that keeps the definition, so the text says that it goes.
			const files = [
				[env.from.label, originalDisks] as const,
				[env.to.label, copyDisks] as const,
			]
				.filter(([, disks]) => disks.length > 0)
				.map(([label, disks]) => `on ${label} (${list(disks)})`)
				.join(" and ");
			const defineLabel = `Define it on ${env.from.label}`;
			return make(
				[
					{
						id: "define-original",
						label: defineLabel,
						will,
						keeps: row.fromBox,
					},
					{
						id: "forget",
						label: "Forget the move",
						will: `For a machine you deleted on purpose. Settling forgets the move, so that Home stops asking and the name is free again. neod also drops the saved definition of the original: "Go back" is over, and neod cannot bring the machine back. Only its files stay${files ? `, ${files}` : ""}. If you may want the machine, choose "${defineLabel}".`,
					},
				],
				null,
			);
		}
		return one(
			"forget",
			`${name} is on no box that neod can look at, and neod cannot put the original back from what it kept. Settling forgets the move so that the name is free again, for example for a restore from a backup. Nothing is deleted.${stay(env.from.label, originalDisks)}${stay(env.to.label, copyDisks)}`,
		);
	}
	// the first box is gone for good and the copy with it: nothing is left to decide, but the name would stay reserved for ever
	return one(
		"forget",
		`${name} is on no box that answers: ${env.from.label} is gone, and ${env.to.label} has no machine of that name. Settling forgets the move, so that Home stops asking and the name is free again. neod also drops the saved definition of the original: "Go back" is over, and neod cannot define the machine again, also if ${env.from.label} comes back. Only its files stay: what is there of the original on ${env.from.label} is not touched.${stay(env.to.label, copyDisks)}`,
	);
}

/** The original can be put back from the row: its definition is kept and every disk is on its box. */
function complete(row: OriginalRow, from: Seen): boolean {
	return (
		from.known &&
		row.volumes.length > 0 &&
		from.disks.every((d) => d.present) &&
		row.xml !== ""
	);
}

/**
 * Settles by the plan the owner read. The caller holds the claim of the move (when there is one) and the machine. Everything is looked at
 * again here; a plan that is not the one read (`seen`), or a choice it does not offer, is refused and nothing is done. Returns what was done.
 */
export async function settleMove(
	env: MoveEnv,
	subject: SettleSubject,
	opts: SettleOptions & { choice: SettleChoiceId; seen: string },
): Promise<{ message: string }> {
	const plan = await planSettle(env, subject, opts);
	const choice = plan.choices.find((c) => c.id === opts.choice);
	if (plan.seen !== opts.seen || !choice)
		throw new NeoError(
			"CONFLICT",
			plan.choices.length === 0
				? (plan.refused ?? "Nothing can be settled now")
				: "What neod sees on the boxes changed since you looked. Look at it again and choose again",
		);
	const { row } = subject;
	if (choice.id === "call-off" && row) {
		env.originals.setFacts(row.uuid, { asked: null });
		env.originals.dropNote(row.uuid, "back");
		return { message: choice.will };
	}
	// A box that is gone for good no longer holds the machine in the panel's last list of it (that list would refuse the name on the
	// other box, and keep the machine from starting there); nothing is asked of it and nothing is deleted there. Put back on a failure.
	const lost = opts.lost ?? null;
	const putBack =
		lost !== null && opts.offline(lost)
			? (env.forgetKnown?.(lost, subject) ?? (() => {}))
			: () => {};
	// Written down before the first step that cannot be taken back: a pass of the recovery keeps to the choice (`MoveFacts.chosen`).
	const choose = () => {
		if (row && choice.keeps)
			env.originals.setFacts(row.uuid, { chosen: choice.keeps });
	};
	// UEFI and TPM files in place on the box of the copy that the first box does not have are told too, not only staged ones. Looked at
	// while the row is there, which knows what was moved.
	let apart = false;
	const lookApart = async () => {
		if (row && choice.keeps !== row.toBox && row.toBox !== lost)
			apart = await onlyOnTarget(quick(env), row, { note: false }).then(
				(only) => only !== null,
				() => false,
			);
	};
	try {
		if (choice.id === "define-original" && row) {
			choose();
			await noteBeforeDefine(env, row);
			// A box that is only cut off may still run the copy: the next start of this box must not start the original beside it.
			await defineOriginal(env, row, { autostart: lost === null });
			await lookApart();
			await carryOut(env, row, row.fromBox, lost);
		} else if ((choice.id === "keep-copy" || choice.id === "forget") && row) {
			choose();
			await lookApart();
			if (choice.keeps) await carryOut(env, row, choice.keeps, lost);
			// (on neither box: there is no step that could be cut)
			else await letGo(env, row, lost);
		} else if (choice.id.startsWith("keep:")) {
			const keepBox = choice.id.slice("keep:".length) as BoxId;
			const drop = keepBox === env.from.box ? env.to : env.from;
			const there = await machineThere(env, drop, subject);
			if (!there)
				throw new NeoError(
					"CONFLICT",
					`${subject.name} is not on ${drop.label} any more. Look again`,
				);
			await shutDownClean(env, drop, there.name);
			if (row && drop.box === row.fromBox) await noteKeptOriginal(env, row);
			choose();
			await onSide(env, drop, () => drop.vm.retire(there.name));
			await lookApart();
			if (row) await carryOut(env, row, keepBox, lost);
		}
	} catch (error) {
		putBack();
		throw error;
	}
	if (row) {
		env.originals.dropNote(row.uuid);
		env.originals.dropNote(row.uuid, "back");
		// (settled another way: what was asked before is over; a row that is gone has no facts)
		if (env.originals.get(row.uuid) && env.originals.facts(row.uuid)?.asked)
			env.originals.setFacts(row.uuid, { asked: null });
	}
	// Files that were kept on purpose are told where the owner is looking.
	if (
		row &&
		row.toBox !== lost &&
		(apart || (await stagedFilesStay(quick(env), row)))
	)
		return {
			message: `${choice.will} Copies of the UEFI or TPM files of ${row.name} stay on ${env.to.label} and may be the only ones. neod does not delete them: a later move or restore of ${row.name} to that box keeps them aside there (docs/second-box.md says how to put them back).`,
		};
	return { message: choice.will };
}

/**
 * What is left of a settle once no box but the chosen one defines the machine: the move is closed (the copy's box was chosen and the
 * original is complete) or forgotten. The recovery runs it again when a step of it failed or was cut off.
 */
export async function carryOut(
	env: MoveEnv,
	row: OriginalRow,
	chosen: BoxId,
	lost: BoxId | null,
): Promise<void> {
	const fresh = env.originals.get(row.uuid);
	if (!fresh) return;
	let original = false;
	if (chosen === fresh.toBox && lost !== fresh.fromBox) {
		const seen = await look(env, env.from, fresh, fresh.volumes, false);
		// a box that does not answer says nothing about whether the original is complete: the row is not forgotten on that
		if (!seen.known)
			throw new NeoError("UNAVAILABLE", `${env.from.label} does not answer`);
		original = complete(fresh, seen);
	}
	if (original) await closeMove(env, fresh);
	else await letGo(env, fresh, lost);
	// (gone with the row when the move was forgotten)
	if (env.originals.get(row.uuid))
		env.originals.setFacts(row.uuid, { chosen: null });
}

/**
 * Forgets the move. When it was still open, the row owns what a stage and a commit left beside the UEFI and TPM files of the target, and
 * the staged files can be the only copy of the machine's TPM keys. So they are deleted only when it is certain that nobody needs them:
 *
 *   the copy is there         → after a commit that is done, or that is refused because the guest has written state of its own. A copy that
 *                               runs is not looked past (the helper refuses while files are staged). When the first box answers, the
 *                               move's own last steps follow (`finishMove`: they also stage again what a power cut took).
 *                               When the first box is gone for good and the commit is refused, the staged files stay (`keepStaged`):
 *                               nobody else has the original's state any more.
 *   only the original is there → its own files are the state, the staged ones are copies of them; when the first box no longer
 *                               has them, the staged ones stay (`keepStaged`)
 *   no box has the machine     → never: they stay as files
 *
 * Any other failure is thrown: the row and the files stay and the owner is told what to do. The ways out are to settle again once the
 * cause is gone, or to call the box of the copy gone for good: it is not asked for anything then.
 */
async function letGo(
	envFull: MoveEnv,
	row: OriginalRow,
	lost: BoxId | null,
): Promise<void> {
	if (!moveOver(row) && row.toBox !== lost) {
		const env = quick(envFull);
		try {
			if (await machineThere(env, env.to, row)) {
				const refused = await commitFirmware(
					env,
					env.to,
					row.name,
					row.uuid,
					row.firmwareBefore,
				).then(
					() => false,
					(error: unknown) => {
						if (!firmwareChanged(error)) throw error;
						return true;
					},
				);
				if (lost === null) await finishMove(env, row);
				else if (refused)
					await keepStaged(
						env,
						row,
						`the machine has written state of its own and ${env.from.label} is gone`,
					);
				else await tidyFirmware(env, row);
			} else if (
				lost !== row.fromBox &&
				(await machineThere(env, env.from, row))
			) {
				if (await onlyOnTarget(env, row, { stagedOnly: true }))
					await keepStaged(
						env,
						row,
						`${env.from.label} no longer has the original's own files`,
					);
				else await tidyFirmware(env, row);
			}
		} catch (error) {
			const why = error instanceof Error ? error.message : "?";
			env.log(
				`the UEFI and TPM state of ${row.name} on ${env.to.label} could not be finished: ${why}`,
			);
			throw new NeoError(
				error instanceof NeoError && error.code === "UNAVAILABLE"
					? "UNAVAILABLE"
					: "CONFLICT",
				`The UEFI and TPM state of ${row.name} on ${env.to.label} could not be finished (${why.slice(0, 160)}). Nothing that is still needed was deleted and the move stays open${lost === null ? "" : ": what is waiting there may be the only copy of its TPM keys"}. Shut ${row.name} down if it runs, put right what ${env.to.label} says, and settle it again`,
			);
		}
	}
	envFull.originals.remove(row.uuid);
}

/**
 * A move that was finished long ago: its original is kept, or is being deleted. Settling it takes no firmware step and leaves the
 * copy's autostart alone: what the owner changed on the machine since, and what a later restore left there, is not the move's.
 */
const moveOver = (row: OriginalRow): boolean =>
	row.state === "kept" || row.state === "deleting";

/**
 * The copy is the machine: the move is closed and the original stays kept. The copy's UEFI and TPM state is finished first: the row
 * owns the files a commit kept until they are settled, so a move whose state could not be finished is not closed (nothing changes, the
 * owner is told why and tries again).
 */
async function closeMove(env: MoveEnv, row: OriginalRow): Promise<void> {
	if (moveOver(row)) {
		if (row.state !== "kept") env.originals.update(row.uuid, { state: "kept" });
		return;
	}
	try {
		await finishMove(env, row);
	} catch (error) {
		env.log(
			`the state of ${row.name} on ${env.to.label} could not be completed: ${error instanceof Error ? error.message : "?"}`,
		);
		if (error instanceof NeoError && error.code === "UNAVAILABLE") throw error;
		throw new NeoError(
			"CONFLICT",
			`The UEFI and TPM state of ${row.name} on ${env.to.label} could not be finished (${error instanceof Error ? error.message : "?"}). The move stays open and its original is kept; settle it again`.slice(
				0,
				500,
			),
		);
	}
}
