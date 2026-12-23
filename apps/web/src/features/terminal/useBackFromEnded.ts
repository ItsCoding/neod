import { useEffect, useRef } from "react";

/**
 * Connects again when the session on screen was listed as ended and is listed as running again: neod takes back an end that
 * a later listing proves wrong, and the socket's "ended" is otherwise final. Only that change connects: a list that has not
 * yet heard of an end still says running.
 */
export function useBackFromEnded(
	sessionId: string,
	listed: "running" | "ended" | undefined,
	socket: { state: string; retry(): void },
): void {
	const ended = useRef<string>(undefined);
	const { state, retry } = socket;
	useEffect(() => {
		if (listed === "ended") ended.current = sessionId;
		else if (listed === "running" && ended.current === sessionId) {
			ended.current = undefined;
			if (state === "ended") retry();
		}
	}, [sessionId, listed, state, retry]);
}
