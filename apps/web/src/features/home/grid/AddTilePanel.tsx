import type { TileConfig, TileKind } from "@neo/shared";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	type PointerEvent as ReactPointerEvent,
	type RefObject,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Dialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { useFeatures } from "@/lib/features";
import { TOUCH_QUERY, useMediaQuery, usePhoneDevice } from "@/lib/hooks";
import { useInFront } from "@/lib/visible-interval";
import { TileActiveContext } from "../tiles/home-data";
import { TILE_GROUPS, type TileDef, type TileNeed } from "../tiles/registry";
import { TileBoundary } from "../tiles/TileBoundary";
import { gridSize, sizeCells } from "./engine";
import { GAP, ROW_HEIGHT } from "./metrics";
import { useOnScreen } from "./TileFrame";
import { viewOf } from "./useDrag";

/** The picture on a card: its box in px, and the widths a tile is drawn at before it is scaled down into it. */
const THUMB_WIDTH = 96;
const NARROW_PX = 220;
const WIDE_PX = 452;

/** The tiles whose card shows a still picture instead of the live tile. */
const STILL_PREVIEW: ReadonlySet<string> = new Set([
	// its rows have buttons and dialogs of their own
	"attention",
	"network-globe",
	"top-processes",
]);

export type Cell = { x: number; y: number };

/** A press on a card that may become a drag into the grid. `moved` says it did (so it is no click), `drop` where it ended. */
export type CardDrag = (
	event: ReactPointerEvent<HTMLElement>,
	def: TileDef,
	on: { moved: () => void; drop: (at: Cell) => void },
) => void;

/** Why a tile cannot be added on this host: its feature is off, or the owner has to turn something on first. Null when it can. */
function useUnavailable(def: TileDef): TileNeed | null {
	const features = useFeatures();
	// the same hooks on every render of a card: a def never changes under its card
	const need = def.useNeeds?.() ?? null;
	if (def.feature && features && !features.includes(def.feature))
		return {
			reason: def.featureOff ?? "Not available on this host.",
			href: "",
		};
	return need;
}

/** The tile at its default size, scaled down, drawn from the live data of the Overview (queries are shared with the grid's own tiles). */
function Preview({ def, blocked }: { def: TileDef; blocked: boolean }) {
	const ref = useRef<HTMLSpanElement>(null);
	// a panel in a back tab or a hidden window asks for nothing, like the grid's own tiles
	const onScreen = useOnScreen(ref);
	const inFront = useInFront();
	const seen = onScreen && inFront;
	const { w, h } = sizeCells(gridSize(def.defaultSize, 12), 12);
	const width = w >= 6 ? WIDE_PX : NARROW_PX;
	const height = h * ROW_HEIGHT + (h - 1) * GAP;
	const Body = def.component;
	return (
		<span ref={ref} className="hm-pv" aria-hidden="true">
			{STILL_PREVIEW.has(def.kind) || blocked ? (
				// a still picture: the tile's own symbol, where the real tile is heavy (the globe is a canvas with a land atlas) or holds
				// a lease the server counts and audits (the process list), and the panel must not take a second one
				<span className="hm-pv-i">
					<Icon name={def.icon} />
				</span>
			) : (
				<div
					className="card hm-pv-in"
					style={{
						width,
						height,
						transform: `scale(${THUMB_WIDTH / width})`,
					}}
					inert
				>
					{seen ? (
						<TileActiveContext.Provider value={seen}>
							<TileBoundary>
								<Body
									size={def.defaultSize}
									config={def.previewConfig}
									editing={false}
								/>
							</TileBoundary>
						</TileActiveContext.Provider>
					) : null}
				</div>
			)}
		</span>
	);
}

/** What a card says under the name: where the tile already is, else how big it arrives. */
function sizeText(def: TileDef, columns: number): string {
	const cols = columns >= 9 ? columns : 2;
	const { w, h } = sizeCells(gridSize(def.defaultSize, cols), cols);
	if (columns < 9) return w >= cols ? "Full width" : "Half width";
	return `${w} wide, ${h} high`;
}

