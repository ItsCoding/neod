import type { MetricsDriver } from "../ports.js";
import { readHostSample } from "./proc.js";
import type { CounterSnapshot } from "./rates.js";

export interface RealMetricsOptions {
	/** Filesystem root holding proc/ and sys/. Defaults to "/". */
	root?: string;
	/** Epoch ms for each sample. Defaults to Date.now. */
	clock?: () => number;
}

/** The real MetricsDriver: each sample is a rate against the previous read. */
export function createRealMetrics(
	options: RealMetricsOptions = {},
): MetricsDriver {
	const root = options.root ?? "/";
	const clock = options.clock ?? Date.now;
	let previous: CounterSnapshot | undefined;
	return {
		async sample() {
			const { sample, counters } = await readHostSample(
				root,
				previous,
				clock(),
			);
			previous = counters;
			return sample;
		},
	};
}
