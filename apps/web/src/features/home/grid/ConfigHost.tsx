import type { TileConfig } from "@neo/shared";
import { tileDef } from "../tiles/registry";
import type { Placement } from "./engine";

/** Opens the tile's own sheet ("Change…"): which note, which actions. The base tiles have none; the gallery tiles that need a choice do. */
export function ConfigHost({
	placement,
	onSave,
	onClose,
}: {
	placement: Placement;
	onSave: (config: TileConfig) => void;
	onClose: () => void;
}) {
	const Sheet = tileDef(placement.kind)?.configure;
	if (!Sheet) return null;
	return <Sheet config={placement.config} onSave={onSave} onClose={onClose} />;
}
