import clsx from "clsx";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/icons";
import { useAppHost } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { useHostInfo } from "@/lib/host";
import { useWindowVisible } from "@/lib/window";
import { AttentionSheet } from "./AttentionSheet";
import { attentionCounter, useAttentionState } from "./attention";
import { AddTilePanel } from "./grid/AddTilePanel";
import { EditBar } from "./grid/EditBar";
import { freeSizes, type Placement } from "./grid/engine";
import { GridView } from "./grid/GridView";
import { useColumns, useGridEditor } from "./grid/useGrid";
import { useTileDrag } from "./grid/useTileDrag";
import { StatusLine } from "./StatusLine";
import type { Range } from "./series";
import { type HomeData, HomeDataContext } from "./tiles/home-data";
import { useHostMetrics } from "./useHostMetrics";
import "./home.css";

/** The tiles the range switch drives. */
const LOAD_KINDS = new Set(["cpu", "memory", "disk-io", "network"]);

/** How long a tile that was just added stays marked. */
const MARK_MS = 1600;

/**
 * The Overview: the fixed status line, then the customisable grid of tiles (spec 2026-12-15 section 7). Edit mode (the title bar's
 * Edit, or a long press on a phone) lets the owner move, resize, hide and add tiles; the layout is kept per width class on the server.
 */
export function HomePage() {
	const [range, setRange] = useState<Range>("1h");
	const { conn, refused, latest, series } = useHostMetrics(
		range,
		useWindowVisible(),
	);
	const timeZone = useHostInfo().data?.timeZone;
	const address = window.location.host;
	const { items: attention, failed: attentionFailed } = useAttentionState();
	const gridRef = useRef<HTMLDivElement>(null);
	// the columns follow the whole Overview, not the grid: the Add tile panel narrows the grid and must not change them
	const frameRef = useRef<HTMLDivElement>(null);
	const columns = useColumns(frameRef);
	const editor = useGridEditor(columns);
	const host = useAppHost();
	const { editing } = editor;

	// with nothing open "Needs attention" is one line, when it has its row to itself
	const nothingOpen = attention.length === 0;
	const quiet = useCallback(
		(p: Placement) => p.kind === "attention" && nothingOpen,
		[nothingOpen],
	);

	// ---- add tile ----
	const [adding, setAdding] = useState(false);
	const addRef = useRef<HTMLButtonElement>(null);
	const { incoming, start } = useTileDrag({
		gridRef,
		columns,
		layout: editor.layout,
		quiet,
	});
	const [fresh, setFresh] = useState<string | null>(null);
	useEffect(() => {
		if (!editing) setAdding(false);
	}, [editing]);
	useEffect(() => {
		if (!fresh) return;
		const frame = requestAnimationFrame(() =>
			gridRef.current
				?.querySelector(`[data-id="${fresh}"]`)
				?.scrollIntoView?.({ block: "nearest" }),
		);
		const timer = setTimeout(() => setFresh(null), MARK_MS);
		return () => {
			cancelAnimationFrame(frame);
			clearTimeout(timer);
		};
	}, [fresh]);
	const placed = useMemo(
		() => new Set(editor.layout.map((p) => p.kind)),
		[editor.layout],
	);
	const panel = editing && adding;

	// With its tile off the Overview a counter stands in for it, with the list behind it: in the bar of a phone, in the status
	// line of a page that has no bar at all. A window has the counter of the menu bar.
	const [listed, setListed] = useState(false);
	const counter =
		!editing && !editor.loading && !placed.has("attention")
			? attentionCounter(attention.length, attentionFailed)
			: null;

	useScreen({
		title: "Overview",
		actions: [
			...(counter && host?.kind === "phone"
				? [
						{
							id: "attention",
							...counter,
							icon: "alert-triangle" as const,
							onSelect: () => setListed(true),
						},
					]
				: []),
			editing
				? {
						id: "edit",
						label: "Done",
						icon: "check",
						primary: true,
						onSelect: () => void editor.done(),
					}
				: {
						id: "edit",
						label: "Edit",
						icon: "sliders",
						onSelect: editor.enter,
					},
		],
	});

	const data = useMemo<HomeData>(
		() => ({
			conn,
			latest: latest ?? undefined,
			series,
			range,
			timeZone,
			address,
		}),
		[conn, latest, series, range, timeZone, address],
	);
	const showRange =
		(conn === "live" || conn === "reconnecting") &&
		editor.layout.some((p) => LOAD_KINDS.has(p.kind));

	return (
		<HomeDataContext.Provider value={data}>
			<div
				ref={frameRef}
				className={clsx("hm-split", panel && freeSizes(columns) && "is-adding")}
			>
				<div className="hm">
					<StatusLine
						conn={conn}
						refused={refused}
						address={address}
						range={range}
						onRange={setRange}
						showRange={showRange}
						{...(host === null && !editing ? { onEdit: editor.enter } : {})}
						{...(host === null && counter
							? { counter: { ...counter, onOpen: () => setListed(true) } }
							: {})}
					/>
					{editing ? (
						<EditBar
							editor={editor}
							adding={adding}
							addRef={addRef}
							onAdd={() => setAdding((open) => !open)}
							onReset={() => void editor.reset()}
						/>
					) : null}
					<GridView
						editor={editor}
						gridRef={gridRef}
						dim={conn === "reconnecting"}
						incoming={incoming?.preview ?? null}
						fresh={fresh}
						quiet={quiet}
					/>
				</div>
				{panel ? (
					<AddTilePanel
						columns={columns}
						placed={placed}
						onAdd={(def, config, at) => {
							const id = editor.add(def.kind, config, at);
							if (id) setFresh(id);
						}}
						onDrag={start}
						onClose={() => {
							setAdding(false);
							requestAnimationFrame(() => addRef.current?.focus());
						}}
					/>
				) : null}
			</div>
			{listed ? (
				<AttentionSheet conn={conn} onClose={() => setListed(false)} />
			) : null}
			{incoming
				? // the window that holds the Overview may be moved by a transform, so the name at the pointer goes on the page
					createPortal(
						<div
							className="hm-lift"
							aria-hidden="true"
							style={{ left: incoming.x + 12, top: incoming.y + 8 }}
						>
							<Icon name="grip" size="sm" />
							{incoming.title}
						</div>,
						document.body,
					)
				: null}
		</HomeDataContext.Provider>
	);
}
