import clsx from "clsx";
import { Icon } from "@/components/icons";
import type { ViewChoice } from "./view-choice";

const CHOICES = [
	{ choice: "chat", label: "Chat", icon: "message-square" },
	{ choice: "terminal", label: "Terminal", icon: "terminal" },
] as const;

/** Chat or Terminal for a session that runs Claude Code: two buttons, the pressed one is the view shown. */
export function ViewToggle({
	value,
	onChange,
	iconOnly = false,
}: {
	value: ViewChoice;
	onChange: (value: ViewChoice) => void;
	/** The phone header's: pictures, each named all the same, so that the session's name keeps the room. */
	iconOnly?: boolean;
}) {
	return (
		// biome-ignore lint/a11y/useSemanticElements: a fieldset draws a border and a legend; this is a segmented control
		<div
			className={clsx("cv-vt", iconOnly && "is-icons")}
			role="group"
			aria-label="View"
		>
			{CHOICES.map(({ choice, label, icon }) => (
				<button
					key={choice}
					type="button"
					className="cv-vt-b"
					aria-label={iconOnly ? label : undefined}
					aria-pressed={value === choice}
					onClick={() => onChange(choice)}
				>
					{iconOnly ? <Icon name={icon} size="sm" /> : label}
				</button>
			))}
		</div>
	);
}
