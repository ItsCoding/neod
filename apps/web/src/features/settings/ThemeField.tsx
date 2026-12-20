import { Field } from "@/components/ui/fields";
import { Segmented } from "@/components/ui/segmented";
import { type ThemeChoice, useTheme } from "@/lib/theme";

/** Theme: Auto follows the system's light or dark; Light and Dark stay as chosen. Kept in this browser. */
export function ThemeField() {
	const { choice, setChoice } = useTheme();
	return (
		<Field
			label="Theme"
			help="Auto follows the light or dark setting of your system."
		>
			<Segmented
				label="Theme"
				value={choice}
				onValueChange={(value) => setChoice(value as ThemeChoice)}
				options={[
					{ value: "auto", label: "Auto" },
					{ value: "light", label: "Light" },
					{ value: "dark", label: "Dark" },
				]}
			/>
		</Field>
	);
}
