// The bell and the repeat sign of a to-do, the same wherever one is listed: table, to-do list, cards, calendar and tile.
import { asReminder, repeatWords } from "@neo/shared";
import { Icon } from "@/components/icons";
import "./reminder-signs.css";

/** What the signs say, for a place whose words are read in one piece. `value` is the cell of the reminder column. */
export function reminderSignWords(value: unknown): string[] {
	const known = asReminder(value);
	const words = known?.repeat ? repeatWords(known.repeat) : "";
	return [
		known?.remind ? "Reminder" : "",
		known?.repeat ? (words ? `Repeats ${words}` : "Repeats") : "",
	];
}

/** `value` is the cell of the reminder column, whatever it holds. Nothing for a to-do without either. */
export function ReminderSigns({ value }: { value: unknown }) {
	const [remind, repeats] = reminderSignWords(value);
	if (!remind && !repeats) return null;
	return (
		<span className="db-signs">
			{remind ? (
				<span aria-label={remind} role="img" title={remind}>
					<Icon name="bell" size="xs" />
				</span>
			) : null}
			{repeats ? (
				<span aria-label={repeats} role="img" title={repeats}>
					<Icon name="repeat" size="xs" />
				</span>
			) : null}
		</span>
	);
}
