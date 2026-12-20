// What the monitor tells the Activity events timeline. The registry that collects events is `apps/server/src/activity/events.ts`;
// the monitor only knows the small interface below, and `activityEventSink` (at the end) maps it onto the registry. `app.ts`
// connects the two when the Activity service exists.

import type { ActivityEventSink } from "../activity/events.js";

export interface ConnectivityEvent {
	kind: "connectivity.outage.started" | "connectivity.outage.ended";
	/**
	 * The stored outage this is about. An outage is started once and ended once, so `<outageId>:<started|ended>` is a key the
	 * receiver can deduplicate on (a record closed at a restart is never reported ended a second time: only open rows are).
	 */
	outageId: string;
	/** `internet`, or the id of the target. */
	scope: string;
	scopeName: string;
	/** Epoch ms of the event: when the outage was noticed, or when it ended. */
	at: number;
	/** Epoch ms the outage began (back-dated to its first failed probe). */
	startedAt: number;
	/** Set on `ended`. */
	durationMs?: number;
	/** The targets that were down. */
	targets: { id: string; name: string }[];
}

export interface ConnectivityEventSink {
	push(event: ConnectivityEvent): void;
}

/** What the timeline shows for an outage that lasted `ms`: "2 min", "1 h 5 min", "40 s". */
export function outageDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds} s`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/**
 * Connects the monitor to the Activity events timeline (`activity/events.ts`): an outage that starts is a warning, one that
 * ends is a plain line. `<outageId>:<started|ended>` is the dedupe key, so a repeat is never a second row. Never throws:
 * `ActivityEventSink.push` does not.
 */
export function activityEventSink(
	sink: Pick<ActivityEventSink, "push">,
): ConnectivityEventSink {
	return {
		push(event) {
			const started = event.kind === "connectivity.outage.started";
			sink.push({
				at: event.at,
				kind: "outage",
				severity: started ? "warn" : "info",
				title: started
					? `${event.scopeName} offline`
					: `${event.scopeName} back after ${outageDuration(event.durationMs ?? event.at - event.startedAt)}`,
				detail:
					event.targets.length > 0
						? `Not answering: ${event.targets.map((t) => t.name).join(", ")}`
						: null,
				source: "connectivity",
				dedupeKey: `connectivity:${event.outageId}:${started ? "started" : "ended"}`,
			});
		},
	};
}
