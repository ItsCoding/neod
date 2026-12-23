import { type OriginalState, SETTLE_APPROVED } from "@neo/shared";
import type { FirmwareKind } from "./originals.js";

// What the owner is told about a move that cannot end by itself. Every sentence is chosen here, from facts only, so that each state has
// one answer (the table is in `move-table.test.ts`). Three rules hold for all of them:
//
//   - no older UEFI or TPM file is advised over one that may be newer;
//   - a state is not called fine while the files that were moved may exist on the other box only;
//   - only a way out that works in that state is named.

const WHAT: Record<FirmwareKind, string> = {
	tpm: "TPM state",
	nvram: "UEFI variables",
};
export const whatOf = (kinds: readonly FirmwareKind[]): string =>
	kinds.map((k) => WHAT[k]).join(" and ");
const were = (kinds: readonly FirmwareKind[]) =>
	kinds.includes("nvram") ? "were" : "was";

const SETTLE_KEEPS = '"Settle this move" on Home ends the move and keeps';
const OLDER = "Do not copy older UEFI or TPM files over";

/** What the first box holds of the state that only the other box still has as it was moved. */
export interface FirstBox {
	/** "no longer has the TPM state of mv-1 that was moved (… is missing)" or "cannot read …". */
	says: string;
	read: boolean;
	/** The kinds of which a moved file was missing or empty there, now or at an earlier look. */
	gone: readonly FirmwareKind[];
	/** Every kind was as it was moved when neod defined the original again, so a start is what changed it. */
	whole: boolean;
	/** It has only files that are empty or the moved ones: nothing there can be newer. */
	nothingNewer: boolean;
}

/** What was moved was found missing on the first box: said wherever the machine there is spoken of, also after a start. */
export const goneText = (
	kinds: readonly FirmwareKind[],
	from: string,
	to: string,
): string =>
	`The ${whatOf(kinds)} ${were(kinds)} found missing or empty on ${from}, and a start makes new, empty files. What was moved is on ${to} and may be the only copy: do not delete it there${kinds.includes("tpm") ? ". Keep the recovery key of encrypted disks ready" : ""}`;

/**
 * The original is defined on the first box, no copy is, and what waits on the other box may be the only copy. `stays`: no retry of neod
 * ends this, only the step that settles a move.
 */
export function sayOriginal(
	who: { name: string; from: string; to: string; running: boolean },
	first: FirstBox,
): { text: string; stays: boolean } {
	const { name, from, to, running } = who;
	const lead = `${name}: ${from} ${first.says}`;
	const copied = `What was copied stays on ${to}`;
	const settle = SETTLE_APPROVED ? `. ${SETTLE_KEEPS} them` : "";
	if (!first.read)
		return {
			text: `${lead}. It is defined there. ${OLDER} its files. ${copied}${settle}`,
			stays: false,
		};
	if (first.nothingNewer && !running)
		return {
			text: `${lead}, and what is on ${to} may be the only copy, so nothing is deleted. It is defined on ${from} and neod does not start it: a start makes new, empty files. ${SETTLE_APPROVED ? `${SETTLE_KEEPS} the files` : `Put the files back in /var/lib/libvirt on ${from} and neod tries again`}`,
			stays: false,
		};
	const text =
		first.gone.length > 0
			? `${lead}. ${goneText(first.gone, from, to)}`
			: !first.whole
				? `${name} is defined on ${from}, and its files there are not the ones that were moved. neod cannot tell whether a start changed them or whether they were lost. ${OLDER} them. What was moved is on ${to} and may be the only copy: do not delete it there`
				: running
					? `${name} on ${from} is the current machine, and nothing needs to be done. Its files there have changed since the move, as a start changes them: do not copy older UEFI or TPM files over them. ${copied}`
					: `${name} is defined on ${from}, and its files there are not the ones that were moved. If it was started there since, that is right: it is the current machine and nothing needs to be done. ${OLDER} its files. ${copied}`;
	return { text: `${text}${settle}`, stays: true };
}

/** The copy is defined on the other box and cannot be deleted; `both`: somebody defined the original on the first box too. */
export function sayCopy(
	who: { name: string; from: string; to: string; both: boolean },
	first: Pick<FirstBox, "says" | "nothingNewer">,
): string {
	const { name, from, to, both } = who;
	const lead = `${name}: ${from} ${first.says}, and what is on ${to} may be the only copy, so nothing is deleted`;
	if (both)
		return `${lead}. ${name} is defined on ${from} too${SETTLE_APPROVED ? ': "Settle this move" on Home lets you choose the one to keep' : ", and neod deletes neither while the files differ"}`;
	const keep = SETTLE_APPROVED
		? `"Settle this move" on Home keeps ${name} on ${to}. Or: `
		: "";
	return `${lead}. ${keep}${
		first.nothingNewer
			? "Put the files back"
			: `If ${name} was never started on ${from} since the move, put the files that were moved back`
	} in /var/lib/libvirt on ${from} and neod tries again`;
}

/** Where the machine of the move is on the box that is left; `unknown` when that box could not be asked. */
export type Here = "unknown" | "none" | "off" | "running";

/**
 * What can be done, while the button that settles a move is not there, when a box of a move may be gone for good. The box that is left
 * is asked first: a backup is the first advice only when the machine is not defined there.
 */
export function wayOut(o: {
	name: string;
	state: OriginalState;
	/** The box that is gone is the one the machine came from. */
	firstGone: boolean;
	lost: string;
	left: string;
	here: Here;
	/** The kinds found missing or empty on the first box. */
	gone: readonly FirmwareKind[];
}): string {
	const { name, left, here } = o;
	const start = `If ${o.lost} is gone for good:`;
	const ends = "the step that ends this move is not in the panel yet";
	const restore = `restore the last backup of ${name}, if there is one, as a new machine on ${left} under another name`;
	if (here === "unknown")
		return `${start} ${left} does not say now what it has, so neod names no way on. It looks again every 5 minutes`;
	if (here === "none")
		// the disks of an original that was being deleted may be gone already
		return o.firstGone || o.state === "deleting"
			? `${start} ${restore}. The step that ends this move is not in the panel yet`
			: `${start} ${restore}. The original's disks stay on ${left}, and the panel cannot bring the original back yet`;
	// the move was over: the copy is the machine, and only its original is on the box that is gone
	if (o.firstGone && (o.state === "kept" || o.state === "deleting"))
		return `${start} ${name} on ${left} is not affected, and the step that clears its kept original is not in the panel yet`;
	if (here === "running")
		return `${start} ${name} is defined on ${left} and runs there, and ${ends}`;
	// neod starts the original in every state of a move, the copy only once the move is over
	if (o.firstGone)
		return `${start} ${name} is defined on ${left}, but neod does not start it while the move is open, and ${ends}. If you cannot wait for it: ${restore}`;
	if (o.state === "deleting")
		return `${start} ${name} is defined on ${left}, but its disks there may be deleted in part. If it does not start: ${restore}`;
	return `${start} ${name} is still defined on ${left} and can be started there, and ${ends}${o.gone.length > 0 ? `. The ${whatOf(o.gone)} ${were(o.gone)} found missing or empty there, and a start makes new, empty files: keep the recovery key of encrypted disks ready` : ""}`;
}