function Card({
	def,
	columns,
	placed,
	drags,
	onPick,
	onDrag,
	onLeave,
}: {
	def: TileDef;
	columns: number;
	placed: boolean;
	/** The card shows that it can be dragged. */
	drags: boolean;
	onPick: (def: TileDef, at?: Cell) => void;
	onDrag?: CardDrag | undefined;
	onLeave: () => void;
}) {
	const blocked = useUnavailable(def);
	/** The press on this card became a drag: the click that may follow is not one. */
	const dragged = useRef(false);
	return (
		<li className="hm-card" data-kind={def.kind} data-available={!blocked}>
			<Preview def={def} blocked={blocked !== null} />
			<span className="hm-card-t">
				<b>{def.title}</b>
				{blocked ? (
					<span className="hm-why" role="note">
						{blocked.reason}{" "}
						{blocked.href ? (
							// the page opens behind the sheet: close it so the owner sees the page
							<NavLink href={blocked.href} onFollow={onLeave}>
								{blocked.linkLabel ?? "Open"}
							</NavLink>
						) : null}
					</span>
				) : (
					<small>{placed ? "On the Overview" : sizeText(def, columns)}</small>
				)}
			</span>
			{blocked ? null : (
				<>
					<Icon name={drags ? "grip" : "plus"} size="sm" />
					<button
						type="button"
						className="hm-card-hit"
						title={def.blurb}
						aria-label={`Add ${def.title}${placed ? ", already on the Overview" : ""}`}
						{...(onDrag
							? {
									onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
										dragged.current = false;
										onDrag(event, def, {
											moved: () => {
												dragged.current = true;
											},
											drop: (at) => onPick(def, at),
										});
									},
								}
							: {})}
						onClick={(event) => {
							// a key press has no pointer and is always a click
							if (event.detail === 0 || !dragged.current) onPick(def);
							dragged.current = false;
						}}
					/>
				</>
			)}
		</li>
	);
}

/** The panel is as high as what scrolls around it, so its own list scrolls and it stays in sight beside a long grid. */
function useViewHeight(ref: RefObject<HTMLElement | null>, on: boolean) {
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el || !on) return;
		const scroller = viewOf(el);
		if (!scroller) return;
		const read = () => {
			if (scroller.clientHeight > 0)
				el.style.height = `${scroller.clientHeight}px`;
		};
		read();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(read);
		observer.observe(scroller);
		return () => observer.disconnect();
	}, [ref, on]);
}

/**
 * "Add tile": every tile kind by group, with a search field. Beside a grid of 9 or 12 columns it is a panel: a card is dragged into
 * the grid, or Enter puts the tile in the first free place. On a narrower grid it is a sheet, and a tap adds. A tile that needs a
 * choice asks for it first; a tile its host cannot show is listed with the reason and cannot be added.
 */
