import type { AppRef, DesktopPrefs } from "@neo/shared";
import type { RegistryEntry } from "./app-registry";

/**
 * How the owner arranges apps (spec 9.4, 9.8): pins, desktop icons, folders and order of the App Drawer, renames and
 * hidden apps. Every function returns a new preferences object that stays inside the schema's limits, or the same object
 * when the change does not fit or changes nothing; callers compare the result with what they passed.
 */

export const LIMITS = {
	dock: 24,
	desktop: 64,
	folders: 32,
	folderRefs: 256,
	order: 512,
	overrides: 256,
	folderTitle: 40,
	appTitle: 60,
} as const;

/** Rows of the desktop icon grid; the shell passes the real number for the window area. */
export const DEFAULT_ROWS = 7;

type Placement = DesktopPrefs["placement"];
const withPlacement = (
	prefs: DesktopPrefs,
	patch: Partial<Placement>,
): DesktopPrefs => ({ ...prefs, placement: { ...prefs.placement, ...patch } });

// ---- Dock ----

export const isPinned = (prefs: DesktopPrefs, ref: AppRef) =>
	prefs.placement.dock.includes(ref);

export function pin(prefs: DesktopPrefs, ref: AppRef): DesktopPrefs {
	if (isPinned(prefs, ref) || prefs.placement.dock.length >= LIMITS.dock)
		return prefs;
	return withPlacement(prefs, { dock: [...prefs.placement.dock, ref] });
}

export function unpin(prefs: DesktopPrefs, ref: AppRef): DesktopPrefs {
	return isPinned(prefs, ref)
		? withPlacement(prefs, {
				dock: prefs.placement.dock.filter((r) => r !== ref),
			})
		: prefs;
}

export const togglePin = (prefs: DesktopPrefs, ref: AppRef) =>
	isPinned(prefs, ref) ? unpin(prefs, ref) : pin(prefs, ref);

// ---- desktop icons ----

export const onDesktop = (prefs: DesktopPrefs, ref: AppRef) =>
	prefs.placement.desktop.some((d) => d.ref === ref);

/** The first free cell, filling columns from the left, top to bottom. */
export function freeCell(
	prefs: DesktopPrefs,
	rows = DEFAULT_ROWS,
): { col: number; row: number } {
	const taken = new Set(
		prefs.placement.desktop.map((d) => `${d.col},${d.row}`),
	);
	for (let col = 0; col < 1000; col++)
		for (let row = 0; row < rows; row++)
			if (!taken.has(`${col},${row}`)) return { col, row };
	return { col: 0, row: 0 };
}

export function addToDesktop(
	prefs: DesktopPrefs,
	ref: AppRef,
	rows = DEFAULT_ROWS,
): DesktopPrefs {
	if (onDesktop(prefs, ref) || prefs.placement.desktop.length >= LIMITS.desktop)
		return prefs;
	return withPlacement(prefs, {
		desktop: [...prefs.placement.desktop, { ref, ...freeCell(prefs, rows) }],
	});
}

export function removeFromDesktop(
	prefs: DesktopPrefs,
	ref: AppRef,
): DesktopPrefs {
	return onDesktop(prefs, ref)
		? withPlacement(prefs, {
				desktop: prefs.placement.desktop.filter((d) => d.ref !== ref),
			})
		: prefs;
}

/** Moves an icon to a cell; an icon that is already there goes to the first free cell (icons never overlap). */
export function moveOnDesktop(
	prefs: DesktopPrefs,
	ref: AppRef,
	col: number,
	row: number,
	rows = DEFAULT_ROWS,
): DesktopPrefs {
	const mine = prefs.placement.desktop.find((d) => d.ref === ref);
	if (!mine) return prefs;
	const c = Math.min(1000, Math.max(0, Math.round(col)));
	const r = Math.min(1000, Math.max(0, Math.round(row)));
	if (mine.col === c && mine.row === r) return prefs;
	const without = {
		...prefs,
		placement: {
			...prefs.placement,
			desktop: prefs.placement.desktop.filter((d) => d.ref !== ref),
		},
	};
	const occupied = without.placement.desktop.some(
		(d) => d.col === c && d.row === r,
	);
	const cell = occupied ? freeCell(without, rows) : { col: c, row: r };
	return withPlacement(prefs, {
		desktop: prefs.placement.desktop.map((d) =>
			d.ref === ref ? { ref, ...cell } : d,
		),
	});
}

