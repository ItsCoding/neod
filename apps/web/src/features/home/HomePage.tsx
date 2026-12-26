import { useMemo, useRef, useState } from "react";
import { useAppHost } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { useHostInfo } from "@/lib/host";
import { useWindowVisible } from "@/lib/window";
import { useAttentionState } from "./AttentionCard";
import { EditBar } from "./grid/EditBar";
import { GridView } from "./grid/GridView";
import { useColumns, useGridEditor } from "./grid/useGrid";
import { StatusLine } from "./StatusLine";
import type { Range } from "./series";
import { type HomeData, HomeDataContext } from "./tiles/home-data";
import { useHostMetrics } from "./useHostMetrics";
import "./home.css";

/** The tiles the range switch drives. */
const LOAD_KINDS = new Set(["cpu", "memory", "disk-io", "network"]);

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
	const { items: attention, pending, failed } = useAttentionState();
	const gridRef = useRef<HTMLDivElement>(null);
	const columns = useColumns(gridRef);
	const editor = useGridEditor(columns);
	const host = useAppHost();
	const { editing } = editor;

	useScreen({
		title: "Overview",
		actions: [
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
			<div className="hm">
				<StatusLine
					conn={conn}
					refused={refused}
					address={address}
					attention={attention}
					checking={pending}
					failed={failed}
					range={range}
					onRange={setRange}
					showRange={showRange}
					{...(host === null && !editing ? { onEdit: editor.enter } : {})}
				/>
				{editing ? (
					<EditBar editor={editor} onReset={() => void editor.reset()} />
				) : null}
				<GridView
					editor={editor}
					gridRef={gridRef}
					dim={conn === "reconnecting"}
				/>
			</div>
		</HomeDataContext.Provider>
	);
}
