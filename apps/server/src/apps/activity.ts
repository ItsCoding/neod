import type {
	ImageProjectStore,
	ProjectRow,
} from "../docker/image-projects/store.js";

// The activity of an app (spec section 4): `last_activity_at` of its image project. The app tools, `container_exec` on its dev
// container and the file tools on its scope set it; the idle sweep (idle.ts) and the offload sweep (offload.ts) read it.

export interface AppActivity {
	/** Sets the activity of the app `name` to now; false when `name` is not an app (nothing is written). */
	touch(name: string): boolean;
	/** The apps whose last activity is older than `idleMs` (an app that never had one counts from its creation). */
	idleSince(idleMs: number): ProjectRow[];
}

export function createActivity(
	store: Pick<ImageProjectStore, "byName" | "update" | "apps">,
	clock: () => number,
): AppActivity {
	return {
		touch(name) {
			const row = store.byName(name);
			if (!row || row.appTemplate === null) return false;
			store.update(row.id, { lastActivityAt: clock() });
			return true;
		},
		idleSince(idleMs) {
			const now = clock();
			return store
				.apps()
				.filter((row) => now - (row.lastActivityAt ?? row.createdAt) > idleMs);
		},
	};
}
