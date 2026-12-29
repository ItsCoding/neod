import type { BoxedDocker } from "@neo/host";
import { type BoxId, type BoxView, NeoError } from "@neo/shared";
import { mismatchRefusal } from "../boxes/mismatch.js";

// What the stack code knows of the other boxes (second-box phase 3), and what it says when it refuses something for a stack
// that is on one.

export interface StackBox {
	id: BoxId;
	name: string;
	/** Its LAN address. */
	address: string;
	link: BoxView["link"];
	/** When the link last changed. */
	since: number;
	/** Where its update stands, while it runs another release. */
	update?: BoxView["update"];
}

export interface StackBoxes {
	/** What the owner calls this server. */
	thisName(): string;
	find(id: string): StackBox | null;
	/** Whether the box was removed: the boxes are known here and this one is not among them. */
	gone(id: string): boolean;
	/** The Docker of every box (`host.dockers`). */
	docker: BoxedDocker;
}

/** The box of a stack row; absent in the row: this server. */
export const boxOf = (row: { box?: string | null }): BoxId =>
	(row.box ?? "local") as BoxId;

export const isElsewhere = (row: { box?: string | null }): boolean =>
	boxOf(row) !== "local";

/** What a box that was removed is called: its id says nothing to the owner. */
export const REMOVED_BOX = "a computer that was removed";

/** Why a box takes nothing now, or null. */
export function boxProblem(box: StackBox | null): string | null {
	if (!box) return "That computer is not one of your computers any more.";
	if (box.link === "online") return null;
	return box.link === "mismatch"
		? `${mismatchRefusal(box)}.`
		: `${box.name} is offline.`;
}

/** The box, when it takes work now; else it throws what is wrong with it. */
export function onlineBox(boxes: StackBoxes | undefined, id: string): StackBox {
	const box = boxes?.find(id) ?? null;
	const problem = boxProblem(box);
	if (!box || problem)
		throw new NeoError("CONFLICT", problem ?? "That box is not available");
	return box;
}

// the sentences are in shared: the screens of the app say them too
export { BOX_TEXT } from "@neo/shared";

/**
 * Every string of `value` that is `from` or lies below it, moved to `to`: a model that was read in a private folder of this
 * server, as the box that runs it will have it.
 */
export function rebasePaths<T>(value: T, from: string, to: string): T {
	const move = (item: unknown): unknown => {
		if (typeof item === "string")
			return item === from || item.startsWith(`${from}/`)
				? `${to}${item.slice(from.length)}`
				: item;
		if (Array.isArray(item)) return item.map(move);
		if (typeof item !== "object" || item === null) return item;
		return Object.fromEntries(
			Object.entries(item).map(([key, v]) => [key, move(v)]),
		);
	};
	return move(value) as T;
}
