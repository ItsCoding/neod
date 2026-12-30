import type { BoxView, HostCapacity } from "@neo/shared";
import { formatBytes, formatMemoryMiB } from "@/features/machines/format";
import {
	diskFits,
	ramFit,
	type Step,
} from "@/features/machines/wizard/validate";
import { formatTime } from "@/lib/format";

const GIB = 1024 ** 3;

/** What the machine to be made asks of a box. */
export type WhereNeed = { memoryMiB: number; diskGiB: number; vcpus: number };

/** The numbers of a box the cards show: memory not yet given to a machine, disk free in machine storage. */
export type WhereFigures = {
	memoryFreeMiB: number;
	memoryTotalMiB: number;
	diskFreeBytes: number;
	diskTotalBytes: number;
};

export function figuresOf(capacity: HostCapacity): WhereFigures {
	return {
		memoryFreeMiB: Math.max(0, capacity.memoryMiB - capacity.assignedMemoryMiB),
		memoryTotalMiB: capacity.memoryMiB,
		diskFreeBytes: capacity.pool.availableBytes,
		diskTotalBytes: capacity.pool.capacityBytes,
	};
}

/**
 * Whether a machine can go on a box, and why not, in the words of the approved mock ("Fits. 20.4 GB of memory and 860 GB of disk
 * stay free.", "Too small. It needs 8 GB of memory and nuc-1 has 0.4 GB free. Pick another box, or lower the memory in the
 * Hardware step.", "Offline since 08:14. Wake it first, or pick nuc-1."):
 * - `fits`: both memory and disk have room (what stays free is said);
 * - `small`: too small, naming what is missing;
 * - `away`: the box is not there, not at this release, or its figures could not be read;
 * - `image`: the installation image is not in the library of that box.
 * `title` is the bold first words, `text` the rest; `reason` is what Next says while this box is the pick.
 */
export type WhereVerdict =
	| { state: "fits"; title: string; text: string }
	| {
			state: "small" | "away" | "image";
			title: string;
			text: string;
			reason: string;
	  };

export type ImageBring = {
	name: string;
	/** What the owner calls the box that has it. */
	from: string;
	bytes: number;
	how: "copy" | "read";
};

export type ImageBroken = { name: string; how: "copying" | "incomplete" };

