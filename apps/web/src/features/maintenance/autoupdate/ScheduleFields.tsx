import { AutoUpdateSchedule } from "@neo/shared";
import type { ReactNode } from "react";
import { Chip } from "@/components/ui/badge";
import { Field, Input } from "@/components/ui/fields";

/** Monday first on the page; the data is 0 = Sunday. */
const DAYS: { value: number; label: string }[] = [
	{ value: 1, label: "Mon" },
	{ value: 2, label: "Tue" },
	{ value: 3, label: "Wed" },
	{ value: 4, label: "Thu" },
	{ value: 5, label: "Fri" },
	{ value: 6, label: "Sat" },
	{ value: 0, label: "Sun" },
];

const whole = (text: string, min: number, max: number): number | null => {
	if (!/^\d+$/.test(text.trim())) return null;
	const n = Number(text);
	return n >= min && n <= max ? n : null;
};

/** What the owner has typed: numbers stay text until they are checked. */
export interface ScheduleDraft {
	everyDays: string;
	at: string;
	weekdays: number[];
}

export const draftOfSchedule = (s: AutoUpdateSchedule): ScheduleDraft => ({
	everyDays: String(s.everyDays),
	at: s.at,
	weekdays: s.weekdays ?? [],
});

export const everyDaysError = (draft: ScheduleDraft) =>
	whole(draft.everyDays, 1, 30) === null ? "Use 1 to 30 days" : undefined;
export const timeError = (draft: ScheduleDraft) =>
	AutoUpdateSchedule.shape.at.safeParse(draft.at).success
		? undefined
		: "Use HH:MM";

/** The schedule, or null while a field is not valid. No day chosen leaves `weekdays` out. */
export function parseSchedule(draft: ScheduleDraft): AutoUpdateSchedule | null {
	const everyDays = whole(draft.everyDays, 1, 30);
	if (everyDays === null || timeError(draft)) return null;
	return {
		everyDays,
		at: draft.at,
		...(draft.weekdays.length > 0
			? { weekdays: [...draft.weekdays].sort((a, b) => a - b) }
			: {}),
	};
}

export const windowError = (text: string) =>
	whole(text, 30, 360) === null ? "Use 30 to 360 minutes" : undefined;
export const parseWindow = (text: string): number | null =>
	whole(text, 30, 360);

/** Every N days, the time of day and the weekday chips. `id` makes the ids of the inputs unique on a page. */
export function ScheduleFields({
	id,
	draft,
	onChange,
	afterTime,
}: {
	id: string;
	draft: ScheduleDraft;
	onChange: (next: ScheduleDraft) => void;
	/** Another field of the same grid row (the window). */
	afterTime?: ReactNode;
}) {
	const daysError = everyDaysError(draft);
	const atError = timeError(draft);
	return (
		<>
			<Field
				label="Every (days)"
				htmlFor={`${id}-days`}
				error={daysError}
				className="au-f"
			>
				<Input
					id={`${id}-days`}
					type="number"
					inputMode="numeric"
					min={1}
					max={30}
					value={draft.everyDays}
					invalid={daysError !== undefined}
					onChange={(e) => onChange({ ...draft, everyDays: e.target.value })}
				/>
			</Field>
			<Field
				label="Time"
				htmlFor={`${id}-at`}
				help="Time of day on the host."
				error={atError}
				className="au-f"
			>
				<Input
					id={`${id}-at`}
					type="time"
					value={draft.at}
					invalid={atError !== undefined}
					onChange={(e) => onChange({ ...draft, at: e.target.value })}
				/>
			</Field>
			{afterTime}
			<Field
				label="Days of the week"
				optional
				help="No day chosen: any day the interval allows."
				className="au-f au-f-wide"
			>
				{/* biome-ignore lint/a11y/useSemanticElements: a div group avoids fieldset's default styling */}
				<div className="chips" role="group" aria-label="Days of the week">
					{DAYS.map((d) => (
						<Chip
							key={d.value}
							pressed={draft.weekdays.includes(d.value)}
							onClick={() =>
								onChange({
									...draft,
									weekdays: draft.weekdays.includes(d.value)
										? draft.weekdays.filter((x) => x !== d.value)
										: [...draft.weekdays, d.value],
								})
							}
						>
							{d.label}
						</Chip>
					))}
				</div>
			</Field>
		</>
	);
}

/** The window in minutes (30 to 360). */
export function WindowField({
	id,
	text,
	onChange,
}: {
	id: string;
	text: string;
	onChange: (next: string) => void;
}) {
	const error = windowError(text);
	return (
		<Field
			label="Window (minutes)"
			htmlFor={id}
			help="A run that has not started this long after the time waits for the next slot."
			error={error}
			className="au-f"
		>
			<Input
				id={id}
				type="number"
				inputMode="numeric"
				min={30}
				max={360}
				value={text}
				invalid={error !== undefined}
				onChange={(e) => onChange(e.target.value)}
			/>
		</Field>
	);
}
