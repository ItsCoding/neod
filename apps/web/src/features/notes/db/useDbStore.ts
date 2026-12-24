import type { DbFilter } from "@neo/shared";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useNotesApi } from "../queries";
import { storeOf } from "./store";

/**
 * The store of one open database, for as long as its page is shown. A block of a note names itself, so that it has its own
 * view and filter.
 */
export function useDbStore(
	id: string,
	place?: { key: string; viewId: string | null; extra: DbFilter | undefined },
) {
	const api = useNotesApi().db;
	const key = place?.key;
	const store = useMemo(() => storeOf(api, id, key), [api, id, key]);
	const viewId = place?.viewId;
	const extra = place?.extra;
	// Before the start, so that the first read asks the right question.
	useEffect(() => {
		if (viewId) store.showView(viewId);
	}, [store, viewId]);
	useEffect(() => store.setExtra(extra), [store, extra]);
	useEffect(() => {
		store.start();
		return () => store.stop();
	}, [store]);
	const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
	return [store, snapshot] as const;
}
