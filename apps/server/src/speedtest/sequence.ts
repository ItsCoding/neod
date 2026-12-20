// Cloudflare's default measurement list (`measurements` in `src/config/defaultConfig.ts` of cloudflare/speedtest, MIT), without
// its latency steps: neo's engine probes the idle latency once up front and probes under load in parallel with each set.
// Sets run in this order and one after the other; a direction whose requests have lasted a second is skipped from then on.

export interface SequenceStep {
	dir: "down" | "up";
	bytes: number;
	count: number;
	/** The first, small download only estimates the line: it does not need the minimum duration. */
	bypassMinDuration?: true;
}

export const SEQUENCE: readonly SequenceStep[] = [
	{ dir: "down", bytes: 1e5, count: 1, bypassMinDuration: true },
	{ dir: "down", bytes: 1e5, count: 9 },
	{ dir: "down", bytes: 1e6, count: 8 },
	{ dir: "up", bytes: 1e5, count: 8 },
	{ dir: "up", bytes: 1e6, count: 6 },
	{ dir: "down", bytes: 1e7, count: 6 },
	{ dir: "up", bytes: 1e7, count: 4 },
	{ dir: "down", bytes: 2.5e7, count: 4 },
	{ dir: "up", bytes: 2.5e7, count: 4 },
	{ dir: "down", bytes: 1e8, count: 3 },
	{ dir: "up", bytes: 5e7, count: 3 },
	{ dir: "down", bytes: 2.5e8, count: 2 },
];
