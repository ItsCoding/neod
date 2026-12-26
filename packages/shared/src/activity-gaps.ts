// The stored history of a box has holes (it was away, or the panel could not reach it). The chart places points by their
// number and breaks a line only at a null, so a hole has to be written into the list as empty steps or it is closed up.

/** No more empty steps than this for one hole, so that a wrong clock cannot make a list without end. */
const MAX_EMPTY = 4000;

/**
 * `points` (oldest first) with the holes filled: where two points are more than two steps apart, the steps between them
 * are null, and so are the steps after the last point up to `now`. Points closer than that are left as they are: a
 * sampler's rows are 60 to 90 seconds apart when the step is 60.
 */
export function withGaps<T extends { at: number }>(
	points: readonly T[],
	stepMs: number,
	now: number,
): (T | null)[] {
	const out: (T | null)[] = [];
	const empty = (count: number) => {
		for (let i = 0; i < Math.min(count, MAX_EMPTY); i++) out.push(null);
	};
	let last: number | null = null;
	for (const point of points) {
		if (last !== null && point.at - last > 2 * stepMs)
			empty(Math.floor((point.at - last) / stepMs) - 1);
		out.push(point);
		last = point.at;
	}
	if (last !== null && now - last > 2 * stepMs)
		empty(Math.floor((now - last) / stepMs));
	return out;
}
