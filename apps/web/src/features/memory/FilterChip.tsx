import { Icon } from "@/components/icons";
import { Menu } from "@/components/ui/menu";
import { visible } from "./safe-text";

/** A filter of a Memory screen: the chosen value on the chip, "" the first option. */
export function FilterChip({
	value,
	options,
	onPick,
}: {
	value: string;
	options: [string, string][];
	onPick: (value: string) => void;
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
				<button type="button" className={value ? "chip is-active" : "chip"}>
					{visible(label)}
					<Icon name="chevron-down" size="xs" />
				</button>
			}
		/>
	);
}
