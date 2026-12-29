import type { StackDataPlace } from "@neo/shared";
import { Field, Select } from "@/components/ui/fields";
import { useDataPlaces } from "@/features/docker/data/queries";
import { placeOptions } from "@/features/machines/places";

/** On which disk a new app keeps its data. Not shown while there is only one. */
export function PlaceField({
	id,
	value,
	onChange,
	on = true,
	ownFolder = true,
}: {
	id: string;
	value: StackDataPlace;
	onChange: (place: StackDataPlace) => void;
	/** Off for an app of another computer, whose data stays there. */
	on?: boolean;
	/** neod keeps the app's own folder; one of the owner's or a git checkout stays where it is. */
	ownFolder?: boolean;
}) {
	const places = useDataPlaces(on);
	if (!on || places.length === 0) return null;
	return (
		<Field
			label="Keep the app's data on"
			htmlFor={id}
			help={`${ownFolder ? "Its volumes, and the folders inside its own folder." : "Its volumes. Folders you keep yourself stay where they are."} You can move the data later.`}
		>
			<Select
				id={id}
				value={value}
				onChange={(event) => onChange(event.target.value as StackDataPlace)}
				options={placeOptions(places)}
			/>
		</Field>
	);
}
