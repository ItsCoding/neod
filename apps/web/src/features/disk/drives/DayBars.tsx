import { type DriveDay, formatWritten } from "@neo/shared";
import { type KeyboardEvent, useState } from "react";
import { barName, dayWords, niceMax, writtenText } from "./health-format";

/**
 * "Written per day" of the last 30 days: bars that are read with the mouse, a finger or the arrow keys, and the same numbers
 * as a table.
 */
export function DayBars({
	days,
	away,
}: {
	/** Oldest first; the last one is today so far. */
	days: readonly DriveDay[];
	/** The box does not answer. */
	away: boolean;
}) {
	const [asTable, setAsTable] = useState(false);
	const [shown, setShown] = useState<number | null>(null);
	const [last, setLast] = useState<number | null>(null);
	const [said, setSaid] = useState("");
	const count = days.length;
	if (count === 0) return null;
	const max = niceMax(
		Math.max(1e9, ...days.map((d) => d.writtenBytes ?? 0)) / 1e9,
	);
	const at = Math.min(last ?? count - 1, count - 1);
	const textOf = (i: number) => `${barName(days, i)}: ${writtenText(days[i])}`;
	const show = (i: number) => {
		setShown(i);
		setLast(i);
	};
	const onKeyDown = (event: KeyboardEvent) => {
		const to =
			event.key === "Home"
				? 0
				: event.key === "End"
					? count - 1
					: event.key === "ArrowLeft"
						? Math.max(0, at - 1)
						: event.key === "ArrowRight"
							? Math.min(count - 1, at + 1)
							: null;
		if (to === null) return;
		event.preventDefault();
		show(to);
		setSaid(textOf(to));
	};
	const counted = days.slice(0, -1).filter((d) => d.writtenBytes !== null);
	const today = days[count - 1]?.writtenBytes ?? null;
	return (
		<figure className="drv-chart">
			<figcaption>
				<b>Written per day</b>
				<span>last 30 days</span>
				<button
					type="button"
					className="btn-link drv-astable"
					onClick={() => setAsTable(!asTable)}
				>
					{asTable ? "Show as chart" : "Show as table"}
				</button>
			</figcaption>
			{asTable ? (
				// biome-ignore lint/a11y/useSemanticElements: a scrolling region a keyboard can reach
				<div
					className="drv-tablebox"
					// biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls
					tabIndex={0}
					role="region"
					aria-label="Written per day, table"
				>
					<table className="tbl compact" aria-label="Written per day">
						<thead>
							<tr>
								<th scope="col">Day</th>
								<th scope="col" className="r">
									Written
								</th>
							</tr>
						</thead>
						<tbody>
							{days
								.map((d, i) => (
									<tr key={d.day}>
										<td>{barName(days, i)}</td>
										<td className="r num">{writtenText(d)}</td>
									</tr>
								))
								.reverse()}
						</tbody>
					</table>
				</div>
			) : (
				<>
					<div className="drv-plot">
						<div className="drv-y" aria-hidden="true">
							<span>{formatWritten(max * 1e9)}</span>
							<span>{formatWritten((max / 2) * 1e9)}</span>
							<span>0</span>
						</div>
						{/* biome-ignore lint/a11y/useSemanticElements: a chart, not a form group */}
						<div
							className="drv-bars"
							// biome-ignore lint/a11y/noNoninteractiveTabindex: the arrow keys read the days
							tabIndex={0}
							role="group"
							aria-label="Bar chart of written per day. Use the left and right arrow keys to read each day."
							onKeyDown={onKeyDown}
							onFocus={() => show(at)}
							onBlur={() => setShown(null)}
							onPointerLeave={(event) => {
								// a finger leaves when it is lifted: what it read stays
								if (event.pointerType === "mouse") setShown(null);
							}}
						>
							{days.map((d, i) => (
								<span
									key={d.day}
									className={shown === i ? "drv-col on" : "drv-col"}
									onPointerEnter={() => show(i)}
									onPointerDown={() => show(i)}
								>
									{d.writtenBytes === null ? (
										<i className="none" />
									) : (
										<i
											className={i === count - 1 ? "today" : undefined}
											style={{
												height: `${d.writtenBytes ? Math.max(1.5, (d.writtenBytes / 1e9 / max) * 100) : 0}%`,
											}}
										/>
									)}
								</span>
							))}
							{shown === null ? null : (
								<span
									className="drv-tip"
									style={{
										left: `clamp(68px, ${((shown + 0.5) / count) * 100}%, calc(100% - 68px))`,
									}}
								>
									{textOf(shown)}
								</span>
							)}
						</div>
					</div>
					<div className="drv-x" aria-hidden="true">
						<span>{dayWords(days[0]?.day ?? "")}</span>
						<span>
							{dayWords(days[Math.floor((count - 1) / 2)]?.day ?? "")}
						</span>
						<span>Today</span>
					</div>
					<p className="drv-legend">
						{counted.length < count - 1
							? "Grey dashes: days neod has not counted. "
							: ""}
						{today !== null
							? "The lighter last bar is today so far."
							: away
								? "Today is not counted: the box is off."
								: "Today is not counted yet."}
					</p>
				</>
			)}
			<span className="sr-only" role="status">
				{said}
			</span>
		</figure>
	);
}
