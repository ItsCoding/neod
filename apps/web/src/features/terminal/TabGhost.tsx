import type { Color } from "@neo/shared";
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { colourMark } from "@/components/colour";
import { Icon, type IconName } from "@/components/icons";
import { zoneRect } from "@/features/desktop/geometry";
import type { Rect } from "@/features/desktop/types";
import { newWindowAt, type TabRelease } from "./tab-drag";

/** Half the width of the longest hint, and the room below the lowest one. */
const HINT_HALF = 130;
const HINT_ROOM = 40;

const place = (rect: Rect) => ({
	left: rect.x,
	top: rect.y,
	width: rect.w,
	height: rect.h,
});

/**
 * What a tab dragged away from its title bar shows (spec 14, 3.3): the ghost under the pointer, what a release would do
 * (the outline of a new window or of a tile, or the highlighted title bar with a caret) and the words for it. Drawn into
 * the desktop's window layer; the pointer goes through all of it.
 */
export function TabGhost({
	release,
	name,
	icon,
	dockNumber,
	colour,
}: {
	release: TabRelease;
	name: string;
	icon: IconName;
	/** The colour of the tab: the ghost keeps it. */
	colour?: Color | undefined;
	/** The number of the window the tab would dock into. */
	dockNumber: number | undefined;
}) {
	const { scene, drop, caret, to } = release;
	const target =
		drop.kind === "dock"
			? scene.windows.find((w) => w.terminal === drop.target)
			: undefined;
	const element = target?.element;
	useEffect(() => {
		if (!element) return;
		element.classList.add("is-dockhint");
		return () => element.classList.remove("is-dockhint");
	}, [element]);

	const origin = scene.layer.getBoundingClientRect();
	const at = { x: to.x - origin.x, y: to.y - origin.y };
	const outline =
		drop.kind === "tile"
			? zoneRect(drop.zone, scene.bounds)
			: drop.kind === "undock"
				? newWindowAt(at, scene.bounds).outline
				: undefined;
	// The words stay inside the layer, however close to an edge the pointer is.
	const { width, height } = scene.layer.getBoundingClientRect();
	const hintAt = {
		left: Math.min(Math.max(at.x, HINT_HALF), width - HINT_HALF),
		top: Math.min(at.y + 112, height - HINT_ROOM),
	};
	const hint = {
		undock: "Release to open in a new window",
		tile:
			drop.kind === "tile" ? `Release to tile on the ${drop.zone}` : undefined,
		move: "Release to move the window",
		dock: undefined,
	}[drop.kind];
	return createPortal(
		<div className="trm-drag" aria-hidden="true">
			{outline ? (
				<div
					className={
						drop.kind === "tile"
							? "trm-drop-outline is-snap"
							: "trm-drop-outline"
					}
					style={place(outline)}
				/>
			) : null}
			{target ? (
				<>
					<div
						className="trm-caret"
						style={{
							left: caret - origin.x,
							top: target.bar.y - origin.y + 6,
							height: target.bar.h - 12,
						}}
					/>
					<div
						className="trm-drop-hint"
						style={{
							left: target.bar.x - origin.x + target.bar.w / 2,
							top: target.bar.y - origin.y + target.bar.h + 6,
						}}
					>
						Add to Window {dockNumber}
					</div>
				</>
			) : null}
			{drop.kind === "dock" ? (
				<div
					className="trm-ghost is-pill"
					{...colourMark(colour)}
					style={{ ...colourMark(colour)?.style, left: at.x, top: at.y }}
				>
					<Icon name={icon} size="sm" />
					<span>{name}</span>
				</div>
			) : drop.kind === "tile" ? null : (
				<div
					className="trm-ghost is-mini"
					{...colourMark(colour)}
					style={{ ...colourMark(colour)?.style, left: at.x, top: at.y }}
				>
					<div className="trm-ghost-bar">
						<i />
						<i />
						<i />
						<span>{name}</span>
					</div>
					<div className="trm-ghost-body" />
				</div>
			)}
			{hint ? (
				<div className="trm-drop-hint" style={hintAt}>
					{hint}
				</div>
			) : null}
		</div>,
		scene.layer,
	);
}
