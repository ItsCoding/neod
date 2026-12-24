import type { TileSize } from "@neo/shared";
import { StatusDot } from "@/components/ui/status-dot";
import { useTailscaleStatus } from "@/features/settings/network/queries";
import { useFeatures } from "@/lib/features";
import { copyText } from "@/lib/hooks";
import { More, rowsBy, TileHead, TileLoading, TileNote } from "./parts";
import type { TileDef } from "./registry";

const ROWS = { "1x2": 8, "2x2": 10 } as const;
const HREF = "/settings/tailscale";

function TailscaleBody({ size }: { size: TileSize }) {
	const on = useFeatures()?.includes("settings.network") === true;
	const status = useTailscaleStatus(on);
	if (status.isError && !status.data)
		return (
			<TileNote
				icon="shield"
				title="Tailscale"
				text="Tailscale does not answer."
				href={HREF}
				linkLabel="Open Tailscale settings"
			/>
		);
	if (!status.data) return <TileLoading icon="shield" title="Tailscale" />;
	const ts = status.data;
	if (!ts.installed)
		return (
			<TileNote
				icon="shield"
				title="Tailscale"
				text="Tailscale is not installed on this host."
				href={HREF}
				linkLabel="Open Tailscale settings"
			/>
		);
	if (ts.backend !== "running" || !ts.ipv4)
		return (
			<TileNote
				icon="shield"
				title="Tailscale"
				text={
					ts.backend === "needs-login"
						? "Tailscale waits for a login: run sudo tailscale up on the host."
						: "Tailscale is not connected."
				}
				href={HREF}
				linkLabel="Open Tailscale settings"
				aside={<StatusDot kind="warn" />}
			/>
		);
	const peers = ts.peers;
	const shown = peers.slice(0, rowsBy(size, ROWS));
	return (
		<div className="hm-body">
			<TileHead
				icon="shield"
				title="Tailscale"
				aside={ts.tailnet ?? undefined}
			/>
			<div className="hm-big">
				<b>{peers.length}</b>
				<small>{peers.length === 1 ? "peer" : "peers"}</small>
			</div>
			<button
				type="button"
				className="hm-rv is-copy hm-addr"
				aria-label="Copy Tailscale address"
				onClick={() => void copyText(ts.ipv4 ?? "")}
			>
				{ts.ipv4}
			</button>
			{size !== "1x1" && shown.length > 0 ? (
				<ul className="hm-top" aria-label="Peers">
					{shown.map((p) => (
						<li key={p.name}>
							<span>{p.name}</span>
						</li>
					))}
				</ul>
			) : null}
			{size !== "1x1" ? <More count={peers.length - shown.length} /> : null}
		</div>
	);
}

export const tailscaleTile: TileDef = {
	kind: "tailscale",
	title: "Tailscale",
	blurb: "How many peers are on the tailnet, and this host's address there.",
	icon: "shield",
	sizes: ["1x1", "1x2", "2x2"],
	defaultSize: "1x1",
	feature: "settings.network",
	featureOff: "Needs Settings > Tailscale, which is off on this host.",
	component: ({ size }) => <TailscaleBody size={size} />,
	open: () => HREF,
};
