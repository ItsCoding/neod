import clsx from "clsx";
import { Icon, type IconName } from "@/components/icons";
import { useControllable } from "@/lib/hooks";

export type SegmentedOption = {
	value: string;
	label?: string;
	icon?: IconName;
	count?: number | string;
};

/** Small segmented control (single choice). Icon-only options need a `label` for assistive tech via `title`. */
export function Segmented({
	options,
	value,
	defaultValue,
	onValueChange,
	size,
	block,
	label = "Options",
}: {
	options: SegmentedOption[];
	value?: string;
	defaultValue?: string;
	onValueChange?: (value: string) => void;
	size?: "md";
	block?: boolean;
	label?: string;
}) {
	const [current, set] = useControllable(
		value,
		defaultValue ?? options[0]?.value ?? "",
		onValueChange,
	);
	return (
		// biome-ignore lint/a11y/useSemanticElements: a div group avoids fieldset's default styling
		<div
			className={clsx("seg", size === "md" && "seg-md", block && "seg-block")}
			role="group"
			aria-label={label}
		>
			{options.map((o) => (
				<button
					key={o.value}
					type="button"
					aria-pressed={o.value === current}
					aria-label={o.label ? undefined : o.value}
					onClick={() => set(o.value)}
				>
					{o.icon ? <Icon name={o.icon} /> : null}
					{o.label}
					{o.count !== undefined ? <em>{o.count}</em> : null}
				</button>
			))}
		</div>
	);
}
