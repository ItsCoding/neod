import clsx from "clsx";
import {
	type CSSProperties,
	type KeyboardEvent,
	type PointerEvent,
	useEffect,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { Menu, type MenuItem } from "@/components/ui/menu";
import { useInFront } from "@/lib/visible-interval";
import { TileActiveContext } from "../tiles/home-data";
import type { TileDef } from "../tiles/registry";
import { TileBoundary } from "../tiles/TileBoundary";
import {
	distinctSizes,
	freeSizes,
	gridSize,
	type Placement,
	shapeOf,
	sizeCells,
} from "./engine";
import { GAP, rowTop } from "./metrics";
import { useLongPress } from "./useLongPress";

/** How far a press on the corner may move and still be a tap. */
const TAP_PX = 8;

const SIZE_NAME: Record<string, string> = {
	"1x1": "Small",
	"2x1": "Wide",
	"1x2": "Tall",
	"2x2": "Large",
	row: "Full row",
};

/** The words of a size in a menu: "Wide (2 × 1)". */
export const sizeLabel = (size: string): string =>
	size === "row"
		? "Full row"
		: `${SIZE_NAME[size] ?? size} (${size.replace("x", " × ")})`;

/** Whether the tile is on screen: a tile that is scrolled out of view asks nothing. Without IntersectionObserver every tile counts. */
export function useOnScreen(ref: React.RefObject<HTMLElement | null>): boolean {
	// until the observer reports, a tile counts as off screen (no queries on the first paint for tiles far below)
	const [seen, setSeen] = useState(typeof IntersectionObserver === "undefined");
	useEffect(() => {
		const el = ref.current;
		if (!el || typeof IntersectionObserver === "undefined") return;
		const observer = new IntersectionObserver(
			(entries) => {
				const last = entries.at(-1);
				if (last) setSeen(last.isIntersecting);
			},
			{ rootMargin: "120px" },
		);
		observer.observe(el);
		return () => observer.disconnect();
	}, [ref]);
	return seen;
}

/** The place of a tile in the grid, in CSS: no measuring, so the first paint is right and a resize needs no React render. */
export function frameStyle(
	p: Placement,
	columns: number,
	override?: { left: number; top: number },
	/** The rows that are one line high. */
	lines?: ReadonlySet<number>,
): CSSProperties {
	const { w, h } = sizeCells(p.size, columns);
	return {
		left: override
			? override.left
			: `calc(${p.x} * (100% + ${GAP}px) / ${columns})`,
		top: override ? override.top : rowTop(p.y, lines),
		width: `calc(${w} * (100% + ${GAP}px) / ${columns} - ${GAP}px)`,
		height: rowTop(p.y + h, lines) - rowTop(p.y, lines) - GAP,
	};
}

export function TileFrame({
	placement,
	def,
	columns,
	editing,
	dim,
	dragging,
	override,
	lines,
	onHide,
	onSize,
	onConfigure,
	onMoveDown,
	onKey,
	onResizeDown,
	onResizeKey,
	onSizing,
	smallest,
	fresh,
	onLongPress,
}: {
	placement: Placement;
	def: TileDef;
	columns: number;
	editing: boolean;
	/** The host does not answer: the tile is dimmed and cannot be opened. */
	dim: boolean;
	/** This tile is being dragged (it follows the pointer, above the others). */
	dragging: boolean;
	override?: { left: number; top: number };
	/** The rows that are one line high; the tile is, when its own row is among them. */
	lines: ReadonlySet<number>;
	onHide: () => void;
	onSize: (size: Placement["size"]) => void;
	onConfigure?: () => void;
	onMoveDown: (event: PointerEvent<HTMLElement>) => void;
	onKey: (event: KeyboardEvent<HTMLElement>) => void;
	onResizeDown: (event: PointerEvent<HTMLElement>) => void;
	/** The arrow keys on the resize corner (grids with free sizes). */
	onResizeKey: (event: KeyboardEvent<HTMLElement>) => void;
	/** The resize corner got or lost the focus. */
	onSizing: (on: boolean) => void;
	/** This tile is being resized and is as narrow as it goes. */
	smallest: boolean;
	/** The tile was just added: it is marked for a moment. */
	fresh: boolean;
	onLongPress: () => void;
}) {
	const ref = useRef<HTMLElement>(null);
	const inFront = useInFront();
	const onScreen = useOnScreen(ref);
	const active = inFront && onScreen;
	const dimmed = dim && !def.alwaysLive;
	const useOpen = def.useOpen ?? def.open;
	const href = useOpen(placement.config);
	const press = useLongPress(editing ? null : onLongPress);
	// a grid with free sizes has a resize corner and no menu; on a phone the corner also opens the menu of the tile's sizes
	const free = freeSizes(columns);
	const [picking, setPicking] = useState(false);
	/**
	 * The press on the corner: one that travels is a drag, not a tap. Judged from the pointer events, because a touch screen's
	 * click can land some pixels away from where the finger was.
	 */
	const onCorner = useRef({ x: 0, y: 0, travelled: false });
	const sizes = free ? [] : distinctSizes(def.sizes, columns);
	const canSize = sizes.length > 1;
	const here = sizeCells(placement.size, columns);
	const items: MenuItem[] = sizes.map((shape) => {
		const size = gridSize(shape, columns);
		const cells = sizeCells(size, columns);
		return {
			label: sizeLabel(shape),
			checked: cells.w === here.w && cells.h === here.h,
			onSelect: () => onSize(size),
		};
	});
	// where there is a size menu, the tile's own settings are in it too: a narrow tile has room for two buttons only
	if (canSize && onConfigure)
		items.push(
			{ divider: true },
			{ label: "Choose what it shows", onSelect: onConfigure },
		);
	const shape = shapeOf(def, placement.size, columns) ?? def.defaultSize;
	const Body = def.component;
	return (
		<section
			ref={ref}
			className={clsx(
				"card hm-tile",
				editing && "is-editing",
				dragging && "is-dragging",
				dimmed && "is-dim",
				smallest && "is-atmin",
				fresh && "is-new",
				here.h === 1 && lines.has(placement.y) && "is-line",
			)}
			aria-label={def.title}
			data-kind={placement.kind}
			data-id={placement.id}
			data-size={placement.size}
			style={frameStyle(placement, columns, override, lines)}
			{...press}
		>
			{!editing && !dim && href ? (
				<NavLink
					href={href}
					className="hm-open"
					aria-label={`Open ${def.title}`}
				/>
			) : null}
			<div className="hm-tc" inert={editing || dimmed}>
				<TileActiveContext.Provider value={active}>
					{active || def.alwaysLive ? (
						<TileBoundary
							resetKey={`${placement.size}|${JSON.stringify(placement.config ?? null)}`}
						>
							<Body size={shape} config={placement.config} editing={editing} />
						</TileBoundary>
					) : (
						<div className="hm-body" aria-busy="true">
							<Skeleton lines={3} />
						</div>
					)}
				</TileActiveContext.Provider>
			</div>
			{editing ? (
				<div className="hm-edit">
					<button
						type="button"
						className="hm-grip"
						aria-label={`Move ${def.title}`}
						title="Drag, or use the arrow keys. Shift and arrows change the size."
						onPointerDown={onMoveDown}
						onKeyDown={onKey}
					>
						<svg
							viewBox="0 0 12 12"
							width="12"
							height="12"
							aria-hidden="true"
							focusable="false"
						>
							{[2, 6, 10].flatMap((cy) =>
								[4, 8].map((cx) => (
									<circle
										key={`${cx}-${cy}`}
										cx={cx}
										cy={cy}
										r="1"
										fill="currentColor"
									/>
								)),
							)}
						</svg>
					</button>
					{onConfigure && !canSize ? (
						<Button
							variant="ghost"
							size="sm"
							iconOnly
							icon="settings"
							aria-label={`Change ${def.title}`}
							onClick={onConfigure}
						/>
					) : null}
					<Button
						variant="ghost"
						size="sm"
						iconOnly
						icon="minus"
						aria-label={`Hide ${def.title}`}
						onClick={onHide}
					/>
				</div>
			) : null}
			{editing && free ? (
				<button
					type="button"
					className="hm-rz hm-rz-btn"
					aria-label={`Resize ${def.title}`}
					title="Drag, or use the arrow keys"
					onPointerDown={onResizeDown}
					onKeyDown={onResizeKey}
					onFocus={() => onSizing(true)}
					onBlur={() => onSizing(false)}
				>
					<Icon name="move-diagonal" size="sm" />
				</button>
			) : editing && canSize ? (
				<Menu
					align="end"
					label={`Size of ${def.title}`}
					items={items}
					open={picking}
					onOpenChange={setPicking}
					trigger={
						<button
							type="button"
							className="hm-rz hm-rz-pick"
							aria-label={`Size of ${def.title}`}
							title="Tap for the sizes, or drag to resize"
							onPointerDown={(event) => {
								onCorner.current = {
									x: event.clientX,
									y: event.clientY,
									travelled: false,
								};
								onResizeDown(event);
							}}
							onPointerUp={(event) => {
								const from = onCorner.current;
								from.travelled =
									Math.hypot(event.clientX - from.x, event.clientY - from.y) >
									TAP_PX;
							}}
							// the menu opens here, after it is known that the press did not travel (a key has no travel: detail 0)
							onClick={(event) => {
								event.preventDefault();
								if (event.detail === 0 || !onCorner.current.travelled)
									setPicking(true);
							}}
						/>
					}
				/>
			) : null}
		</section>
	);
}
