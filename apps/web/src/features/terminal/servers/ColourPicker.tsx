import { BOX_COLORS, type BoxColor } from "@neo/shared";
import "@/components/box-chip.css";

/** The colour a server's dot has in lists and tabs. */
export function ColourPicker({
	value,
	onChange,
}: {
	value: BoxColor;
	onChange: (colour: BoxColor) => void;
}) {
	return (
		<fieldset className="srv-colours">
			<legend>Colour</legend>
			{BOX_COLORS.map((colour) => (
				<label key={colour} data-c={colour} title={colour}>
					<input
						type="radio"
						name="srv-colour"
						aria-label={colour}
						checked={colour === value}
						onChange={() => onChange(colour)}
					/>
					<i className="bx-dot" />
				</label>
			))}
		</fieldset>
	);
}
