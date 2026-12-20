// Counters to rates. The kernel's counters only rise; one that went backwards belongs to something that was recreated, so its
// rate for that interval is 0 (never negative) and the caller re-baselines on the new reading.

/** Bytes (or any unit) per second between two readings of a cumulative counter. */
export function perSecond(
	before: number,
	after: number,
	seconds: number,
): number {
	return seconds > 0 && after >= before && Number.isFinite(after - before)
		? (after - before) / seconds
		: 0;
}

/** A share of the whole host (all CPUs = 100) from CPU microseconds used over `seconds`. */
export function cpuPctOfHost(
	deltaUsec: number,
	seconds: number,
	cpuCount: number,
): number {
	if (!(seconds > 0) || !(cpuCount > 0) || !(deltaUsec > 0)) return 0;
	return Math.min(100, (deltaUsec / (seconds * 1e6 * cpuCount)) * 100);
}

/** Nanoseconds of CPU (libvirt's `cpu.time`) as a share of the whole host. */
export function cpuPctOfHostNs(
	deltaNs: number,
	seconds: number,
	cpuCount: number,
): number {
	return cpuPctOfHost(deltaNs / 1000, seconds, cpuCount);
}
