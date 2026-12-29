import { useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/fields";
import { useTyped } from "./Filters";

/** A search that is sent with Enter, its button or one that applies all the filters: each one goes through the log anew. */
export function SearchField({
	value,
	max,
	help,
	onSearch,
}: {
	value: string;
	max: number;
	help?: string;
	onSearch: (text: string) => void;
}) {
	const id = useId();
	const [typed, setTyped] = useState(value);
	// cleared or set from elsewhere
	useEffect(() => setTyped(value), [value]);
	useTyped({
		wrong: false,
		apply: () => {
			if (typed.trim() !== value) onSearch(typed.trim());
		},
	});
	return (
		<form
			className="lg-search"
			onSubmit={(event) => {
				event.preventDefault();
				onSearch(typed.trim());
			}}
		>
			<Field label="Search" htmlFor={id} help={help}>
				<div className="lg-search-row">
					<Input
						id={id}
						type="search"
						icon="search"
						maxLength={max}
						value={typed}
						onChange={(event) => {
							setTyped(event.target.value);
							// the field's own cross
							if (event.target.value === "" && value !== "") onSearch("");
						}}
					/>
					<Button type="submit" disabled={typed.trim() === value}>
						Search
					</Button>
				</div>
			</Field>
		</form>
	);
}
