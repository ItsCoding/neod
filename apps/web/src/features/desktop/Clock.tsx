import { useEffect, useState } from "react";
import { formatDateTime, formatDayClock } from "@/lib/format";

/** "Sun 25 Oct 18:42" in the browser's locale. */
export const formatClock = formatDayClock;

const systemNow = () => new Date();

/** The menu bar clock, ticking on the minute. */
export function Clock({ now = systemNow }: { now?: () => Date }) {
	const [date, setDate] = useState(now);
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout>;
		const tick = () => {
			const current = now();
			setDate(current);
			// Wake up at the next full minute instead of polling every second.
			timer = setTimeout(
				tick,
				60_000 - (current.getSeconds() * 1000 + current.getMilliseconds()) + 50,
			);
		};
		tick();
		return () => clearTimeout(timer);
	}, [now]);
	return (
		<time
			className="wm-clock"
			dateTime={date.toISOString()}
			title={formatDateTime(date)}
		>
			{formatClock(date)}
		</time>
	);
}
