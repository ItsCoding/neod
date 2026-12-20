import { useRouter, useRouterState } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { Icon } from "@/components/icons";
import { useCatalog } from "./queries";

/** Typing searches all apps: the words are part of the address (`/store/all?q=`), so Back leaves the search. */
export function SearchField() {
	const router = useRouter();
	const here = useRouterState({ select: (s) => s.location });
	const { data } = useCatalog();
	const searching = here.pathname === "/store/all";
	const value = searching
		? String((here.search as { q?: unknown }).q ?? "")
		: "";
	const label = data ? `Search ${data.apps.length} apps` : "Search apps";
	// In a narrow window and on the phone the field is part of the page: the first letter opens the list, and the field
	// of that page takes over the typing.
	const input = useRef<HTMLInputElement>(null);
	useEffect(() => {
		// no scrolling to the field: a list that is come back to keeps its place
		if (input.current?.value) input.current.focus({ preventScroll: true });
	}, []);
	return (
		<label className="sto-search">
			<Icon name="search" />
			<input
				ref={input}
				type="search"
				aria-label={label}
				placeholder={label}
				value={value}
				onChange={(event) => {
					const q = event.target.value;
					const href = q
						? `/store/all?q=${encodeURIComponent(q)}`
						: "/store/all";
					if (searching) router.history.replace(href);
					else router.history.push(href);
				}}
			/>
		</label>
	);
}
