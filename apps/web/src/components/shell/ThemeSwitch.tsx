import { Icon, type IconName } from "@/components/icons";
import { type ThemeChoice, useTheme } from "@/lib/theme";

const CHOICES: { id: ThemeChoice; label: string; icon: IconName }[] = [
	{ id: "auto", label: "Auto", icon: "monitor" },
	{ id: "light", label: "Light", icon: "sun" },
	{ id: "dark", label: "Dark", icon: "moon" },
];

/**
 * The theme choice as a menu row: Auto (follow the system), Light, Dark. A row of a menu, not an item: the buttons act
 * without closing it, as the Light / Dark pair did.
 */
export function ThemeSwitch() {
	const { choice, setChoice } = useTheme();
	return (
		<div className="menu-item cursor-default">
			<Icon name="sun" />
			<span>Theme</span>
			{/* biome-ignore lint/a11y/useSemanticElements: a span group avoids fieldset's default styling */}
			<span className="menu-seg" role="group" aria-label="Theme">
				{CHOICES.map(({ id, label, icon }) => (
					<button
						key={id}
						type="button"
						aria-label={label}
						aria-pressed={choice === id}
						onClick={() => setChoice(id)}
					>
						<Icon name={icon} />
					</button>
				))}
			</span>
		</div>
	);
}
