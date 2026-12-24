import type { MachineState } from "@neo/shared";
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

/** The original is defined on the first box, no copy is, and what waits on the other box may be the only copy. */
export function sayOriginal(
	who: {
		name: string;
		from: string;
		to: string;
		/** Of the machine on the first box. */
		state: MachineState;
		/** neod ends the move by itself once the machine runs, and removes the copy of its disks then. */
		ends?: boolean;
	},
	first: FirstBox,
): string {
	const { name, from, to, state, ends } = who;
	const off = state === "stopped";
	const lead = `${name}: ${from} ${first.says}`;
	const copied = `What was copied stays on ${to}`;
	const waits =
		ends && state !== "running"
			? ". When it runs again, neod ends the move and removes the copy of its disks"
			: "";
	if (!first.read)
		return `${lead}. It is defined there. ${OLDER} its files. ${copied}. ${SETTLE_KEEPS} them`;
	if (first.nothingNewer && off)
		return `${lead}, and what is on ${to} may be the only copy, so nothing is deleted. It is defined on ${from} and neod does not start it: a start makes new, empty files. Put the files back in /var/lib/libvirt on ${from} and neod tries again. ${SETTLE_KEEPS} the files`;
	const text =
		first.gone.length > 0
			? `${name}: ${goneText(first.gone, from, to)}`
			: !first.whole
				? `${name} is defined on ${from}, and its files there are not the ones that were moved. neod cannot tell whether a start changed them or whether they were lost. ${OLDER} them. What was moved is on ${to} and may be the only copy: do not delete it there`
				: !off
					? `${name} on ${from} is the current machine, ${state === "running" ? "and nothing needs to be done" : `but it does not run there now (${state})`}. Its files there have changed since the move, as a start changes them: do not copy older UEFI or TPM files over them. ${copied}${waits}`
					: `${name} is defined on ${from}, and its files there are not the ones that were moved. If it was started there since, that is right: it is the current machine and nothing needs to be done. ${OLDER} its files. ${copied}${waits}`;
	return `${text}. ${SETTLE_KEEPS} them`;
}

/** The copy is defined on the other box and cannot be deleted; `both`: somebody defined the original on the first box too. */
export function sayCopy(
	who: { name: string; from: string; to: string; both: boolean },
	first: Pick<FirstBox, "says" | "nothingNewer">,
): string {
	const { name, from, to, both } = who;
	const lead = `${name}: ${from} ${first.says}, and what is on ${to} may be the only copy, so nothing is deleted`;
	if (both)
		return `${lead}. ${name} is defined on ${from} too: "Settle this move" on Home lets you choose the one to keep`;
	return `${lead}. "Settle this move" on Home keeps ${name} on ${to}. Or: ${
		first.nothingNewer
			? "Put the files back"
			: `If ${name} was never started on ${from} since the move, put the files that were moved back`
	} in /var/lib/libvirt on ${from} and neod tries again`;
}