export function AddTilePanel({
	columns,
	placed,
	onAdd,
	onDrag,
	onClose,
}: {
	columns: number;
	/** The kinds that are on the grid now. */
	placed: ReadonlySet<TileKind>;
	onAdd: (def: TileDef, config?: TileConfig, at?: Cell) => void;
	onDrag?: CardDrag;
	onClose: () => void;
}) {
	const side = columns >= 9;
	const toast = useToast();
	const phone = usePhoneDevice();
	const touch = useMediaQuery(TOUCH_QUERY, false);
	// a finger does not drag a card (it scrolls the list), so nothing on a touch screen says it can
	const drags = side && onDrag !== undefined && !touch;
	const [term, setTerm] = useState("");
	const [asking, setAsking] = useState<{
		def: TileDef;
		at?: Cell;
		/** The card that asked: the focus goes back to it. */
		from: Element | null;
	} | null>(null);
	const panelRef = useRef<HTMLElement>(null);
	const searchRef = useRef<HTMLInputElement>(null);
	useViewHeight(panelRef, side);
	useLayoutEffect(() => {
		if (side) searchRef.current?.focus({ preventScroll: true });
	}, [side]);

	const add = (def: TileDef, config?: TileConfig, at?: Cell) => {
		if (at) onAdd(def, config, at);
		else if (config) onAdd(def, config);
		else onAdd(def);
		if (side) return;
		toast(`${def.title} added`, { kind: "success" });
		onClose();
	};
	const pick = (def: TileDef, at?: Cell) => {
		if (def.configure) {
			const from = document.activeElement;
			setAsking(at ? { def, at, from } : { def, from });
		} else add(def, undefined, at);
	};
	/** The sheet of a choice has no button that opened it, so nothing else would take the focus back. */
	const answered = () => {
		const from = asking?.from;
		setAsking(null);
		if (from instanceof HTMLElement)
			requestAnimationFrame(() => from.focus({ preventScroll: true }));
	};
	/** Escape with words in the search field empties it; the next one closes. */
	const emptied = (event: ReactKeyboardEvent) => {
		if (event.key !== "Escape" || term === "") return false;
		event.preventDefault();
		event.stopPropagation();
		setTerm("");
		return true;
	};

	const wanted = term.trim().toLowerCase();
	const groups = TILE_GROUPS.map((group) => ({
		title: group.title,
		tiles: group.tiles.filter(
			(def) =>
				def.title.toLowerCase().includes(wanted) ||
				group.title.toLowerCase().includes(wanted),
		),
	})).filter((group) => group.tiles.length > 0);

	const catalogue = (
		// on a phone the list takes the focus: the sheet would give it to the search field, and a keyboard would cover the list
		// biome-ignore lint/a11y/noStaticElementInteractions: Escape from the field or a card empties the search
		<div
			className="hm-cat"
			onKeyDown={emptied}
			{...(phone ? { tabIndex: -1, "data-autofocus": true } : {})}
		>
			<label className="hm-find">
				<Icon name="search" size="sm" />
				<input
					ref={searchRef}
					type="search"
					placeholder="Search tiles"
					aria-label="Search tiles"
					autoComplete="off"
					value={term}
					onChange={(event) => setTerm(event.target.value)}
				/>
			</label>
			<div className="hm-groups">
				{groups.map((group) => (
					<section key={group.title} aria-label={group.title}>
						<h3>{group.title}</h3>
						<ul>
							{group.tiles.map((def) => (
								<Card
									key={def.kind}
									def={def}
									columns={columns}
									placed={placed.has(def.kind)}
									drags={drags}
									onPick={pick}
									onDrag={onDrag}
									onLeave={onClose}
								/>
							))}
						</ul>
					</section>
				))}
				{/* there before it has words, so that they are read out */}
				<p className="hm-none" role="status">
					{groups.length === 0 ? "No tile matches." : ""}
				</p>
			</div>
		</div>
	);

	const Configure = asking?.def.configure;
	return (
		<>
			{side ? (
				// biome-ignore lint/a11y/noStaticElementInteractions: Escape from anywhere inside closes the panel
				<aside
					ref={panelRef}
					className="hm-panel"
					aria-label="Add tile"
					onKeyDown={(event) => {
						if (event.key !== "Escape" || asking || emptied(event)) return;
						event.preventDefault();
						event.stopPropagation();
						onClose();
					}}
				>
					<div className="hm-panel-h">
						<b>Add tile</b>
						<button
							type="button"
							className="icon-btn"
							aria-label="Close"
							onClick={onClose}
						>
							<Icon name="x" />
						</button>
					</div>
					<p>
						{touch
							? "Tap a tile to add it."
							: "Drag into the grid, or press Enter for the first free place."}
					</p>
					{catalogue}
				</aside>
			) : (
				<Dialog
					open
					onOpenChange={(open) => !open && onClose()}
					title="Add tile"
					flush
				>
					{catalogue}
				</Dialog>
			)}
			{asking && Configure ? (
				<Configure
					config={undefined}
					onSave={(config) => {
						answered();
						add(asking.def, config, asking.at);
					}}
					onClose={answered}
				/>
			) : null}
		</>
	);
}
