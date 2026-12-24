import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useNotesApi } from "../queries";
import { DbStore } from "./store";

/** The store of one open database, for as long as its page is shown. */
export function useDbStore(id: string) {
	const api = useNotesApi().db;
	const store = useMemo(() => new DbStore(api, id, {}), [api, id]);
	useEffect(() => {
		store.start();
		return () => store.stop();
	}, [store]);
	const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
	return [store, snapshot] as const;
}
