import type { BoxView } from "@neo/shared";
import { formatTime } from "@/lib/format";
import { timeAgo } from "../format";

/** "08:14": the hour the link of a box last changed. */
export const sinceClock = (box: Pick<BoxView, "since">): string =>
	formatTime(box.since);

/** The sentence under a box's name on its card. */
export function boxSub(box: BoxView): string {
	return box.id === "local"
		? "This box · runs the panel"
		: "Another box · works for this one";
}

/** Why a button that acts on a box does nothing right now, or undefined while it works. */
export function whyNot(box: BoxView, localName: string): string | undefined {
	switch (box.link) {
		case "online":
			return undefined;
		case "offline":
			return `${box.name} is offline.`;
		case "connecting":
			return `${box.name} is connecting.`;
		case "mismatch":
			return box.update && box.update.step !== "failed"
				? `${box.name} is being updated.`
				: `Update ${box.name} first: its version does not match ${localName}.`;
		case "refused":
			return `${box.name} was refused. Remove it and add it again.`;
	}
}

/** How long ago the box went away, for the banner of an offline box. */
export const awayText = (box: Pick<BoxView, "since">): string =>
	timeAgo(box.since);

/** Whole minutes left of a command (0 once it has run out). */
export const minutesLeft = (expiresAt: number, now: number): number =>
	Math.max(0, Math.ceil((expiresAt - now) / 60_000));

/** "14:32": minutes and seconds left, for the countdown beside the command. */
export function countdown(expiresAt: number, now: number): string {
	const left = Math.max(0, Math.ceil((expiresAt - now) / 1000));
	const mm = Math.floor(left / 60);
	const ss = String(left % 60).padStart(2, "0");
	return `${mm}:${ss}`;
}
