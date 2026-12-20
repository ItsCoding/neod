import type { MetricsDriver } from "../ports.js";
import { seedSample } from "./seed.js";

// Wall time, but never a repeat or a step back, so consecutive samples strictly increase.
function monotonicClock(now: () => number = Date.now): () => number {
	let last = Number.NEGATIVE_INFINITY;
	return () => {
		last = Math.max(now(), last + 1);
		return last;
	};
}

export function createMockMetrics(
	clock: () => number = monotonicClock(),
): MetricsDriver {
	return {
		async sample() {
			return seedSample(clock());
		},
	};
}
