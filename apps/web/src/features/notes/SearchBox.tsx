import { useEffect, useState } from "react";
import { Icon } from "@/components/icons";

/** How long typing pauses before the server is asked. */
export const SEARCH_DEBOUNCE_MS = 250;

/** The search field of the sidebar. `onSearch` gets the settled text (and "" when cleared at once). */
export function SearchBox({
	value,
	onSearch,
}: {
	value: string;
	onSearch(query: string): void;
}) {
	const [draft, setDraft] = useState(value);

	// A change from outside (the app clearing the search) replaces what is typed.
	useEffect(() => setDraft(value), [value]);

	useEffect(() => {
		if (draft === value) return;
		if (draft === "") {
			onSearch("");
			return;
		}
		const timer = setTimeout(() => onSearch(draft), SEARCH_DEBOUNCE_MS);
		return () => clearTimeout(timer);
	}, [draft, value, onSearch]);

	return (
		<search className="nt-search">
			<Icon name="search" size="sm" />
			<input
				aria-label="Search notes"
				autoComplete="off"
				className="nt-search-input"
				onChange={(event) => setDraft(event.target.value)}
				onKeyDown={(event) => {
					if (event.key === "Escape" && draft !== "") {
						event.preventDefault();
						event.stopPropagation();
						setDraft("");
					}
				}}
				placeholder="Search titles, tags and text"
				spellCheck={false}
				type="search"
				value={draft}
			/>
		</search>
	);
}