// ---- folders and order of the Drawer ----

export const folderOf = (prefs: DesktopPrefs, ref: AppRef) =>
	prefs.placement.drawer.folders.find((f) => f.refs.includes(ref));

const newFolderId = (taken: ReadonlySet<string>): string => {
	for (;;) {
		const id = `f${Math.random().toString(36).slice(2, 10)}`;
		if (!taken.has(id)) return id;
	}
};

const withFolders = (
	prefs: DesktopPrefs,
	folders: Placement["drawer"]["folders"],
): DesktopPrefs =>
	withPlacement(prefs, { drawer: { ...prefs.placement.drawer, folders } });

/** A folder holding `refs` (an icon dropped onto another makes one with both). Refs leave any folder they were in. */
export function createFolder(
	prefs: DesktopPrefs,
	title: string,
	refs: readonly AppRef[] = [],
): { prefs: DesktopPrefs; id: string | null } {
	const clean = title.trim().slice(0, LIMITS.folderTitle);
	const folders = prefs.placement.drawer.folders;
	if (!clean || folders.length >= LIMITS.folders) return { prefs, id: null };
	const id = newFolderId(new Set(folders.map((f) => f.id)));
	const moved = folders.map((f) => ({
		...f,
		refs: f.refs.filter((r) => !refs.includes(r)),
	}));
	return {
		prefs: withFolders(prefs, [
			...moved,
			{ id, title: clean, refs: [...refs] },
		]),
		id,
	};
}

export function renameFolder(
	prefs: DesktopPrefs,
	id: string,
	title: string,
): DesktopPrefs {
	const clean = title.trim().slice(0, LIMITS.folderTitle);
	const folders = prefs.placement.drawer.folders;
	if (!clean || !folders.some((f) => f.id === id && f.title !== clean))
		return prefs;
	return withFolders(
		prefs,
		folders.map((f) => (f.id === id ? { ...f, title: clean } : f)),
	);
}

/** Deleting a folder empties it: its apps are back in their groups. */
export function deleteFolder(prefs: DesktopPrefs, id: string): DesktopPrefs {
	const folders = prefs.placement.drawer.folders;
	return folders.some((f) => f.id === id)
		? withFolders(
				prefs,
				folders.filter((f) => f.id !== id),
			)
		: prefs;
}

export function moveFolder(
	prefs: DesktopPrefs,
	id: string,
	delta: -1 | 1,
): DesktopPrefs {
	const folders = [...prefs.placement.drawer.folders];
	const at = folders.findIndex((f) => f.id === id);
	const to = at + delta;
	if (at < 0 || to < 0 || to >= folders.length) return prefs;
	const [moved] = folders.splice(at, 1);
	if (moved) folders.splice(to, 0, moved);
	return withFolders(prefs, folders);
}

/** Puts an app into a folder (leaving the one it was in). */
export function addToFolder(
	prefs: DesktopPrefs,
	id: string,
	ref: AppRef,
): DesktopPrefs {
	const folders = prefs.placement.drawer.folders;
	const target = folders.find((f) => f.id === id);
	if (
		!target ||
		target.refs.includes(ref) ||
		target.refs.length >= LIMITS.folderRefs
	)
		return prefs;
	return withFolders(
		prefs,
		folders.map((f) =>
			f.id === id
				? { ...f, refs: [...f.refs, ref] }
				: { ...f, refs: f.refs.filter((r) => r !== ref) },
		),
	);
}

export function removeFromFolder(
	prefs: DesktopPrefs,
	ref: AppRef,
): DesktopPrefs {
	if (!folderOf(prefs, ref)) return prefs;
	return withFolders(
		prefs,
		prefs.placement.drawer.folders.map((f) => ({
			...f,
			refs: f.refs.filter((r) => r !== ref),
		})),
	);
}

