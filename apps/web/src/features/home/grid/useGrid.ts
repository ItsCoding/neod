import type { PlacementSize, TileConfig, TileKind } from "@neo/shared";
import {
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useWideLayout } from "@/features/native/app-host";
import { useFeatures } from "@/lib/features";
import { useHomeLayout, useLayoutSaver } from "../layout-queries";
import { type TileDef, tileDef } from "../tiles/registry";
import { defaultLayout, newTileId } from "./defaults";
import {
	columnsFor,
	columnsOfClass,
	compact,
	gridSize,
	normalize,
	type Placement,
	place,
	resize,
	supported,
	toColumns,
	widthClassOf,
} from "./engine";

/** How long a change waits for the next one before it is saved (a drag makes many). */
export const SAVE_DEBOUNCE_MS = 600;

/**
 * The columns of the grid from its own width (the Overview's window, not the screen). Without a measurement (a test, the first
 * paint) a wide frame is 12 columns and a compact one 2.
 */
export function useColumns(ref: RefObject<HTMLElement | null>): number {
	const fallback = useWideLayout() ? 12 : 2;
	const [width, setWidth] = useState(0);
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		const read = () => setWidth(el.clientWidth);
		read();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(read);
		observer.observe(el);
		return () => observer.disconnect();
	}, [ref]);
	return width > 0 ? columnsFor(width) : fallback;
}

/** Whether the host has what the tile needs (a tile without a feature always has it; the others wait until the features are known). */
const available = (def: TileDef, features: readonly string[] | undefined) =>
	def.feature === undefined || features?.includes(def.feature) === true;

export type GridEditor = ReturnType<typeof useGridEditor>;

/**
 * The layout of the width class the grid is in, and its edit mode: a working copy while editing, saved (debounced, optimistic, with
 * a rollback and a toast when the server says no) as it changes; Done saves what is pending.
 */
