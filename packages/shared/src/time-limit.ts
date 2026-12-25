/**
 * Whether a limit of `spanMs`, set to run out at `until`, still runs at `now`. One that would run for longer than its whole span
 * was set while the clock was ahead: it has run out, or it would hold until the clock got there.
 */
export const stillRuns = (
	until: number,
	now: number,
	spanMs: number,
): boolean => now < until && until - now <= spanMs;
