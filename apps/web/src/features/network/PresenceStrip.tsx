import type { LanPresence, PresenceInterval } from "@neo/shared";

export const STRIP_DAYS = 30;
const DAY_MS = 86_400_000;

export type DayShare = {
	from: number;
	to: number;
	/** The online share of the part of the day that was observed (0..1); null when the day was not observed at all. */
	share: number | null;
};

/**
 * The last `days` days as rolling 24 hour columns that end at `now`, with the share of each that the device was online. Time before the
 * first interval was not observed (the device was not known yet); the first, partial day counts only what was observed.
 */
export function dayShares(
	intervals: readonly PresenceInterval[],
	now: number,
	days = STRIP_DAYS,
): DayShare[] {
	const firstSeen = intervals.reduce(
		(min, i) => Math.min(min, i.from),
		Number.POSITIVE_INFINITY,
	);
	return Array.from({ length: days }, (_, k) => {
		const to = now - (days - 1 - k) * DAY_MS;
		const from = to - DAY_MS;
		const observedFrom = Math.max(from, firstSeen);
		if (observedFrom >= to) return { from, to, share: null };
		let online = 0;
		for (const i of intervals) {
			const start = Math.max(i.from, observedFrom);
			const end = Math.min(i.to ?? now, to);
			if (end > start) online += end - start;
		}
		return { from, to, share: Math.min(1, online / (to - observedFrom)) };
	});
}

const W = 300;
const H = 40;
const GAP = 2;

/** `97 %`, `100 %`; under a tenth of a percent still says `<1 %` rather than 0. */
export const percent = (share: number) =>
	share > 0 && share < 0.005 ? "<1 %" : `${Math.round(share * 100)} %`;

/**
 * The 30 day online timeline of a device: one column per day, filled by the share of the day the device was online, and the uptime
 * of the observed time as text. Plain SVG.
 */
export function PresenceStrip({
	presence,
	now,
}: {
	presence: LanPresence;
	now: number;
}) {
	const columns = dayShares(presence.intervals, now);
	const colW = (W - GAP * (STRIP_DAYS - 1)) / STRIP_DAYS;
	const summary =
		presence.uptime === null
			? "Not observed yet"
			: `${percent(presence.uptime)} online over the last ${STRIP_DAYS} days`;
	return (
		<div className="net-strip">
			<svg
				viewBox={`0 0 ${W} ${H}`}
				role="img"
				aria-label={`Online per day, last ${STRIP_DAYS} days. ${summary}`}
				preserveAspectRatio="none"
			>
				{columns.map((c, i) => {
					const x = i * (colW + GAP);
					const h = c.share === null ? 0 : Math.max(2, c.share * H);
					return (
						<g key={c.to} data-day={i} data-share={c.share ?? "none"}>
							<rect
								className="net-strip-track"
								x={x}
								y={0}
								width={colW}
								height={H}
								rx={1.5}
								data-observed={c.share !== null}
							/>
							{c.share !== null && c.share > 0 ? (
								<rect
									className="net-strip-on"
									x={x}
									y={H - h}
									width={colW}
									height={h}
									rx={1.5}
								/>
							) : null}
						</g>
					);
				})}
			</svg>
			<div className="net-strip-cap muted t12">
				<span>{STRIP_DAYS} days ago</span>
				<span>today</span>
			</div>
			<p className="net-strip-sum">{summary}</p>
		</div>
	);
}
