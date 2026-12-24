import clsx from "clsx";
import { type KeyboardEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import { dayOfInstant } from "./model";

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

const addDays = (day: string, count: number): string => {
	const d = new Date(`${day}T12:00:00`);
	d.setDate(d.getDate() + count);
	return dayOfInstant(d.getTime());
};

const addMonths = (day: string, count: number): string => {
	const [y = 0, m = 1] = day.split("-").map(Number);
	const d = new Date(y, m - 1 + count, 1, 12);
	return dayOfInstant(d.getTime());
};

const spoken = (day: string) => {
	const [y = 0, m = 1, d = 1] = day.split("-").map(Number);
	return `${d} ${MONTHS[m - 1]} ${y}`;
};

/** A month to pick a day from: one tab stop, the arrows move by days and weeks. */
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
	const month = focus.slice(0, 7);
	const first = new Date(`${month}-01T12:00:00`);
	const start = addDays(`${month}-01`, -((first.getDay() + 6) % 7));
	const days = Array.from({ length: 42 }, (_, i) => addDays(start, i));

	const move = (event: KeyboardEvent<HTMLDivElement>) => {
		const step = {
			ArrowLeft: -1,
			ArrowRight: 1,
			ArrowUp: -7,
			ArrowDown: 7,
		}[event.key];
		if (!step) return;
		event.preventDefault();
		const next = addDays(focus, step);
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
				<b>{`${MONTHS[first.getMonth()]} ${first.getFullYear()}`}</b>
				<Button
					aria-label="Next month"
					icon="chevron-right"
					iconOnly
					onClick={() => setFocus(addMonths(focus, 1))}
					size="sm"
					variant="ghost"
				/>
			</div>
			{/* biome-ignore lint/a11y/noStaticElementInteractions: the keys come from the day buttons inside */}
			<div className="db-days" onKeyDown={move}>
				{WEEK.map((d) => (
					<span aria-hidden="true" className="db-dow" key={d}>
						{d}
					</span>
				))}
				{days.map((day) => (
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
						key={day}
						onClick={() => onPick(day)}
						tabIndex={day === focus ? 0 : -1}
						type="button"
					>
						{Number(day.slice(8))}
					</button>
				))}
			</div>
		</div>
	);
}