export function useGridEditor(columns: number) {
	const widthClass = widthClassOf(columns);
	/** Where positions are stored: phone is 2 columns, and the 1-column grid shows it in reading order. */
	const classColumns = columnsOfClass(widthClass);
	const features = useFeatures();
	const stored = useHomeLayout();
	const saver = useLayoutSaver();
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState<Placement[] | null>(null);
	const [announcement, setAnnouncement] = useState("");

	// The stored layout is on its way: no default dashboard that then changes under the owner's eyes.
	const base = useMemo(
		() =>
			stored.isPending
				? []
				: (stored.data?.classes[widthClass]?.placements ??
					defaultLayout(widthClass)),
		[stored.data, stored.isPending, widthClass],
	);

	const fitted = useMemo(() => {
		const known = base.flatMap((p) => {
			const def = tileDef(p.kind);
			return def && available(def, features)
				? [supported(p, def, classColumns)]
				: [];
		});
		const own = normalize(known, classColumns);
		return columns === classColumns ? own : toColumns(own, columns);
	}, [base, classColumns, columns, features]);

	const layout = editing && draft ? draft : fitted;
	/**
	 * The tiles the owner took off the grid in this edit session (Done, Reset and a change of class start it empty). A stored
	 * placement that is not on the grid and not in here is kept by every save, at its cell, with its size and settings: the tile of
	 * a feature that is off (or still loading, or turns on while the grid is open) or of a kind this build does not know is not lost.
	 */
	const removed = useRef(new Set<string>());
	const latest = useRef({ layout, widthClass, columns, base });
	latest.current = { layout, widthClass, columns, base };

	// ---- saving ----
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const pending = useRef<{
		widthClass: typeof widthClass;
		list: Placement[];
		base: Placement[];
		removed: ReadonlySet<string>;
	} | null>(null);
	const chain = useRef<Promise<unknown>>(Promise.resolve());

	const flush = useCallback((): Promise<unknown> => {
		if (timer.current !== null) clearTimeout(timer.current);
		timer.current = null;
		const job = pending.current;
		pending.current = null;
		if (!job) return chain.current;
		// The 1-column grid is the phone layout in reading order: it is stored in the phone's 2 columns.
		const shown =
			job.widthClass === "phone" ? toColumns(job.list, 2) : job.list;
		const taken = new Set(shown.map((p) => p.id));
		const list = [
			...shown,
			...job.base.filter((p) => !taken.has(p.id) && !job.removed.has(p.id)),
		];
		chain.current = chain.current.then(async () => {
			const ok = await saver.save(job.widthClass, list);
			// The server said no: the cache went back, the working copy goes with it.
			if (!ok) {
				removed.current.clear();
				setDraft(null);
			}
		});
		return chain.current;
	}, [saver]);

	// a screen reader hears a live region only when its text changes: the same words again get a space that shows nowhere
	const say = useCallback(
		(text: string) =>
			setAnnouncement((now) => (now === text ? `${text}\u00a0` : text)),
		[],
	);

	const commit = useCallback(
		(next: Placement[], words?: string) => {
			setDraft(next);
			if (words) say(words);
			pending.current = {
				widthClass: latest.current.widthClass,
				list: next,
				base: latest.current.base,
				removed: new Set(removed.current),
			};
			if (timer.current !== null) clearTimeout(timer.current);
			timer.current = setTimeout(() => void flush(), SAVE_DEBOUNCE_MS);
		},
		[flush, say],
	);

	// Pending changes are saved when the page goes away.
	useEffect(() => () => void flush(), [flush]);

	// The window changed class while editing (it was resized): save what is pending, then edit the new class.
	const classKey = `${widthClass}:${columns}`;
	const lastKey = useRef(classKey);
	useEffect(() => {
		if (lastKey.current === classKey) return;
		lastKey.current = classKey;
		void flush();
		removed.current.clear();
		setDraft(null);
	}, [classKey, flush]);

	const enter = useCallback(() => {
		removed.current.clear();
		setDraft(null);
		setEditing(true);
	}, []);
	const done = useCallback(async () => {
		await flush();
		removed.current.clear();
		setEditing(false);
		setDraft(null);
	}, [flush]);

	const hide = useCallback(
		(id: string) => {
			const { layout: current, columns: cols } = latest.current;
			const name = current.find((p) => p.id === id);
			removed.current.add(id);
			commit(
				compact(
					current.filter((p) => p.id !== id),
					cols,
				),
				name ? `${tileDef(name.kind)?.title ?? "Tile"} hidden` : undefined,
			);
		},
		[commit],
	);

	const add = useCallback(
		(kind: TileKind, config?: TileConfig, at?: { x: number; y: number }) => {
			const def = tileDef(kind);
			if (!def) return;
			const { layout: current, columns: cols } = latest.current;
			const id = newTileId(kind, current);
			const added = place(
				current,
				cols,
				{
					id,
					kind,
					size: gridSize(def.defaultSize, cols),
					...(config ? { config } : {}),
				},
				at,
			);
			commit(added, `${def.title} added`);
			return id;
		},
		[commit],
	);

	const setSize = useCallback(
		(id: string, size: PlacementSize) => {
			const { layout: current, columns: cols } = latest.current;
			const tile = current.find((p) => p.id === id);
			const def = tile && tileDef(tile.kind);
			if (!tile || !def) return;
			const next = resize(
				current,
				cols,
				id,
				size,
				def.sizes.map((shape) => gridSize(shape, cols)),
			);
			if (next) commit(next, `${def.title} resized`);
		},
		[commit],
	);

	const setConfig = useCallback(
		(id: string, config: TileConfig) => {
			commit(
				latest.current.layout.map((p) => (p.id === id ? { ...p, config } : p)),
			);
		},
		[commit],
	);

	const reset = useCallback(async () => {
		if (timer.current !== null) clearTimeout(timer.current);
		timer.current = null;
		pending.current = null;
		removed.current.clear();
		setDraft(null);
		await chain.current;
		await saver.reset(latest.current.widthClass);
		setAnnouncement("Layout reset");
	}, [saver]);

	return {
		widthClass,
		columns,
		layout,
		editing,
		enter,
		done,
		commit,
		hide,
		add,
		setSize,
		setConfig,
		reset,
		announcement,
		/** Reads something out that changes nothing (a tile that is already as narrow as it goes). */
		say,
		loading: stored.isPending,
	};
}
