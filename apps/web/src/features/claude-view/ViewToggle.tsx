import type { ViewChoice } from "./view-choice";

/** Chat or Terminal for a session that runs Claude Code: two buttons, the pressed one is the view shown. */
export function ViewToggle({
	value,
	onChange,
}: {
	value: ViewChoice;
	onChange: (value: ViewChoice) => void;
}) {
	return (
		// biome-ignore lint/a11y/useSemanticElements: a fieldset draws a border and a legend; this is a segmented control
		<div className="cv-vt" role="group" aria-label="View">
			{(["chat", "terminal"] as const).map((choice) => (
				<button
					key={choice}
					type="button"
					className="cv-vt-b"
					aria-pressed={value === choice}
					onClick={() => onChange(choice)}
				>
					{choice === "chat" ? "Chat" : "Terminal"}
				</button>
			))}
		</div>
	);
}
