import { useEffect, useMemo, useRef, useState } from "react";
import { SEARCH_MIN, SEARCH_OLDER_PAGES, searchItems } from "./search";
import { atCap, type ViewState } from "./store";

/**
 * Search in the rows the chat holds. It runs here, in the browser: the query never goes to the server. Enter steps to the next
 * hit, Shift+Enter to the previous, Escape closes. "Search older messages" pages back until a page brings a hit.
 */
export function ThreadSearch({
	state,
	onLoadOlder,
	onHit,
	onClose,
}: {
	state: ViewState;
	onLoadOlder: () => Promise<void>;
	onHit: (id: string | null) => void;
	onClose: () => void;
}) {
	const [query, setQuery] = useState("");
	const [at, setAt] = useState<string | null>(null);
	const [paging, setPaging] = useState(false);
	const hits = useMemo(
		() => searchItems(state.items, query),
		[state.items, query],
	);
	const index = at !== null && hits.includes(at) ? hits.indexOf(at) : 0;
	const current = hits[index] ?? null;
	const latest = useRef({ state, query });
	latest.current = { state, query };
	const alive = useRef(true);
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);
	useEffect(() => {
		onHit(current);
	}, [current, onHit]);
	useEffect(() => () => onHit(null), [onHit]);
	const step = (by: 1 | -1) => {
		if (hits.length === 0) return;
		setAt(hits[(index + by + hits.length) % hits.length] ?? null);
	};
	const older = state.olderCursor !== null && !atCap(state);
	const searchOlder = async () => {
		if (paging) return;
		setPaging(true);
		try {
			const before = hits.length;
			for (let page = 0; page < SEARCH_OLDER_PAGES; page++) {
				const held = latest.current.state;
				if (!held.olderCursor || atCap(held)) break;
				await onLoadOlder();
				// the page reaches this component with the next render
				await new Promise((resolve) => setTimeout(resolve, 0));
				if (!alive.current) return;
				const next = latest.current.state;
				if (
					searchItems(next.items, latest.current.query).length > before ||
					next.olderCursor === held.olderCursor
				)
					break;
			}
		} finally {
			if (alive.current) setPaging(false);
		}
	};
	const needle = query.trim();
	const note =
		needle.length < SEARCH_MIN
			? ""
			: hits.length === 0
				? "No match"
				: `${index + 1} of ${hits.length}`;
	return (
		<div className="cv-search">
			<input
				className="cv-search-in"
				type="search"
				aria-label="Search this chat"
				placeholder="Search this chat"
				value={query}
				// biome-ignore lint/a11y/noAutofocus: the search was opened by hand to type into it
				autoFocus
				onChange={(event) => {
					setQuery(event.target.value);
					setAt(null);
				}}
				onKeyDown={(event) => {
					if (event.key === "Escape") onClose();
					else if (event.key === "Enter") {
						event.preventDefault();
						step(event.shiftKey ? -1 : 1);
					}
				}}
			/>
			<span className="cv-meta" role="status">
				{note}
			</span>
			<button
				type="button"
				className="cv-more"
				disabled={hits.length === 0}
				onClick={() => step(-1)}
			>
				Previous
			</button>
			<button
				type="button"
				className="cv-more"
				disabled={hits.length === 0}
				onClick={() => step(1)}
			>
				Next
			</button>
			{older ? (
				<button
					type="button"
					className="cv-more"
					disabled={paging || needle.length < SEARCH_MIN}
					onClick={() => void searchOlder()}
				>
					{paging ? "Searching" : "Search older messages"}
				</button>
			) : null}
			<button type="button" className="cv-more" onClick={onClose}>
				Close search
			</button>
		</div>
	);
}
