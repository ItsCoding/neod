// The arithmetic of the speed measurement: three runs make one number, the load others put on the machine while we
// measured, and how many pieces 5 hours are enough for.

/** Processor time spent by the whole machine, in ticks of 1/100 s, from the text of /proc/stat. */
export const cpuTicks = (stat) => {
	const [user, nice, system, , , irq, softirq, steal] = stat
		.split("\n")[0]
		.trim()
		.split(/\s+/)
		.slice(1)
		.map(Number);
	return { busy: user + nice + system + irq + softirq + steal };
};

/**
 * How many processors others kept busy between two readings of `cpuTicks`: what the machine spent beyond our own
 * `ownSeconds`, over `wallSeconds`.
 */
export const outsideCpus = (before, after, ownSeconds, wallSeconds) => {
	const others = (after.busy - before.busy) / 100 - ownSeconds;
	return Math.round(Math.max(0, others / wallSeconds) * 100) / 100;
};

const spreadOf = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	const median = sorted[Math.floor(sorted.length / 2)];
	const [min, max] = [sorted[0], sorted.at(-1)];
	const spreadPercent =
		median === 0 ? 0 : Math.round(((max - min) / median) * 1000) / 10;
	return { median, min, max, spreadPercent };
};

/**
 * Per model, from runs of `{ model, turn, values }`: each value's middle, least, most and spread (most minus least, in
 * percent of the middle), and the names of the values whose runs differ by more than 10 %.
 */
export const summarise = (runs) =>
	Object.fromEntries(
		[...new Set(runs.map((run) => run.model))].map((model) => {
			const own = runs.filter((run) => run.model === model);
			const summary = { runs: own.length, unstable: [] };
			for (const name of Object.keys(own[0].values)) {
				summary[name] = spreadOf(own.map((run) => run.values[name]));
				if (summary[name].spreadPercent > 10) summary.unstable.push(name);
			}
			return [model, summary];
		}),
	);

/** Of `rest` pieces still to embed, as many as `hours` allow at `perSecond`. */
export const realNew = (rest, perSecond, hours = 5) =>
	Math.min(rest, Math.floor(perSecond * hours * 3600));
