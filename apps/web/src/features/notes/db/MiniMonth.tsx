import { addDays } from "@neo/shared";
import clsx from "clsx";
import { type KeyboardEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import { formatPlainDay } from "@/lib/format";
import { firstDayOfWeek } from "./views/calendar-model";

/** From Monday. */
const WEEK = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
const MONTHS = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
];

// Plain days only, reckoned in UTC: the zone of the device has no say.
const noonOf = (day: string) => new Date(`${day}T12:00:00Z`);

const addMonths = (day: string, count: number): string => {
	const [y = 0, m = 1] = day.split("-").map(Number);
	return new Date(Date.UTC(y, m - 1 + count, 1)).toISOString().slice(0, 10);
};

const spoken = (day: string) =>
	formatPlainDay(
		day,
		{ day: "numeric", month: "long", year: "numeric" },
		() => {
			const [y = 0, m = 1, d = 1] = day.split("-").map(Number);
			return `${d} ${MONTHS[m - 1]} ${y}`;
		},
	);

/** The same day of another month, or its last one. */
const sameDay = (day: string, months: number): string => {
	const [y = 0, m = 1, d = 1] = day.split("-").map(Number);
	const last = new Date(Date.UTC(y, m + months, 0)).getUTCDate();
	return new Date(Date.UTC(y, m - 1 + months, Math.min(d, last)))
		.toISOString()
		.slice(0, 10);
};

/** 0 is the day a week starts with, as the calendar has it. */
const weekday = (day: string) =>
	(noonOf(day).getUTCDay() + 7 - (firstDayOfWeek(navigator.language) % 7)) % 7;

/**
 * A month to pick a day from, as a grid: one tab stop, the arrows move by days and weeks, Home and End to the ends of
 * the week, Page up and down by months.
 */
export function MiniMonth({
	value,
	today,
	onPick,
}: {
	value: string | undefined;
	today: string;
	onPick(day: string): void;
}) {
	const [focus, setFocus] = useState(value ?? today);
	const from = firstDayOfWeek(navigator.language) - 1;
	const headings = [...WEEK.slice(from), ...WEEK.slice(0, from)];
	const month = focus.slice(0, 7);
	const first = noonOf(`${month}-01`);
	const start = addDays(`${month}-01`, -weekday(`${month}-01`));
	const days = Array.from({ length: 42 }, (_, i) => addDays(start, i));

	const move = (event: KeyboardEvent<HTMLDivElement>) => {
		const steps: Record<string, () => string> = {
			ArrowLeft: () => addDays(focus, -1),
			ArrowRight: () => addDays(focus, 1),
			ArrowUp: () => addDays(focus, -7),
			ArrowDown: () => addDays(focus, 7),
			Home: () => addDays(focus, -weekday(focus)),
			End: () => addDays(focus, 6 - weekday(focus)),
			PageUp: () => sameDay(focus, -1),
			PageDown: () => sameDay(focus, 1),
		};
		const next = steps[event.key]?.();
		if (!next) return;
		event.preventDefault();
		setFocus(next);
		const box = event.currentTarget;
		requestAnimationFrame(() =>
			box.querySelector<HTMLElement>(`[data-day="${next}"]`)?.focus(),
		);
	};

	return (
		<div className="db-month">
			<div className="db-month-head">
				<Button
					aria-label="Previous month"
					icon="chevron-left"
					iconOnly
					onClick={() => setFocus(addMonths(focus, -1))}
					size="sm"
					variant="ghost"
				/>
				<b>{`${MONTHS[first.getUTCMonth()]} ${first.getUTCFullYear()}`}</b>
				<Button
					aria-label="Next month"
					icon="chevron-right"
					iconOnly
					onClick={() => setFocus(addMonths(focus, 1))}
					size="sm"
					variant="ghost"
				/>
			</div>
			{/* biome-ignore lint/a11y/useSemanticElements: a grid of buttons, not a table of data */}
			<div
				aria-label={`${MONTHS[first.getUTCMonth()]} ${first.getUTCFullYear()}`}
				className="db-days"
				onKeyDown={move}
				role="grid"
				tabIndex={-1}
			>
				{/* biome-ignore lint/a11y/useSemanticElements: see above */}
				{/* biome-ignore lint/a11y/useFocusableInteractive: the days inside take the focus */}
				<div className="db-week" role="row">
					{headings.map((d) => (
						// biome-ignore lint/a11y/useSemanticElements: see above
						// biome-ignore lint/a11y/useFocusableInteractive: a heading, not a stop
						<span className="db-dow" key={d} role="columnheader">
							{d}
						</span>
					))}
				</div>
				{[0, 1, 2, 3, 4, 5].map((week) => (
					// biome-ignore lint/a11y/useSemanticElements: see above
					// biome-ignore lint/a11y/useFocusableInteractive: the days inside take the focus
					<div className="db-week" key={week} role="row">
						{days.slice(week * 7, week * 7 + 7).map((day) => (
							// biome-ignore lint/a11y/useSemanticElements: see above
							// biome-ignore lint/a11y/useFocusableInteractive: its button does
							<span className="db-week" key={day} role="gridcell">
								<button
									aria-current={day === today ? "date" : undefined}
									aria-label={spoken(day)}
									aria-pressed={day === value}
									className={clsx(
										"db-day",
										day.slice(0, 7) !== month && "is-outside",
									)}
									data-autofocus={day === focus || undefined}
									data-day={day}
									onClick={() => onPick(day)}
									tabIndex={day === focus ? 0 : -1}
									type="button"
								>
									{Number(day.slice(8))}
								</button>
							</span>
						))}
					</div>
				))}
			</div>
		</div>
	);
}
