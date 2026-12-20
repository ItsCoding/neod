import type { PublicHostname, TileSize } from "@neo/shared";
import { StatusDot, type StatusKind } from "@/components/ui/status-dot";
import { usePublicHostnames } from "@/features/docker/tunnel";
import { useFeatures } from "@/lib/features";
import {
	More,
	RowLink,
	rowsBy,
	TileHead,
	TileLoading,
	TileNote,
} from "./parts";
import type { TileDef } from "./registry";

const ROWS = { "2x1": 3, "1x2": 8, "2x2": 10 } as const;

/** What a public address is doing, in one word and a dot: answering, still being set up, off, or in trouble. */
export function stateOfHostname(h: PublicHostname): {
	kind: StatusKind;
	label: string;
} {
	if (!h.enabled) return { kind: "stopped", label: "Off" };
	if (h.dns === "pending") return { kind: "warn", label: "Setting up" };
	if (h.dns !== "ok") return { kind: "error", label: "DNS problem" };
	if (h.lastCheck && !h.lastCheck.ok)
		return { kind: "error", label: "Not answering" };
	return { kind: "running", label: h.lastCheck ? "Up" : "Not checked" };
}

const hrefOf = (h: PublicHostname): string =>
	h.stack
		? `/docker/${encodeURIComponent(h.stack)}`
		: h.machine
			? `/machines/${encodeURIComponent(h.machine)}`
			: "/docker";

function PublishedBody({ size }: { size: TileSize }) {
	const on = useFeatures()?.includes("docker.tunnel") === true;
	const list = usePublicHostnames(on);
	if (list.isError && !list.data)
		return (
			<TileNote
				icon="globe"
				title="Published apps"
				text="The public addresses could not be read."
				href="/docker"
				linkLabel="Open Docker"
			/>
		);
	if (!list.data) return <TileLoading icon="globe" title="Published apps" />;
	const names = list.data.filter((h) => !h.orphan);
	const problems = names.filter((h) => {
		const s = stateOfHostname(h).kind;
		return s === "error" || s === "warn";
	}).length;
	const shown = names.slice(0, rowsBy(size, ROWS));
	return (
		<div className="hm-body">
			<TileHead
				icon="globe"
				title="Published apps"
				aside={
					problems > 0 ? `${problems} to look at` : `${names.length} public`
				}
			/>
			{shown.length === 0 ? (
				<p className="hm-empty">Nothing is published to the internet.</p>
			) : (
				<ul className="hm-list">
					{shown.map((h) => {
						const s = stateOfHostname(h);
						return (
							<li key={h.id}>
								<RowLink href={hrefOf(h)}>
									<StatusDot kind={s.kind} />
									<span className="hm-rn">{h.hostname}</span>
									<span className={`hm-rs is-${s.kind}`}>{s.label}</span>
								</RowLink>
							</li>
						);
					})}
				</ul>
			)}
			<More count={names.length - shown.length} />
		</div>
	);
}

export const publishedAppsTile: TileDef = {
	kind: "published-apps",
	title: "Published apps",
	blurb:
		"The public addresses of your stacks and machines, and whether they answer.",
	icon: "globe",
	sizes: ["1x2", "2x2", "2x1"],
	defaultSize: "1x2",
	feature: "docker.tunnel",
	featureOff: "Needs the Cloudflare tunnel, which is not set up on this host.",
	component: ({ size }) => <PublishedBody size={size} />,
	open: () => "/docker",
};
