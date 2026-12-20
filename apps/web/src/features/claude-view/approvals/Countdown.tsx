import { useEffect, useState } from "react";

/** The clock of the page, ticking once a second while `active`. */
export function useNow(active = true): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1_000);
		return () => clearInterval(timer);
	}, [active]);
	return now;
}

export const clockText = (ms: number): string => {
	const total = Math.max(0, Math.ceil(ms / 1_000));
	return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

/** How long neo's card still waits before Claude Code shows its own dialog. */
export function Countdown({
	deadline,
	now,
}: {
	deadline: number;
	now: number;
}) {
	return (
		<span className="cv-countdown grow">
			{`Claude Code shows its own dialog in ${clockText(deadline - now)}`}
		</span>
	);
}
