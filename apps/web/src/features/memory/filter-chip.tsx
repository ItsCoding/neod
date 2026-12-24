import { Icon } from "@/components/icons";
import { Menu } from "@/components/ui/menu";
import { visible } from "./safe-text";

/** A filter of a list: what is chosen, and a menu of the others. */
export function FilterChip({
	value,
	options,
	onPick,
	unset = "",
}: {
	value: string;
	options: [string, string][];
	onPick: (value: string) => void;
	/** The value that filters nothing. */
	unset?: string;
}) {
	const current = options.find(([v]) => v === value) ?? options[0];
	const label = current?.[1] ?? "";
	return (
		<Menu
			label={label}
			items={options.map(([v, l]) => ({
				label: l,
				checked: v === value,
				onSelect: () => onPick(v),
			}))}
			trigger={
				<button
					type="button"
					className={value === unset ? "chip" : "chip is-active"}
				>
					{visible(label)}
					<Icon name="chevron-down" size="xs" />
				</button>
			}
		/>
	);
}
