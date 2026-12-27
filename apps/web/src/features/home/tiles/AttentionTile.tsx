import { useCover } from "@/lib/signed-out";
import { AttentionList, AttentionQuiet } from "../AttentionList";
import { useAttentionState } from "../attention";
import { useHomeData } from "./home-data";
import { TileHead } from "./parts";
import type { TileDef } from "./registry";

/**
 * What needs the owner. With nothing open the tile is one quiet line, so it can shrink to that when it has its row to itself.
 * It shows nothing of the list behind the sign-in.
 */
function AttentionBody() {
	const { items, pending, failed } = useAttentionState();
	const { conn } = useHomeData();
	const cover = useCover() === "signed-out";
	const shown = cover ? [] : items;
	return (
		<div
			className={shown.length ? "hm-body hm-att" : "hm-body hm-att is-quiet"}
		>
			{shown.length ? (
				<TileHead
					icon="alert-triangle"
					title="Needs attention"
					aside={`${shown.length} open`}
				/>
			) : null}
			<AttentionList
				items={shown}
				empty={<AttentionQuiet pending={pending} failed={failed} conn={conn} />}
			/>
		</div>
	);
}

export const attentionTile: TileDef = {
	kind: "attention",
	title: "Needs attention",
	blurb: "What waits for you on this server, with a way to it.",
	icon: "alert-triangle",
	sizes: ["row", "2x1", "2x2"],
	defaultSize: "row",
	// its items hold dialogs of their own, and they are read apart from the host's metrics
	alwaysLive: true,
	component: AttentionBody,
	open: () => null,
};
