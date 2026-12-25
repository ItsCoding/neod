// The bell and the repeat sign of a to-do, the same wherever one is listed: table, to-do list, cards, calendar and tile.
import { asReminder, repeatWords } from "@neo/shared";
import { Icon } from "@/components/icons";
import "./reminder-signs.css";

/** `value` is the cell of the reminder column, whatever it holds. Nothing for a to-do without either. */
export function ReminderSigns({ value }: { value: unknown }) {
	const known = asReminder(value);
	if (!known?.remind && !known?.repeat) return null;
	const words = known.repeat ? repeatWords(known.repeat) : "";
	const repeats = words ? `Repeats ${words}` : "Repeats";
	return (
		<span className="db-signs">
			{known.remind ? (
				<span aria-label="Reminder" role="img" title="Reminder">
					<Icon name="bell" size="xs" />
				</span>
			) : null}
			{known.repeat ? (
				<span aria-label={repeats} role="img" title={repeats}>
					<Icon name="repeat" size="xs" />
				</span>
			) : null}
		</span>
	);
}
