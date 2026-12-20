import { useEffect, useState } from "react";

/** How long typing pauses before the server is asked (the same 250 ms as the Notes search). */
export const SEARCH_DEBOUNCE_MS = 250;

/** `value` as it was `delay` ms ago, once it has stopped changing. An empty value passes at once (a cleared search). */
export function useDebounced(value: string, delay: number): string {
	const [settled, setSettled] = useState(value);
	useEffect(() => {
		if (value === "") {
			setSettled("");
			return;
		}
		const timer = setTimeout(() => setSettled(value), delay);
		return () => clearTimeout(timer);
	}, [value, delay]);
	return settled;
}
