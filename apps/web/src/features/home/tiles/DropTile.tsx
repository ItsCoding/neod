import type { DropItemView, TileSize } from "@neo/shared";
import { Icon, type IconName } from "@/components/icons";
import { useHistory } from "@/features/drop/queries";
import { timeAgo } from "@/features/settings/format";
import { formatBytes } from "@/lib/format";
import {
	More,
	RowLink,
	rowsBy,
	TileHead,
	TileLoading,
	TileNote,
} from "./parts";
import type { TileDef } from "./registry";

const ROWS = { "1x1": 1, "2x1": 3, "2x2": 8 } as const;
const ICON: Record<DropItemView["kind"], IconName> = {
	file: "file-text",
	folder: "folder",
	text: "clipboard",
	image: "camera",
};

function DropBody({ size }: { size: TileSize }) {
	const history = useHistory("");
	if (history.isError && !history.data)
		return (
			<TileNote
				icon="inbox"
				title="Drop"
				text="The Drop history could not be read."
				href="/drop"
				linkLabel="Open Drop"
			/>
		);
	if (!history.data) return <TileLoading icon="inbox" title="Drop" />;
	const items = history.data.pages.flatMap((p) => p.items);
	const shown = items.slice(0, rowsBy(size, ROWS));
	return (
		<div className="hm-body">
			<TileHead
				icon="inbox"
				title="Drop"
				aside={
					items.length > 0
						? `${items.length}${history.hasNextPage ? "+" : ""} items`
						: undefined
				}
			/>
			{shown.length === 0 ? (
				<p className="hm-empty">Nothing has been dropped yet.</p>
			) : (
				<ul className="hm-list">
					{shown.map((item) => (
						<li key={item.id}>
							<RowLink href="/drop">
								<Icon name={ICON[item.kind]} size="sm" />
								<span className="hm-rn">{item.name}</span>
								{size === "1x1" ? null : (
									<span className="hm-rs">
										{item.kind === "text" ? "" : `${formatBytes(item.size)} · `}
										{timeAgo(item.createdAt)}
									</span>
								)}
							</RowLink>
						</li>
					))}
				</ul>
			)}
			<More count={size === "1x1" ? 0 : items.length - shown.length} />
		</div>
	);
}

export const dropTile: TileDef = {
	kind: "drop",
	title: "Drop",
	blurb: "The newest items in neod Drop.",
	icon: "inbox",
	sizes: ["1x1", "2x1", "2x2"],
	defaultSize: "1x1",
	component: ({ size }) => <DropBody size={size} />,
	open: () => "/drop",
};
