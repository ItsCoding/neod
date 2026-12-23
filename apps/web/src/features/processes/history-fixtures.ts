import type {
	HistoryBar,
	HistoryShare,
	HistoryUser,
	ProcessHistoryTop,
	ProcessTimeline,
} from "@neo/shared";

/** Neutral history for the tests of the History part. */

export function historyShare(
	share: string,
	over: Partial<HistoryShare> = {},
): HistoryShare {
	return {
		share,
		readBytes: 0,
		writeBytes: 0,
		requests: 0,
		neodChecks: 0,
		unnamedBytes: 0,
		unknownBytes: 0,
		unknownRequests: 0,
		likely: null,
		openPrograms: [],
		...over,
	};
}

export function historyUser(
	program: string,
	over: Partial<HistoryUser> = {},
): HistoryUser {
	return {
		app: { kind: "host", name: "Host", service: null },
		program,
		processes: 1,
		command: null,
		readBytes: 0,
		writeBytes: 0,
		netBytes: 0,
		minutes: 1,
		nas: [],
		...over,
	};
}

/** Half an hour that was seen whole. */
export function historyTop(
	over: Partial<ProcessHistoryTop> = {},
): ProcessHistoryTop {
	return {
		recordedMinutes: 30,
		recordedSeconds: 1800,
		shareSeconds: 1800,
		processSeconds: 1800,
		partialMinutes: 0,
		shares: [],
		users: [],
		...over,
	};
}

/** A bar that was seen whole. */
export function historyBar(
	from: number,
	minutes: number,
	over: Partial<HistoryBar> = {},
): HistoryBar {
	const seconds = minutes * 60;
	return {
		from,
		to: from + seconds * 1000,
		recordedMinutes: minutes,
		recordedSeconds: seconds,
		shareSeconds: seconds,
		processSeconds: seconds,
		partialMinutes: 0,
		diskBytes: 0,
		shares: [],
		...over,
	};
}

export const barShare = (
	share: string,
	over: Partial<HistoryBar["shares"][number]> = {},
): HistoryBar["shares"][number] => ({
	share,
	namedBytes: 0,
	unnamedBytes: 0,
	unknownBytes: 0,
	namedRequests: 0,
	unnamedRequests: 0,
	unknownRequests: 0,
	...over,
});

export const timeline = (
	bars: HistoryBar[],
	start: number | null = bars[0]?.from ?? null,
): ProcessTimeline => ({ start, bars });
