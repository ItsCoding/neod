import clsx from "clsx";
import {
	type CSSProperties,
	type KeyboardEvent,
	type PointerEvent,
	useEffect,
	useRef,
	useState,
} from "react";
import { NavLink } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { Menu, type MenuItem } from "@/components/ui/menu";
import { useInFront } from "@/lib/visible-interval";
import { TileActiveContext } from "../tiles/home-data";
import type { TileDef } from "../tiles/registry";
import { TileBoundary } from "../tiles/TileBoundary";
import { distinctSizes, type Placement, sizeCells } from "./engine";
import { GAP, ROW_HEIGHT } from "./metrics";
import { useLongPress } from "./useLongPress";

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
): CSSProperties {
	const { w, h } = sizeCells(p.size, columns);
	return {
		left: override
			? override.left
			: `calc(${p.x} * (100% + ${GAP}px) / ${columns})`,
		top: override ? override.top : p.y * (ROW_HEIGHT + GAP),
		width: `calc(${w} * (100% + ${GAP}px) / ${columns} - ${GAP}px)`,
		height: h * ROW_HEIGHT + (h - 1) * GAP,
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
	onHide,
	onSize,
	onConfigure,
	onMoveDown,
	onKey,
	onResizeDown,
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
	onHide: () => void;
	onSize: (size: Placement["size"]) => void;
	onConfigure?: () => void;
	onMoveDown: (event: PointerEvent<HTMLElement>) => void;
	onKey: (event: KeyboardEvent<HTMLElement>) => void;
	onResizeDown: (event: PointerEvent<HTMLElement>) => void;
	onLongPress: () => void;
}) {
	const ref = useRef<HTMLElement>(null);
	const inFront = useInFront();
	const onScreen = useOnScreen(ref);
	const active = inFront && onScreen;
	const useOpen = def.useOpen ?? def.open;
	const href = useOpen(placement.config);
	const press = useLongPress(editing ? null : onLongPress);
	const sizes = distinctSizes(def.sizes, columns);
	const canSize = sizes.length > 1;
	const here = sizeCells(placement.size, columns);
	const items: MenuItem[] = sizes.map((size) => {
		const cells = sizeCells(size, columns);
		return {
			label: sizeLabel(size),
			checked: cells.w === here.w && cells.h === here.h,
			onSelect: () => onSize(size),
		};
	});
	const Body = def.component;
	return (
		<section
			ref={ref}
			className={clsx(
				"card hm-tile",
				editing && "is-editing",
				dragging && "is-dragging",
				dim && "is-dim",
			)}
			aria-label={def.title}
			data-kind={placement.kind}
			data-id={placement.id}
			data-size={placement.size}
			style={frameStyle(placement, columns, override)}
			{...press}
		>
			{!editing && !dim && href ? (
				<NavLink
					href={href}
					className="hm-open"
					aria-label={`Open ${def.title}`}
				/>
			) : null}
			<div className="hm-tc" inert={editing || dim}>
				<TileActiveContext.Provider value={active}>
					{active ? (
						<TileBoundary
							resetKey={`${placement.size}|${JSON.stringify(placement.config ?? null)}`}
						>
							<Body
								size={placement.size}
								config={placement.config}
								editing={editing}
							/>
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
					{canSize ? (
						<Menu
							align="end"
							label={`Size of ${def.title}`}
							items={items}
							trigger={
								<Button
									variant="ghost"
									size="sm"
									iconOnly
									icon="maximize"
									aria-label={`Size of ${def.title}`}
								/>
							}
						/>
					) : null}
					{onConfigure ? (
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
			{editing && canSize ? (
				<span
					className="hm-rz"
					onPointerDown={onResizeDown}
					aria-hidden="true"
				/>
			) : null}
		</section>
	);
}
