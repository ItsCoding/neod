import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	REFUSAL_TEXT,
	type TakeoutActive,
	type TakeoutStep,
} from "@neo/shared";
import { cleanLine, Throttled } from "../icloud/run-state.js";
import type { WorkerEvent } from "./events.js";

// What a running job shows of itself: the job's steps, the worker's stage and counts, the last lines it said. A small state
// machine the job feeds with the worker's events and writes out (throttled) into `state.json`. Whatever the container prints
// is data: every text passes `cleanLine` (no control characters, secrets, addresses; short). A name from the owner's folder is
// in none of it: the worker says counts and reasons only, and the page asks the panel-only `parts` for names.

export type Snapshot = Pick<
	TakeoutActive,
	"steps" | "phase" | "percent" | "lines" | "progress"
>;

const MAX_LINES = 8;
const MAX_LINE = 200;
const number = new Intl.NumberFormat("en-US");

/** The words of a stage the worker names. */
const STAGES: Record<string, string> = {
	survey: "Looking at the folder",
	parts: "Reading the parts",
	unpack: "Unpacking the photos",
	pairing: "Matching descriptions",
	media: "Reading dates and places",
	icloud: "Looking at the iCloud archive",
	audit: "Building the report",
	finish: "Finishing",
};

export const stageLabel = (name: string, secrets: readonly string[] = []) =>
	STAGES[name] ?? (cleanLine(name, secrets, 40) || "Working");

export class Tracker {
	private steps: TakeoutStep[];
	private phase: string | null = null;
	private progress: Snapshot["progress"] = null;
	private lines: string[] = [];
	private refusedSeen = 0;
	private readonly secrets: string[];

	constructor(labels: readonly string[], secrets: readonly string[] = []) {
		this.secrets = [...secrets];
		this.steps = labels.map((label, i) => ({
			id: `step-${i}`,
			label: cleanLine(label, [], 100),
			state: "pending",
		}));
	}

	hide(...values: string[]): void {
		this.secrets.push(...values);
	}

	/** A text that is going to a log, the database or the page, cleaned with this run's secrets. */
	clean(text: string, max = MAX_LINE): string {
		return cleanLine(text, this.secrets, max);
	}

	set(index: number, state: TakeoutStep["state"]): void {
		const step = this.steps[index];
		if (step) step.state = state;
	}

	line(text: string): void {
		const clean = this.clean(text);
		if (!clean) return;
		this.lines.push(clean);
		if (this.lines.length > MAX_LINES)
			this.lines.splice(0, this.lines.length - MAX_LINES);
	}

	event(event: WorkerEvent): void {
		switch (event.event) {
			case "stage":
				this.phase = this.clean(event.name, 40) || "other";
				this.progress = null;
				break;
			case "progress":
				this.refusedSeen = Math.max(this.refusedSeen, event.refused);
				this.progress = {
					done: event.done,
					total: event.total,
					bytes: event.bytes,
					part: event.part,
					parts: event.parts,
					refused: this.refusedSeen,
				};
				break;
			case "refused":
				this.refusedSeen += 1;
				if (this.progress)
					this.progress = { ...this.progress, refused: this.refusedSeen };
				break;
			case "log":
				this.line(event.message);
				break;
			case "error":
				this.line(event.detail);
				break;
			default:
				break;
		}
	}

	snapshot(): Snapshot {
		return {
			steps: this.steps.map((s) => ({ ...s })),
			phase: this.phase,
			percent: this.percent(),
			lines: [...this.lines],
			progress: this.progress ? { ...this.progress } : null,
		};
	}

	private percent(): number | null {
		const p = this.progress;
		if (!p?.total) return null;
		return Math.min(99, (p.done / p.total) * 100);
	}

	/** The one line the job's progress shows: the step and the counts, in words. */
	words(): string {
		const running = this.steps.filter((s) => s.state === "running").at(-1);
		const head = running?.label ?? "Working";
		const p = this.progress;
		if (!p) return head;
		const parts = [
			p.total
				? `${number.format(p.done)} of ${number.format(p.total)}`
				: `${number.format(p.done)}`,
		];
		if (p.part !== null && p.parts !== null)
			parts.push(`part ${p.part} of ${p.parts}`);
		if (p.refused > 0) parts.push(`${number.format(p.refused)} not kept`);
		return `${head}: ${parts.join(", ")}`;
	}
}

/** What a refusal reason says, for the log: the reason, never the entry. */
export const refusalLine = (reason: keyof typeof REFUSAL_TEXT) =>
	`An entry was not kept: ${REFUSAL_TEXT[reason].toLowerCase()}`;

export const stateFile = (jobDir: string) => join(jobDir, "state.json");

/** What the page reads of the running job; `Throttled` writes it at most once a second, at once for the urgent. */
export interface Live {
	tracker: Tracker;
	touch(urgent?: boolean): void;
	flush(): void;
}

export function createLive(
	dir: string,
	tracker: Tracker,
	clock: () => number,
	progress: (percent: number | null, message: string) => void,
): Live {
	const throttled = new Throttled(
		() => {
			// the server reads this while the job writes it: replace, never truncate
			const snap = tracker.snapshot();
			writeFileSync(`${stateFile(dir)}.tmp`, JSON.stringify(snap), {
				mode: 0o600,
			});
			renameSync(`${stateFile(dir)}.tmp`, stateFile(dir));
			progress(snap.percent, tracker.words());
		},
		clock,
		1000,
	);
	return {
		tracker,
		touch: (urgent) => throttled.touch(urgent),
		flush: () => throttled.flush(),
	};
}
