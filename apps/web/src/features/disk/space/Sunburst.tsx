import type { DiskNode, DiskOwner } from "@neo/shared";
import clsx from "clsx";
import { useMemo } from "react";
import { formatSize } from "../format";
import { ChartCard, describeNode, useChartCard } from "./ChartCard";
import { arcPath, sunburst } from "./layout";

const SIZE = 400;
const CENTER = SIZE / 2;
/** The hole shows the folder; the rings share the rest (spec 5: at most 4 rings, deeper by drill-down). */
const HOLE = 52;
export const RINGS = 4;
const RING = (CENTER - 2 - HOLE) / RINGS;

/**
 * The sunburst of one folder: ring 1 is its items, the rings outside are what is inside them (up to 4 rings, from a single
 * `disk.node` request with `depth` 4). One image for assistive technology; the list is the keyboard's view, so the arcs take the
 * mouse only. A folder arc opens that folder; a file and an `other` arc do nothing.
 */
export function Sunburst({
	node,
	path,
	summary,
	onOpen,
	rootDisk,
	owners,
}: {
	node: DiskNode;
	path: string;
	summary: string;
	onOpen: (path: string) => void;
	/** What the whole scan counted, for the card. */
	rootDisk: number;
	owners: Record<string, DiskOwner[]> | undefined;
}) {
	const arcs = useMemo(() => sunburst(node, path, RINGS), [node, path]);
	// each top level item has its colour; its descendants share it
	const colourOf = useMemo(() => {
		const tops = (node.children ?? [])
			.filter((c) => !c.other && c.disk > 0)
			.map((c) => c.name);
		return (top: string) => tops.indexOf(top) % 8;
	}, [node]);
	// the size of every folder drawn, for the share of an arc in its parent
	const diskOf = useMemo(() => {
		const sizes = new Map<string, number>([[path, node.disk]]);
		for (const arc of arcs) if (arc.path) sizes.set(arc.path, arc.node.disk);
		return sizes;
	}, [arcs, node, path]);
	const hover = useChartCard();
	const topOf = (arcPath: string) => {
		const rest = arcPath.slice(path === "/" ? 1 : path.length + 1);
		return rest.split("/")[0] ?? "";
	};
	return (
		<div
			className="dsk-sunburst-box"
			ref={hover.containerRef}
			{...hover.containerProps}
		>
			<svg
				className="dsk-sunburst"
				viewBox={`0 0 ${SIZE} ${SIZE}`}
				role="img"
				aria-label={summary}
			>
				{arcs.map((arc) => {
					const r0 = HOLE + (arc.ring - 1) * RING;
					const openable = arc.path !== null && arc.node.dir;
					const colour = arc.path ? colourOf(topOf(arc.path)) : 0;
					return (
						// biome-ignore lint/a11y/noStaticElementInteractions: the arcs are the mouse's way in; the list is the keyboard's
						// biome-ignore lint/a11y/useKeyWithClickEvents: see above
						<path
							key={arc.path ?? `other:${arc.parent}:${arc.a0}`}
							d={arcPath(CENTER, CENTER, r0, r0 + RING - 1, arc.a0, arc.a1)}
							fillRule="evenodd"
							className={clsx(
								"dsk-arc",
								arc.node.other ? "dsk-other" : `dsk-c${colour}`,
								`dsk-ring${arc.ring}`,
								openable && "is-open",
							)}
							data-path={arc.path ?? undefined}
							{...hover.bind(
								describeNode(
									arc.path ?? `other:${arc.parent}:${arc.a0}`,
									arc.node,
									arc.path,
									diskOf.get(arc.parent) ?? null,
									rootDisk,
									owners,
								),
							)}
							onClick={
								openable && arc.path
									? () => {
											if (hover.shouldOpen()) onOpen(arc.path as string);
										}
									: undefined
							}
						></path>
					);
				})}
				<text
					className="dsk-hole"
					x={CENTER}
					y={CENTER - 4}
					textAnchor="middle"
				>
					{formatSize(node.disk)}
				</text>
				<text
					className="dsk-hole-sub"
					x={CENTER}
					y={CENTER + 14}
					textAnchor="middle"
				>
					{path.length > 14 ? `…${path.slice(-13)}` : path}
				</text>
			</svg>
			<ChartCard store={hover.store} />
		</div>
	);
}