/**
 * Moves an app one place earlier or later among the apps shown next to it. `siblings` is the order the Drawer shows now;
 * it becomes the stored order (apps the owner never moved keep their default place until then).
 */
export function moveRef(
	prefs: DesktopPrefs,
	siblings: readonly AppRef[],
	ref: AppRef,
	delta: -1 | 1,
): DesktopPrefs {
	const at = siblings.indexOf(ref);
	const to = at + delta;
	if (at < 0 || to < 0 || to >= siblings.length) return prefs;
	const next = [...siblings];
	const [moved] = next.splice(at, 1);
	if (moved) next.splice(to, 0, moved);
	const others = prefs.placement.drawer.order.filter((r) => !next.includes(r));
	const order = [...next, ...others].slice(0, LIMITS.order);
	return withPlacement(prefs, { drawer: { ...prefs.placement.drawer, order } });
}

/** Moves an app one place earlier or later inside its folder. */
export function moveInFolder(
	prefs: DesktopPrefs,
	ref: AppRef,
	delta: -1 | 1,
): DesktopPrefs {
	const folder = folderOf(prefs, ref);
	if (!folder) return prefs;
	const at = folder.refs.indexOf(ref);
	const to = at + delta;
	if (to < 0 || to >= folder.refs.length) return prefs;
	const refs = [...folder.refs];
	const [moved] = refs.splice(at, 1);
	if (moved) refs.splice(to, 0, moved);
	return withFolders(
		prefs,
		prefs.placement.drawer.folders.map((f) =>
			f.id === folder.id ? { ...f, refs } : f,
		),
	);
}

// ---- renames, icons, hidden ----

export function setOverride(
	prefs: DesktopPrefs,
	ref: AppRef,
	patch: Partial<NonNullable<DesktopPrefs["overrides"][AppRef]>>,
): DesktopPrefs {
	const current = prefs.overrides[ref] ?? {};
	const merged = { ...current, ...patch };
	// An empty title or an undefined field is "back to the default".
	if (merged.title !== undefined && merged.title.trim() === "")
		merged.title = undefined;
	const clean = Object.fromEntries(
		Object.entries(merged).filter(([, v]) => v !== undefined && v !== false),
	) as typeof merged;
	if (clean.title) clean.title = clean.title.trim().slice(0, LIMITS.appTitle);
	const overrides = { ...prefs.overrides };
	if (Object.keys(clean).length === 0) delete overrides[ref];
	else if (
		!(ref in overrides) &&
		Object.keys(overrides).length >= LIMITS.overrides
	)
		return prefs;
	else overrides[ref] = clean;
	return JSON.stringify(overrides) === JSON.stringify(prefs.overrides)
		? prefs
		: { ...prefs, overrides };
}

// ---- what the Drawer shows ----

export type DrawerFolder = {
	id: string;
	title: string;
	entries: RegistryEntry[];
};

/** Entries sorted by the stored order; the rest keep their registry order after them. */
export function sortByOrder(
	entries: readonly RegistryEntry[],
	order: readonly AppRef[],
): RegistryEntry[] {
	const rank = new Map(order.map((ref, i) => [ref, i]));
	return entries
		.map((entry, i) => ({ entry, i }))
		.sort(
			(a, b) =>
				(rank.get(a.entry.ref) ?? Number.MAX_SAFE_INTEGER) -
					(rank.get(b.entry.ref) ?? Number.MAX_SAFE_INTEGER) || a.i - b.i,
		)
		.map((x) => x.entry);
}

/** The folders with their apps (apps the registry no longer knows, and hidden ones, are left out). */
export function foldersOf(
	prefs: DesktopPrefs,
	entries: readonly RegistryEntry[],
): DrawerFolder[] {
	const byRef = new Map(entries.map((e) => [e.ref, e]));
	return prefs.placement.drawer.folders.map((f) => ({
		id: f.id,
		title: f.title,
		entries: f.refs.flatMap((ref) => {
			const entry = byRef.get(ref);
			return entry && !entry.hidden ? [entry] : [];
		}),
	}));
}