export function whereVerdict(o: {
	box: BoxView;
	local: BoxView;
	capacity: HostCapacity | undefined;
	/** The reading of the capacity failed (not the same as "not there yet"). */
	capacityError?: string;
	need: WhereNeed;
	/** The image the machine installs from, when no box has it for this one. */
	missingImage?: string;
	/** The image lies on another box: an installer is copied here first, a disk image is read from there. */
	bring?: ImageBring;
	/** A copy of the image to this box is running, or broke off. */
	broken?: ImageBroken;
	/** The library of the box is being read, or the read failed: the image may be there or not, so nothing "fits" yet. */
	imageRead?: "reading" | "failed";
}): WhereVerdict {
	const { box, local, capacity, need } = o;
	const pick = `pick ${local.name}`;
	if (box.link === "offline")
		return {
			state: "away",
			title: `Offline since ${formatTime(box.since)}.`,
			text: `Wake it first, or ${pick}.`,
			reason: `${box.name} is offline.`,
		};
	if (box.link === "mismatch")
		return {
			state: "away",
			title: "Another version.",
			text: `It runs another version than ${local.name}. Update it first, or ${pick}.`,
			reason: `${box.name} runs another version than ${local.name}.`,
		};
	if (box.link === "connecting")
		return {
			state: "away",
			title: "Connecting.",
			text: "Try again in a moment.",
			reason: `${box.name} is connecting.`,
		};
	if (box.link === "refused")
		return {
			state: "away",
			title: "Refused.",
			text: `The panel does not trust it. ${pick}, or remove it and add it again.`,
			reason: `${box.name} was refused.`,
		};
	if (!capacity)
		return {
			state: "away",
			title: o.capacityError ? "Not read." : "Reading.",
			text: o.capacityError
				? `What it has free could not be read: ${o.capacityError}`
				: "Looking at what it has free…",
			reason: o.capacityError
				? `What ${box.name} has free could not be read.`
				: `Still reading what ${box.name} has free.`,
		};
	const figures = figuresOf(capacity);
	const memory = ramFit(need.memoryMiB, capacity);
	// a copy of the installer stays on the box, next to the machine's disk
	const copyBytes = o.bring?.how === "copy" ? o.bring.bytes : 0;
	const diskGiB = need.diskGiB + copyBytes / GIB;
	const diskOk = diskFits(diskGiB, capacity);
	const missing: string[] = [];
	if (memory.state === "no")
		missing.push(
			`${formatMemoryMiB(need.memoryMiB)} of memory and ${box.name} has ${formatMemoryMiB(figures.memoryFreeMiB)} free`,
		);
	if (!diskOk)
		missing.push(
			`${formatBytes(diskGiB * GIB)} of disk${copyBytes ? " (with the image)" : ""} and ${box.name} has ${formatBytes(figures.diskFreeBytes)} free`,
		);
	if (missing.length > 0)
		return {
			state: "small",
			title: "Too small.",
			text: `It needs ${missing.join(", and ")}. Pick another box, or lower ${memory.state === "no" ? "the memory" : "the disk"} in the ${memory.state === "no" ? "Hardware" : "Disk"} step.`,
			reason: `${box.name} is too small for this machine.`,
		};
	if (o.missingImage)
		return {
			state: "image",
			title: "No image.",
			text: `${o.missingImage} cannot be used from any box right now. See the disk image library.`,
			reason: `${o.missingImage} cannot be used from any box right now.`,
		};
	if (o.broken)
		return o.broken.how === "copying"
			? {
					state: "image",
					title: "Not there yet.",
					text: `${o.broken.name} is still on its way to ${box.name}. Wait until it is there, or ${pick}.`,
					reason: `${o.broken.name} is still on its way to ${box.name}.`,
				}
			: {
					state: "image",
					title: "Copy not finished.",
					text: `The copy of ${o.broken.name} on ${box.name} did not finish. Delete it in the disk image library first, or ${pick}.`,
					reason: `The copy of ${o.broken.name} on ${box.name} did not finish.`,
				};
	if (o.imageRead)
		return {
			state: "away",
			title: o.imageRead === "failed" ? "Not read." : "Reading.",
			text:
				o.imageRead === "failed"
					? `Whether the install image is in the library of ${box.name} could not be read. Try again in a moment, or ${pick}.`
					: `Looking at the library of ${box.name} for the install image…`,
			reason:
				o.imageRead === "failed"
					? `The library of ${box.name} could not be read.`
					: `Still looking for the install image in the library of ${box.name}.`,
		};
	return {
		state: "fits",
		title: memory.state === "tight" ? "Fits, tight." : "Fits.",
		text: `${formatMemoryMiB(memory.leftMiB)} of memory and ${formatBytes(Math.max(0, figures.diskFreeBytes - diskGiB * GIB))} of disk stay free.${bringText(o.bring)}`,
	};
}

const bringText = (bring: ImageBring | undefined): string => {
	if (!bring) return "";
	return bring.how === "copy"
		? ` ${bring.name} is copied from ${bring.from} first (${formatBytes(bring.bytes)}).`
		: ` ${bring.name} is read from ${bring.from}.`;
};

/**
 * Why Next (or Create) waits because of the box, or undefined. With two boxes the verdict of the box that was picked holds the
 * Where step and the Review step back; a box that is not in the list any more (removed while the wizard was open) holds them too.
 * A clone has no Where step and no choice of box: it waits only while its box is away (not there, offline, not read yet); how
 * much room it takes is judged by the steps it has.
 */
export function whereGate(o: {
	step: Step;
	clone: boolean;
	twoBoxes: boolean;
	/** The verdict of the box the machine goes to; undefined when that box is not in the list. */
	verdict: WhereVerdict | undefined;
}): string | undefined {
	if (!o.twoBoxes) return undefined;
	const applies = o.clone
		? o.step !== "source"
		: o.step === "where" || o.step === "review";
	if (!applies) return undefined;
	const again = o.clone
		? ""
		: o.step === "where"
			? " Pick another box first."
			: " Go back to Where and pick another box.";
	if (!o.verdict)
		return o.clone
			? "The machine to clone is not there any more (its box was removed). Go back to Source and pick another one."
			: `The box this machine was meant for is not there any more.${again}`;
	if (o.verdict.state === "fits") return undefined;
	if (o.clone && o.verdict.state !== "away") return undefined;
	return `${o.verdict.reason}${again}`;
}
