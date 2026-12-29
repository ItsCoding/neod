import { useCallback, useSyncExternalStore } from "react";

/** Which groups of the sidebar and of the phone's list are open: a choice of this device. */
const KEY = "neo.files.groups.open";

export type GroupId =
	| "favorites"
	| "disks"
	| "locations"
	| "apps"
	| "volumes"
	| "system"
	| "machines"
	| "servers";

/** Apps, Volumes and System are folded until they were opened once. */
const FIRST: Record<GroupId, boolean> = {
	favorites: true,
	disks: true,
	locations: true,
	apps: false,
	volumes: false,
	system: false,
	machines: true,
	servers: true,
};

const listeners = new Set<() => void>();
// what was chosen where storage is off: it lasts until the page closes
let unkept: string | null = null;

const read = () => {
	try {
		return localStorage.getItem(KEY) ?? unkept;
	} catch {
		return unkept;
	}
};

const parse = (stored: string | null): Record<GroupId, boolean> => {
	try {
		return { ...FIRST, ...JSON.parse(stored ?? "{}") };
	} catch {
		return FIRST;
	}
};

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => listeners.delete(listener);
};

/** The open groups and how to fold or open one; every sidebar of the page follows. */
export function useOpenGroups() {
	const open = parse(useSyncExternalStore(subscribe, read));
	const set = useCallback((id: GroupId, on: boolean) => {
		const next = JSON.stringify({ ...parse(read()), [id]: on });
		unkept = next;
		try {
			localStorage.setItem(KEY, next);
		} catch {
			// storage is off
		}
		for (const listener of listeners) listener();
	}, []);
	return { open, set };
}
