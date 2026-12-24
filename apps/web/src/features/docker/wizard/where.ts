import type { BoxView } from "@neo/shared";
import { parseDocument } from "yaml";
import { formatBytes, formatMemoryMiB } from "@/features/machines/format";
import type { WhereFigures } from "@/features/machines/wizard/where";
import { whyNot } from "@/features/settings/boxes/labels";
import { formatTime } from "@/lib/format";

// Whether a new stack fits a box: what the file says it needs against what the box has free.

const MIB = 1024 ** 2;
/** What a service is taken to need when the file sets no limit: a guess, so it only warns. */
const NO_LIMIT = 512 * MIB;
const UNIT: Record<string, number> = {
	"": 1,
	b: 1,
	k: 1024,
	m: MIB,
	g: 1024 ** 3,
};

export type StackNeed = {
	memoryBytes: number;
	/** The part of it that the file's limits state. */
	limits: number;
	/** Of the images that are here already; null when none of them is. */
	diskBytes: number | null;
};

const bytesOf = (value: unknown): number | null => {
	if (typeof value === "number") return value;
	if (typeof value !== "string") return null;
	const match = /^(\d+(?:\.\d+)?)\s*([bkmg]?)b?$/i.exec(value.trim());
	return match
		? Number(match[1]) * (UNIT[(match[2] ?? "").toLowerCase()] ?? 1)
		: null;
};

type Service = {
	mem_limit?: unknown;
	deploy?: { resources?: { limits?: { memory?: unknown } } };
};

export function stackNeed(
	text: string,
	images: readonly string[],
	here: readonly {
		repo: string | null;
		tag: string | null;
		sizeBytes: number;
	}[],
): StackNeed {
	const doc = parseDocument(text);
	const file =
		doc.errors.length > 0
			? null
			: (doc.toJS() as { services?: Record<string, Service | null> } | null);
	const services = Object.values(file?.services ?? {});
	const each = services.length
		? services.map((s) =>
				bytesOf(s?.mem_limit ?? s?.deploy?.resources?.limits?.memory),
			)
		: images.map(() => null);
	const sizes = new Map(here.map((i) => [`${i.repo}:${i.tag}`, i.sizeBytes]));
	const known = [...new Set(images)].flatMap((image) => {
		const ref = /:[^/]+$/.test(image) ? image : `${image}:latest`;
		const size = sizes.get(ref);
		return size === undefined ? [] : [size];
	});
	return {
		memoryBytes: each.reduce((n: number, b) => n + (b ?? NO_LIMIT), 0),
		limits: each.reduce((n: number, b) => n + (b ?? 0), 0),
		diskBytes: known.length ? known.reduce((n, b) => n + b, 0) : null,
	};
}

export type StackVerdict = {
	state: "fits" | "tight" | "unknown" | "refused" | "away";
	title: string;
	text: string;
};

/** Why nothing can be made on the box now, whatever the file is; undefined while it takes work. */
export function awayVerdict(
	box: BoxView,
	localName: string,
): StackVerdict | undefined {
	const away = (title: string, text: string): StackVerdict => ({
		state: "away",
		title,
		text,
	});
	if (box.link === "offline")
		return away(
			`Offline since ${formatTime(box.since)}.`,
			`Wake it first, or pick ${localName}.`,
		);
	if (box.link !== "online")
		return away(whyNot(box, localName) ?? "", `Pick ${localName}.`);
	// this server says nothing of its Docker here
	if (box.id !== "local" && !box.docker)
		return away(
			box.docker === null
				? `Docker does not answer on ${box.name}.`
				: `Docker is not set up on ${box.name} yet.`,
			`Pick ${localName}.`,
		);
	return undefined;
}

export function stackVerdict({
	box,
	localName,
	refusal,
	checking,
	figures,
	need,
}: {
	box: BoxView;
	localName: string;
	/** Why the box does not take this file at all. */
	refusal?: string | undefined;
	/** Whether it takes the file is not answered yet (`checking`), or could not be asked (`failed`). */
	checking?: "checking" | "failed" | undefined;
	figures: WhereFigures | undefined;
	need: StackNeed;
}): StackVerdict {
	const away = awayVerdict(box, localName);
	if (away) return away;
	if (refusal)
		return { state: "refused", title: "Not possible here.", text: refusal };
	// nothing is said to fit before the box has said that it takes the file at all
	if (checking === "checking")
		return {
			state: "unknown",
			title: "Checking…",
			text: `Asking whether ${box.name} takes this file.`,
		};
	if (checking === "failed")
		return {
			state: "unknown",
			title: "Not known.",
			text: `Whether ${box.name} takes this file could not be checked.`,
		};
	if (!figures)
		return {
			state: "unknown",
			title: "Not known.",
			text: "What is free there is not read.",
		};
	const freeBytes = figures.memoryFreeMiB * MIB;
	const memory = (bytes: number) => formatMemoryMiB(Math.round(bytes / MIB));
	const no = (text: string): StackVerdict => ({
		state: "refused",
		title: "Too small.",
		text,
	});
	if (need.limits > freeBytes)
		return no(
			`It needs ${memory(need.limits)} of memory and ${box.name} has ${memory(freeBytes)} free. Pick another box, or lower the memory limit in the file.`,
		);
	if (need.diskBytes !== null && need.diskBytes > figures.diskFreeBytes)
		return no(
			`Its images take ${formatBytes(need.diskBytes)} and ${box.name} has ${formatBytes(figures.diskFreeBytes)} of disk free. Pick another box.`,
		);
	if (need.memoryBytes > freeBytes)
		return {
			state: "tight",
			title: "May be too small.",
			text: `About ${memory(need.memoryBytes)} of memory, and ${memory(freeBytes)} is free.`,
		};
	const left = `${memory(freeBytes - need.memoryBytes)} of memory`;
	return {
		state: "fits",
		title: "Fits.",
		text:
			need.diskBytes === null
				? `${left} stays free.`
				: `${left} and ${formatBytes(figures.diskFreeBytes - need.diskBytes)} of disk stay free.`,
	};
}

/** The box with the most free memory among those that take it for certain. */
export function suggested(
	cards: readonly {
		id: string;
		verdict: StackVerdict;
		figures: WhereFigures | undefined;
	}[],
): string | undefined {
	return cards
		.filter((c) => c.verdict.state === "fits")
		.sort(
			(a, b) =>
				(b.figures?.memoryFreeMiB ?? 0) - (a.figures?.memoryFreeMiB ?? 0),
		)[0]?.id;
}
