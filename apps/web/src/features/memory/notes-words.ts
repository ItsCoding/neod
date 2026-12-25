import type {
	MemoryNoteKind,
	MemoryNotePause,
	MemoryRunningSummary,
} from "@neo/shared";
import { formatDate, formatTime } from "@/lib/format";

// What the screens say about running notes. A pause is a fact about neod, never advice.

export const NOTE_KINDS: Record<MemoryNoteKind, string> = {
	change: "Change",
	found: "Found",
	decision: "Decision",
	problem: "Problem",
	"how-it-works": "How it works",
};

export const SUMMARY_PARTS: [keyof MemoryRunningSummary, string][] = [
	["asked", "Asked for"],
	["done", "Done"],
	["learned", "Learned"],
	["next", "Next"],
];

/** A time of today, else the day and the time. */
export function moment(at: number, now = Date.now()): string {
	const day = formatDate(at);
	return day === formatDate(now) ? formatTime(at) : `${day}, ${formatTime(at)}`;
}

export interface PauseWords {
	kind: "warn" | "error";
	title: string;
	text: string;
}

export function pauseWords(
	pause: MemoryNotePause,
	computer: string,
	/** When neod last heard from that computer. */
	lastSeenAt: number | null,
	now = Date.now(),
): PauseWords {
	const again =
		pause.until === null
			? ""
			: ` Notes start again after ${moment(pause.until, now)}.`;
	const next = "neod tries again in the next session.";
	switch (pause.why) {
		case "plan":
			return {
				kind: "warn",
				title: `Paused on ${computer}: your Claude plan is nearly used up`,
				text: `neod stops writing notes there, so your own work keeps the rest.${again || " Notes start again when the limit resets."}`,
			};
		case "limited":
			return {
				kind: "warn",
				title: `Paused on ${computer}: Anthropic asked it to wait`,
				text: `There were too many requests.${again}`,
			};
		case "busy":
			return {
				kind: "warn",
				title: `Paused on ${computer}: Anthropic is busy`,
				text: again.trim() || "Notes start again by themselves.",
			};
		case "failing":
			return {
				kind: "warn",
				title: `Paused on ${computer}: writing a note failed twice`,
				text:
					pause.until === null
						? "neod tries again."
						: `neod tries again after ${moment(pause.until, now)}.`,
			};
		case "away":
			return {
				kind: "warn",
				title:
					lastSeenAt === null
						? `Paused on ${computer}: it has not reached neod`
						: `Paused on ${computer}: it has not reached neod since ${moment(lastSeenAt, now)}`,
				text: "No new notes are written there until it can. Notes written before wait on the computer and arrive later.",
			};
		case "refused":
			return {
				kind: "error",
				title: `Stopped on ${computer}: Anthropic refused the call`,
				text: next,
			};
		case "agents":
			return {
				kind: "warn",
				title: `No more notes of helper agents on ${computer} in one session`,
				text: "That session reached the limit for them. Notes of the conversation itself go on.",
			};
		case "model":
			return {
				kind: "error",
				title: `Stopped on ${computer}: Claude Code there could not use the Haiku model`,
				text: `The model is not there, or a setting does not allow it. ${next}`,
			};
	}
}
