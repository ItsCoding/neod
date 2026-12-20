import { createContext, useContext } from "react";

/** The id of the thread row the chat's search shows now (null: none). A lane resets it, its rows are not the thread's. */
export const HitContext = createContext<string | null>(null);

export function useHitId(): string | null {
	return useContext(HitContext);
}
