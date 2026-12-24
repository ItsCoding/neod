import type { TileConfig, TileSize } from "@neo/shared";
import { useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useFeatures } from "@/lib/features";
import { useInFront } from "@/lib/visible-interval";
import { TileActiveContext } from "../tiles/home-data";
import { allTiles, type TileDef, type TileNeed } from "../tiles/registry";
import { TileBoundary } from "../tiles/TileBoundary";
import { distinctSizes, sizeCells } from "./engine";
import { ROW_HEIGHT } from "./metrics";
import { sizeLabel, useOnScreen } from "./TileFrame";

/** One column of the preview, in px, and how far it is scaled down to sit in a card. */
const PREVIEW_COL = 220;
const PREVIEW_GAP = 12;
const PREVIEW_SCALE = 0.6;

/** The tiles whose card shows a still picture instead of the live tile. */
const STILL_PREVIEW: ReadonlySet<string> = new Set([
	"network-globe",
	"top-processes",
]);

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
	const ref = useRef<HTMLDivElement>(null);
	// a gallery in a back tab or a hidden window asks for nothing, like the grid's own tiles
	const onScreen = useOnScreen(ref);
	const inFront = useInFront();
	const seen = onScreen && inFront;
	const { w, h } = sizeCells(def.defaultSize, 4);
	const width = w * PREVIEW_COL + (w - 1) * PREVIEW_GAP;
	const height = h * ROW_HEIGHT + (h - 1) * PREVIEW_GAP;
	const Body = def.component;
	return (
		<div
			ref={ref}
			className="hm-pv"
			style={{ width: width * PREVIEW_SCALE, height: height * PREVIEW_SCALE }}
			aria-hidden="true"
		>
			<div
				className="card hm-pv-in"
				style={{ width, height, transform: `scale(${PREVIEW_SCALE})` }}
				inert
			>
				{STILL_PREVIEW.has(def.kind) ? (
					// a still picture: the tile's own symbol, where the real tile is heavy (the globe is a canvas with a land atlas) or holds
					// a lease the server counts and audits (the process list), and the gallery must not take a second one
					<div className="hm-body hm-pv-globe">
						<Icon name={def.icon} />
					</div>
				) : seen && !blocked ? (
					<TileActiveContext.Provider value={seen}>
						<TileBoundary>
							<Body
								size={def.defaultSize}
								config={def.previewConfig}
								editing={false}
							/>
						</TileBoundary>
					</TileActiveContext.Provider>
				) : (
					<div className="hm-body" />
				)}
			</div>
		</div>
	);
}

function Card({
	def,
	columns,
	onPick,
	onLeave,
}: {
	def: TileDef;
	columns: number;
	onPick: (def: TileDef, size: TileSize) => void;
	onLeave: () => void;
}) {
	const blocked = useUnavailable(def);
	const sizes = distinctSizes(def.sizes, columns);
	return (
		<li className="hm-gc" data-kind={def.kind} data-available={!blocked}>
			<Preview def={def} blocked={blocked !== null} />
			<div className="hm-gt">
				<b>
					<Icon name={def.icon} size="sm" /> {def.title}
				</b>
				<span>{def.blurb}</span>
				{blocked ? (
					<span className="hm-why" role="note">
						{blocked.reason}{" "}
						{blocked.href ? (
							// the page opens behind the dialog: close it so the owner sees the page
							<NavLink href={blocked.href} onFollow={onLeave}>
								{blocked.linkLabel ?? "Open"}
							</NavLink>
						) : null}
					</span>
				) : (
					<fieldset className="hm-chips-s">
						<legend className="sr-only">Sizes of {def.title}</legend>
						{sizes.map((size) => (
							<Button
								key={size}
								size="sm"
								variant={size === def.defaultSize ? "secondary" : "ghost"}
								aria-label={`Add ${def.title}, ${sizeLabel(size)}`}
								onClick={() => onPick(def, size)}
							>
								{size === "row" ? "Full row" : size.replace("x", " × ")}
							</Button>
						))}
					</fieldset>
				)}
			</div>
		</li>
	);
}

/**
 * "Add tile": the gallery of every tile kind, base and extra. A card has a live preview at the default size, the name, one line and
 * a chip per size (a click adds the tile in that size at the first free place). A tile that needs a choice asks for it first; a
 * tile its host cannot show is listed with the reason and cannot be added. A tile of the grid that was hidden is here too.
 */
export function AddTileSheet({
	columns,
	onAdd,
	onClose,
}: {
	columns: number;
	onAdd: (def: TileDef, size: TileSize, config?: TileConfig) => void;
	onClose: () => void;
}) {
	const [asking, setAsking] = useState<{ def: TileDef; size: TileSize } | null>(
		null,
	);
	const pick = (def: TileDef, size: TileSize) => {
		if (def.configure) setAsking({ def, size });
		else {
			onAdd(def, size);
			onClose();
		}
	};
	const Configure = asking?.def.configure;
	return (
		<>
			<Dialog
				open
				onOpenChange={(open) => !open && onClose()}
				title="Add tile"
				subtitle="Pick a tile and a size. It goes to the first free place."
				icon="plus"
				size="md"
				footer={<Button onClick={onClose}>Close</Button>}
			>
				<ul className="hm-gallery">
					{allTiles().map((def) => (
						<Card
							key={def.kind}
							def={def}
							columns={columns}
							onPick={pick}
							onLeave={onClose}
						/>
					))}
				</ul>
			</Dialog>
			{asking && Configure ? (
				<Configure
					config={undefined}
					onSave={(config) => {
						onAdd(asking.def, asking.size, config);
						setAsking(null);
						onClose();
					}}
					onClose={() => setAsking(null)}
				/>
			) : null}
		</>
	);
}
