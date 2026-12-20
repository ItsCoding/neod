import type { DiskNode, DiskOwner } from "@neo/shared";
import clsx from "clsx";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatDelta, formatSize } from "../format";
import { ChartCard, describeNode, useChartCard } from "./ChartCard";
import { nestedTreemap } from "./layout";
import type { Entry } from "./model";

/** The levels the treemap draws at once (the node is asked for as many with `disk.node`). */
export const TREEMAP_LEVELS = 3;

/** The chart is 5 : 3; the layout works in the pixels the chart really has, so its thresholds mean pixels. */
const RATIO = 3 / 5;
const FALLBACK_W = 1000;
const HEADER = 18;

/** The width of an element in pixels (a fallback where nothing can be measured, as in tests). */
function useWidth() {
	const ref = useRef<HTMLDivElement | null>(null);
	const [width, setWidth] = useState(FALLBACK_W);
	useEffect(() => {
		const el = ref.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		const read = () => {
			const w = el.getBoundingClientRect().width;
			if (w > 0) setWidth(Math.round(w));
		};
		read();
		const observer = new ResizeObserver(read);
		observer.observe(el);
		return () => observer.disconnect();
	}, []);
	return [ref, width] as const;
}

/**
 * The treemap of one folder with several levels at once: a cell per item with an area in proportion to its size, and inside a
 * folder's cell, under a header with its name and size, the items of that folder. Items too small to see are one "N smaller
 * items" cell. Positioned in percent so the text is never stretched. One image for assistive technology (`summary`); the tree
 * beside it is the accessible view, so the cells take the pointer only. A folder cell opens that folder; a file and the cell
 * of small items do nothing. A card with the facts of a cell follows the pointer.
 */
export function Treemap({
	node,
	path,
	entries,
	rootDisk,
	owners,
	summary,
	onOpen,
	onCells,
}: {
	node: DiskNode;
	path: string;
	/** The items of the folder with their change since the compared scan (for the mark of what grew). */
	entries: readonly Entry[];
	/** What the whole scan counted, for the card. */
	rootDisk: number;
	owners: Record<string, DiskOwner[]> | undefined;
	summary: string;
	onOpen: (path: string) => void;
	/** Told which folders are drawn as groups, so the page can ask who uses them. */
	onCells?: (folders: string[]) => void;
}) {
	const [boxRef, width] = useWidth();
	const height = Math.round(width * RATIO);
	const cells = useMemo(
		() =>
			nestedTreemap(
				node,
				path,
				{ x: 0, y: 0, w: width, h: height },
				{ levels: TREEMAP_LEVELS, header: HEADER },
			),
		[node, path, width, height],
	);
	const folders = useMemo(
		() => cells.flatMap((c) => (c.group && c.path ? [c.path] : [])),
		[cells],
	);
	useEffect(() => onCells?.(folders), [folders, onCells]);
	const grew = useMemo(
		() =>
			new Set(
				entries.flatMap((e) =>
					e.path && e.delta && e.delta.delta > 0 ? [e.path] : [],
				),
			),
		[entries],
	);
	const deltas = useMemo(
		() => new Map(entries.flatMap((e) => (e.delta ? [[e.path, e.delta]] : []))),
		[entries],
	);
	const hover = useChartCard();
	return (
		<div
			className="dsk-treemap"
			role="img"
			aria-label={summary}
			ref={(el) => {
				boxRef.current = el;
				hover.containerRef.current = el;
			}}
			{...hover.containerProps}
		>
			{cells.map((cell) => {
				const openable = cell.path !== null && cell.node.dir;
				const delta = cell.path ? deltas.get(cell.path) : undefined;
				const info = describeNode(
					cell.key,
					cell.node,
					cell.path,
					cell.parentDisk,
					rootDisk,
					owners,
				);
				const roomy = cell.rect.w >= 50 && cell.rect.h >= 30;
				return (
					// biome-ignore lint/a11y/noStaticElementInteractions: the cells are the pointer's way in; the tree is the keyboard's
					// biome-ignore lint/a11y/useKeyWithClickEvents: see above
					<div
						key={cell.key}
						data-path={cell.path ?? undefined}
						className={clsx(
							"dsk-cell",
							cell.merged !== undefined ? "dsk-other" : `dsk-c${cell.top % 8}`,
							`is-l${Math.min(cell.level, 4)}`,
							cell.group && "is-group",
							openable && "is-open",
							cell.path && grew.has(cell.path) && "is-grew",
						)}
						style={{
							left: `${(cell.rect.x / width) * 100}%`,
							top: `${(cell.rect.y / height) * 100}%`,
							width: `${(cell.rect.w / width) * 100}%`,
							height: `${(cell.rect.h / height) * 100}%`,
						}}
						{...hover.bind(info)}
						onClick={
							openable && cell.path
								? () => {
										if (hover.shouldOpen()) onOpen(cell.path as string);
									}
								: undefined
						}
					>
						{cell.group ? (
							<span className="dsk-cell-head">
								<b>{cell.node.name}</b>
								<em>{formatSize(cell.node.disk)}</em>
							</span>
						) : cell.rect.w >= 36 && cell.rect.h >= 18 ? (
							<span className="dsk-cell-in">
								<b>{cell.node.name}</b>
								{roomy ? (
									<em>
										{formatSize(cell.node.disk)}
										{delta ? ` (${formatDelta(delta.delta)})` : ""}
									</em>
								) : null}
							</span>
						) : null}
					</div>
				);
			})}
			<ChartCard store={hover.store} />
		</div>
	);
}
