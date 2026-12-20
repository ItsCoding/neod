import { BACKUP_ITEM_STATES, type TileSize } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { timeAgo } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";
import { backupLinks, headline, STATE_WORD } from "./backups-model";
import { RowLink, TileHead, TileLoading, TileNote } from "./parts";
import type { TileDef } from "./registry";

export const summaryKey = ["backups", "items", "summary"] as const;
export const itemsKey = ["backups", "items", "list"] as const;

/** The two reads of the Backups app the tile needs: the summary (counts, next run, last failure and success) and the item list. */
function useBackupsTile() {
	const summary = useQuery({
		queryKey: summaryKey,
		queryFn: () => trpcClient.backups.items.summary.query(),
		refetchInterval: useInFrontInterval(30_000, summaryKey),
	});
	const items = useQuery({
		queryKey: itemsKey,
		queryFn: () => trpcClient.backups.items.list.query(),
		refetchInterval: useInFrontInterval(30_000, itemsKey),
	});
	return { summary, items };
}

function BackupsBody({ size }: { size: TileSize }) {
	const { summary, items } = useBackupsTile();
	if (summary.isError && !summary.data)
		return (
			<TileNote
				icon="hard-drive"
				title="Backups"
				text="The backups could not be read."
				href="/backups"
				linkLabel="Open Backups"
			/>
		);
	if (!summary.data) return <TileLoading icon="hard-drive" title="Backups" />;
	const s = summary.data;
	const total = BACKUP_ITEM_STATES.reduce((n, k) => n + (s.counts[k] ?? 0), 0);
	if (total === 0 || s.repository.state === "missing")
		return (
			<div className="hm-body">
				<TileHead icon="hard-drive" title="Backups" />
				<p className="hm-empty">Nothing is backed up yet.</p>
				<Button variant="secondary" size="sm" icon="plus" asChild>
					<NavLink href="/backups">Set up backups</NavLink>
				</Button>
			</div>
		);
	const links = backupLinks(s, items.data ?? []);
	const h = headline(s);
	const failed = s.counts.failed ?? 0;
	const wide = size !== "1x1";
	return (
		<div className="hm-body hm-backups">
			<TileHead
				icon="hard-drive"
				title="Backups"
				aside={
					failed > 0 ? <Badge kind="error">{failed} failed</Badge> : undefined
				}
			/>
			<div className="hm-big">
				<NavLink
					href={h.state === "none" ? "/backups" : links.state[h.state]}
					className={`hm-bignum is-${h.tone}`}
				>
					<b>{h.count}</b>
					<small>{h.word}</small>
				</NavLink>
			</div>
			{wide ? (
				<ul className="hm-chips" aria-label="Backups by state">
					{BACKUP_ITEM_STATES.filter((k) => (s.counts[k] ?? 0) > 0).map((k) => (
						<li key={k}>
							<RowLink href={links.state[k]} className={`is-${k}`}>
								<span>{STATE_WORD[k]}</span>
								<b>{s.counts[k]}</b>
							</RowLink>
						</li>
					))}
				</ul>
			) : null}
			<p className="hm-backup dim t12">
				{s.running > 0 ? <span>{s.running} running now. </span> : null}
				{s.nextRun ? (
					<NavLink href={links.next}>
						Next: {timeAgo(s.nextRun.at)}
						{wide
							? `, ${s.nextRun.itemCount} ${s.nextRun.itemCount === 1 ? "item" : "items"}`
							: ""}
					</NavLink>
				) : (
					<NavLink href={links.next}>Nothing is scheduled</NavLink>
				)}
			</p>
			{wide && s.lastSuccess && links.last ? (
				<p className="hm-backup dim t12">
					<NavLink href={links.last}>
						Last: {s.lastSuccess.name}, {timeAgo(s.lastSuccess.at)}
					</NavLink>
				</p>
			) : null}
			{wide && s.lastFailure && links.lastFailure ? (
				<p className="hm-backup t12 hm-fail">
					<NavLink href={links.lastFailure}>
						Last failure: {s.lastFailure.name}, {timeAgo(s.lastFailure.at)}
						{size === "2x2" && s.lastFailure.error
							? `. ${s.lastFailure.error}`
							: ""}
					</NavLink>
				</p>
			) : null}
		</div>
	);
}

export const backupsTile: TileDef = {
	kind: "backups",
	title: "Backups",
	blurb:
		"How many items are protected, overdue, failed or never backed up, and when the next backup runs.",
	icon: "hard-drive",
	sizes: ["1x1", "2x1", "2x2"],
	defaultSize: "1x1",
	// Same gate as the Backups app: without it the tile is not drawn (its placement is kept) and the gallery gives the reason.
	feature: "settings.backups",
	featureOff: "Needs the Backups app, which is off on this host.",
	component: ({ size }) => <BackupsBody size={size} />,
	open: () => "/backups",
};
