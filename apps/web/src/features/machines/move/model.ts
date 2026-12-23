import type {
	JobStep,
	JobView,
	Machine,
	MoveCheck,
	OriginalView,
} from "@neo/shared";
import { formatBytes } from "@/features/machines/format";

// Moving a machine to the other box, the words and the decisions of the screens. What a check found is the server's own text.

export const isMoveKind = (kind: string) =>
	kind === "machine.move" || kind === "machine.moveback";

/** Why the move cannot be started: the first refused check and what to change. */
export function blockedReason(
	checks: readonly MoveCheck[],
): string | undefined {
	const refused = checks.find((c) => !c.ok);
	return refused ? `${refused.text}. ${refused.fix ?? ""}`.trim() : undefined;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** A time that passed, in words. */
export function duration(ms: number): string {
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 1) return "less than a minute";
	if (minutes < 60) return plural(minutes, "minute");
	const rest = minutes % 60;
	return `${plural(Math.floor(minutes / 60), "hour")}${rest ? ` ${plural(rest, "minute")}` : ""}`;
}

/** How long the machine is off. The server estimates the copy only, and only once it has measured the speed between the boxes. */
export function copyTime(input: {
	name: string;
	running: boolean;
	backup: boolean;
	copyBytes: number;
	estimateSeconds: number | null;
	bytesPerSecond: number | null;
}): { title: string; detail: string } {
	const { name, running, backup, copyBytes } = input;
	if (input.estimateSeconds === null || !input.bytesPerSecond)
		return {
			title: running
				? `${name} is off until it has moved`
				: "The copy takes a while",
			detail: `How long that takes is not known yet: neod measures the speed between the boxes at the first move. There is ${formatBytes(copyBytes)} to copy.`,
		};
	const minutes = plural(
		Math.max(1, Math.round(input.estimateSeconds / 60)),
		"minute",
	);
	const extra = running
		? backup
			? " Shutting down, the backup and the start come on top."
			: " Shutting down and the start come on top."
		: backup
			? " The backup comes on top."
			: "";
	return {
		title: running
			? `${name} will be off for about ${minutes}`
			: `The copy takes about ${minutes}`,
		detail: `${formatBytes(copyBytes)} to copy at ${formatBytes(input.bytesPerSecond)}/s, measured between the boxes.${extra}`,
	};
}

/** A job that has not come to its end. */
export const isRunningJob = (job: Pick<JobView, "state"> | null) =>
	job?.state === "queued" || job?.state === "running";

/** A move can be taken back until it switches over; after that the server refuses a cancel. */
export function canCancel(job: JobView | null): boolean {
	if (!job || !isRunningJob(job)) return false;
	const switching = job.steps.find((s) => s.label === "Switch over");
	return !switching || switching.state === "pending";
}

/** The line under the step that runs. The names of the steps are the job's own. */
export function stepNote(
	label: string,
	state: JobStep["state"],
	names: { name: string; from: string; to: string },
): string | undefined {
	if (state !== "running") return undefined;
	const { name, from, to } = names;
	const notes: Record<string, string> = {
		"Shut down":
			"A normal shutdown. If it does not shut down, the move stops. It is never forced off.",
		"Back up": "So you can go back to this point.",
		"Copy the disks": "Both sides compare a checksum of every disk.",
		"UEFI and TPM state": `Copied to ${to}.`,
		"Switch over": `${name} is defined on ${to} with the same hardware and address. The original on ${from} stays off.`,
		Start: `Starting on ${to} and waiting for its address.`,
		"Shut down the copy": "A normal shutdown. It is never forced off.",
		"Delete the copy": "The copy and its disks are removed.",
		"Bring the original back": `${name} is defined on ${from} again.`,
	};
	return notes[label];
}

/**
 * The originals that are rows of their own in the list: the ones whose box does not define the machine. While the disks are copied, and
 * once the machine went back, the machine itself is on that box.
 */
export const originalRows = (
	originals: readonly OriginalView[] | undefined,
	machines: readonly Pick<Machine, "id" | "box">[],
): OriginalView[] =>
	(originals ?? []).filter(
		(o) => !machines.some((m) => m.id === o.uuid && m.box === o.fromBox),
	);

export function originalState(
	original: Pick<OriginalView, "state">,
	toName: string,
): { badge: string; sub: string; text: string } {
	switch (original.state) {
		case "kept":
			return {
				badge: `Moved to ${toName}`,
				sub: "Original, kept off",
				text: "Original, kept switched off. It cannot be started.",
			};
		case "going-back":
			return {
				badge: "Going back",
				sub: "Original, coming back",
				text: "The original is being brought back.",
			};
		case "deleting":
			return {
				badge: "Being deleted",
				sub: "Original, being deleted",
				text: "The original's disks go.",
			};
		default:
			return {
				badge: "Being settled",
				sub: "Original, move unfinished",
				text: "The original of a move that is not finished.",
			};
	}
}
